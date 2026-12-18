"use strict";

// Early, read-only protection before gameStore or runtime reconciliation opens.
// A published JSON contract is authoritative; stamps and launcher metadata are
// not compatibility evidence. Legacy releases without that contract retain the
// level-only check, but inspection errors always refuse rather than fail open.

const fs = require("node:fs");
const path = require("node:path");
const runState = require("./state.js");
const CONTRACT_REL = "server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json";

function refuse(reason, message, extra = {}) {
  return { ok: false, reason, message: `${message} This start changed nothing.`, warnings: [], ...extra };
}

function existsFile(file) {
  try {
    if (!fs.statSync(file).isFile()) throw new Error(`Not a regular file: ${file}`);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function codeContract(installRoot) {
  if (!existsFile(path.join(installRoot, CONTRACT_REL))) return null;
  const contract = require("./worldContract").readCodeContract(installRoot);
  if (!contract) throw new Error("The authoritative saved-world contract disappeared during inspection");
  return contract;
}

function validateLevel(db, result, required) {
  for (const field of ["worldLevel", "codeLevel"]) {
    if ((required || result[field] !== undefined) && (!Number.isSafeInteger(result[field]) || result[field] < 0)) {
      throw new Error(`Invalid ${field} in the saved-world level check`);
    }
  }
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='_lu_world_level'").get()) {
    if (result.worldLevel !== undefined && result.worldLevel !== 0) throw new Error("A world without a data-level row must be level 0");
    return;
  }
  const query = db.prepare('SELECT id,level,updated_at FROM "_lu_world_level" LIMIT 2');
  query.setReadBigInts(true);
  const rows = query.all();
  if (rows.length !== 1 || rows[0].id !== 1n || typeof rows[0].level !== "bigint" ||
      rows[0].level < 0n || rows[0].level > BigInt(Number.MAX_SAFE_INTEGER) || typeof rows[0].updated_at !== "string" ||
      result.worldLevel !== undefined && BigInt(result.worldLevel) !== rows[0].level) {
    throw new Error("The saved world-data level must contain exactly one valid id=1 level row");
  }
}

function checkMigrationHistory({ db, installRoot, codeLevel }) {
  const levels = require("./worldLevel");
  const steps = levels.loadSteps(path.join(installRoot, "tools/lu-update/migrations"));
  if (levels.codeWorldDataLevel(steps) !== codeLevel) {
    throw new Error("The checked code level differs from this install's shipped migration registry");
  }
  levels.verifyAppliedSteps(db, steps);
}

// Read-only. Any inspection problem means "not pristine", so the normal checks decide (and refuse).
function isPristineStore(installRoot, worldPath) {
  let db;
  try {
    const { DatabaseSync } = require("node:sqlite");
    const levels = require("./worldLevel.js");
    if (!levels.sharedSchemaOf(installRoot).schemaVersion) return false;
    db = new DatabaseSync(worldPath, { readOnly: true });
    return levels.isPristineSharedStore(db, installRoot);
  } catch { return false; } finally { try { db?.close(); } catch { /* read-only handle */ } }
}

function lazyCheckWorldLevel() {
  try {
    require.resolve("./worldLevel.js");
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND") return null;
    throw error;
  }
  return require("./worldLevel.js").checkWorldLevel;
}

/**
 * checkServerStart({ installRoot, worldPath?, journalOnly?, deps?: { checkWorldLevel } })
 *   -> { ok, reason, message, warnings }. No files/database contents are changed.
 * deps.checkWorldLevel: undefined = load lazily; null skips only legacy releases.
 * deps.checkMigrationHistory: optional trusted unit adapter for shipped-history checks.
 */
function checkServerStart({ installRoot, worldPath = null, journalOnly = false, deps = {} } = {}) {
  try {
    const state = runState.readState(installRoot);
    if (state) {
      const what = state.unreadable ? "An LU restore or update" : `An LU ${state.op || "restore or update"}`;
      return {
        ok: false,
        reason: "run-unfinished",
        message: `${what} did not finish (started ${state.startedAt || "at an unknown time"}). ` +
          "The server will not start on half-swapped files or data (this start changed nothing). " +
          `${runState.recoverHint(installRoot, state)} to finish it, then start the server again.`,
        warnings: [],
        state,
      };
    }
  } catch (error) {
    return refuse("guard-unreadable", `The LU update state could not be checked: ${error.message}. Run 'node tools/lu-update.js status' and repair the state inspection before starting.`);
  }
  if (journalOnly) return { ok: true, reason: null, warnings: [] };

  try {
    const target = codeContract(installRoot);
    if (!worldPath) {
      if (target) return refuse("world-unreadable", "The saved-world path is unavailable; compatibility cannot be proved.");
    } else if (!existsFile(worldPath)) {
      if (target) return { ok: true, reason: null, fresh: true, message: "The missing world needs LU's fresh-world initialization before gameStore opens.", warnings: [] };
    } else if (target && isPristineStore(installRoot, worldPath)) {
      // Stock startup creates the empty typed store before this guard runs (server/index.js
      // prepareSharedStore, CreateDatabase), so a new world is an untouched file, not a missing one.
      return { ok: true, reason: null, fresh: true, message: "The untouched new world needs LU's fresh-world initialization before gameStore opens.", warnings: [] };
    } else {
      const check = deps.checkWorldLevel === undefined ? lazyCheckWorldLevel() : deps.checkWorldLevel;
      if (typeof check !== "function") {
        if (target) return refuse("world-unreadable", "The published world contract requires a working world-data level check. Restore the complete LU release.");
      } else {
        const level = check({ dbPath: worldPath });
        if (level?.reason === "world-newer" && (!Number.isSafeInteger(level.worldLevel) || level.worldLevel < 0 ||
            !Number.isSafeInteger(level.codeLevel) || level.codeLevel < 0)) {
          return refuse("world-unreadable", "The world-data level check returned malformed version numbers.", { level });
        }
        if (!level || level.ok !== true) return refuse(level?.reason === "world-newer" ? "world-newer" : "world-unreadable",
          level?.message || "The world-data level could not be read.", { level });
        const { DatabaseSync } = require("node:sqlite");
        const db = new DatabaseSync(worldPath, { readOnly: true });
        try {
          db.exec("BEGIN");
          validateLevel(db, level, Boolean(target));
          if (target) {
            const history = (deps.checkMigrationHistory || checkMigrationHistory)({ db, installRoot, codeLevel: level.codeLevel });
            if (history === false || history && history.ok === false) throw new Error(history.message || "Saved migration history could not be verified");
            const saved = require("./populationCompatibility").readPopulationSnapshot({ db });
            if (!saved || !saved.ok) return refuse("population-unreadable",
              `The saved NPC world cannot be loaded safely: ${saved?.reason || "unreadable population"}. Use LU's preserving migration/recovery path or a matching verified backup.`,
              { code: saved?.code || "LU_POPULATION_UNREADABLE" });
            if (saved.present && !saved.empty) {
              const contracts = require("./worldContract");
              if (!contracts.targetMatches(saved.contract, target, true)) return refuse("population-incompatible",
                `Saved NPC population ${saved.contract?.populationRevision}, territory ${saved.contract?.territoryVersion}, storage ${saved.contract?.storageSchemaVersion} cannot run under this release's population ${target.populationRevision}, territory ${target.territoryVersion}, storage ${target.storageSchemaVersion}. Run 'node tools/lu-update.js migrate' for a named preserving path, or restore a matching verified release and backup. The guard never resets a world.`,
                { code: "LU_POPULATION_INCOMPATIBLE", saved: saved.contract, required: target });
              if (!contracts.targetMatches(saved.contract, target) ||
                  target.rowSplitRevision !== undefined && saved.contract.rowSplitRevision !== target.rowSplitRevision) {
                return refuse("migration-required", "The existing saved world needs LU's preserving migration before this code may start. Run 'node tools/lu-update.js migrate', then start the server again.",
                  { code: "LU_WORLD_MIGRATION_REQUIRED", level, saved: saved.contract, required: target });
              }
            }
            if (level.worldLevel < level.codeLevel) return refuse("migration-required",
              "The existing saved world is behind this release's world-data level. Run 'node tools/lu-update.js migrate', then start the server again.",
              { code: "LU_WORLD_MIGRATION_REQUIRED", level });
          }
        } finally { db.close(); }
      }
    }
  } catch (error) {
    return refuse("world-unreadable",
      `The saved-world start check refused: ${error.message}. Run 'node tools/lu-update.js migrate' or repair/restore the verified source world before starting.`, { code: error.code });
  }
  return { ok: true, reason: null, message: "The LU update guard found nothing to stop the start.", warnings: [] };
}

module.exports = { checkServerStart };
