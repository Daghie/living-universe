"use strict";

// A freight job belongs to a flight; the cargo belongs to one ship in it.
//
// `getFlightCargo` answers for the flight, which is the right question for the
// spawner -- it is loading a convoy -- and the wrong one for anybody asking
// what a *pilot* is carrying. Asked flight-wide, a frontier convoy's manifest
// read as three carriers: the Bustard actually holding it and the two escort
// cruisers flying beside it. A packaged Maller is ten thousand cubic metres and
// a Caracal's hold is about four hundred, so the panel drew a hold four hundred
// times over capacity and was reporting it as a fact about the world.
//
// These cases pin the pilot-level question, which is the one every reader
// outside the spawner should be asking.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const livingEconomyRuntime = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyRuntime",
));
const stateStore = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyState",
));

// An instance of its own rather than the process singleton: the fixture below is still installed
// through `_testing`, but into a runtime nothing outside this file can see, so a case that leaves
// a job in the ledger cannot reach the next file to run.
const runtime = livingEconomyRuntime.createLivingEconomyRuntime();
const { setRuntimeStateForTest } = runtime._testing;

// A Maller, because that is the shipment that surfaced this: ship hulls are
// ordinary freight and the sizing already checks them against the hauler's
// fitted hold. Nothing here disputes the manifest -- only which ship has it.
const MALLER = 624;
const FLIGHT = Object.freeze({ flightID: "flight-1", freightJobID: "job-1" });

function installJob(status = "in_transit") {
  const state = stateStore.buildDefaultState();
  state.jobs["job-1"] = {
    jobID: "job-1",
    status,
    typeID: MALLER,
    quantity: 1,
  };
  setRuntimeStateForTest(state);
}

test("pending deposit blocks retirement after its flight returned with empty holds", () => {
  const state = stateStore.buildDefaultState();
  state.miningDeposits = { ice: { depositID: "ice", status: "pending", assignedFlightID: "flight-1" } };
  setRuntimeStateForTest(state);
  const flight = { flightID: "flight-1", lastMissionJourney: { status: "returned" },
    miningManifest: { depositStatus: "delivered", depositID: "ice" } };
  assert.ok(runtime.getAllocationRetirementBlockers(flight, []).includes("mining-deposit:ice"));
  state.miningDeposits.ice.status = "delivered";
  setRuntimeStateForTest(state);
  assert.deepEqual(runtime.getAllocationRetirementBlockers(flight, []), []);
});

test("the hauler holding the manifest is the pilot carrying it", () => {
  installJob();
  const hauler = { actorID: "a1", role: "hauler" };
  assert.strictEqual(runtime.actorCarriesFreight(hauler), true);
  assert.deepStrictEqual(
    runtime.getActorCargo(hauler, FLIGHT).map((entry) => [entry.typeID, entry.quantity]),
    [[MALLER, 1]],
  );
});

test("an escort on the same flight is carrying nothing", () => {
  installJob();
  // The flight's ledger is not empty -- that is the point. Every non-hauler on
  // it still answers empty, so one manifest cannot be counted three times.
  assert.strictEqual(runtime.getFlightCargo(FLIGHT).length, 1);
  for (const role of ["escort", "police", "combat", "miner", "highsec_pirate"]) {
    assert.strictEqual(runtime.actorCarriesFreight({ role }), false, role);
    assert.deepStrictEqual(runtime.getActorCargo({ role }, FLIGHT), [], role);
  }
  // An actor with no role at all is not a hauler by default.
  assert.deepStrictEqual(runtime.getActorCargo({}, FLIGHT), []);
  assert.deepStrictEqual(runtime.getActorCargo(null, FLIGHT), []);
});

test("a hauler between jobs carries nothing either", () => {
  installJob("planned");
  assert.deepStrictEqual(runtime.getActorCargo({ role: "hauler" }, FLIGHT), []);
});

