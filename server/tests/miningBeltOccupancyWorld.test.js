"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const world = require("./helpers/livingWorld");
const stateStore = require("../src/space/npc/ambientTraffic/livingUniverseState");

function fixture(count = 2, wingCount = 2, customBelts = null) {
  const nativeWorld = require("../src/space/worldData"), systemID = world.DEFAULT_SYSTEM_ID;
  const belts = customBelts || nativeWorld.getAsteroidBeltsForSystem(systemID).slice(0, count);
  assert.equal(belts.length, count);
  const lookup = require("../src/services/inventory/itemTypeRegistry").resolveItemByName("Veldspar");
  assert.equal(lookup.success, true);
  const veldspar = lookup.match;
  assert.ok(veldspar.typeID > 0 && veldspar.volume > 0);
  const rocks = belts.map((belt, i) => ({ entityID: belt.itemID + 1000000 + i, beltID: belt.itemID,
    yieldTypeID: veldspar.typeID, yieldKind: "ore", unitVolume: veldspar.volume, remainingQuantity: 10000000 }));
  const transactions = new Map();
  const cycle = require("../src/services/mining/miningOffGridCycle").createMiningOffGridCycleService({
    buildMiningModuleSnapshot: require("../src/services/mining/miningDogma").buildMiningModuleSnapshot,
    buildOffGridDroneMiningSnapshots: require("../src/services/drone/droneDogma").buildOffGridDroneMiningSnapshots,
    resolveItemByTypeID: require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID,
  });
  const space = { scenes: new Map() };
  const options = { config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: false,
      livingConflictEnabled: false, miningMissionsEnabled: false }, spaceRuntime: space,
    worldData: { ...nativeWorld, getAsteroidBeltsForSystem: id => id === systemID ? belts : nativeWorld.getAsteroidBeltsForSystem(id) },
    log: { info() {}, warn() {} },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
      shouldHoldMiningFlight: () => false, getFlightCargo: () => [], isFlightCargoHull: () => false },
    miningOffGridCycleService: { ...cycle, listOffGridMineables: query => rocks.filter(rock =>
      rock.remainingQuantity > 0 && (!query.beltID || rock.beltID === query.beltID)) },
    miningRuntimeState: { applyPersistedMiningBatch(request) {
      if (transactions.has(request.transactionID)) return transactions.get(request.transactionID);
      const results = request.allocations.map(row => {
        const rock = rocks.find(r => r.entityID === row.entityID);
        const acceptedQuantity = Math.min(rock.remainingQuantity, row.requestedQuantity);
        rock.remainingQuantity -= acceptedQuantity;
        return { ...row, acceptedQuantity };
      });
      const result = { success: true, data: { results } };
      transactions.set(request.transactionID, result); return result;
    } } };
  const runtime = createLivingUniverseRuntime(options), route = runtime.plan.getRouteDefinition("mining_maurasi") ||
    { routeID: "mining_maurasi", kind: "duty", systemID, stationID: 60003454, dutyAnchorID: belts[0].itemID, resourceFamily: "ore" };
  const actors = Array.from({ length: wingCount }, (_, i) => world.actor(`belt-pilot-${i}`, {
    flightID: `belt-wing-${i}`, profileID: require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
      .getLivingProfileID("jita_miner_standard_venture_v1") }));
  const flights = actors.map((actor, i) => world.flight(`belt-wing-${i}`, [actor], {
    routeID: route.routeID, resourceFamily: "ore", phase: "docked", materialized: false,
    currentNodeIndex: 0, direction: 1, nextTransitionAtMs: 1000,
    roleWorkContracts: { miner: { kind: "resource_extraction", routeID: route.routeID, systemID,
      stationID: 60003454, resourceAnchorID: belts[0].itemID, resourceFamily: "ore" } } }));
  const { state } = world.installUniverse({ runtime, actors, flights });
  // Saved once, as a real world is after genesis (T3d: a docked hold no longer rewrites its pilots, so a
  // pilot row left by an earlier test in this file would otherwise be what the reload reads).
  assert.equal(stateStore.writeState(state, { force: true, fullRewrite: true }).success, true);
  return { runtime, options, route: runtime.plan.getRouteDefinition(route.routeID), space, state, flights, rocks };
}

