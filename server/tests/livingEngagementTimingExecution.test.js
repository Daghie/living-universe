"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createNpcGrid } = require("./helpers/npcGrid");
const { createNpcCombatExecution } = require("../src/space/npc/npcCombatExecution");
const registry = require("../src/space/npc/npcRegistry");
const { engagementTiming: timing } = require("../src/_secondary/livingCombatPilots/engagementTiming");

function fixture(t, weapons = () => {}) {
  const entity = { itemID: 999101, kind: "ship", nativeNpc: true, livingUniverseActorID: "reaction",
    livingUniverseFlightID: "reaction-wing", maxTargetRange: 30000, position: { x: 0, y: 0, z: 0 } };
  const target = { itemID: 999102, kind: "ship", position: { x: 100, y: 0, z: 0 } };
  const controller = registry.registerController({ entityID: entity.itemID });
  const scene = createNpcGrid({ entities: [entity, target], now: 1000 });
  let distanceReads = 0;
  scene.getEntitySurfaceDistance = () => { distanceReads++; return Infinity; };
  const owner = timing.createOwner();
  timing.bind(controller, entity, { owner, flightID: entity.livingUniverseFlightID,
    materializationID: entity.itemID, sceneKey: "", nowMs: 1000 });
  const executor = createNpcCombatExecution({ tickProfiler: { now: () => 0, add() {} },
    logNpcCombatDebug() {}, summarizeNpcCombatEntity: e => e, getSurfaceDistance: () => 100,
    syncCapitalNpcSystems() {}, clearNpcEntityMissileOffensiveEffect() {},
    lanes: { assist() {}, self() {}, weapons, hostiles() {}, combatModuleIDs: () => new Set() } });
  function run(now, callbackNow = now) {
    scene.advance(now - scene.getCurrentSimTimeMs());
    return executor.execute({ scene, entity, controller, desiredTarget: target,
    behaviorProfile: {}, intent: { lanes: { lock: true, weapons: true, hostiles: true, assist: false } },
    capitalEngagement: null, drifterEngagement: {}, movementDirective: {}, now: callbackNow }); }
  t.after(() => { registry.unregisterController(entity.itemID); timing.detach(controller); timing.releaseOwner(owner); });
  return { scene, entity, target, controller, executor, run, distanceReads: () => distanceReads };
}

test("an unavailable native distance uses live-range fallback without rereading during reaction waits", t => {
  const f = fixture(t);
  f.run(1000);
  const armed = timing.inspect(f.controller);
  assert.ok(armed.lockAtMs >= 1200 && armed.lockAtMs <= 1600);
  for (let now = 1001; now < 1200; now += 10) f.run(now);
  assert.equal(f.distanceReads(), 1, "waiting precedes repeated native distance reads");
  assert.equal(f.scene.commands.filter(c => c.command === "lock").length, 0);
  f.run(1700);
  assert.equal(f.scene.commands.filter(c => c.command === "lock").length, 1);
  assert.equal(f.distanceReads(), 2);
});

test("failed opening attempts retain native maintenance rather than retrying a fit every think", t => {
  let calls = 0;
  const f = fixture(t, () => { calls++; return { timingPending: false }; });
  f.scene.finalizeTargetLock(f.entity, f.target);
  const record = timing.selectController(f.controller, f.target.itemID);
  timing.ready(record, "weapon", 1000);
  f.run(2000);
  assert.equal(calls, 1);
  assert.equal(timing.completed(record, "weapon"), false, "failure claims no successful phase");
  const stamp = f.controller._lastNpcWeaponMaintenanceAtMs;
  for (let now = 2001; now < 3000; now += 10) f.run(now);
  assert.equal(calls, 1);
  assert.equal(f.controller._lastNpcWeaponMaintenanceAtMs, stamp);
  f.run(6000);
  assert.equal(calls, 2, "the existing maintenance cadence retries the failed action");
});

