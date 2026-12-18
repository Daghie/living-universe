"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const { createLivingEconomyRuntime, CATALOG_REVISION } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");

const JOB_ID = "LEF-000041-planetpi", FLIGHT_ID = "hub-hauler";
function seedTrip() {
  const state = stateStore.buildDefaultState();
  state.catalogRevision = CATALOG_REVISION - 1;
  state.createdAtMs = 1000;
  state.nextJobNumber = 42;
  state.jobs[JOB_ID] = { jobID: JOB_ID, kind: "outpost_freight", factionLogistics: true, carrierRuleVersion: 1,
    planetaryPickup: true, planetID: 40080823, factionID: 500010, corporationID: 1000127,
    status: "planet_trip", assignedFlightID: FLIGHT_ID, sourceStationID: 60012568, destinationStationID: 60012568,
    typeID: 2868, typeName: "Integrity Response Drones", quantity: 10, cargoVolume: 500,
    routeID: "planet_trip_40080823_60012568", sourceReservationStatus: "pending",
    createdAtMs: 1000, lastUpdatedAtMs: 1000, planetTrip: { tripMs: 360000, departedAtMs: 1000, returnAtMs: 361000 } };
  assert.equal(stateStore.writeState(state, { fullRewrite: true, force: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  return structuredClone(state.jobs[JOB_ID]);
}
function load(store = stateStore) {
  return createLivingEconomyRuntime({ stateStore: store, config: { xEveEnabled: false },
    log: { info() {}, warn() {}, error() {}, debug() {} } });
}
const flight = { flightID: FLIGHT_ID, family: "hauler", freightJobID: JOB_ID };

test("a catalog upgrade keeps the unreserved timed planet job, its deadline and its allocation counter", () => {
  const saved = seedTrip(), runtime = load();
  assert.equal(runtime.shouldHoldFreightFlight(flight), true, "the hauler stays held before pickup");
  assert.deepEqual(runtime._testing.getRuntimeState().jobs[JOB_ID], saved);
  assert.equal(runtime._testing.getRuntimeState().nextJobNumber, 42);
  assert.equal(stateStore.readState().catalogRevision, CATALOG_REVISION);
  assert.deepEqual(stateStore.readState().jobs[JOB_ID], saved, "the migration durably preserves the job");
  const reloaded = load();
  assert.equal(reloaded.shouldHoldFreightFlight(flight), true);
  assert.deepEqual(reloaded._testing.getRuntimeState().jobs[JOB_ID], saved);
});

test("a failed upgrade checkpoint leaves the timed job intact and a fresh load can retry", () => {
  const saved = seedTrip();
  const rejected = load({ ...stateStore, writeState: () => ({ success: false, errorMsg: "injected migration write failure" }) });
  assert.throws(() => rejected.shouldHoldFreightFlight(flight), /LIVING_ECONOMY_MIGRATION_PERSIST_FAILED/);
  assert.deepEqual(stateStore.readState().jobs[JOB_ID], saved, "a rejected migration cannot erase the source job");
  const retry = load();
  assert.equal(retry.shouldHoldFreightFlight(flight), true);
  assert.deepEqual(retry._testing.getRuntimeState().jobs[JOB_ID], saved);
  assert.deepEqual(stateStore.readState().jobs[JOB_ID], saved);
});