test("many due mining wings stop at the default time budget and all remaining wings depart on later passes", { skip }, t => {
  const original = require("../src/space/worldData").getAsteroidBeltsForSystem(world.DEFAULT_SYSTEM_ID)[0];
  const belts = Array.from({ length: 40 }, (_, i) => ({ ...original, itemID: original.itemID + i }));
  const f = fixture(40, 40, belts), cycle = f.options.miningOffGridCycleService;
  const build = cycle.buildOffGridYieldSnapshots;
  let clock = 0, builds = 0;
  t.mock.method(performance, "now", () => clock);
  t.mock.method(cycle, "buildOffGridYieldSnapshots", function(...args) {
    builds++; clock += 4;
    return build.apply(this, args);
  });
  assert.equal(f.runtime.getSchedulerStatus(1000).budgetMs, 8);
  assert.equal(f.runtime.getSchedulerStatus(1000).maxDueFlightsPerTick, 64);
  let passes = 0;
  while (f.flights.some(flight => flight.phase === "docked") && passes < 40) {
    const start = clock;
    const result = f.runtime.machines.runScheduledFlights(f.space, 1000);
    passes++;
    assert.equal(result.dueProcessed, 2, "the other due wings remain queued once 8 ms is spent");
    assert.equal(clock - start, 8);
    if (passes === 1) assert.equal(f.flights.filter(flight => flight.phase === "docked").length, 38);
    const sent = f.flights.filter(flight => flight.phase !== "docked");
    assert.equal(new Set(sent.map(flight => flight.miningBeltReservation.beltID)).size, sent.length);
  }
  assert.equal(passes, 20); assert.equal(builds, 40);
  assert.ok(f.flights.every(flight => flight.phase === "virtual_duty_departure"));
});

test("two fitted wings depart, arrive and mine separate belts in one system", { skip }, () => {
  const f = fixture();
  f.runtime.machines.runScheduledFlights(f.space, 1000, 10000);
  assert.ok(f.flights.every(flight => flight.phase === "virtual_duty_departure"),
    JSON.stringify(f.flights.map(f => [f.phase, f.lastTransitionReason, f.lastError])));
  const belts = f.flights.map(f => f.miningBeltReservation.beltID);
  assert.equal(new Set(belts).size, 2);
  for (const flight of f.flights) {
    const arrivedAt = flight.nextTransitionAtMs;
    assert.equal(flight.miningManifest, null, "travel must not run the mining clock");
    f.runtime.machines.tickVirtual(f.space, f.route, flight, arrivedAt);
    assert.equal(flight.phase, "duty");
    assert.equal(flight.miningManifest.startedAtMs, arrivedAt);
    assert.equal(flight.miningBeltReservation, undefined);
  }
  for (const flight of f.flights) {
    const at = flight.miningManifest.startedAtMs + 300000;
    assert.equal(f.runtime.machines.completeVirtualMiningDuty(f.space, f.route, flight, at), true);
    assert.ok(flight.miningManifest.totalVolumeM3 > 0, JSON.stringify(flight.miningManifest));
    assert.equal(flight.miningManifest.beltID, belts[f.flights.indexOf(flight)]);
    assert.ok(Object.keys(flight.miningManifest.virtualMiningAccounting.byEntityID)
      .every(id => f.rocks.find(rock => rock.entityID === Number(id)).beltID === flight.miningManifest.beltID));
  }
  assert.ok(f.rocks.every(rock => rock.remainingQuantity < 10000000 && rock.remainingQuantity >= 0));
});

test("native departure leaves surplus wings docked and an outbound or returning wing keeps its belt", { skip }, () => {
  const f = fixture(1, 2);
  f.runtime.machines.runScheduledFlights(f.space, 1000, 10000);
  const working = f.flights.find(flight => flight.phase !== "docked"), waiting = f.flights.find(flight => flight.phase === "docked");
  assert.ok(working && waiting);
  assert.equal(waiting.lastTransitionReason, "waiting-for-ore-system");
  assert.equal(waiting.miningManifest, null);
  for (const phase of ["virtual_duty_departure", "duty", "virtual_duty_return", "returning_to_station"]) {
    working.phase = phase; waiting.nextTransitionAtMs = 1;
    f.runtime.machines.tickVirtual(f.space, f.route, waiting, 16000);
    assert.equal(waiting.phase, "docked", phase);
    assert.equal(waiting.lastTransitionReason, "waiting-for-ore-system");
  }
  working.phase = "docked"; working.nextTransitionAtMs = 1e9;
  f.runtime.machines.tickVirtual(f.space, f.route, waiting, waiting.nextTransitionAtMs);
  assert.equal(waiting.phase, "virtual_duty_departure");
});