test("allocation retirement waits for persisted freight, collection, replacement, mining and worker work", () => {
  const state = stateStore.buildDefaultState();
  for (const collection of ["jobs", "miningDeposits", "replacementDemands", "industryJobs",
    "campaignDemands", "salvageJobs", "procurementOrders", "industryPilots"]) {
    state[collection] ||= {};
  }
  state.jobs.freight = {
    jobID: "freight", status: "in_transit", assignedFlightID: "flight-1",
  };
  state.jobs.collection = {
    jobID: "collection", status: "delivery_pending", assignedFlightID: "flight-1",
    stationCollection: { stationID: 60000001 },
  };
  state.miningDeposits.deposit = {
    depositID: "deposit", status: "pending", assignedFlightID: "flight-1",
  };
  state.replacementDemands.replacement = {
    demandID: "replacement", status: "pending", flightID: "flight-1",
  };
  state.industryJobs.industry = {
    jobID: "industry", status: "pending", pilotID: 2126000001,
  };
  state.campaignDemands.campaign = {
    demandID: "campaign", status: "pending", actorID: "actor-1",
  };
  state.salvageJobs.salvage = {
    jobID: "salvage", status: "in_transit", actorID: "actor-1",
  };
  state.procurementOrders.procurement = {
    orderID: "procurement", status: "pending", personID: 2126000001,
  };
  state.industryPilots["2126000001"] = {
    pilotID: 2126000001,
    researchReservation: { jobID: "research" },
  };
  setRuntimeStateForTest(state);

  const flight = { flightID: "flight-1" };
  const actors = [{ actorID: "actor-1", industryPilotID: 2126000001 }];
  const blockers = runtime.getAllocationRetirementBlockers(flight, actors);
  for (const expected of [
    "freight:freight", "station-collection:collection", "mining-deposit:deposit",
    "replacement-demand:replacement", "industryJobs:industry", "campaignDemands:campaign",
    "salvageJobs:salvage", "procurementOrders:procurement", "industry-person-work:2126000001",
  ]) assert.ok(blockers.includes(expected), `missing blocker ${expected}: ${blockers.join(", ")}`);

  for (const collection of ["jobs", "miningDeposits", "replacementDemands", "industryJobs",
    "campaignDemands", "salvageJobs", "procurementOrders"]) {
    for (const row of Object.values(state[collection])) row.status = "completed";
  }
  delete state.industryPilots["2126000001"].researchReservation;
  setRuntimeStateForTest(state);
  assert.deepStrictEqual(runtime.getAllocationRetirementBlockers(flight, actors), []);
});

// A freight wing of three freighters, so the sortie has something to size.
const WING = Object.freeze({
  flightID: "flight-1", freightJobID: "job-1", family: "hauler",
  actorIDs: ["a1", "a2", "a3"],
  logisticsProfile: { logisticsClass: "feeder", capacityM3: 1_000 },
});
const crew = WING.actorIDs.map((actorID) => ({ actorID, role: "hauler" }));

function installSizedJob(cargoVolume, quantity) {
  const state = stateStore.buildDefaultState();
  state.jobs["job-1"] = { jobID: "job-1", status: "in_transit", typeID: MALLER, quantity, cargoVolume };
  setRuntimeStateForTest(state);
}

test("a shipment sails in as few freighters as it fits in", () => {
  // 900 m3 against a 1,000 m3 hold derated to 900: exactly one hold.
  installSizedJob(900, 9);
  assert.strictEqual(runtime.getFlightFreightHullCount(WING), 1);
  assert.deepStrictEqual(crew.map((a) => runtime.isFlightCargoHull(a, WING)), [true, false, false]);

  // Over one hold and into a second, and the third still stays docked.
  installSizedJob(1_500, 15);
  assert.strictEqual(runtime.getFlightFreightHullCount(WING), 2);
  assert.deepStrictEqual(crew.map((a) => runtime.isFlightCargoHull(a, WING)), [true, true, false]);
});

test("the wing never sails more freighters than it has", () => {
  installSizedJob(90_000, 900);
  assert.strictEqual(runtime.getFlightFreightHullCount(WING), 3);
});

