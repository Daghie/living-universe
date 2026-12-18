"use strict";

// Port 261126.2 piece P2b: three stock changes that landed in LU's re-homed copies of the code
// (npcCombatTargetAdmission, npcModuleLanes, sceneRegistry). Each row fails if its line is reverted.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCombatTargetAdmission } = require("../src/space/npc/npcCombatTargetAdmission");
const lanes = require("../src/space/npc/npcModuleLanes");
const crimewatchState = require("../src/services/security/crimewatchState");
const droneRuntime = require("../src/services/drone/droneRuntime");
const sceneRegistry = require("../src/space/runtime/spaceRuntime/sceneRegistry");

function admission() {
  return createCombatTargetAdmission({
    config: {}, relations: { get: () => null, set() {}, between: () => null }, factionHostilityRuntime: {},
    getControllerByEntityID: () => null, pirateHuntOrders: { get: () => null },
    resolveCombatActorClass: (entity) => entity?.actorClass,
    getEntityCharacterID: () => 0, isCapsuleEntity: () => false,
    isTargetWithinEntityVisibilityScope: () => true, isEntityInActiveWarp: () => false,
    isEntityCloakedForCombatTargeting: () => false, isIgnoredInvulnerablePlayer: () => false,
    canSee: () => true, getSimTimeMs: () => 1, wallClock: () => 1,
  });
}

test("stock 261126.2: an fw-open NPC with no faction is not friendly to a player (falls through to the actor-class rule)", () => {
  const { isFriendlyCombatTarget } = admission();
  const npc = { itemID: 1, actorClass: "npc", dungeonEncounterKey: "fw-open:test" };
  const player = { itemID: 2, actorClass: "player" };
  assert.equal(isFriendlyCombatTarget(npc, player), false);
  assert.equal(isFriendlyCombatTarget(npc, { itemID: 3, actorClass: "npc" }), true, "same class stays friendly");
});

test("stock 261126.2: dropping an NPC entity-missile effect ends its crimewatch module activity", () => {
  const entity = { itemID: 77, typeID: 1, activeModuleEffects: new Map() };
  const effectState = { npcEntityMissileWeapon: true, guid: "" };
  entity.activeModuleEffects.set(lanes.getNpcEntityMissileWeaponEffectKey(entity), effectState);
  const seen = [];
  const original = crimewatchState.endModuleCombatActivity;
  crimewatchState.endModuleCombatActivity = (state) => { seen.push(state); };
  try {
    lanes.clearNpcEntityMissileOffensiveEffect({ broadcastSpecialFx() {} }, entity);
  } finally {
    crimewatchState.endModuleCombatActivity = original;
  }
  assert.deepEqual(seen, [effectState]);
  assert.equal(entity.activeModuleEffects.size, 0);
});

test("stock 261126.2: stopping the world tick flushes drone motion once (LU's stopTicking lives in sceneRegistry)", () => {
  const scenes = new Map([[1, { id: "scene" }]]);
  const self = { _tickHandle: setInterval(() => {}, 100000), scenes };
  const flushed = [];
  const original = droneRuntime.flushSceneDroneMotion;
  droneRuntime.flushSceneDroneMotion = (list) => { flushed.push([...list]); };
  try {
    assert.equal(sceneRegistry.stopTicking.call(self), true);
  } finally {
    droneRuntime.flushSceneDroneMotion = original;
    clearInterval(self._tickHandle);
  }
  assert.deepEqual(flushed, [[{ id: "scene" }]]);
  assert.equal(self._tickHandle, null);
  assert.equal(sceneRegistry.stopTicking.call({ _tickHandle: null, scenes }), false);
});

// ---- rows for the LU decisions kept in P2b (each must fail when its line is reverted) ----
const sessionsModule = require("../src/space/runtime/scene/sessions");
const livingPilotEvents = require("../src/space/liveEvents/livingPilotEvents");

function detachFixture(entitySession) {
  const session = { clientID: 7, characterID: 1, _space: { systemID: 30000142, shipID: 555 } };
  const entity = { itemID: 555, session: entitySession === "other" ? { clientID: 99 } : entitySession === "same" ? session : undefined };
  const self = {
    sessions: new Map([[7, session]]), staticEntitiesByID: new Map(),
    dynamicEntities: new Map([[555, entity]]), systemID: 30000142,
    getCurrentSimTimeMs: () => 424242,
  };
  return { session, entity, self };
}

function detachWithSpy(f) {
  const emitted = [];
  const original = livingPilotEvents.emitPlayerEvent;
  livingPilotEvents.emitPlayerEvent = (...args) => { emitted.push(args); throw new Error("STOP_AFTER_EMIT"); };
  let thrown = null;
  let result;
  try {
    result = sessionsModule.detachSession.call(f.self, f.session, {});
  } catch (error) {
    thrown = error;
  } finally {
    livingPilotEvents.emitPlayerEvent = original;
  }
  return { emitted, thrown, result };
}

test("LU: a pilot leaving a system emits playerLeftSystem with the ship, the system and the sim time", () => {
  const f = detachFixture("same");
  const { emitted, thrown } = detachWithSpy(f);
  assert.equal(thrown?.message, "STOP_AFTER_EMIT");
  assert.deepEqual(emitted, [["playerLeftSystem", f.entity, 30000142, 424242]]);
});

test("stock 261126.2: a stale session (the ship now belongs to another session) detaches without announcing a leave", () => {
  const f = detachFixture("other");
  const { emitted, thrown, result } = detachWithSpy(f);
  assert.equal(thrown, null);
  assert.equal(result, null);
  assert.deepEqual(emitted, []);
  assert.equal(f.session._space, null);
});

test("LU: an NPC entity-missile effect begins crimewatch module activity once, on the new victim only", () => {
  const entity = { itemID: 78, typeID: 1, activeModuleEffects: new Map() };
  const target = { itemID: 900 };
  const calls = [];
  const original = crimewatchState.beginModuleCombatActivity;
  crimewatchState.beginModuleCombatActivity = (...args) => { calls.push(args); };
  const scene = { broadcastSpecialFx() {} };
  try {
    lanes.ensureNpcEntityMissileOffensiveEffect(scene, entity, target, { durationMs: 2000, chargeGroupID: 0, chargeTypeID: 0 }, 1000);
    lanes.ensureNpcEntityMissileOffensiveEffect(scene, entity, target, { durationMs: 2000, chargeGroupID: 0, chargeTypeID: 0 }, 2000);
  } finally {
    crimewatchState.beginModuleCombatActivity = original;
  }
  assert.equal(calls.length, 1, "same victim is a refresh, not a new activity");
  assert.equal(calls[0][1], entity);
  assert.equal(calls[0][2], target);
  assert.equal(calls[0][3].npcEntityMissileWeapon, true);
});
