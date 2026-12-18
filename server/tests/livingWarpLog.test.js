"use strict";
// Owner finding F1 (3 Nov 2026), spec SPEC-wing-cohesion-F1 fix 1: every warp an LU hull starts says who ordered it.
//   U1     the scene's dynamic-entity warp entry writes one [LivingWarp] line per LU warp start, with the caller's sender.
//   U-plan a flight's warp plan carries its sender to every hull's warp (fighter-escape), an old saved plan reads flight-plan.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkReferenceData();
const skip = world.available ? false : world.reason;

function capture(t) {
  const lines = [];
  const logger = require("../src/utils/logger"), realInfo = logger.info;
  t.mock.method(logger, "info", (line, ...rest) => { lines.push(String(line)); return realInfo.call(logger, line, ...rest); });
  return () => lines.filter(line => line.startsWith("[LivingWarp]"));
}

function hull(scene, itemID, extra = {}) {
  const entity = {
    itemID, typeID: 24688, groupID: 27, categoryID: 6,
    kind: "ship", nativeNpc: true, systemID: scene.systemID,
    mode: "STOP", position: { x: 0, y: 0, z: 0 },
    velocity: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 1, z: 0 },
    targetPoint: { x: 0, y: 0, z: 0 }, targetEntityID: 0,
    speedFraction: 0, maxVelocity: 120, mass: 100000000,
    agility: 0.1, inertia: 0.1, alignTime: 13.86, warpSpeedAU: 3,
    radius: 100, movementSerial: 1, movementEpoch: 1,
    lockedTargets: new Map(), pendingTargetLocks: new Map(),
    targetedBy: new Set(), activeModuleEffects: new Map(),
    moduleReactivationLocks: new Map(), ...extra,
  };
  scene.dynamicEntities.set(entity.itemID, entity);
  return entity;
}

test("U1: an LU hull's warp start writes one [LivingWarp] line naming its sender; untagged reads unknown; a stock NPC writes none", { skip }, t => {
  const lines = capture(t);
  const scene = require("../src/space/runtime").ensureScene(30000196);
  const destination = { x: 299195741400, y: 0, z: 0 };
  const lu = hull(scene, 990100009101, { livingUniverseFlightID: "living_flight_0837" });
  const untagged = hull(scene, 990100009102, { livingUniverseFlightID: "living_flight_0838", c1Fight: true });
  const stock = hull(scene, 990100009103);
  try {
    assert.equal(scene.warpDynamicEntityToPoint(lu, destination, { warpSender: "flight-plan",
      ignoreWarpDisruptionField: true, forceImmediateStart: false }).success, true);
    // The same order again is redundant (no new warp start): no second line. EveJS 261028.1 queues an order
    // until the next Destiny tick and only an applied warp makes a repeat redundant, so the scene runs
    // until it has applied the order (a fresh scene's tick driver needs a first tick to start).
    for (let i = 0; i < 30 && scene.hasQueuedWarpOrder(lu); i += 1) {
      scene.tick(Math.max(Date.now(), Number(scene.lastWallclockTickAt) || 0) + 100);
    }
    assert.equal(scene.hasQueuedWarpOrder(lu), false, "the first order applied");
    assert.equal(scene.warpDynamicEntityToPoint(lu, destination, { warpSender: "flight-plan",
      ignoreWarpDisruptionField: true, forceImmediateStart: false }).redundant, true);
    assert.equal(scene.warpDynamicEntityToPoint(untagged, destination, { ignoreWarpDisruptionField: true }).success, true);
    assert.equal(scene.warpDynamicEntityToPoint(stock, destination, { warpSender: "nbl-flee",
      ignoreWarpDisruptionField: true }).success, true);
    const got = lines();
    assert.equal(got.length, 2, got.join("\n"));
    assert.match(got[0], /^\[LivingWarp\] flight=living_flight_0837 ship=990100009101 system=30000196 sender=flight-plan to=point km=\d+ c1=none$/);
    assert.ok(Number(got[0].match(/km=(\d+)/)[1]) > 299_000_000, got[0]);
    assert.match(got[1], /flight=living_flight_0838 .*sender=unknown .*c1=fight$/);
  } finally {
    for (const entity of [lu, untagged, stock]) scene.dynamicEntities.delete(entity.itemID);
  }
});

test("U1: a refused warp (too close) writes no line", { skip }, t => {
  const lines = capture(t);
  const scene = require("../src/space/runtime").ensureScene(30000196);
  const lu = hull(scene, 990100009104, { livingUniverseFlightID: "living_flight_0839" });
  try {
    const result = scene.warpDynamicEntityToPoint(lu, { x: 1000, y: 0, z: 0 }, { warpSender: "flight-plan",
      ignoreWarpDisruptionField: true });
    assert.notEqual(result.success === true && !result.nativeGotoFallback, true, "a 1 km order starts no warp");
    assert.deepEqual(lines(), []);
  } finally { scene.dynamicEntities.delete(lu.itemID); }
});

test("U-plan: warpFlightTo(..., fighter-escape) sends every hull's warp as fighter-escape; an old plan without sender reads flight-plan", { skip }, t => {
  const P = require("./helpers/presenceWorld");
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("plan", { phase: "gate_dwell", currentSystemID: P.B, currentNodeIndex: 1 });
  f.install();
  const hulls = P.placePhysical(f, flight, { phase: "gate_dwell", position: { x: 0, y: 0, z: 0 }, nextTransitionAtMs: P.NOW + 60_000 });
  const senders = [];
  const lines = capture(t);
  const warpLog = require("../src/_secondary/livingWarpLog");
  f.space.warpDynamicEntityToPoint = (systemID, entityID, point, options) => {
    const entity = f.entities.get(entityID);
    senders.push(options && options.warpSender);
    f.scene.queuedWarps.add(entity);
    // What the scene entry does after a real warp start (U1 proves the scene half).
    warpLog.noteWarpStart(f.scene, entity, options, { success: true, data: { totalDistance: 5 * P.AU } });
    return { success: true };
  };
  const target = { itemID: 0, position: { x: 0, y: 5 * P.AU, z: 0 }, radius: 0 };
  assert.equal(f.runtime.pilots.warpFlightTo(f.space, flight, target, 0, P.NOW, "fighter-escape").success, true);
  assert.equal(flight.warpPlan.sender, "fighter-escape");
  const route = f.route;
  for (let now = P.NOW; now < P.NOW + 60_000 && flight.warpPlan; now += 1000) {
    f.runtime.machines.tickPhysical(f.space, route, flight, now);
  }
  assert.deepEqual(senders, hulls.map(() => "fighter-escape"));
  assert.equal(lines().length, hulls.length);
  for (const line of lines()) assert.match(line, /sender=fighter-escape /);

  // A plan saved before the field existed: no sender on it.
  for (const entity of hulls) { f.scene.queuedWarps.delete(entity); entity.mode = "STOP"; }
  assert.equal(f.runtime.pilots.warpFlightTo(f.space, flight, target, 0, P.NOW + 120_000).success, true);
  assert.equal("sender" in flight.warpPlan, false, "an untagged plan saves no sender field");
  senders.length = 0;
  for (let now = P.NOW + 120_000; now < P.NOW + 180_000 && flight.warpPlan; now += 1000) {
    f.runtime.machines.tickPhysical(f.space, route, flight, now);
  }
  assert.deepEqual(senders, hulls.map(() => "flight-plan"));
});
