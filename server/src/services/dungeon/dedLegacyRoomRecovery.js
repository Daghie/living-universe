"use strict";

// A DED room's earned activation/completion and frozen plan are evidence.
// Native geometry cannot supply missing room progress or turret deaths.
const { isDeepStrictEqual } = require("node:util");
const fail = detail => Object.assign(new Error(`DED_SAVED_ROOM_REPAIR_REQUIRED: ${detail}`), { code: "DED_SAVED_ROOM_REPAIR_REQUIRED" });
const transientID = id => Number(id) >= 980050000000 && Number(id) < 980100000000;
function validateRoom(instance, plan, state) {
  const room = instance?.roomStatesByKey?.[plan.roomKey];
  const frozen = instance?.spawnState?.populationHints?.encounters?.find(row => row.key === plan.key);
  if (!room || room.state !== "active" || !(Number(room.activatedAtMs) > 0) || Number(room.completedAtMs) > 0 ||
      state.roomKey !== plan.roomKey || state.trigger !== "on_room_active" ||
      !(Number(state.spawnedAtMs) > 0) ||
      !frozen || frozen.trigger !== "on_room_active" || frozen.roomKey !== plan.roomKey ||
      !isDeepStrictEqual(frozen.spawnEntries, plan.spawnEntries))
    throw fail(`room activation or frozen plan is incomplete for ${plan.key}`);
}

function validateInstance(instance, plans) {
  const states = instance.spawnState?.encounterStatesByKey || {};
  const born = Object.entries(states).filter(([, state]) => Number(state?.spawnedAtMs) > 0);
  if (born.length && !Array.isArray(instance.spawnState?.populationHints?.encounters))
    throw fail("frozen DED authoring is missing");
  const known = new Set(plans.map(plan => plan.key));
  for (const [key] of born) if (!known.has(key)) throw fail(`saved encounter has no frozen plan: ${key}`);
  for (const plan of plans) {
    const state = instance.spawnState?.encounterStatesByKey?.[plan.key];
    const original = state?.legacyCombatRecovery?.originalState || state;
    if ((original?.nonBlockingEntityIDs || []).some(transientID))
      throw fail(`legacy nonblocking actor survival is unknown for ${plan.key}`);
    const room = instance.roomStatesByKey?.[plan.roomKey];
    if (Number(state?.spawnedAtMs) > 0) {
      if (!room) throw fail(`saved room activation is missing for ${plan.key}`);
      if (!(Number(state.completedAtMs) > 0)) validateRoom(instance, plan, original);
    }
    if (plan.supported === true && room?.state === "completed" &&
        (!(Number(state?.completedAtMs) > 0) || !Array.isArray(state.remainingEntityIDs) || state.remainingEntityIDs.length))
      throw fail(`completed room has no settled encounter evidence for ${plan.key}`);
  }
}

module.exports = { validateRoom, validateInstance };
