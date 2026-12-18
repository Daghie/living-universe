"use strict";

const deadlineFields = [
  ["nextCombatCycleAtMs", "droneNextCombatCycleAtMs"],
  ["nextJammerCycleAtMs", "droneNextJammerCycleAtMs"],
  ["nextNeutralizerCycleAtMs", "droneNextNeutralizerCycleAtMs"],
  ["nextRepairCycleAtMs", "droneNextRepairCycleAtMs"],
];
const sceneClockIDs = new WeakMap();
const entityScenes = new WeakMap();
const clockEpoch = `${process.pid}:${Date.now()}`;
let nextClockID = 0;

function nonNegativeNumber(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : 0;
}

function normalizeDroneCycleState(rawValue) {
  if (!rawValue || typeof rawValue !== "object" || Array.isArray(rawValue)) {
    return null;
  }
  const state = {
    clockID: typeof rawValue.clockID === "string" ? rawValue.clockID : "",
    savedAtSimMs: nonNegativeNumber(rawValue.savedAtSimMs),
    savedAtWallclockMs: nonNegativeNumber(rawValue.savedAtWallclockMs),
  };
  if (!state.clockID || state.clockID.length > 128 ||
      !Number.isFinite(rawValue.savedAtSimMs) || rawValue.savedAtSimMs < 0 ||
      !Number.isFinite(rawValue.savedAtWallclockMs) || rawValue.savedAtWallclockMs < 0) {
    return null;
  }
  for (const [storedField] of deadlineFields) {
    state[storedField] = nonNegativeNumber(rawValue[storedField]);
  }
  return deadlineFields.some(([field]) => state[field] > state.savedAtSimMs)
    ? state
    : null;
}

function clockIDForScene(scene) {
  if (!sceneClockIDs.has(scene)) {
    sceneClockIDs.set(scene, `${clockEpoch}:${++nextClockID}`);
  }
  return sceneClockIDs.get(scene);
}

function simulationNow(scene) {
  return nonNegativeNumber(typeof scene.getCurrentSimTimeMs === "function"
    ? scene.getCurrentSimTimeMs()
    : scene.simTimeMs ?? Date.now());
}

function wallclockNow(scene) {
  return nonNegativeNumber(typeof scene.getCurrentWallclockMs === "function"
    ? scene.getCurrentWallclockMs()
    : Date.now());
}

function snapshotDeadlines(entity, scene, nowMs) {
  const state = {
    clockID: clockIDForScene(scene),
    savedAtSimMs: nowMs,
    savedAtWallclockMs: wallclockNow(scene),
  };
  for (const [storedField, entityField] of deadlineFields) {
    state[storedField] = nonNegativeNumber(entity[entityField]);
  }
  return normalizeDroneCycleState(state);
}

function hydrateDroneCycleState(entity, storedState) {
  // Item refreshes also hydrate live entities. Only a fresh entity needs its
  // persisted state; rereading an older row must not shorten an active cycle.
  if (!entityScenes.has(entity)) {
    entity.droneState = normalizeDroneCycleState(storedState);
  }
}

function restoreDroneCycleState(entity, scene, nowMs = simulationNow(scene)) {
  const previousScene = entityScenes.get(entity);
  if (previousScene === scene) {
    return;
  }
  if (previousScene) {
    entity.droneState = snapshotDeadlines(entity, previousScene, simulationNow(previousScene));
  }
  const state = normalizeDroneCycleState(entity.droneState);
  const sameClock = state && state.clockID === clockIDForScene(scene);
  const elapsedWallclockMs = state
    ? Math.max(0, wallclockNow(scene) - state.savedAtWallclockMs)
    : 0;
  for (const [storedField, entityField] of deadlineFields) {
    const previousDeadline = previousScene ? 0 : nonNegativeNumber(entity[entityField]);
    // Within a live scene use its original simulation deadline, including
    // TiDi. A different scene or restarted server has a different clock:
    // carry only the remaining delay, with time spent stowed/offline elapsed.
    const restoredDeadline = !state ? 0 : sameClock
      ? state[storedField]
      : nowMs + Math.max(0,
        state[storedField] - state.savedAtSimMs - elapsedWallclockMs);
    entity[entityField] = Math.max(previousDeadline, restoredDeadline);
  }
  entityScenes.set(entity, scene);
}

function captureDroneCycleState(entity, scene = entityScenes.get(entity), nowMs) {
  if (!scene) {
    return normalizeDroneCycleState(entity.droneState);
  }
  const now = nowMs === undefined ? simulationNow(scene) : nonNegativeNumber(nowMs);
  restoreDroneCycleState(entity, scene, now);
  entity.droneState = snapshotDeadlines(entity, scene, now);
  return entity.droneState;
}

module.exports = {
  normalizeDroneCycleState,
  hydrateDroneCycleState,
  restoreDroneCycleState,
  captureDroneCycleState,
};
