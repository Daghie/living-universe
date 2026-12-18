"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { engagementTiming: timing } = require("../src/_secondary/livingCombatPilots/engagementTiming");

test("N5 actual registry replacement and stale entity callback preserve the new current episode", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, ordered: true, episode: "stale-tuple" });
  f.step();
  const oldHull = f.hulls[0], oldController = f.controllers[0];
  const currentHull = { ...oldHull, capsuleerProjectionID: oldHull.capsuleerProjectionID + ":replacement" };
  f.scene.dynamicEntities.set(oldHull.itemID, currentHull);
  const registry = require("../src/space/npc/npcRegistry");
  const currentController = registry.registerController({ ...oldController });
  assert.notEqual(currentController, oldController);
  // The existing actor pass binds the actual current registry/scene pair.
  f.universe.machines.syncFlightDroneEngagement(f.space, f.clock.now);
  const drones = require("../src/services/drone/droneRuntime");
  drones.prepareLivingDroneOpening(f.scene, currentHull, f.target, f.clock.now);
  const before = timing.inspect(currentController);
  assert.ok(before?.targetID === f.target.itemID);
  const stale = drones.prepareLivingDroneOpening(f.scene, oldHull, f.target, f.clock.now);
  assert.equal(stale.ready, false);
  assert.deepEqual(timing.inspect(currentController), before,
    "a callback carrying old physical entity A cannot erase registered current B");
  console.log("B21_LIFETIME_STALE_TUPLE", JSON.stringify({ before, after: timing.inspect(currentController) }));
});

test("N5 an old wing's invalid target cannot cancel a newly selected parent episode", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 1, ordered: true, episode: "stale-drone-target" });
  for (let tick = 0; tick < 80 && !f.recording.launches.some(r => r.success && r.count); tick++) f.step();
  assert.ok(f.recording.launches.some(r => r.success && r.count));
  const targetB = f.space._testing.buildShipEntityForTesting({ characterID: 92000992,
    corporationID: 1000035 }, { itemID: f.target.itemID + 21, typeID: f.target.typeID,
    groupID: 27, categoryID: 6, spaceState: { position: { ...f.target.position, y: f.target.position.y + 1000 },
      mode: "STOP" }, radius: 250 }, f.scene.systemID);
  f.scene.dynamicEntities.set(targetB.itemID, targetB);
  t.after(() => f.scene.dynamicEntities.delete(targetB.itemID));
  assert.equal(f.npc.issueManualOrder(f.hulls[0].itemID,
    { type: "attack", targetID: targetB.itemID, movementMode: "stop" }).success, true);
  const hit = require("../src/space/runtime/targetDamageApplication")
    .applyWeaponDamageToTarget(f.scene, targetB, f.hulls[0], { kinetic: 1 }, f.clock.now);
  assert.ok(hit.damageResult && hit.damageResult.success !== false);
  f.clock.now += 250;
  require("../src/space/npc/npcBehaviorLoop").tickControllersByEntityID(f.scene,
    [f.hulls[0].itemID], f.clock.now);
  const drones = require("../src/services/drone/droneRuntime");
  drones.prepareLivingDroneOpening(f.scene, f.hulls[0], targetB, f.clock.now);
  const before = timing.inspect(f.controllers[0]);
  assert.equal(before.targetID, targetB.itemID);
  const warp = f.scene.warpDynamicEntityToPoint(f.target,
    { ...f.target.position, x: f.target.position.x + 300_000_000_000 }, { warpSpeedAU: 3 });
  assert.equal(warp.success, true, warp.errorMsg);
  const activeWarp = require("../src/space/destiny/simulation/warpPhase").isEntityInActiveWarp;
  for (let tick = 0; tick < 120 && !activeWarp(f.target); tick++) {
    f.clock.now += 1000;
    f.scene.tick(f.clock.now);
  }
  assert.ok(activeWarp(f.target),
    "the old target actually entered its native active warp, beyond the queued and alignment phases");
  const atWarp = timing.inspect(f.controllers[0]);
  assert.equal(atWarp.targetID, before.targetID);
  assert.equal(atWarp.engagementGeneration, before.engagementGeneration,
    "native ticks may progress B but cannot replace its current episode");
  drones.tickScene(f.scene, f.clock.now);
  assert.deepEqual(timing.inspect(f.controllers[0]), atWarp,
    "old target A leaving only idles its drones; B's current parent plan survives");
  console.log("B21_LIFETIME_STALE_DRONE", JSON.stringify({ beforeWarp: before,
    beforeInvalidDroneTick: atWarp, after: timing.inspect(f.controllers[0]) }));
});

