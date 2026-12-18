"use strict";

// Faction freight moves on real haulers only: a flight must open with a pilot whose
// role is "hauler", because cargo custody (getActorCargo) exists on that role and no
// other. An escort wing (family "convoy", roles escort), a shuttle, a courier and a
// market-operator flight used to be assigned freight that no hull could hold.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { createFactionLogistics, hasCargoHauler } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const livingEconomyRuntime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining] = EMPLOYERS;
const nowMs = 100 * 3600000;

function fixture() {
  const rows = new Map();
  const allowed = (e, stationID) => e.factionID === mining.factionID && [10, 30].includes(stationID);
  const access = { active: () => true, stations: () => [], authorize: allowed, authorizeTransport: allowed };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush: () => {}, ...access,
  });
  const catalog = { PROCUREMENT_INPUT_GOODS: [], getTargetQuantity: () => 0,
    getStation: stationID => ({ stationID, systemID: stationID }), getFactionIndustryStation: base => ({ ...base }),
    getGood: typeID => ({ typeID, name: `fixture-${typeID}`, priceAnchor: 1, volume: 1, shipmentQuantity: 100 }) };
  const routePlanner = {
    buildRouteSpec: (source, destination) => ({ routeID: `${source.stationID}-${destination.stationID}`,
      endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }),
    getEstimatedTravelMinutes: () => 5,
    chooseForFlight: (_flight, stationID, opportunities) => {
      const best = opportunities.find(row => row.sourceStation.stationID === stationID);
      return best ? { ...best, quantity: Math.min(5, best.sourceAvailable, best.destinationNeeded),
        cargoVolume: 5, capacityM3: 5, capacityUtilization: 1, logisticsProfile: { logisticsClass: "bulk" } } : null;
    },
    chooseRepositionForFlight: () => null,
  };
  const state = { jobs: {}, metrics: {} };
  const actor = (actorID, role) => ({ actorID, role, corporationID: mining.corporationID });
  const livingState = { actors: {
    e1: actor("e1", "escort"), e2: actor("e2", "escort"), s1: actor("s1", "shuttle"),
    c1: actor("c1", "courier"), m1: actor("m1", "market_operator"), h1: actor("h1", "hauler"), h2: actor("h2", "hauler"),
  }, flights: {} };
  const flight = (flightID, family, actorIDs) => { livingState.flights[flightID] = { flightID, family, actorIDs,
    homeCorporationID: mining.corporationID, phase: "docked", stationID: 10 }; };
  let serial = 0;
  const services = { catalog, routePlanner, getLedger: () => ({ factionResources: pool, factionAccess: access }),
    getState: () => state, persist: () => true, markJob: () => {}, markFlight: () => {},
    getDockedStationID: f => f.stationID, getFlightLogisticsProfile: () => ({}),
    assignRoute: () => true, startReposition: () => false,
    completeJob: (job, f, status) => { job.status = status; if (f) f.freightJobID = null; },
    allocateJobID: () => `job-${++serial}`, getMaxActiveJobs: () => 50, getMaxJobsPerPulse: () => 50,
    requirements: () => [{ corporationID: mining.corporationID, stationID: 30, typeID: 1, remainingQuantity: 50 }],
    resolveFit: () => null };
  pool.credit({ corporationID: mining.corporationID, stationID: 10, token: "seed", items: [{ typeID: 1, quantity: 500 }] });
  return { state, livingState, services, flight };
}

test("the guard: a hauler at the front of the roster passes; escorts, shuttles, couriers, market operators do not", () => {
  const f = fixture();
  f.flight("escortWing", "convoy", ["e1", "e2"]);
  f.flight("shuttles", "hauler", ["s1"]);
  f.flight("couriers", "hauler", ["c1", "m1", "s1"]);
  f.flight("freighters", "hauler", ["h1", "h2"]);
  f.flight("escortedFreight", "convoy", ["h1", "e1"]);
  const ok = id => hasCargoHauler(f.livingState.flights[id], f.livingState);
  assert.equal(ok("escortWing"), false);
  assert.equal(ok("shuttles"), false);
  assert.equal(ok("couriers"), false);
  assert.equal(ok("freighters"), true);
  assert.equal(ok("escortedFreight"), true, "a convoy that opens with its freighter is a real hauler flight");
});

