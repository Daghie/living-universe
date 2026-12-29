"use strict";

// Old combat, drone, DED, ghost and booster actors were transient; only membership and spawn identities were
// saved. Recover that evidence, never a fresh copy of the whole encounter.
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { hasPatrols } = require("./mercenaryOperationEncounters");
const fail = detail => Object.assign(new Error(`COMBAT_SAVED_WAVE_REPAIR_REQUIRED: ${detail}`),
  { code: "COMBAT_SAVED_WAVE_REPAIR_REQUIRED" });
const digest = plan => crypto.createHash("sha256").update(JSON.stringify(plan)).digest("hex");
const transientID = id => Number.isSafeInteger(id) && id >= 980050000000 && id < 980100000000;
const isDed = template => template?.spawnFamilyKey === "ded_rated" && template?._contentPack?.id === "evejs.ded-rated-sites";
const isGhost = template => template?.spawnFamilyKey === "ghost" && template?._contentPack?.id === "evejs.ghost-sites";
const isBooster = template => ["booster_facility", "booster_lab"].includes(template?.spawnFamilyKey) && template?._contentPack?.id === "evejs.booster-production";
const supportsDurableActors = template => ["combat_anomaly", "drone_anomaly"].includes(template?.spawnFamilyKey) ||
  isDed(template) || isGhost(template) || isBooster(template) || hasPatrols(template);
function ids(value, label) {
  if (!Array.isArray(value) || value.some(id => !Number.isSafeInteger(id) || id <= 0) || new Set(value).size !== value.length)
    throw fail(`invalid ${label}`);
  return [...value].sort((a, b) => a - b);
}

function project(plan, state, resolveTypeProfile, context = {}) {
  const pending = state.legacyCombatRecovery;
  if (pending && (pending.version !== 1 || pending.status !== "pending" || pending.planSha256 !== digest(plan)))
    throw fail("saved recovery journal conflicts with the frozen encounter");
  const original = pending?.originalState || state;
  const roomActive = isDed(context.template) && plan.trigger === "on_room_active";
  if (isDed(context.template)) require("./dedLegacyRoomRecovery").validateRoom(context.instance, plan, original);
  const ghostResponse = isGhost(context.template);
  if (ghostResponse) require("./ghostLegacyResponseRecovery").validateResponse(context.instance, plan, original);
  const boosterEncounter = isBooster(context.template);
  if (boosterEncounter) require("./boosterLegacyEncounterRecovery").validateEncounter(context.instance, plan, original);
  const spawned = ids(original.spawnedEntityIDs, "spawn membership");
  const remaining = ids(original.remainingEntityIDs, "remaining membership");
  const entries = plan.spawnEntries;
  if (plan.supported !== true || (!roomActive && !ghostResponse && !boosterEncounter && !["on_load", "wave_cleared"].includes(plan.trigger)) ||
      !Array.isArray(entries) || !entries.length || entries.some(entry => entry.entityKind !== "npc" || !entry.key) ||
      new Set(entries.map(entry => entry.key)).size !== entries.length ||
      original.spawnCount !== entries.length || spawned.length !== entries.length || !spawned.every(transientID) ||
      !remaining.every(id => spawned.includes(id)) || !Array.isArray(original.nonBlockingEntityIDs) ||
      original.nonBlockingEntityIDs.length || Number(original.completedAtMs) > 0)
    throw fail("the old transient wave cannot be reconciled completely");
  const identities = original.spawnedIdentitiesByEntityID;
  if (!identities || !isDeepStrictEqual(Object.keys(identities).sort(), spawned.map(String).sort()))
    throw fail("saved spawn identities are incomplete");
  const survivors = [];
  // The former spawn loop made one actor per entry, synchronously, allocating
  // monotonically increasing transient IDs. Counts and known identities must
  // agree before using this qualified birth order to recover native positions.
  for (const [index, id] of spawned.entries()) {
    const entry = entries[index], identity = identities[id];
    if (!Number.isSafeInteger(identity?.typeID) || identity.typeID <= 0 ||
        Number(entry.typeID) > 0 && entry.typeID !== identity.typeID ||
        identity.contentKey && identity.contentKey !== entry.key)
      throw fail(`saved identity ${id} conflicts with its frozen spawn entry`);
    if (!remaining.includes(id)) continue;
    const profile = resolveTypeProfile(identity.typeID, entry);
    if (!profile) throw fail(`saved ship type ${identity.typeID} has no native profile`);
    survivors.push({ originalEntityID: id, identity: structuredClone(identity),
      entry: { ...structuredClone(entry), typeID: identity.typeID, spawnQuery: profile } });
  }
  return { version: 1, status: "pending", planSha256: digest(plan),
    originalState: structuredClone(original), survivors };
}

function ownsLiveActor(instance, plan, state, actor, plans) {
  const actorID = Number(actor?.itemID || actor?.entityID);
  if (Number(actor?.dungeonSiteInstanceID) !== Number(instance.instanceID) ||
      !(state.remainingEntityIDs || state.spawnedEntityIDs || []).includes(actorID)) return false;
  const identity = state.spawnedIdentitiesByEntityID?.[actorID];
  if (identity?.typeID && Number(identity.typeID) !== Number(actor.typeID)) return false;
  const prefix = `instance:${instance.instanceID}:`;
  if (actor.dungeonEncounterKey === prefix + plan.key) return true;
  // The older commander-chain repair deliberately retained native scope and
  // copied uniquely identifiable births to new chance-wave keys. Its orphan
  // state row remains the evidence of that association, even in saves repaired
  // before this reader existed. Never borrow an actor from another live plan.
  if (plan.chanceGroup !== true || plan.wavePosition !== "chance" || !/^chance_wave_/.test(plan.key) ||
      plan.provenance?.order !== "reconstructed_wave_order" ||
      plan.provenance?.trigger !== "reconstructed_previous_wave_cleared") return false;
  const selected = new Set(plans.map(row => row.key));
  return Object.entries(instance.spawnState?.encounterStatesByKey || {}).some(([key, old]) =>
    !selected.has(key) && actor.dungeonEncounterKey === prefix + key && old && Number(state.spawnedAtMs) > 0 &&
    old.spawnedAtMs === state.spawnedAtMs && isDeepStrictEqual(old.spawnedEntityIDs, state.spawnedEntityIDs) &&
    isDeepStrictEqual(old.spawnedIdentitiesByEntityID, state.spawnedIdentitiesByEntityID));
}

function hasAllLiveActors(state, alive) {
  const complete = Array.isArray(state.remainingEntityIDs) && alive.length > 0 &&
    isDeepStrictEqual([...state.remainingEntityIDs].sort((a, b) => a - b), [...alive].sort((a, b) => a - b));
  if (alive.length > 0 && !complete) throw fail("saved survivors are only partially materialized");
  return complete;
}

module.exports = { project, fail, digest, ownsLiveActor, supportsDurableActors, isDed, isGhost, isBooster, hasAllLiveActors };
