"use strict";

require("./helpers/testEnv")({ testWorld: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
const bridge = require("../src/space/npc/ambientTraffic/manufacturerIndustryIdentityBridge");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const NOW = 1790938200000;
const PICKS = [
  [500010, 1000127, 60012568, 60012571], [500011, 1000138, 60013069, 60013060],
  [500012, 1000134, 60014944, 60014941], [500019, 1000162, 60014326, 60014329],
  [500020, 1000135, 60012859, 60012862],
];
const skip = reference.available ? false : reference.reason;

function fixture(pick, count = 10) {
  const [factionID, corporationID, hq, extra] = pick;
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const world = require("../src/space/worldData");
  const stations = [catalog.getFactionIndustryStation({ stationID: hq, corporationID, factionID }),
    catalog.getFactionIndustryStation({ stationID: extra, corporationID, factionID,
      selectedPirateIndustryStation: true, pirateFacility: true })];
  const actors = Array.from({ length: count }, (_, i) => ({ actorID: `living_actor_${factionID}_${String(i + 1).padStart(4, "0")}`,
    role: "manufacturer", factionID, corporationID, homeStationID: hq, homeSystemID: world.getStationByID(hq).solarSystemID,
    pilotSkills: [{ typeID: 3387, level: 3 }], stockDrawn: true, stockReservationID: `issued-fit-${i + 1}`,
    pilot: { characterID: factionID * 1000 + i + 1, characterName: `Worker ${i + 1}` } }));
  const state = stateStore.buildDefaultState();
  state.createdAtMs = NOW;
  bridge.syncAuthoritativeManufacturers(state, actors, { nowMs: NOW, stationByID: new Map(stations.map(s => [s.stationID, s])) });
  const options = { stations };
  const sync = (at = NOW + 1) => workforce.syncAuthoritativeManufacturers(state, actors, at, options);
  return { state, actors, stations, options, sync, hq, extra };
}

for (const pick of PICKS) test(`half-and-half preserves every identity and skill across durable restart: ${pick[0]}`, { skip }, () => {
  const f = fixture(pick);
  const original = Object.values(f.state.industryPilots).map(row => [row.pilotID, row.manufacturerIdentityID, row.corporationID, row.skills]);
  const homes = f.actors.map(row => [row.actorID, row.homeStationID, row.homeSystemID, row.stockReservationID]);
  const result = f.sync();
  assert.equal(result.created, 0, "only existing Manufacturer projections move");
  const rows = Object.values(f.state.industryPilots);
  assert.equal(rows.filter(row => row.stationID === f.hq).length, 5);
  assert.equal(rows.filter(row => row.stationID === f.extra).length, 5);
  assert.deepEqual(rows.map(row => [row.pilotID, row.manufacturerIdentityID, row.corporationID, row.skills]), original);
  assert.deepEqual(f.actors.map(row => [row.actorID, row.homeStationID, row.homeSystemID, row.stockReservationID]), homes,
    "ship/fit custody addresses, including mixed-flight haulers, remain at home");
  const workerIndex = workforce.createWorkerIndex(f.state);
  assert.equal(workerIndex.hasWorker(f.extra), true);
  const chosen = workforce.choosePilot(f.state, f.extra, "manufacturing");
  assert.equal(chosen.stationID, f.extra);
  assert.ok(rows.some(row => row.pilotID === chosen.pilotID));
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const projection = require("../src/space/npc/ambientTraffic/livingEconomyInspector").getIndustryProjection({
    state: f.state, catalog: Object.create(catalog, { STATIONS: { value: f.stations } }),
    factionStock: { state: "available", balances: [] },
  }, { factionID: pick[0], nowMs: NOW + 1 });
  assert.equal(projection.detail.manufacturers.filter(row => row.stationID === f.extra).length, 5);
  assert.equal(projection.detail.stations.find(row => row.stationID === f.extra).manufacturerCount, 5);
  assert.equal(projection.detail.stations.find(row => row.stationID === f.hq).manufacturerCount, 5);
  assert.equal(stateStore.writeState(f.state, { fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const restarted = stateStore.readState({ strict: true });
  const saved = JSON.stringify(restarted.industryPilots);
  f.actors.reverse();
  const again = workforce.syncAuthoritativeManufacturers(restarted, f.actors, NOW + 1000, f.options);
  assert.equal(again.created, 0);
  assert.equal(again.changed, false, "a changed actor order and old actor home cannot re-split the roster");
  assert.equal(JSON.stringify(restarted.industryPilots), saved);
  assert.deepEqual(restarted.industryJobs, {});
  assert.deepEqual(restarted.industryBlueprints, {}, "placement grants no blueprints");
});

test("an odd roster leaves the extra worker at its HQ and does not move a research-reserved worker", { skip }, () => {
  const f = fixture(PICKS[4], 11);
  const reservedID = Object.values(f.state.industryPilots).at(-1).pilotID;
  const pending = () => f.state.industryPilots[reservedID];
  pending().researchReservation = { reservationID: "project-1" };
  const first = f.sync();
  assert.equal(first.workplaceWaiting, 1);
  assert.equal(Object.values(f.state.industryPilots).filter(row => row.stationID === f.extra).length, 4);
  assert.equal(pending().pirateWorkplaceAssignment.status, "waiting");
  assert.equal(pending().industryWorkAvailability.schedulerEligible, false);
  const decision = structuredClone(pending().pirateWorkplaceAssignment);
  delete pending().researchReservation;
  f.sync(NOW + 2000);
  assert.equal(Object.values(f.state.industryPilots).filter(row => row.stationID === f.extra).length, 5);
  assert.equal(Object.values(f.state.industryPilots).filter(row => row.stationID === f.hq).length, 6);
  assert.equal(pending().pirateWorkplaceAssignment.decidedAtMs, decision.decidedAtMs);
  assert.equal(pending().industryWorkAvailability.schedulerEligible, true);
});

test("a job must complete before its Manufacturer moves; waiting blocks new work and indexes jobs once", { skip }, () => {
  const f = fixture(PICKS[2]);
  const rows = Object.values(f.state.industryPilots), moving = rows.at(-1);
  const job = { jobID: "job-current", pilotID: moving.pilotID, manufacturerIdentityID: moving.manufacturerIdentityID,
    stationID: f.hq, corporationID: moving.corporationID, activityGroup: "manufacturing", status: "running" };
  f.state.industryJobs = Object.fromEntries(Array.from({ length: 5000 }, (_, i) => [`finished-${i}`, { jobID: `finished-${i}`, status: "completed" }]));
  f.state.industryJobs[job.jobID] = job;
  const current = () => f.state.industryPilots[moving.pilotID];
  const initial = f.sync();
  assert.equal(initial.workplaceWork.jobsVisited, 5001, "one scan for all five moves, including unrelated history");
  assert.equal(current().stationID, f.hq);
  assert.equal(current().pirateWorkplaceAssignment.status, "waiting");
  assert.equal(workforce.collectPilotCapacity(f.state, "manufacturing", f.hq).candidates.some(c => c.pilot.pilotID === moving.pilotID), false);
  assert.equal(f.sync(NOW + 10).changed, false, "waiting is idempotent too");
  job.status = "output_pending";
  f.sync(NOW + 20);
  assert.equal(current().stationID, f.hq, "even overdue output must settle at the old station");
  job.status = "completed";
  job.completedAtMs = NOW + 30;
  f.sync(NOW + 31);
  assert.equal(current().stationID, f.extra);
  assert.equal(job.stationID, f.hq, "the completion/output address never follows the worker");
  assert.equal(f.sync(NOW + 40).workplaceWork.jobsVisited, 0, "no extra history scan after migration");
});

test("live permission revocation postpones a move and a removed facility cannot use a cached profile", { skip }, () => {
  const f = fixture(PICKS[0]);
  f.options.authorizeWorkplace = () => false;
  f.sync();
  assert.equal(Object.values(f.state.industryPilots).filter(p => p.stationID === f.extra).length, 0);
  f.options.authorizeWorkplace = () => true;
  f.sync();
  f.options.stations = f.stations.filter(s => s.stationID !== f.extra);
  f.sync();
  assert.equal(workforce.createWorkerIndex(f.state).hasWorker(f.extra), false);
  assert.equal(workforce.choosePilot(f.state, f.extra, "manufacturing"), null);
});

test("failed saves never update actor workplaces; a restart repairs the projection after a durable move", { skip }, () => {
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const { createCorporationStockLedger } = require("../src/space/npc/ambientTraffic/livingCorporationStock");
  for (const failure of ["write", "flush"]) {
    const f = fixture(PICKS[4]);
    const ledger = createCorporationStockLedger();
    ledger.factionAccess.configure({ corporateTerritories: { rules: { empireTerritoryRevision: 1 }, corporations: [
      { corporationID: PICKS[4][1], bases: [{ stationID: f.hq, systemID: f.stations[0].systemID, kind: "headquarters" }] },
    ] } });
    let failing = true, calls = 0;
    const store = { ...stateStore,
      writeState: (...args) => failing && failure === "write" ? { success: false, errorMsg: "fixture-write-failure" } : stateStore.writeState(...args),
      flushDurably: () => failing && failure === "flush" ? { success: false, errorMsg: "fixture-flush-failure" } : stateStore.flushDurably(),
    };
    const runtime = createLivingEconomyRuntime({ stateStore: store, corporationStockLedger: ledger });
    runtime._testing.setRuntimeStateForTest(f.state, NOW);
    runtime._testing.setFreightAdaptersForTest({ syncManufacturerWorkplaces(updates) {
      calls++;
      const saved = stateStore.readState({ strict: true });
      for (const update of updates) assert.equal(Object.values(saved.industryPilots)
        .find(row => row.authoritativeActorID === update.actorID).stationID, update.stationID);
      // Simulate a stop after the economy checkpoint and before actor saving.
    } });
    runtime.syncManufacturerActors(f.actors, NOW + 1);
    assert.equal(calls, 0, `${failure} failure must not move the population projection`);
    assert.ok(f.actors.every(actor => actor.manufacturerWorkplaceStationID === undefined));
    failing = false;
    runtime.syncManufacturerActors(f.actors, NOW + 2);
    assert.equal(calls, 1);
    const saved = stateStore.readState({ strict: true });
    const savedRows = JSON.stringify(saved.industryPilots);
    const restarted = createLivingEconomyRuntime({ corporationStockLedger: ledger });
    restarted._testing.setRuntimeStateForTest(saved, NOW + 3);
    restarted._testing.setFreightAdaptersForTest({ syncManufacturerWorkplaces(updates) {
      for (const update of updates) {
        const actor = f.actors.find(row => row.actorID === update.actorID);
        actor.manufacturerWorkplaceStationID = update.stationID;
        actor.manufacturerWorkplaceSystemID = update.systemID;
      }
    } });
    const repaired = restarted.syncManufacturerActors(f.actors, NOW + 4);
    assert.equal(repaired.created, 0);
    assert.equal(repaired.changed, false);
    assert.equal(JSON.stringify(saved.industryPilots), savedRows);
    assert.equal(f.actors.filter(actor => actor.manufacturerWorkplaceStationID === f.extra).length, 5);
    assert.equal(restarted.syncManufacturerActors(f.actors, NOW + 5).workplaceActorUpdates.length, 0);
  }
});

test("a mixed Manufacturer flight saves and reloads each durable workplace, repairing contracts independently of actors", { skip }, () => {
  const f = fixture(PICKS[4], 4);
  const universeStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  let reads = 0, port;
  const economy = createLivingEconomyRuntime({ stateStore: { ...stateStore,
    readState(...args) { reads++; return stateStore.readState(...args); } } });
  const config = { ...require("../src/config"), livingUniverseCorporationStockEnabled: false,
    livingConflictEnabled: false, xEveEnabled: false };
  const create = () => createLivingUniverseRuntime({ config,
    log: { info() {}, warn() {}, error() {}, debug() {} },
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
      getManufacturerWorkplaces: () => economy.getManufacturerWorkplaces(),
      tick(_state, _now, options) { port = options; }, getNextWakeAtMs: now => now + 1000,
      isEventProductionPaused: () => false },
  });
  const universe = universeStore.buildDefaultState();
  universe.createdAtMs = NOW;
  const flight = { flightID: "mixed-manufacturers", family: "hauler", routeID: "mixed-route", phase: "docked",
    actorIDs: f.actors.map(actor => actor.actorID), homeStationID: f.hq,
    currentSystemID: f.stations[0].systemID, nextTransitionAtMs: NOW + 10000 };
  for (const actor of f.actors) actor.flightID = flight.flightID;
  universe.actors = Object.fromEntries(f.actors.map(actor => [actor.actorID, actor]));
  universe.flights = { [flight.flightID]: flight };
  const route = { routeID: flight.routeID, kind: "network", systemIDs: f.stations.map(s => s.systemID),
    endpointStationIDs: [f.hq, f.extra] };
  const homes = f.actors.map(actor => [actor.actorID, actor.homeStationID, actor.homeSystemID, actor.stockReservationID]);
  let runtime = create(); runtime._testing.setRuntimeStateForTest(universe, NOW);
  runtime._testing.setRouteDefinitionsForTest([route]);
  runtime.pass.dispatchEconomy({}, NOW + 1);
  port.syncManufacturerWorkplaces(f.sync().workplaceActorUpdates);
  f.options.workplaceProjectionMatches = port.manufacturerWorkplaceMatches;
  assert.equal(f.sync(NOW + 2).workplaceActorUpdates.length, 0);
  const expected = structuredClone(flight.roleWorkContracts.manufacturer);
  assert.equal(expected.stationID, undefined);
  assert.equal(Object.values(expected.workplacesByActorID).filter(row => row.stationID === f.hq).length, 2);
  assert.equal(Object.values(expected.workplacesByActorID).filter(row => row.stationID === f.extra).length, 2);
  const extraActor = f.actors.find(actor => actor.manufacturerWorkplaceStationID === f.extra);
  flight.roleWorkContracts.manufacturer.workplacesByActorID[extraActor.actorID].stationID = f.hq;
  const repair = f.sync(NOW + 3);
  assert.equal(repair.changed, false, "durable workforce and actor fields already agree");
  assert.deepEqual(repair.workplaceActorUpdates.map(row => row.actorID), [extraActor.actorID]);
  port.syncManufacturerWorkplaces(repair.workplaceActorUpdates);
  assert.deepEqual(flight.roleWorkContracts.manufacturer, expected);
  assert.equal(stateStore.writeState(f.state, { fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(universeStore.writeState(universe, { fullRewrite: true }).success, true);
  assert.equal(universeStore.flushDurably().success, true);
  const reloaded = universeStore.readState({ strict: true });
  runtime = create(); runtime._testing.setRuntimeStateForTest(reloaded, NOW + 4);
  runtime._testing.setRouteDefinitionsForTest([route]);
  runtime._testing.recoverLoadedState(reloaded, NOW + 4);
  assert.deepEqual(reloaded.flights[flight.flightID].roleWorkContracts.manufacturer, expected);
  // The same durable authority also repairs a stale population checkpoint.
  reloaded.actors[extraActor.actorID].manufacturerWorkplaceStationID = f.hq;
  reloaded.flights[flight.flightID].roleWorkContracts.manufacturer = { kind: "station_manufacturing", stationID: f.hq };
  runtime._testing.recoverLoadedState(reloaded, NOW + 5);
  assert.equal(reloaded.actors[extraActor.actorID].manufacturerWorkplaceStationID, f.extra);
  assert.deepEqual(reloaded.flights[flight.flightID].roleWorkContracts.manufacturer, expected);
  assert.equal(reads, 1, "startup shares one economy snapshot rather than reading per actor or flight");
  assert.deepEqual(Object.values(reloaded.actors).map(actor =>
    [actor.actorID, actor.homeStationID, actor.homeSystemID, actor.stockReservationID]), homes);
});

test("a destroyed Manufacturer keeps its identity, flight and workplace, waits for a finite fit and returns to work", { skip }, () => {
  const f = fixture(PICKS[4], 4);
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
  const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
  const universeStore = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const hull = catalog.GOODS.find(good => good.name === "Mammoth");
  assert.ok(hull, "author the test hull by item name");
  for (const update of f.sync().workplaceActorUpdates) Object.assign(
    f.actors.find(actor => actor.actorID === update.actorID),
    { manufacturerWorkplaceStationID: update.stationID, manufacturerWorkplaceSystemID: update.systemID });
  const victim = f.actors.find(actor => actor.manufacturerWorkplaceStationID === f.extra);
  const workforceBefore = Object.values(f.state.industryPilots).map(row =>
    [row.pilotID, row.manufacturerIdentityID, row.stationID, row.pirateWorkplaceAssignment, row.skills]);
  const identityBefore = [victim.actorID, structuredClone(victim.pilot), victim.manufacturerIdentityID,
    victim.homeStationID, victim.homeSystemID];
  let losses = 0, draws = 0;
  const universe = universeStore.buildDefaultState();
  const flight = { flightID: "manufacturer-death", actorIDs: f.actors.map(actor => actor.actorID),
    family: "hauler", phase: "duty", currentSystemID: f.stations[1].systemID,
    materialized: true, entityIDs: f.actors.map((actor, i) => 900000 + i) };
  f.actors.forEach((actor, i) => Object.assign(actor, { flightID: flight.flightID,
    liveEntityID: flight.entityIDs[i], shipTypeID: hull.typeID }));
  universe.actors = Object.fromEntries(f.actors.map(actor => [actor.actorID, actor]));
  universe.flights = { [flight.flightID]: flight };
  const stockRows = new Map();
  const deployments = createDeploymentStock({ read: (key, fallback) => stockRows.get(key) || fallback,
    write: (key, row) => { stockRows.set(key, structuredClone(row)); return true; } });
  const ledger = { deployments: { ...deployments, lose(details) { losses++; return deployments.lose(details); } } };
  const items = [{ typeID: hull.typeID, quantity: 1 }];
  assert.equal(deployments.credit({ corporationID: victim.corporationID, stationID: victim.homeStationID,
    token: "manufacturer-original-delivery", items }).success, true);
  const lostToken = victim.stockReservationID;
  const original = { corporationID: victim.corporationID, stationID: victim.homeStationID,
    actorID: victim.actorID, shipTypeID: hull.typeID, token: lostToken, items };
  assert.equal(deployments.reserve(original).success, true);
  assert.equal(deployments.issue(original).success, true);
  const supply = createDeploymentSupply({ getLedger: () => ledger, markActorDirty() {},
    getReserveDepth: () => 2, getSkillTier: () => "", resolveFit: () => ({ items }) });
  const runtime = createLivingUniverseRuntime({
    config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: true, livingConflictEnabled: false },
    corporationStockLedger: ledger,
    deploymentSupply: { ...supply, draw(...args) { draws++; return supply.draw(...args); } },
    livingEconomyRuntime: { registerReplacementLoss: () => [], actorCarriesFreight: () => false,
      getFlightCargo: () => [], registerSalvageOpportunity() {} },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  runtime._testing.setRuntimeStateForTest(universe, NOW);
  // Owner's 3 Oct capsuleer decision (merged C@7f56313b): settle the
  // original issue now, then wait to board finite stock. Surviving flight
  // members stay at work instead of teleporting home with the casualty.
  const loss = { nowMs: NOW + 1, entityID: victim.liveEntityID,
    systemID: flight.currentSystemID, lossID: "manufacturer-workplace-death" };
  assert.equal(runtime.machines.recordShipDestruction(victim, "physical", loss), true);
  assert.equal(losses, 1); assert.equal(draws, 0);
  assert.equal(deployments.getIssue(victim.corporationID, lostToken).status, "lost");
  const clone = runtime.capsuleers.get(victim);
  assert.equal(clone.homeStationID, victim.homeStationID);
  runtime.capsuleers.tick(clone.readyAtMs + 1, { budgetMs: 1000 });
  assert.equal(draws, 1);
  assert.equal(runtime.capsuleers.get(victim).blocker, "CAPSULEER_WAITING_FOR_FINITE_FIT");
  assert.equal(victim.stockDrawn, false);
  assert.equal(deployments.get(victim.corporationID).bases[victim.homeStationID][hull.typeID], 0);
  assert.equal(runtime.machines.recordShipDestruction(victim, "physical", loss), false);
  assert.equal(losses, 1); assert.equal(draws, 1);
  assert.equal(victim.awaitingStockShipTypeID, hull.typeID);
  assert.equal(victim.losses, 1);
  assert.deepEqual([victim.actorID, victim.pilot, victim.manufacturerIdentityID,
    victim.homeStationID, victim.homeSystemID], identityBefore);
  assert.equal(victim.flightID, flight.flightID);
  assert.equal(victim.currentSystemID, victim.homeSystemID);
  assert.equal(flight.phase, "duty");
  assert.equal(flight.currentSystemID, f.stations[1].systemID);
  // A finite fit arrives at the frozen home: board it, fly back, and resume at
  // the same workplace without a second loss or a second fit.
  assert.equal(deployments.credit({ corporationID: victim.corporationID, stationID: victim.homeStationID,
    token: "manufacturer-replacement-delivery", items }).success, true);
  let at = clone.readyAtMs + 2;
  runtime.capsuleers.wake(victim, at);
  for (; at < clone.readyAtMs + 3_600_000 && runtime.capsuleers.active(victim); at += 1000) {
    runtime.capsuleers.tick(at, { budgetMs: 1000 });
  }
  assert.equal(runtime.capsuleers.active(victim), false, runtime.capsuleers.get(victim)?.blocker);
  assert.equal(losses, 1); assert.equal(draws, 2);
  assert.equal(victim.stockDrawn, true);
  assert.equal(deployments.getIssue(victim.corporationID, victim.stockReservationID).status, "issued");
  assert.equal(victim.capsuleerRecovery, undefined);
  assert.equal(victim.currentSystemID, f.stations[1].systemID, "the clone flies to its workplace");
  assert.equal(victim.flightID, flight.flightID);
  assert.deepEqual([victim.actorID, victim.pilot, victim.manufacturerIdentityID,
    victim.homeStationID, victim.homeSystemID], identityBefore);
  // This fixture's flight is on duty with no docked berth, so the pilot waits
  // detached at its workplace; docking there re-attaches it (fast-lane test).
  assert.deepEqual([victim.capsuleerDetached?.stationID, victim.capsuleerDetached?.workplace], [f.extra, true]);
  f.sync(NOW + 2);
  assert.deepEqual(Object.values(f.state.industryPilots).map(row =>
    [row.pilotID, row.manufacturerIdentityID, row.stationID, row.pirateWorkplaceAssignment, row.skills]), workforceBefore);
  assert.equal(stateStore.writeState(f.state, { fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const restarted = stateStore.readState({ strict: true });
  workforce.syncAuthoritativeManufacturers(restarted, f.actors, NOW + 3, f.options);
  assert.deepEqual(Object.values(restarted.industryPilots).map(row =>
    [row.pilotID, row.manufacturerIdentityID, row.stationID, row.pirateWorkplaceAssignment, row.skills]), workforceBefore);
});

test("a retirement replacement inherits its predecessor's durable factory before new hires fill the shortage", { skip }, () => {
  const workplaces = require("../src/space/npc/ambientTraffic/livingPirateManufacturerWorkplaces");
  const f = fixture(PICKS[4]);
  f.sync();
  const retired = f.actors[0]; // Removing an HQ worker must not move an extra-factory survivor.
  const retiredRow = Object.values(f.state.industryPilots).find(row => row.authoritativeActorID === retired.actorID);
  assert.equal(retiredRow.stationID, f.hq);
  const previousAssignment = structuredClone(retiredRow.pirateWorkplaceAssignment);
  const survivorWorkplaces = f.actors.slice(1).map(actor => [actor.actorID,
    Object.values(f.state.industryPilots).find(row => row.authoritativeActorID === actor.actorID).stationID]);
  f.actors.shift();
  f.sync(NOW + 1);
  const current = () => Object.values(f.state.industryPilots).filter(row => row.countsAsPopulation !== false);
  assert.equal(current().filter(row => row.stationID === f.hq).length, 4);
  assert.equal(current().filter(row => row.stationID === f.extra).length, 5);
  const retirement = { operationID: "manufacturer-retirement", manufacturerPredecessors:
    workplaces.retirementManufacturers([retired]), replacement: { actorIDs: [], status: "pending_stock" } };
  const replacement = { ...structuredClone(retired), actorID: "replacement-manufacturer",
    pilot: { characterID: retired.pilot.characterID + 100, characterName: "Replacement worker" },
    manufacturerIdentityID: undefined, authoritativeManufacturerID: undefined,
    // A new pilot must not retain the retired actor's cached character projection.
    authoritativeCharacterID: undefined,
    retirementReplacementOperationID: retirement.operationID, stockReservationID: "replacement-fit" };
  workplaces.linkReplacementWorkplaces(retirement, [replacement]);
  workplaces.linkReplacementWorkplaces(retirement, [replacement]);
  assert.equal(retirement.replacement.manufacturerWorkplaceInheritances.length, 1, "link replay is idempotent");
  f.actors.push(replacement);
  const inherited = f.sync(NOW + 2);
  assert.equal(inherited.created, 1);
  let row = current().find(worker => worker.authoritativeActorID === replacement.actorID);
  assert.equal(row.characterID, replacement.pilot.characterID);
  assert.notEqual(row.pilotID, retiredRow.pilotID, "a successor is a new workforce identity");
  assert.equal(f.state.industryPilots[retiredRow.pilotID].countsAsPopulation, false,
    "the predecessor remains durable inheritance history");
  assert.equal(row.stationID, f.hq);
  assert.equal(row.pirateWorkplaceAssignment.inheritedFromActorID, retired.actorID);
  assert.equal(row.pirateWorkplaceAssignment.decidedAtMs, previousAssignment.decidedAtMs);
  assert.equal(replacement.homeStationID, retired.homeStationID);
  assert.equal(replacement.stockReservationID, "replacement-fit");
  assert.deepEqual(f.actors.filter(actor => actor !== replacement).map(actor => [actor.actorID,
    current().find(worker => worker.authoritativeActorID === actor.actorID).stationID]), survivorWorkplaces);
  assert.equal(current().filter(worker => worker.stationID === f.hq).length, 5);
  assert.equal(current().filter(worker => worker.stationID === f.extra).length, 5);
  assert.equal(stateStore.writeState(f.state, { fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const restarted = stateStore.readState({ strict: true });
  workforce.syncAuthoritativeManufacturers(restarted, f.actors, NOW + 3, f.options);
  row = Object.values(restarted.industryPilots).find(worker => worker.authoritativeActorID === replacement.actorID);
  assert.equal(row.stationID, f.hq); assert.equal(row.pirateWorkplaceAssignment.inheritedFromActorID, retired.actorID);
  // A genuinely additional hire fills the extra factory's shortage at twelve.
  for (const index of [1, 2]) f.actors.push({ ...structuredClone(replacement),
    actorID: `additional-manufacturer-${index}`, pilot: { characterID: replacement.pilot.characterID + index,
      characterName: `Additional worker ${index}` }, manufacturerIdentityID: undefined, authoritativeManufacturerID: undefined,
    authoritativeCharacterID: undefined,
    manufacturerWorkplacePredecessorActorID: undefined, retirementReplacementOperationID: undefined });
  assert.equal(f.sync(NOW + 4).created, 2, "additional hires also have independent workforce identities");
  assert.equal(current().filter(worker => worker.stationID === f.hq).length, 6);
  assert.equal(current().filter(worker => worker.stationID === f.extra).length, 6);
});

test("a missing retirement workplace stays blocked across restart instead of choosing another factory", { skip }, () => {
  const f = fixture(PICKS[4], 1);
  Object.assign(f.actors[0], { manufacturerWorkplacePredecessorActorID: "missing-retiree",
    retirementReplacementOperationID: "missing-retirement" });
  const first = f.sync();
  assert.equal(first.workplaceActorUpdates.length, 0);
  const row = Object.values(f.state.industryPilots)[0];
  assert.equal(row.pirateWorkplaceAssignment, undefined);
  assert.equal(row.industryWorkAvailability.blocker, "WORKPLACE_INHERITANCE_SOURCE_MISSING");
  assert.equal(row.industryWorkAvailability.schedulerEligible, false);
  assert.equal(f.sync(NOW + 1).changed, false, "the pending inheritance does not create a save loop");
  assert.equal(stateStore.writeState(f.state, { fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const restarted = stateStore.readState({ strict: true });
  assert.equal(workforce.syncAuthoritativeManufacturers(restarted, f.actors, NOW + 2, f.options).changed, false);
  assert.equal(Object.values(restarted.industryPilots)[0].pirateWorkplaceAssignment, undefined);
});

test("population reconciliation persists each Manufacturer predecessor before retiring and replacing its flight", { skip }, () => {
  const f = fixture(PICKS[4], 0);
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const runtime = createLivingUniverseRuntime({
    config: { ...require("../src/config"), livingUniverseCorporationStockEnabled: false, livingConflictEnabled: false },
    livingEconomyRuntime: { getAllocationRetirementBlockers: () => [], shouldHoldReplacementFlight: () => false },
    log: { info() {}, warn() {}, error() {}, debug() {} },
  });
  const planned = runtime.plan.buildPopulationPlan(1000, NOW);
  const manufacturers = Object.values(planned.actors).filter(actor => actor.role === "manufacturer" &&
    actor.corporationID === PICKS[4][1]);
  assert.ok(manufacturers.length >= 2);
  workforce.syncAuthoritativeManufacturers(f.state, manufacturers, NOW, f.options);
  const rows = Object.values(f.state.industryPilots);
  const retiringFlightIDs = new Set([rows.find(row => row.stationID === f.hq), rows.find(row => row.stationID === f.extra)]
    .map(row => planned.actors[row.authoritativeActorID].flightID));
  const expectedWorkplaces = new Map(rows.filter(row => retiringFlightIDs.has(planned.actors[row.authoritativeActorID].flightID))
    .map(row => [row.authoritativeActorID, row.stationID]));
  // Mark the actual generated flights for retirement; all other flights remain reusable.
  for (const flightID of retiringFlightIDs) planned.flights[flightID].retirementOperationID = `retire:${flightID}`;
  const first = runtime.plan.reconcilePopulationPlan(planned, 1000, NOW + 1).state;
  const retirements = Object.values(first.retirements);
  assert.equal(retirements.length, retiringFlightIDs.size);
  for (const retirement of retirements) {
    assert.equal(retirement.manufacturerPredecessors.length, retirement.outgoingActorIDs.length);
    assert.ok(retirement.manufacturerPredecessors.every(actor => expectedWorkplaces.has(actor.actorID)));
    retirement.state = "equipment_returned";
    retirement.equipmentSettledAtMs = NOW + 2;
    retirement.heldEquipment.forEach(row => { row.status = "returned"; });
  }
  const replacementState = runtime.plan.reconcilePopulationPlan(first, 1000, NOW + 3).state;
  const successors = Object.values(replacementState.actors).filter(actor => actor.manufacturerWorkplacePredecessorActorID);
  assert.equal(successors.length, expectedWorkplaces.size);
  assert.deepEqual(new Set(successors.map(actor => actor.manufacturerWorkplacePredecessorActorID)),
    new Set(expectedWorkplaces.keys()));
  assert.ok(successors.every(actor => actor.stockGrantEligible === false));
  const activeManufacturers = Object.values(replacementState.actors).filter(actor => actor.role === "manufacturer" &&
    actor.corporationID === PICKS[4][1]);
  workforce.syncAuthoritativeManufacturers(f.state, activeManufacturers, NOW + 4, f.options);
  for (const actor of successors) {
    const row = Object.values(f.state.industryPilots).find(worker => worker.authoritativeActorID === actor.actorID);
    assert.equal(row.stationID, expectedWorkplaces.get(actor.manufacturerWorkplacePredecessorActorID));
    const record = replacementState.retirements[actor.retirementReplacementOperationID];
    assert.ok(record.replacement.manufacturerWorkplaceInheritances.some(link => link.actorID === actor.actorID &&
      link.predecessorActorID === actor.manufacturerWorkplacePredecessorActorID));
  }
});
