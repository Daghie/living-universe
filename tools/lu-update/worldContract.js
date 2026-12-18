"use strict";

// Release/update-time contracts. No gameStore, runtime startup, or launcher state
// is imported here. Population policy and storage representation are different
// contracts; an ordered path must account for both before anything is changed.
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const CONTRACT_REL = "server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json";
const FIELDS = ["populationRevision", "territoryVersion", "storageSchemaVersion", "rowSplitRevision"];

function failure(code, message, details) {
  return { ok: false, code, message, ...(details ? { details } : {}) };
}

function readCodeContract(root) {
  const file = path.join(root, CONTRACT_REL);
  if (!fs.existsSync(file)) return null; // A legacy release, not an inferred contract.
  const raw = JSON.parse(fs.readFileSync(file, "utf8"));
  for (const name of FIELDS) {
    if (name === "rowSplitRevision" && raw[name] === undefined) continue;
    if (!Number.isSafeInteger(raw[name]) || raw[name] < 1) throw new Error(`Invalid world contract ${name}`);
  }
  const legacy = raw.legacyStorageSchemaVersions || [];
  if (!Array.isArray(legacy) || legacy.some(n => !Number.isSafeInteger(n) || n < 1 || n >= raw.storageSchemaVersion)) {
    throw new Error("Invalid legacy storage schema contract");
  }
  return Object.freeze({ populationRevision: raw.populationRevision, territoryVersion: raw.territoryVersion,
    storageSchemaVersion: raw.storageSchemaVersion, legacyStorageSchemaVersions: [...legacy],
    rowSplitRevision: raw.rowSplitRevision });
}

function contractHash(contract) {
  const normalized = Object.fromEntries(Object.keys(contract).sort().map(key => [key, contract[key]]));
  return crypto.createHash("sha256").update(JSON.stringify(normalized)).digest("hex");
}

function matches(source, condition) {
  if (!condition || typeof condition !== "object") return false;
  for (const name of FIELDS) {
    const choices = condition[`${name}s`];
    if (choices !== undefined) {
      if (!Array.isArray(choices) || !choices.includes(source[name])) return false;
    } else if (Object.hasOwn(condition, name) && condition[name] !== source[name]) return false;
  }
  return true;
}

function targetMatches(actual, target, allowLegacyStorage = false) {
  if (actual.populationRevision !== target.populationRevision || actual.territoryVersion !== target.territoryVersion) return false;
  if (!allowLegacyStorage && target.rowSplitRevision !== undefined && actual.rowSplitRevision !== target.rowSplitRevision) return false;
  return actual.storageSchemaVersion === target.storageSchemaVersion || (allowLegacyStorage &&
    [1, ...(target.legacyStorageSchemaVersions || [])].includes(actual.storageSchemaVersion));
}

/** Plan only. The runner must independently validate the rehearsed/applied result. */
function planWorldMigration({ dbPath, target, sourceLevel = 0, targetLevel = 0, steps = [], appliedSteps = [], inspect } = {}) {
  if (!target) return failure("LU_WORLD_CONTRACT_MISSING", "The release has no authoritative saved-world contract.");
  if (sourceLevel > targetLevel) return failure("LU_WORLD_NEWER", "The saved world is newer than this release.");
  const read = inspect || require("./populationCompatibility").readPopulationSnapshot;
  let snapshot;
  try { snapshot = read({ dbPath }); } catch (error) {
    return failure("LU_WORLD_UNREADABLE", `The saved population cannot be inspected: ${error.message}`);
  }
  if (!snapshot || !snapshot.ok) return failure(snapshot && snapshot.code || "LU_WORLD_UNREADABLE",
    snapshot && (snapshot.reason || snapshot.message) || "The saved population cannot be inspected.");
  const applied = new Set(appliedSteps);
  const pending = steps.filter(step => step.level > sourceLevel && step.level <= targetLevel && !applied.has(step.id));
  let projected = snapshot.contract && { ...snapshot.contract };
  for (const step of pending) {
    if (!step.contract || !snapshot.present || snapshot.empty) continue;
    if (!matches(projected, step.contract.source)) {
      return failure("LU_MIGRATION_PATH_UNSUPPORTED", `Migration ${step.id} does not support this saved population. Nothing was changed.`,
        { source: snapshot.contract, at: projected, expected: step.contract.source, target });
    }
    for (const name of FIELDS) {
      if (Object.hasOwn(step.contract.target || {}, name)) projected[name] = step.contract.target[name];
    }
  }
  if (snapshot.present && !snapshot.empty && !targetMatches(projected, target)) {
    return failure("LU_MIGRATION_PATH_UNSUPPORTED",
      `No preserving migration path reaches population ${target.populationRevision}, territory ${target.territoryVersion}, ` +
      `storage ${target.storageSchemaVersion} from this saved world. Keep the existing world; no reset or version stamp was applied.`,
      { source: snapshot.contract, projected, target });
  }
  return { ok: true, source: snapshot.contract || null, target, sourceLevel, targetLevel,
    fresh: !snapshot.present || snapshot.empty, pending: pending.map(step => ({ id: step.id, level: step.level,
      contentHash: step.contentHash || null, contract: step.contract || null })), sourceEvidence: snapshot.preservationHash || null };
}

function validateTarget({ dbPath, db, target, inspect, allowLegacyStorage = false }) {
  const read = inspect || require("./populationCompatibility").readPopulationSnapshot;
  const snapshot = read(db ? { db } : { dbPath });
  if (!snapshot || !snapshot.ok) return failure(snapshot && snapshot.code || "LU_WORLD_UNREADABLE",
    snapshot && (snapshot.reason || snapshot.message) || "The migrated population cannot be inspected.");
  if (snapshot.present && !snapshot.empty && !targetMatches(snapshot.contract, target, allowLegacyStorage)) {
    return failure("LU_MIGRATION_TARGET_MISMATCH", "The migrated world does not satisfy the release's saved-world contract.",
      { actual: snapshot.contract, target });
  }
  return { ok: true, fresh: !snapshot.present || snapshot.empty, contract: snapshot.contract || null,
    preservationHash: snapshot.preservationHash || null };
}

module.exports = { CONTRACT_REL, readCodeContract, contractHash, matches, targetMatches, planWorldMigration, validateTarget };
