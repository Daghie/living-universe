"use strict";

// Geometry cannot establish earned activation, wave clears or turret survival.
const { isDeepStrictEqual } = require("node:util");
const fail = detail => Object.assign(new Error(`BOOSTER_SAVED_ENCOUNTER_REPAIR_REQUIRED: ${detail}`),
  { code: "BOOSTER_SAVED_ENCOUNTER_REPAIR_REQUIRED" });
const transientID = id => Number(id) >= 980050000000 && Number(id) < 980100000000;
function validateEncounter(instance, plan, state) {
  const frozen = instance?.spawnState?.populationHints?.encounters?.find(row => row.key === plan.key);
  const room = instance?.roomStatesByKey?.[plan.roomKey];
  if (!frozen || frozen.trigger !== plan.trigger || frozen.roomKey !== plan.roomKey ||
      !isDeepStrictEqual(frozen.spawnEntries, plan.spawnEntries) ||
      !isDeepStrictEqual(frozen.prerequisiteKeys || [], plan.prerequisiteKeys || []) ||
      (frozen.prerequisiteKey || null) !== (plan.prerequisiteKey || null) ||
      !["on_load", "on_room_active", "battleships_destroyed"].includes(plan.trigger) ||
      state.trigger !== plan.trigger || state.roomKey !== plan.roomKey || !(Number(state.spawnedAtMs) > 0) ||
      !room || room.state !== "active" || !(Number(room.activatedAtMs) > 0) || Number(room.completedAtMs) > 0)
    throw fail(`activation or frozen encounter is incomplete for ${plan.key}`);
  if (plan.trigger === "battleships_destroyed") {
    // These retained booster plans name their prerequisite explicitly. Never
    // synthesize a clear from absent actors in the receiving scene.
    const keys = plan.prerequisiteKeys?.length ? plan.prerequisiteKeys : [plan.prerequisiteKey];
    if (!keys.length || keys.some(key => !key || key === plan.key ||
        !instance.spawnState.populationHints.encounters.some(row => row.key === key)))
      throw fail(`frozen prerequisite is missing for ${plan.key}`);
    for (const key of keys) {
      const previous = instance.spawnState.encounterStatesByKey?.[key];
      if (!(Number(previous?.spawnedAtMs) > 0) || !(Number(previous.completedAtMs) > 0) ||
          !Array.isArray(previous.remainingEntityIDs) || previous.remainingEntityIDs.length)
        throw fail(`earned prerequisite clear is missing for ${plan.key}`);
    }
  }
}
function validateInstance(instance, plans) {
  const states = instance.spawnState?.encounterStatesByKey || {};
  const born = Object.entries(states).filter(([, state]) => Number(state?.spawnedAtMs) > 0);
  if (born.length && !Array.isArray(instance.spawnState?.populationHints?.encounters))
    throw fail("frozen booster authoring is missing");
  const known = new Set(plans.map(plan => plan.key));
  for (const [key] of born) if (!known.has(key)) throw fail(`saved encounter has no frozen plan: ${key}`);
  for (const plan of plans) {
    const state = states[plan.key], original = state?.legacyCombatRecovery?.originalState || state;
    if ((original?.nonBlockingEntityIDs || []).some(transientID))
      throw fail(`legacy nonblocking actor survival is unknown for ${plan.key}`);
    if (Number(state?.spawnedAtMs) > 0 && !(Number(state.completedAtMs) > 0))
      validateEncounter(instance, plan, original);
    if (plan.supported === true && instance.roomStatesByKey?.[plan.roomKey]?.state === "completed" &&
        (!(Number(state?.completedAtMs) > 0) || !Array.isArray(state.remainingEntityIDs) || state.remainingEntityIDs.length))
      throw fail(`completed room has no settled encounter evidence for ${plan.key}`);
  }
}

module.exports = { validateEncounter, validateInstance };