test("chosen belts and outbound reservations survive the real split-store save and reload", { skip }, () => {
  const f = fixture(2, 3);
  f.runtime.machines.runScheduledFlights(f.space, 1000, 10000);
  const sent = f.flights.filter(flight => flight.phase !== "docked");
  assert.equal(sent.length, 2);
  const expected = sent.map(f => [f.flightID, structuredClone(f.miningBeltReservation)]);
  assert.equal(f.runtime.persistence.checkpoint(1001), true);
  const loaded = stateStore.readState({ strict: true });
  for (const [id, reservation] of expected) assert.deepEqual(loaded.flights[id].miningBeltReservation, reservation);
  const restarted = createLivingUniverseRuntime(f.options);
  restarted._testing.setRuntimeStateForTest(loaded, 1001);
  const waiting = Object.values(loaded.flights).find(flight => flight.phase === "docked");
  restarted.machines.tickVirtual(f.space, restarted.plan.getRouteDefinition(waiting.routeID), waiting, 16001);
  assert.equal(waiting.phase, "docked");
  assert.equal(waiting.lastTransitionReason, "waiting-for-ore-system");
  for (const [id, reservation] of expected) {
    const flight = loaded.flights[id];
    restarted.machines.tickVirtual(f.space, restarted.plan.getRouteDefinition(flight.routeID), flight, flight.nextTransitionAtMs);
    assert.equal(flight.phase, "duty");
    assert.equal(flight.miningManifest.beltID, reservation.beltID, "arrival after reload cannot pick a new belt");
    assert.equal(flight.miningManifest.cycleNumber, reservation.cycleNumber);
  }
});

test("a pirate home trip keeps its saved belt when the ordinary trip preference points elsewhere", { skip }, () => {
  const f = fixture(2, 1), flight = f.flights[0], beltID = f.rocks[0].beltID;
  flight.phase = "virtual_duty_departure";
  flight.pirateMining = { resource: "ore" };
  flight.lowsecExpedition = { ownerID: "home-trip", status: "outbound", typeID: 0,
    site: { kind: "duty", systemID: flight.currentSystemID, dutyAnchorID: beltID, anchorID: beltID,
      resourceFamily: "ore" } };
  flight.miningBeltReservation = { routeID: f.route.routeID, systemID: flight.currentSystemID,
    beltID: f.rocks[1].beltID, cycleNumber: 1 };
  const route = { ...f.route, ...flight.lowsecExpedition.site, seedBaselines: true, yieldTypeIDs: undefined };
  const manifest = f.runtime.machines.ensureMiningManifest(flight, route, 1000);
  assert.equal(manifest.beltID, beltID, "the expedition owns the belt; ordinary spreading cannot change it at arrival");
  assert.equal(flight.miningBeltReservation, undefined, "an expedition cannot consume a stale ordinary reservation");
  assert.equal(f.runtime.persistence.checkpoint(1001), true);
  const loaded = stateStore.readState({ strict: true }), saved = loaded.flights[flight.flightID];
  assert.equal(saved.lowsecExpedition.site.dutyAnchorID, beltID);
  assert.equal(saved.miningManifest.beltID, beltID);
  // Reproduce the older generic-home drift on a loaded row: its actual
  // manifest, rather than the obsolete journey anchor, must exclude arrivals.
  saved.lowsecExpedition.site.dutyAnchorID = f.rocks[1].beltID;
  saved.lowsecExpedition.site.anchorID = f.rocks[1].beltID;
  const actor = world.actor("late-empire-pilot", { flightID: "late-empire-wing",
    profileID: loaded.actors[flight.actorIDs[0]].profileID });
  const waiting = world.flight("late-empire-wing", [actor], { routeID: f.route.routeID,
    resourceFamily: "ore", phase: "docked", materialized: false, currentNodeIndex: 0,
    direction: 1, nextTransitionAtMs: 16000, roleWorkContracts: structuredClone(flight.roleWorkContracts) });
  loaded.actors[actor.actorID] = actor; loaded.flights[waiting.flightID] = waiting;
  loaded.populationSize++;
  const restarted = createLivingUniverseRuntime(f.options);
  restarted._testing.setRuntimeStateForTest(loaded, 1001);
  restarted.machines.tickVirtual(f.space, f.route, waiting, 16000);
  assert.equal(waiting.phase, "virtual_duty_departure");
  assert.equal(waiting.miningBeltReservation.beltID, f.rocks[1].beltID);
  assert.equal(restarted.machines.ensureMiningManifest(saved, route, 16000).beltID, beltID);
  assert.equal(restarted.machines.completeVirtualMiningDuty(f.space, route, saved, 301000), true);
  assert.ok(saved.miningManifest.totalVolumeM3 > 0);
  assert.ok(Object.keys(saved.miningManifest.virtualMiningAccounting.byEntityID)
    .every(id => f.rocks.find(rock => rock.entityID === Number(id)).beltID === beltID));
});


