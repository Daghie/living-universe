"use strict";

// A deterministic NPC decision fixture, not a second dogma or damage engine.
//
// This fakes a *scene*, never the port. Production builds its own adapter over
// whatever it is handed, so every case here drives the real createNpcScenePort
// -- session translation included -- rather than a hand-written stand-in that
// could drift from it. Commands therefore arrive session-first, exactly as the
// runtime's do, and are resolved back to the hull through `_space.shipID`.
const path = require("path");
const { getNpcCombatPort } = require(path.join(__dirname, "../../src/space/npc/npcScenePort"));

function createNpcGrid({ entities = [], now = 10_000, lockDelayMs = 2_000, systemID = 30_000_001,
  activate = null, onCommand = () => {} } = {}) {
  const dynamicEntities = new Map(entities.map(entity => [entity.itemID, entity]));
  const states = new Map();
  const commands = [];
  // The real port reads effects straight off the hull and treats anything but a
  // Map as "no modules running". A fixture hull without one is silently inert,
  // which reads as a lane bug rather than a missing field. Cases add hulls to
  // `dynamicEntities` after construction, so this runs on the command path too.
  function normalize(entity) {
    if (entity && !(entity.activeModuleEffects instanceof Map)) entity.activeModuleEffects = new Map();
    // "" is what the real port returns for an unset mode; dormancy asks for
    // "STOP". A hull the fixture never moved is stopped.
    if (entity && entity.mode === undefined) entity.mode = "STOP";
    return entity;
  }
  for (const entity of dynamicEntities.values()) normalize(entity);
  function state(entity) {
    if (!states.has(entity.itemID)) states.set(entity.itemID, { targets: [], pending: [] });
    return states.get(entity.itemID);
  }
  function hullOf(session) {
    return normalize(dynamicEntities.get(session && session._space && session._space.shipID) || null);
  }
  function record(command, entity, ...args) {
    const entry = { command, entityID: entity.itemID, args };
    commands.push(entry);
    onCommand(entry);
  }
  function validateEntityTargetLocks(entity, time) {
    record("validate", entity, time);
    const current = state(entity);
    for (const pending of current.pending) {
      if (pending.completeAtMs <= time && dynamicEntities.has(pending.targetID) &&
          !current.targets.includes(pending.targetID)) current.targets.push(pending.targetID);
    }
    current.pending.splice(0, current.pending.length,
      ...current.pending.filter(lock => lock.completeAtMs > time && dynamicEntities.has(lock.targetID)));
    current.targets.splice(0, current.targets.length,
      ...current.targets.filter(id => dynamicEntities.has(id)));
  }
  const scene = {
    dynamicEntities, commands, systemID, sessions: new Map(), sceneKey: "",
    getEntityByID: id => dynamicEntities.get(id),
    getCurrentSimTimeMs: () => now,
    getTargetsForEntity: entity => state(entity).targets,
    getSortedPendingTargetLocks: entity => state(entity).pending,
    validateEntityTargetLocks,
    finalizeTargetLock(entity, target) {
      if (!state(entity).targets.includes(target.itemID)) state(entity).targets.push(target.itemID);
      return { success: true };
    },
    addTarget(session, targetID) {
      const entity = hullOf(session);
      record("lock", entity, targetID);
      if (!dynamicEntities.has(targetID)) return { success: false, errorMsg: "TARGET_NOT_FOUND" };
      const current = state(entity);
      if (!current.targets.includes(targetID) && !current.pending.some(lock => lock.targetID === targetID)) {
        current.pending.push({ targetID, completeAtMs: now + lockDelayMs });
      }
      return { success: true };
    },
    clearTargets(session, options) {
      const entity = hullOf(session);
      record("clearLocks", entity, options);
      state(entity).targets.length = 0;
      state(entity).pending.length = 0;
    },
    activateGenericModule(session, moduleItem, effectName, options = {}) {
      const entity = hullOf(session);
      record("activate", entity, moduleItem, effectName, options);
      const result = activate ? activate(entity, moduleItem, effectName, options) : { success: true };
      if (result && result.success) entity.activeModuleEffects.set(moduleItem.itemID, {
        moduleID: moduleItem.itemID, effectName, targetID: options.targetID,
        bankModuleIDs: options.bankModuleIDs,
      });
      return result;
    },
    deactivateGenericModule(session, moduleID, options) {
      const entity = hullOf(session);
      record("deactivate", entity, moduleID, options);
      entity.activeModuleEffects.delete(moduleID);
      return { success: true };
    },
    advance(ms) {
      now += ms;
      for (const entity of dynamicEntities.values()) validateEntityTargetLocks(entity, now);
    },
  };
  scene.activatePropulsionModule = scene.activateGenericModule;
  scene.deactivatePropulsionModule = scene.deactivateGenericModule;
  for (const command of ["stop", "gotoPoint", "gotoDirection", "followBall", "orbit"]) {
    scene[command] = (session, ...args) => { record(command, hullOf(session), ...args); return { success: true }; };
  }
  // The adapter the production callers will resolve for this scene, so a case
  // can assert against the same object rather than reaching around it.
  Object.defineProperty(scene, "port", { get: () => getNpcCombatPort(scene) });
  return scene;
}

module.exports = { createNpcGrid };
