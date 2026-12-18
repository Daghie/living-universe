"use strict";

const INTERDICTION_NULLIFIER_EFFECT_ID = 8117;
const liveCooldowns = new WeakMap();
const shipsByScene = new WeakMap();

function trackShip(scene, entity, moduleIDs) {
  let ships = shipsByScene.get(scene);
  if (!ships) {
    ships = new Set();
    shipsByScene.set(scene, ships);
  }
  ships.add(entity);
  const state = { scene, moduleIDs };
  liveCooldowns.set(entity, state);
  return state;
}

function untrackShip(scene, entity) {
  shipsByScene.get(scene)?.delete(entity);
  liveCooldowns.delete(entity);
}

function restoreNullifierCooldowns(scene, entity) {
  const saved = entity.storedNullifierCooldowns;
  if (!saved || liveCooldowns.has(entity)) return;

  const wallclockMs = scene.getCurrentWallclockMs();
  const simMs = scene.peekSimTimeForWallclock(wallclockMs);
  const elapsedSimMs = Math.max(0, wallclockMs - saved.savedAtWallclockMs) * saved.timeDilation;
  const moduleIDs = new Set();
  for (const [key, remainingMs] of Object.entries(saved.remainingByModuleID)) {
    if (remainingMs <= elapsedSimMs) continue;
    const moduleID = Number(key);
    entity.moduleReactivationLocks.set(moduleID, simMs + (remainingMs - elapsedSimMs));
    moduleIDs.add(moduleID);
  }
  entity.storedNullifierCooldowns = null;
  if (moduleIDs.size > 0) trackShip(scene, entity, moduleIDs);
}

function rememberNullifierCooldown(scene, entity, effectState) {
  if (effectState.effectID !== INTERDICTION_NULLIFIER_EFFECT_ID ||
      effectState.reactivationDelayMs <= 0 || entity.persistSpaceState !== true) return;

  let state = liveCooldowns.get(entity);
  if (!state) state = trackShip(scene, entity, new Set());
  state.moduleIDs.add(effectState.moduleID);
  // Record the lock when it starts, even if the ship hasn't moved since the last save.
  require("./entitySpacePersistence").persistShipEntity(entity);
}

function markNullifierCooldownsDetached(entity) {
  const state = liveCooldowns.get(entity);
  if (!state) return;
  entity.storedNullifierCooldowns = snapshotNullifierCooldowns(entity, { detached: true });
  for (const moduleID of state.moduleIDs) entity.moduleReactivationLocks.delete(moduleID);
  untrackShip(state.scene, entity);
}

function snapshotNullifierCooldowns(entity, { detached = false } = {}) {
  if (!entity) return undefined;
  const state = liveCooldowns.get(entity);
  if (!state) return entity.storedNullifierCooldowns || null;

  const { scene, moduleIDs } = state;
  const savedAtWallclockMs = scene.getCurrentWallclockMs();
  const simMs = scene.peekSimTimeForWallclock(savedAtWallclockMs);
  const remainingByModuleID = {};
  for (const moduleID of moduleIDs) {
    const remainingMs = entity.moduleReactivationLocks.get(moduleID) - simMs;
    if (remainingMs > 0) remainingByModuleID[moduleID] = remainingMs;
    else moduleIDs.delete(moduleID);
  }
  if (moduleIDs.size === 0) {
    untrackShip(scene, entity);
    return null;
  }
  return {
    savedAtWallclockMs,
    // Movement through a scene uses its sim rate. Without a scene, the
    // remaining interval progresses at normal speed until the next attach.
    timeDilation: detached ? 1 : scene.getTimeDilation(),
    remainingByModuleID,
  };
}

function checkpointNullifierCooldownsForScene(scene) {
  const ships = shipsByScene.get(scene);
  if (!ships || ships.size === 0) return;
  const { persistShipEntity } = require("./entitySpacePersistence");
  for (const ship of ships) persistShipEntity(ship);
}

module.exports = {
  checkpointNullifierCooldownsForScene,
  markNullifierCooldownsDetached,
  rememberNullifierCooldown,
  restoreNullifierCooldowns,
  snapshotNullifierCooldowns,
};
