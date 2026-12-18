"use strict";

// Port 261115.2 made NPC thinks event driven: a lost target lock wakes the NPC
// (targeting.removeLockedTarget -> npcBehaviorLoop.noteNpcTargetLockLost), and a
// settled fight re-checks only every 3-4.25 s. Two LU rules on top of that:
//   - a parked controller (mining crew hulls sleep at MAX_SAFE_INTEGER) or a
//     paused one stays asleep when it loses a lock;
//   - clearing a manual order (FC / player-corp cease-fire) wakes the hull at once.
// And one wake per LU order or reaction a player would notice (npcThinkWake.js):
// a pirate hunt order that really changes, a new LU criminal for CONCORD on its
// grid, a new faction hostility for that faction's nativeCombat hulls, a changed
// group relation (escort hand-over: livingProtection.test.js). Each wakes once; a refresh wakes nobody.

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test, afterEach } = require("node:test");

const src = path.join(__dirname, "../src");
const registry = require(path.join(src, "space/npc/npcRegistry"));
const behaviorLoop = require(path.join(src, "space/npc/npcBehaviorLoop"));
const targeting = require(path.join(src, "space/runtime/scene/targeting"));
const thinkWake = require(path.join(src, "space/npc/npcThinkWake"));
const { pirateHuntsWorld } = require("./helpers/pirateHuntsWorld");

const HULL_ID = 9_610_001;
const ROCK_ID = 9_610_002;

const extraControllerIDs = [];
afterEach(() => {
  registry.unregisterController(HULL_ID);
  for (const entityID of extraControllerIDs.splice(0)) registry.unregisterController(entityID);
});

function register(fields) {
  extraControllerIDs.push(fields.entityID);
  registry.registerController(fields);
  return () => registry.getControllerByEntityID(fields.entityID);
}

function fakeScene() {
  return {
    getCurrentSimTimeMs: () => 5_000,
    allocateTargetSequence: () => 1,
    validateTargetLockRequest: () => ({ success: true, data: { targetingStats: { effectiveMaxLockedTargets: 8 } } }),
    getTargetsForEntity: () => [],
    getEntityByID: () => null,
    stopTargetedModuleEffects: () => 0,
    notifyTargetEvent: () => {},
  };
}

function hullWithLock(controllerFields) {
  registry.registerController({ entityID: HULL_ID, systemID: 30000142, ...controllerFields });
  const hull = { itemID: HULL_ID, kind: "ship", npcEntityType: "npc" };
  const rock = { itemID: ROCK_ID, kind: "asteroid" };
  targeting.finalizeTargetLock.call(fakeScene(), hull, rock, { nowMs: 1 });
  return hull;
}

function loseLock(hull) {
  return targeting.removeLockedTarget.call(fakeScene(), hull, ROCK_ID, { nowMs: 2 });
}

test("a working NPC that loses a lock thinks next tick", () => {
  const hull = hullWithLock({ nextThinkAtMs: 60_000 });
  assert.equal(loseLock(hull), true);
  assert.equal(registry.getControllerByEntityID(HULL_ID).nextThinkAtMs, 0);
});

test("a parked mining hull stays parked after removeLockedTarget", () => {
  const hull = hullWithLock({ nextThinkAtMs: Number.MAX_SAFE_INTEGER });
  assert.equal(loseLock(hull), true, "the lock itself is still removed");
  assert.equal(registry.getControllerByEntityID(HULL_ID).nextThinkAtMs, Number.MAX_SAFE_INTEGER);
  assert.equal(behaviorLoop.noteNpcTargetLockLost(HULL_ID), false);
});

test("a paused controller is not woken by a lost lock", () => {
  const hull = hullWithLock({ nextThinkAtMs: 60_000, controllerPaused: true });
  loseLock(hull);
  assert.equal(registry.getControllerByEntityID(HULL_ID).nextThinkAtMs, 60_000);
});

test("clearing a manual order (cease-fire) wakes the hull at once", () => {
  registry.registerController({ entityID: HULL_ID, systemID: 30000142, nextThinkAtMs: 60_000,
    manualOrder: { type: "attack", targetID: 77 }, currentTargetID: 77, preferredTargetID: 77 });
  assert.equal(behaviorLoop.clearManualOrder(HULL_ID).success, true);
  const controller = registry.getControllerByEntityID(HULL_ID);
  assert.equal(controller.manualOrder, null);
  assert.equal(controller.currentTargetID, 0);
  assert.equal(controller.nextThinkAtMs, 0);
});

