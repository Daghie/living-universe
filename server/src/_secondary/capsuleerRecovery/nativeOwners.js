"use strict";

// Scene projections carry their owning destruction port. Durable outcomes still
// use stable pilot/life keys; this small index only dispatches the live callback.
const owners = new Map();
const { covers } = require("./scope");
const kind = entity => entity.capsuleerOwnerKind || (entity.livingUniverseActorID ? "livingUniverse" : "");
function register(entity, owner) {
  if (!covers(kind(entity))) return false;
  owners.set(Number(entity.itemID), { owner, pilotID: entity.livingUniverseActorID,
    token: entity.capsuleerIssueToken || "", generation: Number(entity.capsuleerStockGeneration) || 0,
    projectionID: entity.capsuleerProjectionID || "" });
  return true;
}
function get(entity) {
  if (!covers(kind(entity))) return null;
  const row = owners.get(Number(entity.itemID));
  return row && row.pilotID === entity.livingUniverseActorID && row.token === (entity.capsuleerIssueToken || "") &&
    row.generation === (Number(entity.capsuleerStockGeneration) || 0) &&
    row.projectionID === (entity.capsuleerProjectionID || "") ? row.owner : null;
}
function forget(entityID) { owners.delete(Number(entityID)); }
function has(entityID) { return owners.has(Number(entityID)); }
function beforeRemove(entity, options = {}) {
  if (!entity?.livingUniverseActorID || options.capsuleerRemoval === "handoff") return { success: true };
  // A hull that names its owner kind outside the scope (a hired crew, an op
  // squad) has no capsuleer to return. Refusing it left the hull in space.
  if (!covers(kind(entity))) return { success: true };
  const owner = get(entity);
  if (options.capsuleerRemoval === "combat") {
    const outcome = owner?.lookup?.(entity) || owner?.resume?.(entity);
    return outcome && outcome.id === options.capsuleerOutcomeID &&
      Number(outcome.sourceEntityID) === Number(entity.itemID) && ["prepared", "confirmed", "complete"].includes(outcome.phase)
      ? { success: true } : { success: false, errorMsg: "CAPSULEER_COMBAT_OUTCOME_REQUIRED" };
  }
  return owner?.safeReturn?.(entity, options) || { success: false, errorMsg: "CAPSULEER_SAFE_RETURN_OWNER_REQUIRED" };
}
module.exports = { register, get, forget, has, beforeRemove };