test("a requested ore wing clears its first belt, skips a taken nearer belt, reloads en route and unloads one exact full hold", { skip }, () => {
  const nativeWorld = require("../src/space/worldData"), systemID = world.DEFAULT_SYSTEM_ID;
  const belts = nativeWorld.getAsteroidBeltsForSystem(systemID).slice(0, 4)
    .map((belt, i) => ({ ...belt, position: { x: [0, 10, 20, 1000][i] * 1e9, y: 0, z: 0 } }));
  const f = fixture(4, 2, belts), ledger = require("../src/services/mining/miningRuntimeState");
  const wrong = require("../src/services/inventory/itemTypeRegistry").resolveItemByName("Scordite").match;
  f.rocks[0].remainingQuantity = 3;
  const unrequested = { ...f.rocks[0], entityID: f.rocks[0].entityID + 100, yieldTypeID: wrong.typeID,
    unitVolume: wrong.volume, remainingQuantity: 17 };
  for (const rock of [...f.rocks, unrequested]) assert.equal(ledger.writePersistedSystemEntity(systemID, rock.entityID,
    { ...rock, originalQuantity: rock.remainingQuantity, originalRadius: 100 }), true);
  f.options.miningRuntimeState = ledger;
  f.options.miningOffGridCycleService.listOffGridMineables = query => Object.values(ledger.readPersistedSystemEntities(systemID))
    .filter(rock => f.rocks.some(row => row.entityID === rock.entityID) || rock.entityID === unrequested.entityID)
    .filter(rock => rock.remainingQuantity > 0 && (!query.beltID || Number(rock.beltID) === Number(query.beltID)));
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    marketDaemonClient: new Proxy({}, { get() { return () => { throw Error("FORBIDDEN_TEST_MARKET_ACCESS"); }; } }),
  });
  const economyState = world.buildEconomyState({ ready: true });
  economy._testing.setRuntimeStateForTest(economyState, 1);
  f.options.livingEconomyRuntime.notifyMiningArrival = economy.notifyMiningArrival;
  const runtime = createLivingUniverseRuntime(f.options);
  runtime._testing.setRuntimeStateForTest(f.state, 1);
  let flight = f.flights[0];
  flight.missionTypeID = f.rocks[0].yieldTypeID;
  flight.miningBeltReservation = { routeID: f.route.routeID, systemID, beltID: belts[0].itemID, cycleNumber: 1 };
  flight.phase = "virtual_duty_departure";
  flight.nextTransitionAtMs = 1000;
  const taken = f.flights[1];
  taken.phase = "duty";
  taken.miningManifest = { systemID, beltID: belts[1].itemID, resourceFamily: "ore", ore: [], completedAtMs: 0 };
  taken.nextTransitionAtMs = 1e12;
  assert.equal(stateStore.writeState(f.state, { force: true, fullRewrite: true }).success, true);
  runtime.machines.tickVirtual(f.space, f.route, flight, 1000);
  assert.equal(flight.miningManifest.beltID, belts[0].itemID);
  runtime.machines.tickVirtual(f.space, f.route, flight, flight.nextTransitionAtMs);
  assert.equal(ledger.readPersistedSystemEntities(systemID)[f.rocks[0].entityID].remainingQuantity, 0);
  assert.equal(flight.phase, "virtual_duty_departure", "a partial hold travels to another belt");
  assert.equal(flight.miningManifest.beltID, belts[2].itemID, "nearest free compatible belt, not the taken nearer belt or farther belt");
  assert.equal(flight.miningManifest.ore[0].quantity, 3);
  const cycleID = flight.miningManifest.cycleID, cursor = flight.miningManifest.virtualAccountedMs;
  const firstDepleted = flight.miningManifest.virtualMiningAccounting.depletedUnits;
  assert.equal(runtime.persistence.checkpoint(flight.nextTransitionAtMs - 1), true);
  const loaded = stateStore.readState({ strict: true });
  flight = loaded.flights[flight.flightID];
  assert.equal(flight.miningManifest.beltID, belts[2].itemID);
  assert.equal(flight.miningManifest.ore[0].quantity, 3);
  assert.equal(flight.miningManifest.cycleID, cycleID);
  const restarted = createLivingUniverseRuntime(f.options);
  restarted._testing.setRuntimeStateForTest(loaded, 1);
  const dispatch = require("../src/_secondary/miningBeltDispatch").createMiningBeltDispatch({
    belts: () => belts, route: () => f.route,
  });
  const pass = dispatch.createPass(Object.values(loaded.flights));
  assert.equal(pass.canUse({ ...f.route, dutyAnchorID: belts[2].itemID }, { flightID: "late-wing" }), false);
  assert.equal(pass.canUse({ ...f.route, dutyAnchorID: belts[0].itemID }, { flightID: "late-wing" }), true);
  restarted.machines.tickVirtual(f.space, f.route, flight, flight.nextTransitionAtMs);
  assert.equal(flight.phase, "duty");
  assert.equal(flight.miningManifest.virtualAccountedMs, cursor, "travel contributes no mining time or cargo");
  restarted.machines.tickVirtual(f.space, f.route, flight, flight.nextTransitionAtMs);
  assert.equal(flight.phase, "virtual_duty_return", "a full hold returns despite ore remaining in the second belt");
  const ore = structuredClone(flight.miningManifest.ore), volume = flight.miningManifest.totalVolumeM3;
  const actor = loaded.actors[flight.actorIDs[0]];
  const fitted = require("../src/space/npc/governance/fittedShipProfile").resolveActorFittedProfile(actor);
  assert.equal(volume, require("../src/space/npc/ambientTraffic/livingMiningDuty")
    .miningHoldCapacityM3(fitted, fitted.cargoCapacityM3));
  assert.ok(ledger.readPersistedSystemEntities(systemID)[f.rocks[2].entityID].remainingQuantity > 0);
  const accounting = flight.miningManifest.virtualMiningAccounting;
  const debited = f.rocks.reduce((sum, rock) => sum + rock.remainingQuantity -
    ledger.readPersistedSystemEntities(systemID)[rock.entityID].remainingQuantity, 0);
  assert.equal(debited, firstDepleted + accounting.depletedUnits);
  assert.equal(debited, ore[0].quantity, "this authored Venture has no waste or critical bonus; every held unit was debited once");
  assert.equal(ledger.readPersistedSystemEntities(systemID)[unrequested.entityID].remainingQuantity, 17);
  assert.equal(ledger.readPersistedSystemEntities(systemID)[f.rocks[1].entityID].remainingQuantity, f.rocks[1].remainingQuantity);
  assert.equal(ledger.readPersistedSystemEntities(systemID)[f.rocks[3].entityID].remainingQuantity, f.rocks[3].remainingQuantity);
  assert.ok(volume > 0 && actor.miningHold.ore.length > 0);
  restarted.machines.tickVirtual(f.space, f.route, flight, flight.nextTransitionAtMs);
  assert.equal(flight.phase, "docked");
  assert.deepEqual(actor.miningHold.ore, []);
  const deposit = economy._testing.getRuntimeState().miningDeposits[flight.miningManifest.depositID];
  assert.deepEqual(deposit.ore, ore);
  assert.equal(deposit.oreVolumeM3, volume);
  assert.equal(economy.notifyMiningArrival(flight, f.route.stationID, flight.nextTransitionAtMs), true);
  assert.equal(Object.keys(economy._testing.getRuntimeState().miningDeposits).length, 1, "arrival replay cannot duplicate cargo");
});

test("a cleared belt with no other suitable free belt follows the existing partial-load return", { skip }, () => {
  const f = fixture(1, 1), flight = f.flights[0];
  f.rocks[0].remainingQuantity = 1;
  const deposited = [];
  f.options.livingEconomyRuntime.notifyMiningArrival = returning => {
    deposited.push(structuredClone(returning.miningManifest.ore));
    returning.miningManifest.depositStatus = "delivered";
    return true;
  };
  f.runtime.machines.tickVirtual(f.space, f.route, flight, 1000);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, flight.nextTransitionAtMs);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, flight.nextTransitionAtMs);
  assert.equal(flight.phase, "virtual_duty_return");
  assert.equal(flight.miningManifest.ore[0].quantity, 1);
  assert.equal(f.rocks[0].remainingQuantity, 0);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, flight.nextTransitionAtMs);
  assert.equal(flight.phase, "docked");
  assert.equal(deposited[0][0].quantity, 1);
  assert.deepEqual(f.state.actors[flight.actorIDs[0]].miningHold.ore, []);
});
