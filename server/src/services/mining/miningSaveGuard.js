"use strict";

// Hotfix 261205.3 (6 Dec 2026): the typed miningRuntimeState schema refuses a WHOLE system row when one rock member
// carries a value of the wrong JSON type ("Invalid mining_resources field or shape"), and a row refused in the direct
// save lane holds every later save of every table behind it (the owner world stopped saving for that). Every write the
// mining module makes to the table passes here first: each typed rock field (resourceFields in
// gameStore/shared-schema/miningSchemas.js; the census row in tests/miningSaveGuard.test.js pins the copy below) is
// coerced to its column type, a rock member that is not an object is dropped, and each repair is named in ONE warning
// per system/entity/field. A repair means the writer that produced the value has a bug: the warning names the row.

const RESOURCE_FIELD_KINDS = Object.freeze({
  version: "int", entityID: "int", visualTypeID: "int", beltID: "int", fieldStyleID: "text", yieldTypeID: "int",
  yieldKind: "text", unitVolume: "real", originalQuantity: "int", remainingQuantity: "int", originalRadius: "real",
  updatedAtMs: "real", lastCargoCommit: "text",
});
const DROP = Symbol("drop");
const WARNED_CAP = 1024;

// The value the column accepts, the same value when it already fits, or DROP when nothing sensible fits.
// null passes the schema as it is; undefined is not saved at all.
function coerceField(kind, value) {
  if (value === null || value === undefined) return value;
  if (kind === "text") {
    if (typeof value === "string") return value;
    return (typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean" ? String(value) : DROP;
  }
  let numeric = NaN;
  if (typeof value === "number") numeric = value;
  else if (typeof value === "string" && value.trim() !== "") numeric = Number(value);
  else if (typeof value === "boolean") numeric = Number(value);
  if (!Number.isFinite(numeric)) return DROP;
  if (kind === "int") {
    const whole = Math.trunc(numeric);
    return Number.isSafeInteger(whole) ? whole : DROP;
  }
  return numeric;
}

// One rock member -> the member to save (the same object when nothing needed a repair) or DROP.
function sanitizeRock(rock, systemKey, entityKey, report) {
  if (!rock || typeof rock !== "object" || Array.isArray(rock)) {
    report(systemKey, entityKey, "(member)", rock, "dropped");
    return DROP;
  }
  let out = null;
  for (const [field, kind] of Object.entries(RESOURCE_FIELD_KINDS)) {
    if (!Object.prototype.hasOwnProperty.call(rock, field)) continue;
    const before = rock[field];
    const after = coerceField(kind, before);
    if (after === before) continue;
    out ||= { ...rock };
    if (after === DROP) delete out[field];
    else out[field] = after;
    report(systemKey, entityKey, field, before, after === DROP ? "dropped" : after);
  }
  // The schema also ties a member to its key (CHECK member_key = entity_id): a mismatch refuses the row the same way.
  const keyID = Number(entityKey);
  const current = out ? out.entityID : rock.entityID;
  if (Number.isSafeInteger(keyID) && keyID > 0 && current !== undefined && current !== null && current !== keyID) {
    out ||= { ...rock };
    out.entityID = keyID;
    report(systemKey, entityKey, "entityID", current, keyID);
  }
  return out || rock;
}

// An entities map -> the map to save (the same object when every member already fits).
function sanitizeEntities(entities, systemKey, report) {
  if (!entities || typeof entities !== "object" || Array.isArray(entities)) return entities;
  let out = null;
  for (const [entityKey, rock] of Object.entries(entities)) {
    const safe = sanitizeRock(rock, systemKey, entityKey, report);
    if (safe === rock) continue;
    out ||= { ...entities };
    if (safe === DROP) delete out[entityKey];
    else out[entityKey] = safe;
  }
  return out || entities;
}

// The value one write at `pathArg` carries -> the value to write, or DROP for a lone rock that is not an object.
// Paths the mining module writes: /systems/<id> (virtual transactions), /systems/<id>/entities and
// /systems/<id>/entities/<entityID>. Other paths (belt generations) are passed through unchanged.
function sanitizeMiningRuntimeWrite(pathArg, value, report) {
  const segments = String(pathArg || "").split("/").filter(Boolean);
  if (segments[0] !== "systems" || segments.length < 2) return value;
  const systemKey = segments[1];
  if (segments.length === 2) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const entities = sanitizeEntities(value.entities, systemKey, report);
    return entities === value.entities ? value : { ...value, entities };
  }
  if (segments[2] !== "entities") return value;
  if (segments.length === 3) return sanitizeEntities(value, systemKey, report);
  if (segments.length === 4) return sanitizeRock(value, systemKey, segments[3], report);
  return value;
}

function createRepairReporter(logger) {
  const warned = new Set();
  let unnamed = 0;
  return function report(systemKey, entityKey, field, before, after) {
    const key = `${systemKey}/${entityKey}/${field}`;
    if (warned.has(key)) return;
    if (warned.size >= WARNED_CAP) {
      unnamed += 1;
      if (unnamed === 1 && logger) logger.warn(`[MiningSaveGuard] more than ${WARNED_CAP} rock fields repaired; further repairs are not named`);
      return;
    }
    warned.add(key);
    let shown;
    try { shown = JSON.stringify(before); } catch (_error) { shown = String(before); }
    if (logger) {
      logger.warn(`[MiningSaveGuard] miningRuntimeState system=${systemKey} entity=${entityKey} field=${field}: ` +
        `${shown === undefined ? String(before) : shown} -> ${after === "dropped" ? "dropped" : JSON.stringify(after)} ` +
        "(a writer produced a value the typed save refuses; repaired before the save so the table keeps saving)");
    }
  };
}

// Wrap a table repository's write so every write to `table` is sanitized first. Returns the same repository.
function guardRepositoryWrites(repo, table, logger) {
  const write = repo.write;
  const report = createRepairReporter(logger);
  repo.write = (writeTable, pathArg, value, options) => {
    if (writeTable !== table) return write(writeTable, pathArg, value, options);
    const safe = sanitizeMiningRuntimeWrite(pathArg, value, report);
    if (safe === DROP) return { success: false, errorMsg: "MINING_STATE_SHAPE_REFUSED" };
    return write(writeTable, pathArg, safe, options);
  };
  return repo;
}

module.exports = {
  RESOURCE_FIELD_KINDS,
  DROP,
  coerceField,
  sanitizeMiningRuntimeWrite,
  createRepairReporter,
  guardRepositoryWrites,
};
