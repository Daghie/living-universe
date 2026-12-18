"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();

test("the real population dispatches issued faction escorts through legal journey custody", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const now = 1_700_000_000_000;
  const api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const state = api.plan.buildPopulationPlan(400, now);
  api._testing.setRuntimeStateForTest(state, now);
  api.machines.ensureCorporationStockGenesis(state, now);
  const flights = Object.values(state.flights);
  // The mining employer also fields salvage wings, so the specialty alone is not
  // a miner. This wants a flight that goes out to a belt and can be escorted.
  const miners = flights.filter(f => f.employerSpecialty === "mining" && f.family === "miner");
  let candidate;
  // The authorable escort role travels in the existing convoy movement family.
  for (const guard of flights.filter(f => f.family === "convoy" &&
      (f.coverageRoles || []).includes("escort"))) {
    const miner = miners.find(m => m.homeFactionID === guard.homeFactionID &&
      api.journeys.pathTo(guard.currentSystemID, m.currentSystemID, guard));
    if (miner) { candidate = { guard, miner }; break; }
  }
  assert.ok(candidate, "at least one staffed escort base can reach mining work");
  // Start genuine planned mining duty. The protection runtime resolves its
  // destination from the real route and its fit from the issued faction stock.
  candidate.miner.phase = "duty";
  api.protection.tick(now + 1000);
  const assignment = candidate.miner.securityAssignment;
  assert.ok(assignment, "real dispatch selected a supplied escort employer");
  const guard = state.flights[assignment.flightIDs[0]];
  assert.equal(guard.family, "convoy");
  assert.notEqual(guard.homeCorporationID, candidate.miner.homeCorporationID);
  assert.equal(guard.missionJourney.kind, "traffic_escort");
  assert.ok(guard.actorIDs.every(id => state.actors[id].stockReservationID));
  assert.deepEqual(guard.missionJourney.systemIDs,
    api.journeys.pathTo(guard.currentSystemID, guard.missionJourney.destination.systemID, guard));
  assert.equal(api.assignments.claim(guard, { ownerID: "strategic-defence",
    destination: guard.missionJourney.destination }, now + 1001).success, false);
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  store.writeState(state);
  const restored = store.readState();
  assert.equal(restored.flights[guard.flightID].missionJourney.ownerID, assignment.ownerID);
  assert.deepEqual(restored.flights[candidate.miner.flightID].securityAssignment, assignment);
  api._testing.setRuntimeStateForTest(restored, now + 2000);
  api.protection.release(restored.flights[candidate.miner.flightID], now + 2001, "work-finished");
  assert.equal(restored.flights[guard.flightID].missionJourney.pending.returning, true);
});