test("an empty freight wing sails one freighter", () => {
  installSizedJob(0, 0);
  assert.strictEqual(runtime.getFlightFreightHullCount(WING), 1);
});

test("the split shares add back up to the job and skip the docked hulls", () => {
  // Ten units across two loaded holds, so the leading hold takes the remainder.
  installSizedJob(1_500, 11);
  const shares = crew.map((a) => runtime.getActorCargo(a, WING).map((row) => row.quantity));
  assert.deepStrictEqual(shares, [[6], [5], []]);
  assert.strictEqual(shares.flat().reduce((sum, n) => sum + n, 0), 11);
});

test("a safe-returned carrier is never delivered again by the surviving convoy", () => {
  const state = stateStore.buildDefaultState(), flight = { ...WING };
  const actor = { actorID: "a1", role: "hauler", stockReservationID: "fit-a1" };
  const job = state.jobs["job-1"] = { jobID: "job-1", status: "in_transit", typeID: MALLER, quantity: 300,
    corporationID: 1000035, sourceStationID: 10, destinationStationID: 30, factionLogistics: true,
    carrierCargoByActorID: Object.fromEntries(crew.map(a => [a.actorID, { status: "carrying", issueToken: `fit-${a.actorID}`,
      items: [{ typeID: MALLER, quantity: 100 }] }])) };
  setRuntimeStateForTest(state);
  const freight = runtime.describeSafeReturnCargo(actor, flight);
  assert.equal(freight.portionID, "job-1:a1:fit-a1");
  const row = { id: "return-a1", stationID: 20, atMs: 100, freight };
  assert.equal(runtime.completeSafeReturnCargo(actor, flight, row), true);
  assert.equal(runtime.completeSafeReturnCargo(actor, flight, row), true);
  assert.equal(job.survivingQuantity, 200); assert.equal(job.status, "in_transit");
  assert.deepEqual(runtime.getActorCargo(actor, flight), []);
  const delivered = [];
  const recovery = require("../src/_secondary/capsuleerRecovery/freightRecovery").createFreightRecovery({
    pool: () => ({ settleTransferPortion(details) {
      delivered.push(details.portionID); return { success: true, portion: { status: "delivered" } };
    } }), persist() {} });
  job.status = "delivery_pending";
  assert.equal(recovery.faction(job, 200), true);
  assert.deepEqual(delivered, ["job-1:a2:fit-a2", "job-1:a3:fit-a3"]);
  job.status = "delivered"; flight.freightJobID = null;
  const second = { actorID: "a2", role: "hauler", stockReservationID: "fit-a2" };
  const stale = runtime.describeSafeReturnCargo(second, flight, [{ freightJobID: job.jobID }]);
  assert.equal(stale.settled, true); assert.equal(stale.items[0].quantity, 100);
});

test("safe return of the last freight carrier closes its job without a loss or recovery hold", () => {
  const state = stateStore.buildDefaultState(), flight = { flightID: "f", freightJobID: "j", actorIDs: ["a"] };
  const actor = { actorID: "a", role: "hauler", stockReservationID: "original" };
  const job = state.jobs.j = { jobID: "j", status: "in_transit", typeID: MALLER, quantity: 125,
    carrierCargoByActorID: { a: { status: "carrying", issueToken: "original", items: [{ typeID: MALLER, quantity: 125 }] } } };
  setRuntimeStateForTest(state);
  const freight = runtime.describeSafeReturnCargo(actor, flight);
  assert.equal(runtime.completeSafeReturnCargo(actor, flight, { id: "r", stationID: 20, atMs: 100, freight }), true);
  assert.equal(job.status, "cancelled"); assert.equal(flight.freightJobID, null);
  assert.equal(job.returnRecovery, undefined); assert.equal(job.capsuleerLosses, undefined);
  assert.equal(job.survivingQuantity, 0); assert.equal(job.failureReason, "noncombat-safe-return");
});