test("only the hauler flight is assigned, the others are counted, and the cargo is aboard that hauler", async () => {
  const f = fixture();
  f.flight("a-escort", "convoy", ["e1", "e2"]);
  f.flight("b-shuttle", "hauler", ["s1"]);
  f.flight("c-courier", "hauler", ["c1", "m1"]);
  f.flight("d-haul", "hauler", ["h1", "h2"]);
  await createFactionLogistics(f.services).plan(f.livingState, nowMs);
  const jobs = Object.values(f.state.jobs);
  assert.ok(jobs.length > 0);
  assert.deepEqual([...new Set(jobs.map(job => job.assignedFlightID))], ["d-haul"]);
  assert.equal(f.livingState.flights["a-escort"].freightJobID, undefined);
  assert.equal(f.livingState.flights["b-shuttle"].freightJobID, undefined);
  assert.equal(f.state.metrics.freightFlightsWithoutHauler, 3);

  // Cargo really aboard the hauler's custody, and on no other pilot.
  const runtime = livingEconomyRuntime.createLivingEconomyRuntime();
  const economy = stateStore.buildDefaultState();
  economy.jobs[jobs[0].jobID] = { ...jobs[0], status: "in_transit" };
  runtime._testing.setRuntimeStateForTest(economy);
  const flight = f.livingState.flights["d-haul"];
  const aboard = runtime.getActorCargo(f.livingState.actors.h1, flight);
  assert.ok(aboard.length > 0 && aboard[0].quantity > 0, "the front hauler holds the manifest");
  assert.deepEqual(runtime.getActorCargo(f.livingState.actors.e1, flight), [], "an escort holds nothing");
});

test("with no hauler flight at all nothing is assigned", async () => {
  const f = fixture();
  f.flight("a-escort", "convoy", ["e1", "e2"]);
  f.flight("b-shuttle", "hauler", ["s1"]);
  await createFactionLogistics(f.services).plan(f.livingState, nowMs);
  assert.equal(Object.keys(f.state.jobs).length, 0);
  assert.equal(f.state.metrics.freightFlightsWithoutHauler, 2);
});

test("legacy carrier recovery returns the exact source debit once, including a restart before the closed job saves", () => {
  const f = fixture();
  f.flight("legacy-escort", "convoy", ["e1", "e2"]);
  const pool = f.services.getLedger().factionResources;
  const job = { jobID: "legacy-job", factionLogistics: true, status: "in_transit",
    corporationID: mining.corporationID, factionID: mining.factionID, assignedFlightID: "legacy-escort",
    sourceStationID: 10, destinationStationID: 30, typeID: 1, quantity: 5, sourceReservationStatus: "applied" };
  const oldJob = structuredClone(job);
  f.state.jobs[job.jobID] = job;
  f.livingState.flights["legacy-escort"].freightJobID = job.jobID;
  pool.transfer({ corporationID: job.corporationID, token: job.jobID, stationID: 10,
    destinationStationID: 30, items: [{ typeID: 1, quantity: 5 }] });
  assert.equal(pool.available(mining.factionID, 1, 10), 495);
  let saves = 0;
  f.services.persist = () => ++saves !== 2; // source return succeeds; final job checkpoint fails
  const freight = createFactionLogistics(f.services);
  assert.equal(freight.recoverCarriers(f.livingState, nowMs), false);
  assert.equal(pool.available(mining.factionID, 1, 10), 500);
  const receiptID = pool.getOperation(job.corporationID, job.jobID).transferCancellation.receiptID;
  f.state.jobs[job.jobID] = oldJob; // disk still has its old active job
  f.services.persist = () => true;
  assert.equal(freight.recoverCarriers(f.livingState, nowMs + 1), true);
  const recovered = f.state.jobs[job.jobID];
  assert.equal(recovered.status, "cancelled");
  assert.equal(recovered.failureReason, "legacy-freight-assignment-without-hauler");
  assert.equal(recovered.carrierRecovery.receiptID, receiptID);
  freight.recoverCarriers(f.livingState, nowMs + 2);
  freight.reconcile(f.livingState, nowMs + 3);
  assert.equal(pool.available(mining.factionID, 1, 10), 500);
  assert.equal(pool.available(mining.factionID, 1, 30), 0);
  assert.equal(f.livingState.flights["legacy-escort"].freightJobID, null);
});

test("recovery does not refund a missing flight, a modern carrier casualty, or a job with no source receipt", () => {
  const f = fixture();
  f.flight("legacy", "convoy", ["e1"]);
  for (const [id, extra] of [["missing", { assignedFlightID: "gone" }],
    ["modern", { assignedFlightID: "legacy", carrierRuleVersion: 1 }], ["unproven", { assignedFlightID: "legacy" }]]) {
    f.state.jobs[id] = { jobID: id, factionLogistics: true, status: "in_transit", corporationID: mining.corporationID,
      sourceStationID: 10, destinationStationID: 30, typeID: 1, quantity: 5, sourceReservationStatus: "applied", ...extra };
  }
  const freight = createFactionLogistics(f.services);
  // The job with no receipt is settled as unrecoverable, once; the others are left alone.
  assert.equal(freight.recoverCarriers(f.livingState, nowMs), true);
  assert.ok(Object.values(f.state.jobs).every(job => job.status === "in_transit"));
  assert.equal(f.services.getLedger().factionResources.available(mining.factionID, 1, 10), 500);
  assert.equal(f.state.jobs.unproven.carrierRecovery.state, "unrecoverable");
  assert.equal(f.state.jobs.missing.carrierRecovery, undefined);
  assert.equal(f.state.stageFailures.freightCarrierRecovery.failures, 1, "reported once");
  assert.equal(freight.recoverCarriers(f.livingState, nowMs + 1), true);
  assert.equal(f.state.stageFailures.freightCarrierRecovery.failures, 1, "and never retried");
});

