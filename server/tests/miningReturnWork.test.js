"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { createMiningReturnWork, isMiningReturn } = require("../src/_secondary/miningReturnWork");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const world = require("./helpers/livingWorld");
const NOW = 1_800_000_000_000, LIMIT = 10 * 60_000, SYSTEM = world.DEFAULT_SYSTEM_ID;

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("mining-return-test-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

function fixture({ kind = "mining_expedition", burst = false, lock = false, hostile = false } = {}) {
  let flight = world.flight("return-wing", [world.actor("a")], { currentSystemID: SYSTEM,
    materialized: true, phase: "mission_holding", entityIDs: [7001], direction: 1,
    miningManifest: { ore: [{ typeID: 1230, quantity: 125 }] } });
  const entity = { itemID: 7001, kind: "ship", systemID: SYSTEM, livingUniverseActorID: "a",
    activeModuleEffects: new Map(burst ? [[1, { moduleID: 1, commandBurstEffect: true }]] : []),
    lockedTargets: new Map(lock ? [[9001, {}]] : []) };
  const rock = { itemID: 9001, kind: "asteroid" }, enemy = { itemID: 9002, kind: "ship" };
  if (hostile) {
    entity.activeModuleEffects.set(2, { moduleID: 2, weaponFamily: "turret", targetID: enemy.itemID });
    entity.lockedTargets.set(enemy.itemID, {});
  }
  const controller = { entityID: entity.itemID, lastAggressedAtMs: 0 };
  const counts = { entities: 0, stopped: [], recall: 0, cleanup: 0, credit: 0, units: 0 };
  const scene = { systemID: SYSTEM, sessions: new Map(), dynamicEntities: new Map([[7001, entity]]),
    getEntityByID: id => scene.dynamicEntities.get(id) || (id === 9001 ? rock : id === 9002 ? enemy : null),
    getTargetsForEntity: ship => [...ship.lockedTargets.keys()], getSortedPendingTargetLocks: () => [],
    removeLockedTarget: (ship, id) => ship.lockedTargets.delete(id), cancelPendingTargetLock() {} };
  const space = { scenes: new Map([[SYSTEM, scene]]) };
  const actor = world.actor("a", { liveEntityID: entity.itemID, flightID: flight.flightID });
  let universe;
  const universeOptions = { spaceRuntime: space,
    livingEconomyRuntime: { actorCarriesFreight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false },
    npcService: { getControllerByEntityID: () => controller }, log: { info() {}, warn() {}, debug() {} } };
  function install() {
    universe = createLivingUniverseRuntime(universeOptions);
    world.installUniverse({ runtime: universe, actors: [actor], flights: [flight], nowMs: NOW });
  }
  install();
  const home = { systemID: SYSTEM, anchorID: 100, nodeIndex: 0, direction: 1, phase: "docked" };
  const anchor = id => ({ itemID: id, kind: id === 100 ? "station" : "asteroidBelt",
    position: { x: id * 1_000_000, y: 0, z: 0 } });
  flight.missionJourney = { ownerID: "ore-trip", kind, home, destination: { systemID: SYSTEM, anchorID: 200 },
    status: "arrived", stage: "holding", systemIDs: [SYSTEM], cursor: 0, revision: 1,
    origin: anchor(200), readyAtMs: NOW, casualties: [], bookedCasualties: [], hulls: {} };
  const work = createMiningReturnWork({ scene: () => scene,
    entities: () => { counts.entities++; return [entity]; },
    port: () => ({ targets: scene.getTargetsForEntity, pendingLocks: scene.getSortedPendingTargetLocks,
      deactivateGenericModule(ship, id, options) {
        assert.equal(options.deferUntilCycle, false); counts.stopped.push(id); ship.activeModuleEffects.delete(id);
      } }), isMiningEffect: effect => effect.miningEffect === true, isSurveyEffect: effect => effect.effectName === "survey",
    nonHostile: (_ship, target) => target !== enemy, recall: () => { counts.recall++; } });
  const deps = { getFlight: () => flight, getSpaceRuntime: () => space, getAnchor: (_s, id) => anchor(id),
    getPath: () => [SYSTEM], getGate: () => null, sync() {}, mark() {}, schedule() {}, capture() {}, recordLosses() {},
    prepareReturn: work.stop,
    pinned: (r, f, now) => universe.machines.isFlightPinnedByCombat(r, f, now),
    holdForCombat: (r, f, now) => universe.machines.holdFlightForCombat(r, f, now),
    landed: () => true, observed: () => false, liveOrigin: () => anchor(200), estimate: () => 10_000,
    transitMs: () => 5000, cleanup(f) { counts.cleanup++; f.materialized = false; f.entityIDs = [];
      scene.dynamicEntities.clear(); },
    resume(f) { counts.credit++; counts.units += f.miningManifest.ore.reduce((n, row) => n + row.quantity, 0);
      f.miningManifest.ore = []; } };
  let journeys = createMissionJourneys(deps);
  return { get flight() { return flight; }, get journeys() { return journeys; }, get universe() { return universe; }, controller, entity, scene, space, counts,
    tick: now => journeys.tick(space, flight, now),
    restart(saved = flight) { flight = JSON.parse(JSON.stringify(saved)); install(); journeys = createMissionJourneys(deps);
      journeys.recover(flight, NOW + LIMIT / 2); } };
}

for (const [name, options] of [["burst", { burst: true }], ["asteroid lock", { lock: true }]]) {
  test(`${name} left on at departure cannot strand an unobserved wing for 12 hours`, () => {
    const f = fixture(options);
    assert.equal(f.journeys.returnHome(f.flight.flightID, "ore-trip", NOW).success, true);
    for (let at = NOW + 1000; at <= NOW + 12 * 3600_000; at += 1000) f.tick(at);
    assert.equal(f.flight.phase, "docked"); assert.equal(f.flight.missionJourney, null);
    assert.equal(f.scene.dynamicEntities.size, 0, "no active LU hull prevents disposal");
    assert.equal(f.counts.credit, 1); assert.equal(f.counts.units, 125);
    assert.equal(f.counts.entities, 1, "departure cleanup never becomes a per-second ship scan");
  });
}

test("departure stops lasers, strip/ice/gas harvesters, bursts and survey scans, recalls mining drones and preserves real combat", () => {
  const f = fixture({ burst: true, lock: true, hostile: true });
  for (let id = 3; id <= 6; id++) f.entity.activeModuleEffects.set(id, { moduleID: id, miningEffect: true });
  f.entity.activeModuleEffects.set(7, { moduleID: 7, effectName: "survey" });
  f.entity.activeModuleEffects.set(8, { moduleID: 8, effectName: "shieldBooster" });
  f.journeys.returnHome(f.flight.flightID, "ore-trip", NOW);
  assert.deepEqual(f.counts.stopped, [1, 3, 4, 5, 6, 7]); assert.equal(f.counts.recall, 1);
  assert.deepEqual([...f.entity.activeModuleEffects.keys()], [2, 8]);
  assert.deepEqual([...f.entity.lockedTargets.keys()], [9002]);
  f.tick(NOW + 1000); f.tick(NOW + LIMIT); f.tick(NOW + 12 * 3600_000);
  assert.equal(f.flight.materialized, true); assert.equal(f.counts.cleanup, 0); assert.equal(f.counts.credit, 0);
  assert.equal(f.flight.missionJourney.pending.returning, true, "a real fight holds exactly as before");
});

test("the existing ten-minute release reaches docking once, and its first-pin clock survives restart", async () => {
  const f = fixture(); f.journeys.returnHome(f.flight.flightID, "ore-trip", NOW);
  for (let at = NOW; at < NOW + LIMIT / 2; at += 1000) { f.controller.lastAggressedAtMs = at; f.tick(at); }
  assert.equal(f.flight.combatPinnedSinceMs, NOW);
  assert.equal(f.universe.persistence.checkpoint(NOW + LIMIT / 2), true);
  // This pure fixture keeps population startup off. Fence its actual saved row
  // explicitly before a separate read-only process reconstructs the wait.
  const storage = require("../src/space/npc/ambientTraffic/livingUniverseState");
  assert.equal(storage.writeState(f.universe._testing.getRuntimeStateForTest(), { force: true, fullRewrite: true }).success, true);
  assert.equal((await require("./helpers/finishPending").finishPending(() => storage.flushDurably(),
    result => result.success === true)).success, true);
  // The separate reader needs the row applied, not only journaled.
  await require("../src/gameStore").waitForTableFlush("npcRuntimeState");
  const read = spawnSync(process.execPath, ["--max-old-space-size=256", "-e", `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    const row = db.prepare("SELECT json FROM npcRuntimeState WHERE key = ?")
      .get("livingUniverseFlightsV2\\u001freturn-wing");
    if (!row) throw Error("SAVED_FLIGHT_REQUIRED");
    process.stdout.write(row.json); db.close();
  `, path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite")],
  { encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024 });
  assert.ifError(read.error); assert.equal(read.status, 0, read.stderr);
  const saved = JSON.parse(read.stdout);
  assert.equal(saved.combatPinnedSinceMs, NOW);
  assert.equal(saved.missionJourney.pending.returning, true);
  f.restart(saved);
  assert.equal(f.flight.combatPinnedSinceMs, NOW);
  for (let at = NOW + LIMIT / 2; at < NOW + LIMIT; at += 1000) {
    f.controller.lastAggressedAtMs = at; f.tick(at); assert.equal(f.flight.materialized, true);
  }
  f.controller.lastAggressedAtMs = NOW + LIMIT;
  f.tick(NOW + LIMIT);
  assert.equal(f.flight.materialized, false); assert.equal(f.flight.combatPinnedSinceMs, null);
  f.tick(NOW + LIMIT + 10_000); f.tick(NOW + LIMIT + 20_000);
  assert.equal(f.flight.phase, "docked"); assert.equal(f.counts.credit, 1); assert.equal(f.counts.units, 125);
});

test("an escort returning from a meeting or following recovery shares the existing combat release", () => {
  const f = fixture({ kind: "mining_escort" }); f.flight.family = "convoy";
  f.flight.lowsecExpedition = { ownerID: "ore-trip", status: "returning", followingRecovery: true };
  f.journeys.returnHome(f.flight.flightID, "ore-trip", NOW);
  for (let at = NOW; at <= NOW + LIMIT; at += 1000) { f.controller.lastAggressedAtMs = at; f.tick(at); }
  f.tick(NOW + LIMIT + 10_000);
  assert.equal(f.flight.phase, "docked"); assert.equal(f.flight.missionJourney, null);
  assert.equal(f.counts.entities, 0, "a guard never receives mining-work cleanup");
});

test("return classification includes all miner trades, escort diversions, and excludes outbound work", () => {
  for (const kind of ["mining_expedition", "mining_continuation", "known_space_ice", "known_space_gas", "mining"]) {
    const f = fixture({ kind }); assert.equal(isMiningReturn(f.flight), false);
    f.journeys.returnHome(f.flight.flightID, "ore-trip", NOW); assert.equal(isMiningReturn(f.flight), true);
  }
  assert.equal(isMiningReturn({ family: "convoy", missionJourney: { kind: "mining_escort" },
    lowsecExpedition: { status: "returning" } }), true);
  assert.equal(isMiningReturn({ family: "police", missionJourney: { kind: "security_response", status: "returning" } }), false);
});

test("ordinary physical duty finishes work once before combat deferral, without rescanning the ships each second", t => {
  const module = require("../src/_secondary/miningReturnWork"), original = module.createMiningReturnWork;
  let visits = 0;
  t.mock.method(module, "createMiningReturnWork", d => original({ ...d,
    entities: flight => { visits++; return d.entities(flight); } }));
  const f = fixture({ burst: true, lock: true, hostile: true });
  f.flight.missionJourney = null; f.flight.phase = "duty_live"; f.flight.nextTransitionAtMs = NOW - 1;
  f.scene.sessions.set(1, {});
  f.scene.deactivateGenericModule = (_session, id) => { f.entity.activeModuleEffects.delete(id); return { success: true }; };
  t.mock.method(require("../src/services/mining/miningNpcOperations"), "getNpcOreCargoItems",
    () => [{ typeID: 1230, quantity: 125, volume: 0.1 }]);
  const route = { routeID: "ordinary-home", kind: "duty", systemID: SYSTEM,
    systemIDs: [SYSTEM], stationID: 100, resourceFamily: "ore" };
  for (let at = NOW; at <= NOW + LIMIT; at += 1000) f.universe.machines.tickPhysical(f.space, route, f.flight, at);
  assert.equal(f.flight.materialized, true); assert.equal(f.flight.miningReturnWorkStopped, true);
  assert.equal(f.entity.activeModuleEffects.has(1), false);
  assert.equal(f.entity.activeModuleEffects.has(2), true);
  assert.deepEqual([...f.entity.lockedTargets.keys()], [9002]);
  assert.equal(visits, 1);
});

test("a long real fight needs only one existing ship lookup pass per combat hold", t => {
  const f = fixture({ hostile: true }); f.flight.combatPinnedSinceMs = NOW;
  const read = t.mock.method(f.scene, "getEntityByID", f.scene.getEntityByID);
  for (let at = NOW + LIMIT; at < NOW + LIMIT + 10_000; at += 1000)
    assert.equal(f.universe.machines.holdFlightForCombat(f.space, f.flight, at), true);
  assert.equal(read.mock.callCount(), 10, "no second per-ship scan after the release ceiling");
});

test("a later hull's real fight outranks an earlier hull's stale aggression at the ceiling", () => {
  const f = fixture(); f.controller.lastAggressedAtMs = NOW + LIMIT; f.flight.combatPinnedSinceMs = NOW;
  const state = f.universe._testing.getRuntimeStateForTest();
  state.actors.b = world.actor("b", { liveEntityID: 7002, flightID: f.flight.flightID });
  f.flight.actorIDs.push("b"); f.flight.entityIDs.push(7002);
  f.scene.dynamicEntities.set(7002, { itemID: 7002, kind: "ship", systemID: SYSTEM,
    activeModuleEffects: new Map([[2, { moduleID: 2, weaponFamily: "turret" }]]), lockedTargets: new Map() });
  assert.equal(f.universe.machines.holdFlightForCombat(f.space, f.flight, NOW + LIMIT), true);
  assert.equal(f.flight.combatPinnedSinceMs, NOW);
});