test("a new pirate hunt order wakes the hunter's hulls; a parked one stays parked", () => {
  const w = pirateHuntsWorld();
  const hull = id => ({ itemID: id, kind: "ship", mode: "STOP", position: { x: 0, y: 0, z: 0 },
    livingUniversePirate: true, livingUniverseFlightID: "scout" });
  const hulls = new Map([[5001, hull(5001)], [5002, hull(5002)]]);
  const controllers = new Map([[5001, { entityID: 5001, nextThinkAtMs: 60_000 }],
    [5002, { entityID: 5002, nextThinkAtMs: Number.MAX_SAFE_INTEGER }]]);
  w.state.flights.scout.entityIDs = [5001, 5002];
  w.space.scenes.set(1, { systemID: 1, getEntityByID: id => hulls.get(id) || null, getCurrentSimTimeMs: () => 10 });
  w.seams.registry = { getControllerByEntityID: id => controllers.get(id) || null };
  // The order store as the hulls read it: the flight's current order.
  w.seams.orders.get = entity => w.orders.get(entity.livingUniverseFlightID) || null;
  const { createPirateHunts } = require(path.join(src, "space/npc/ambientTraffic/livingPirateHunts"));
  const hunts = createPirateHunts(w.seams);
  w.tick(hunts, 10);
  assert.equal(w.orders.get("scout")?.targetID, 99, "the hunt order was issued");
  assert.equal(controllers.get(5001).nextThinkAtMs, 0, "the hunter thinks on the next tick");
  assert.equal(controllers.get(5002).nextThinkAtMs, Number.MAX_SAFE_INTEGER, "parked stays parked");
  // The coordinator re-issues the same order on every update with a fresh untilMs and report: no wake.
  controllers.get(5001).nextThinkAtMs = 60_000;
  const first = w.orders.get("scout");
  w.tick(hunts, 20);
  const second = w.orders.get("scout");
  assert.equal(second.targetID, first.targetID);
  assert.equal(second.mode, first.mode);
  assert.equal(controllers.get(5001).nextThinkAtMs, 60_000, "the same order twice gives one wake");
  // The prey materialises in a real hull: a new target is a real change and wakes again.
  w.prey.liveEntityID = 777;
  w.tick(hunts, 1010);
  assert.equal(w.orders.get("scout").targetID, 777);
  assert.equal(controllers.get(5001).nextThinkAtMs, 0, "a target change wakes again");
});

test("a new LU criminal wakes CONCORD in the system once; other NPCs and parked CONCORD stay", () => {
  const config = require(path.join(src, "config"));
  const crimewatchState = require(path.join(src, "services/security/crimewatchState"));
  const criminalTimer = require(path.join(src, "space/liveEvents/livingCriminalTimer"));
  const saved = [config.crimewatchLivingPilotCriminalEnabled, config.crimewatchConcordResponseEnabled];
  config.crimewatchLivingPilotCriminalEnabled = true;
  config.crimewatchConcordResponseEnabled = true;
  crimewatchState.resetCrimewatchRuntimeCacheForTests();
  criminalTimer.resetForTests();
  try {
    const SYSTEM_ID = 30000142;
    const scene = { systemID: SYSTEM_ID, system: { solarSystemID: SYSTEM_ID, security: 0.9 } };
    const concord = register({ entityID: 9_610_101, systemID: SYSTEM_ID, entityType: "concord", nextThinkAtMs: 60_000 });
    const parked = register({ entityID: 9_610_102, systemID: SYSTEM_ID, entityType: "concord",
      nextThinkAtMs: Number.MAX_SAFE_INTEGER });
    const rat = register({ entityID: 9_610_103, systemID: SYSTEM_ID, entityType: "npc", nextThinkAtMs: 60_000 });
    const hull = { itemID: 9_610_104, kind: "ship", npcEntityType: "npc", nativeNpc: true,
      livingUniverseFlightID: "living_flight_wake" };
    const victim = { itemID: 93_299_001, kind: "ship", session: { characterID: 93_299_000 } };
    const T0 = 1_800_000_000_000;
    crimewatchState.recordHighSecCriminalAggression(scene, hull, victim, T0);
    assert.equal(criminalTimer.isCriminal(hull, T0 + 1), true);
    assert.equal(concord().nextThinkAtMs, 0, "CONCORD on grid thinks on the next tick");
    assert.equal(parked().nextThinkAtMs, Number.MAX_SAFE_INTEGER);
    assert.equal(rat().nextThinkAtMs, 60_000, "only CONCORD answers a criminal");
    concord().nextThinkAtMs = 60_000;
    crimewatchState.recordHighSecCriminalAggression(scene, hull, victim, T0 + 1_000);
    assert.equal(concord().nextThinkAtMs, 60_000, "a repeat offence of a flagged hull wakes nobody again");
  } finally {
    [config.crimewatchLivingPilotCriminalEnabled, config.crimewatchConcordResponseEnabled] = saved;
    criminalTimer.resetForTests();
  }
});

