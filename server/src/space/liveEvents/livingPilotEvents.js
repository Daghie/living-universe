"use strict";

// A tiny listener registry for engine moments the Living Universe pilots react to.
// Stock code emits; LU code subscribes through modApi.livingPilotEvents.on().
//
//   npcTargeted      (targetEntity, sourceEntity, nowMs)  a player's lock COMPLETED on an NPC
//   npcUntargeted    (targetEntity, sourceEntity, nowMs)  that lock was released or broken
//   playerLandedOnGrid (shipEntity, systemID, nowMs)      a player's warp ended, or a jump cloak ended
//   playerLeftSystem (shipEntity, systemID, nowMs)        a player's ship left the system's scene
//   playerEnteredSystem (shipEntity, systemID, fromGateID|null, nowMs)  attached to the scene; fromGateID is the
//                                                          destination-side gate of a stargate jump, null for undock/login
//   playerDocked     (shipEntity, stationID, systemID, nowMs)
//   playerUndocked   (shipEntity, stationID, systemID, nowMs)
//
// Cost rules (docs/MOD-API.md): listeners are memory-only; an emit with no listener is one Map
// lookup; an emit is O(listeners) and never polls; a throwing listener is logged and skipped, so a
// listener can never break the engine call that emitted. Listeners must stay O(1) per event
// (queue work for the flight's own deadline rather than scanning flights).

const EVENTS = Object.freeze([
  "npcTargeted",
  "npcUntargeted",
  "playerLandedOnGrid",
  "playerLeftSystem",
  "playerEnteredSystem",
  "playerDocked",
  "playerUndocked",
]);

const listeners = new Map();

function on(eventName, listener) {
  if (!EVENTS.includes(eventName)) {
    throw new Error(`Unknown living pilot event: ${eventName}`);
  }
  if (typeof listener !== "function") {
    throw new Error("A living pilot event listener must be a function");
  }
  let set = listeners.get(eventName);
  if (!set) {
    set = new Set();
    listeners.set(eventName, set);
  }
  set.add(listener);
  return () => {
    set.delete(listener);
  };
}

function hasListeners(eventName) {
  const set = listeners.get(eventName);
  return Boolean(set && set.size > 0);
}

function emit(eventName, ...args) {
  const set = listeners.get(eventName);
  if (!set || set.size === 0) {
    return 0;
  }
  let called = 0;
  for (const listener of [...set]) {
    try {
      listener(...args);
      called += 1;
    } catch (error) {
      try {
        require("../../utils/logger").warn(
          `[LivingPilotEvents] ${eventName} listener failed: ${error && error.message}`,
        );
      } catch (_) { /* logging must not turn into a second failure */ }
    }
  }
  return called;
}

// A player's lock on an NPC: the only combination the lock events report.
function isPlayerLockOnNpc(targetEntity, sourceEntity) {
  return Boolean(
    sourceEntity && sourceEntity.session &&
    targetEntity && !targetEntity.session &&
    require("../entityConstants").resolveNpcActorKind(targetEntity),
  );
}

function emitNpcLock(eventName, targetEntity, sourceEntity, nowMs) {
  if (!hasListeners(eventName) || !isPlayerLockOnNpc(targetEntity, sourceEntity)) {
    return 0;
  }
  return emit(eventName, targetEntity, sourceEntity, nowMs);
}

// Only a player's own ship (it has a session) counts for the player events.
function emitPlayerEvent(eventName, shipEntity, ...rest) {
  if (!hasListeners(eventName) || !shipEntity || !shipEntity.session) {
    return 0;
  }
  return emit(eventName, shipEntity, ...rest);
}

function resetForTests() {
  listeners.clear();
}

module.exports = {
  EVENTS,
  emit,
  emitNpcLock,
  emitPlayerEvent,
  hasListeners,
  on,
  resetForTests,
};