test("N5 actual re-adoption of reused physical IDs changes generation once and stale flight cleanup leaves B alive", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 2, ordered: true, episode: "rematerialization" });
  f.step();
  const old = f.flight, oldRecords = f.controllers.map(c => timing.inspect(c));
  const replacement = { ...old, entityIDs: [...old.entityIDs] };
  const registry = require("../src/space/npc/npcRegistry");
  const hulls = f.hulls.map(h => ({ ...h, capsuleerProjectionID: h.capsuleerProjectionID + ":B" }));
  const controllers = hulls.map((h, i) => {
    f.scene.dynamicEntities.set(h.itemID, h);
    return registry.registerController({ ...f.controllers[i] });
  });
  f.state.flights[old.flightID] = replacement;
  t.after(() => f.universe.machines.cleanupPhysicalFlight(replacement));
  assert.equal(f.universe.machines.adoptSpawnedFlight(f.scene, replacement,
    { success: true, data: { spawned: hulls.map(entity => ({ entity })) } },
    { actors: f.actors, broadcast: false }), true);
  const next = controllers.map(c => timing.inspect(c));
  assert.ok(next.every(r => r.generation !== oldRecords[0].generation));
  assert.equal(f.universe.machines.adoptSpawnedFlight(f.scene, replacement,
    { success: true, data: { spawned: hulls.map(entity => ({ entity })) } },
    { actors: f.actors, broadcast: false }), true);
  assert.deepEqual(controllers.map(c => timing.inspect(c)?.generation), next.map(r => r.generation),
    "duplicate adoption of the same actual members preserves their common pacing generation");
  assert.equal(new Set(next.map(r => r.generation)).size, 1, "one common new ledger generation");
  f.universe.machines.syncFlightDroneEngagement(f.space, f.clock.now);
  assert.deepEqual(controllers.map(c => timing.inspect(c)?.generation), next.map(r => r.generation));
  const cardinality = timing.flightCount();
  f.universe.machines.cleanupPhysicalFlight(old);
  assert.ok(hulls.every(h => f.scene.getEntityByID(h.itemID) === h), "stale A cleanup cannot destroy B's reused balls");
  assert.ok(controllers.every(c => registry.getControllerByEntityID(c.entityID) === c));
  assert.equal(timing.flightCount(), cardinality);
  console.log("B21_LIFETIME_REMATERIALIZE", JSON.stringify({ oldRecords, next, cardinality }));
});

test("N5 same logical flight re-adoption replaces its physical generation; native cleanup passes the captured nonce and generation", { skip }, t => {
  const f = require("./helpers/livingEngagementTimingWorld").setup(t,
    { count: 2, ordered: true, episode: "same-flight-generation" });
  const initialCount = timing.flightCount();
  const prior = f.controllers.map(controller => timing.inspect(controller));
  const registry = require("../src/space/npc/npcRegistry");
  const hulls = f.hulls.map(hull => ({ ...hull,
    capsuleerProjectionID: hull.capsuleerProjectionID + ":same-logical-new-physical" }));
  const controllers = hulls.map((hull, index) => {
    f.scene.dynamicEntities.set(hull.itemID, hull);
    return registry.registerController({ ...f.controllers[index] });
  });
  const adopted = f.universe.machines.adoptSpawnedFlight(f.scene, f.flight,
    { success: true, data: { spawned: hulls.map(entity => ({ entity })) } },
    { actors: f.actors, broadcast: false });
  assert.equal(adopted, true);
  const current = controllers.map(controller => timing.inspect(controller));
  assert.ok(current.every(record => record.generation !== prior[0].generation));
  assert.equal(new Set(current.map(record => record.generation)).size, 1);
  assert.equal(timing.flightCount(), initialCount, "the same logical flight replaces one ledger rather than retaining old physical generations");
  const releases = [], release = timing.releaseFlight;
  t.mock.method(timing, "releaseFlight", function (...args) {
    releases.push(args);
    return release.apply(this, args);
  });
  f.universe.machines.cleanupPhysicalFlight(f.flight);
  assert.equal(releases.length, 1);
  assert.equal(releases[0][2], hulls[0].itemID);
  assert.equal(releases[0][3], hulls[0].capsuleerProjectionID);
  assert.equal(releases[0][4], current[0].generation);
  assert.equal(timing.flightCount(), initialCount - 1);
  for (const hull of hulls) assert.equal(f.scene.getEntityByID(hull.itemID), null);
  for (const controller of controllers) assert.equal(timing.inspect(controller), null);
  console.log("B21_NATIVE_CAPTURED_RELEASE", JSON.stringify({ prior: prior.map(r => r.generation),
    current: current.map(r => r.generation), releases, initialCount, finalCount: timing.flightCount() }));
});