test("recovery waits for the flight table instead of treating an unloaded one as lost flights", () => {
  const f = fixture(), pool = f.services.getLedger().factionResources;
  const job = { jobID: "legacy", factionLogistics: true, status: "in_transit", assignedFlightID: "legacy-escort",
    corporationID: mining.corporationID, sourceStationID: 10, destinationStationID: 30,
    typeID: 1, quantity: 5, sourceReservationStatus: "applied" };
  f.state.jobs.legacy = job;
  pool.transfer({ corporationID: job.corporationID, token: job.jobID, stationID: 10,
    destinationStationID: 30, items: [{ typeID: 1, quantity: 5 }] });
  const freight = createFactionLogistics(f.services);
  assert.equal(freight.recoverCarriers(f.livingState, nowMs), false, "no flights loaded yet: ask again");
  assert.equal(job.status, "in_transit");
  f.flight("legacy-escort", "convoy", ["e1", "e2"]);
  assert.equal(freight.recoverCarriers(f.livingState, nowMs + 1), true);
  assert.equal(job.status, "cancelled");
  assert.equal(pool.available(mining.factionID, 1, 10), 500);
  f.livingState.flights = {};
  assert.equal(freight.recoverCarriers(f.livingState, nowMs + 2), true, "a settled job needs nothing more");
});

test("recovery requires a known whole crew with no hauler anywhere in the roster", () => {
  const f = fixture(), pool = f.services.getLedger().factionResources;
  f.flight("incomplete", "convoy", ["e1", "missing-actor"]);
  f.flight("tail-carrier", "convoy", ["e1", "h1"]);
  for (const id of ["incomplete", "tail-carrier"]) {
    f.state.jobs[id] = { jobID: id, factionLogistics: true, status: "in_transit", assignedFlightID: id,
      corporationID: mining.corporationID, sourceStationID: 10, destinationStationID: 30,
      typeID: 1, quantity: 5, sourceReservationStatus: "applied" };
    pool.transfer({ corporationID: mining.corporationID, token: id, stationID: 10,
      destinationStationID: 30, items: [{ typeID: 1, quantity: 5 }] });
  }
  assert.equal(createFactionLogistics(f.services).recoverCarriers(f.livingState, nowMs), true);
  assert.ok(Object.values(f.state.jobs).every(job => job.status === "in_transit"));
  assert.equal(pool.available(mining.factionID, 1, 10), 490);
});

for (const migration of ["catalog", "schema"]) {
  test(`${migration} migration preserves active faction custody for recovery and does not refund modern freight`, () => {
    const f = fixture(), pool = f.services.getLedger().factionResources;
    f.flight("legacy", "convoy", ["e1", "e2"]);
    f.flight("modern", "hauler", ["h1", "h2"]);
    const saved = stateStore.buildDefaultState();
    saved.createdAtMs = nowMs;
    saved.catalogRevision = livingEconomyRuntime.CATALOG_REVISION;
    saved.nextJobNumber = 73;
    if (migration === "catalog") saved.catalogRevision -= 1;
    else saved.schemaVersion -= 1;
    for (const id of ["legacy", "modern"]) {
      const job = { jobID: id, factionLogistics: true, status: "in_transit", assignedFlightID: id,
        corporationID: mining.corporationID, factionID: mining.factionID, sourceStationID: 10,
        destinationStationID: 30, typeID: 1, quantity: 5, sourceReservationStatus: "applied",
        ...(id === "modern" ? { carrierRuleVersion: 1 } : {}) };
      saved.jobs[id] = job;
      f.livingState.flights[id].freightJobID = id;
      pool.transfer({ corporationID: job.corporationID, token: id, stationID: 10,
        destinationStationID: 30, items: [{ typeID: 1, quantity: 5 }] });
    }
    saved.jobs.closed = { ...saved.jobs.legacy, jobID: "closed", status: "delivered" };
    let disk;
    const runtime = livingEconomyRuntime.createLivingEconomyRuntime({
      stateStore: { ...stateStore, readState: () => structuredClone(saved),
        writeState: state => { disk = structuredClone(state); return { success: true }; },
        flushDurably: () => ({ success: true }) },
    });
    runtime.getFlightCargo(f.livingState.flights.legacy); // normal cold initialize, including migration
    const state = runtime._testing.getRuntimeState();
    assert.deepEqual(Object.keys(state.jobs).sort(), ["legacy", "modern"]);
    assert.equal(disk.jobs.modern.carrierRuleVersion, 1);
    assert.equal(state.nextJobNumber, 73);
    assert.equal(pool.available(mining.factionID, 1, 10), 490, "migration alone moves no goods");
    f.services.getState = () => state;
    assert.equal(createFactionLogistics(f.services).recoverCarriers(f.livingState, nowMs), true);
    assert.equal(state.jobs.legacy.status, "cancelled");
    assert.equal(state.jobs.modern.status, "in_transit");
    assert.equal(pool.available(mining.factionID, 1, 10), 495);
    assert.equal(pool.available(mining.factionID, 1, 30), 0);
  });
}