test("a new faction hostility wakes that faction's nativeCombat hulls in the scene only", () => {
  const ships = new Map([
    [1, { itemID: 1, warFactionID: 500010 }], [2, { itemID: 2, warFactionID: 500010 }],
    [3, { itemID: 3, warFactionID: 500011 }], [4, { itemID: 4, warFactionID: 500010 }],
    [5, { itemID: 5, warFactionID: 500010 }],
  ]);
  const controllers = [
    { entityID: 1, runtimeKind: "nativeCombat", nextThinkAtMs: 60_000 },
    { entityID: 2, runtimeKind: "nativeAmbient", nextThinkAtMs: 60_000 },
    { entityID: 3, runtimeKind: "nativeCombat", nextThinkAtMs: 60_000 },
    { entityID: 4, runtimeKind: "nativeCombat", nextThinkAtMs: 60_000, controllerPaused: true },
    { entityID: 5, runtimeKind: "nativeCombat", nextThinkAtMs: Number.MAX_SAFE_INTEGER },
  ];
  const scene = { systemID: 30000200, getEntityByID: id => ships.get(id) || null };
  const fakeRegistry = { listControllersForScene: s => (s === scene ? controllers : []) };
  assert.equal(thinkWake.wakeFactionHulls(scene, 500010, fakeRegistry), 1);
  assert.deepEqual(controllers.map(c => c.nextThinkAtMs), [0, 60_000, 60_000, 60_000, Number.MAX_SAFE_INTEGER],
    "same faction and nativeCombat: woken; dormant, other faction, paused and parked: not");
});

test("a changed group relation wakes both groups' hulls once; a repeat wakes nobody", () => {
  const relations = require(path.join(src, "space/npc/npcCombatRelations"));
  const ours = register({ entityID: 9_610_201, systemID: 30000142, combatGroupID: "wake:team", nextThinkAtMs: 60_000 });
  const foe = register({ entityID: 9_610_202, systemID: 30000142, combatGroupID: "wake:foe", nextThinkAtMs: 60_000 });
  const parked = register({ entityID: 9_610_203, systemID: 30000142, combatGroupID: "wake:team",
    nextThinkAtMs: Number.MAX_SAFE_INTEGER });
  const other = register({ entityID: 9_610_204, systemID: 30000142, combatGroupID: "wake:other", nextThinkAtMs: 60_000 });
  try {
    relations.set("wake:team", "wake:foe", "hostile");
    assert.equal(ours().nextThinkAtMs, 0);
    assert.equal(foe().nextThinkAtMs, 0);
    assert.equal(parked().nextThinkAtMs, Number.MAX_SAFE_INTEGER);
    assert.equal(other().nextThinkAtMs, 60_000);
    ours().nextThinkAtMs = 60_000;
    relations.set("wake:team", "wake:foe", "hostile");
    assert.equal(ours().nextThinkAtMs, 60_000, "the same declaration again is not a change");
    relations.set("wake:team", "wake:foe", null);
    assert.equal(ours().nextThinkAtMs, 0, "lifting it is a change");
  } finally {
    relations.set("wake:team", "wake:foe", null);
  }
});

test("a held target's re-copied rendezvous (moved tackler, new time) is not a changed hunt order", () => {
  const { huntOrderKey } = require(path.join(src, "space/npc/ambientTraffic/livingPirateHunts"));
  const order = (point, extra = {}) => ({ huntID: "h1", mode: "committed", targetID: 99, role: "tackle",
    attackReleased: true, rendezvous: point, untilMs: 70_000, report: { observedAtMs: 1 }, ...extra });
  const first = order({ systemID: 1, entityID: 5001, position: { x: 0, y: 0, z: 0 }, observedAtMs: 10_000 });
  const moved = order({ systemID: 1, entityID: 5001, position: { x: 900, y: 10, z: 0 }, observedAtMs: 11_000 },
    { untilMs: 71_000, report: { observedAtMs: 2 } });
  assert.equal(huntOrderKey(moved), huntOrderKey(first), "two committed updates, same tackler: one wake");
  assert.notEqual(huntOrderKey(order({ systemID: 1, entityID: 5002 })), huntOrderKey(first), "another tackler is a change");
  assert.notEqual(huntOrderKey(order(null)), huntOrderKey(first), "a rendezvous appearing or going is a change");
  assert.notEqual(huntOrderKey(order(first.rendezvous, { targetID: 100 })), huntOrderKey(first), "a new target is a change");
  assert.notEqual(huntOrderKey(order(first.rendezvous, { mode: "returning" })), huntOrderKey(first), "a new mode is a change");
});