test("R-ESCORT: follow gun/lock teardown preserves admitted drone timing; stop, LEAVE and warp cancel it", t => {
  const f = fixture(t);
  const orders = require("../src/space/npc/npcOrders");
  f.controller.manualOrder = orders.normalizeOrder({ type: "follow", targetID: f.target.itemID });
  function arm() {
    const record = timing.selectController(f.controller, f.target.itemID, true,
      f.controller.manualOrder.targetID);
    timing.ready(record, "drone", 1000);
    return record;
  }
  let record = arm(); const at = record.droneAtMs;
  f.executor.clearLocks(f.scene, f.entity);
  f.executor.deactivate(f.scene, f.entity);
  assert.equal(record.droneAtMs, at);
  f.executor.prepareTarget(f.controller, 999200);
  assert.equal(record.targetID, f.target.itemID, "movement subject never replaces the drone enemy");
  f.controller.manualOrder = orders.normalizeOrder({ type: "stop" });
  f.executor.deactivate(f.scene, f.entity);
  assert.equal(record.targetID, 0);
  f.controller.manualOrder = orders.normalizeOrder({ type: "follow", targetID: f.target.itemID });
  record = arm(); f.entity.combatEscape = true;
  f.executor.clearLocks(f.scene, f.entity);
  assert.equal(record.targetID, 0);
  f.entity.combatEscape = false; record = arm(); f.scene.hasQueuedWarpOrder = hull => hull === f.entity;
  f.executor.clearLocks(f.scene, f.entity);
  assert.equal(record.targetID, 0);
});

 test("a lagging callback boundary cannot invalidate a live scene-clock episode", t => {
  const f = fixture(t);
  f.run(1000);
  f.run(1700);
  const before = timing.inspect(f.controller);
  f.run(1800, 1200);
  const after = timing.inspect(f.controller);
  assert.equal(after.clockGeneration, before.clockGeneration);
  assert.equal(after.engagementGeneration, before.engagementGeneration);
  assert.equal(after.lockAtMs, before.lockAtMs);
});

test("a held native defense command revalidates the current employer projection without borrowing ordinary replacements", t => {
  const f = fixture(t);
  const owners = require("../src/_secondary/capsuleerRecovery/nativeOwners");
  const { getLivingDefenseClientID } = require("../src/space/npc/npcCombatExecution");
  const orders = require("../src/space/npc/npcOrders");
  f.controller.manualOrder = { ...orders.normalizeOrder({ type: "attack", targetID: f.target.itemID,
    allowWeapons: true }), orderID: "observed-native-command" };
  const intent = orders.resolveOrderIntent(f.controller.manualOrder);
  const record = timing.selectController(f.controller, f.target.itemID);
  let client = { itemID: 999103, livingUniverseFlightID: "current-employer", capsuleerProjectionID: "client-A" };
  let reads = 0;
  owners.register(f.entity, { engagementDefenseClient() { reads++; return client; } });
  t.after(() => owners.forget(f.entity.itemID));
  // This is a consumer unit control, not evidence of an actual native producer.
  record.nativeCommandID = f.controller.manualOrder.orderID;
  record.nativeOwnerID = "current-native-owner";
  record.nativeClientFlightID = client.livingUniverseFlightID;
  record.nativeClientProjectionID = client.capsuleerProjectionID;
  assert.equal(getLivingDefenseClientID(f.scene, f.entity, f.controller, record, intent, f.target, 1000), client.itemID);
  timing.select(record, f.target.itemID, true, client.itemID, f.controller.manualOrder.orderID);
  timing.ready(record, "drone", 1000);
  const armed = timing.inspect(f.controller);
  assert.equal(getLivingDefenseClientID(f.scene, f.entity, f.controller, record, intent, f.target, 1100), client.itemID);
  assert.equal(record.droneAtMs, armed.droneAtMs);
  assert.equal(record.engagementGeneration, armed.engagementGeneration);
  client = { ...client, capsuleerProjectionID: "client-B" };
  assert.equal(getLivingDefenseClientID(f.scene, f.entity, f.controller, record, intent, f.target, 1200), client.itemID);
  assert.equal(record.droneAtMs, 0);
  assert.ok(record.engagementGeneration > armed.engagementGeneration);
  timing.select(record, f.target.itemID, true, client.itemID, f.controller.manualOrder.orderID);
  timing.ready(record, "drone", 1200);
  assert.ok(record.droneAtMs >= 1800 && record.droneAtMs <= 2400);
  const beforeReplacement = reads;
  f.controller.manualOrder = { ...f.controller.manualOrder, orderID: "ordinary-replacement" };
  assert.equal(getLivingDefenseClientID(f.scene, f.entity, f.controller, record, intent, f.target, 1200), 0);
  assert.equal(reads, beforeReplacement, "ordinary replacement is rejected before the employer provider");
});
