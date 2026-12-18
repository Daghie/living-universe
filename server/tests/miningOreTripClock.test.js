"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
const { createExpeditions } = require("../src/space/npc/ambientTraffic/livingLowsecExpeditions");
const minute = 60_000;

function fixture(status = "outbound") {
  const rows = new Map(), calls = { claims: 0, releases: 0, reports: 0 };
  const wing = { flightID: "ore-wing", family: "miner", phase: "mission_travel", hold: 136 };
  const store = {
    getMission: id => structuredClone(rows.get(id)),
    listMissions: () => [...rows.values()].map(row => structuredClone(row)),
    saveMission(row) { rows.set(row.missionID, structuredClone(row)); return { success: true }; },
    pruneClosedMissions() {},
  };
  const trips = createExpeditions({ state: () => ({ flights: { "ore-wing": wing } }), holdUnits: f => f.hold });
  const fleet = {
    listMinableSystems: () => [{ systemID: 2, routeID: "expedition:2" }],
    claimMiner(request) {
      calls.claims++;
      wing.lowsecExpedition = { ownerID: request.missionID, status, empireRequest: true,
        startedAtMs: 2000, deliveredUnits: 0 };
      wing.missionJourney = { ownerID: request.missionID, stage: "travel", legStartedAtMs: 2000, cursor: 0 };
      return { success: true, data: { flightID: wing.flightID } };
    },
    reportMiner() { calls.reports++; return trips.report(wing.flightID); },
    releaseMiner() { calls.releases++; return { success: true }; },
  };
  const dependencies = { store, minerFleet: fleet, clock: () => 0,
    resourceIntelligence: { systemsForAsteroidType: () => [2] } };
  let authority = createMiningMissionAuthority(dependencies);
  const created = authority.requestMission({ typeID: 1230, resourceFamily: "ore", factionID: 500003,
    corporationID: 20, stationID: 60000001, reason: "operator-request", requestedUnits: 136, nowMs: 1000 });
  assert.equal(created.success, true);
  const id = created.data.missionID;
  authority.tick({ nowMs: 2000 }); authority.tick({ nowMs: 3000 });
  return { wing, store, calls, trips, fleet, id,
    get authority() { return authority; },
    restart() { authority = createMiningMissionAuthority(dependencies); authority.resume(); },
    mission: () => store.getMission(id) };
}

for (const status of ["outbound", "mining", "returning"]) {
  test(`a native ore trip keeps its ${status} order past the phase clock and credits its receipt once`, () => {
    const f = fixture(status);
    f.restart();
    f.authority.tick({ nowMs: (status === "outbound" ? 100 : 40) * minute });
    assert.equal(f.mission().phase, { outbound: "assigned", mining: "mining", returning: "returning" }[status]);
    assert.equal(f.trips.report(f.wing.flightID).data.oreTripActive, true);
    assert.equal(f.calls.releases, 0);
    f.authority.tick({ nowMs: 130 * minute });
    assert.equal(f.calls.releases, 0, "the order follows native trip ownership, including site continuation");
    Object.assign(f.wing.lowsecExpedition, { status: "complete", deliveredUnits: 136 });
    f.wing.missionJourney = null; f.wing.hold = 0; f.wing.phase = "docked";
    f.authority.tick({ nowMs: 131 * minute });
    f.restart(); f.authority.tick({ nowMs: 132 * minute });
    assert.equal(f.mission().phase, "complete");
    assert.equal(f.mission().deliveredUnits, 136);
    assert.deepEqual(Object.values(f.mission().deliveryReceipts), [136]);
    assert.equal(f.calls.claims, 1);
    assert.equal(f.calls.releases, 1);
  });
}

test("ore wings waiting for their first departure, or without their own journey, retain the arrival guard", () => {
  for (const missing of ["waiting", "journey", "owner"]) {
    const f = fixture(); f.wing.hold = 0;
    if (missing === "waiting") Object.assign(f.wing.missionJourney, { stage: "waiting", legStartedAtMs: 0 });
    if (missing === "journey") delete f.wing.missionJourney;
    if (missing === "owner") f.wing.missionJourney.ownerID = "another-order";
    f.authority.tick({ nowMs: 100 * minute });
    assert.equal(f.trips.report(f.wing.flightID).data.oreTripActive === true, false, missing);
    assert.equal(f.mission().phase, "planning", missing);
    assert.equal(f.mission().lastError, "MINER_NEVER_ARRIVED", missing);
    assert.equal(f.calls.releases, 1);
  }
});

test("native ore loss and unsuccessful completion still end the assignment", () => {
  for (const status of ["lost", "complete", "cancelled"]) {
    const f = fixture("mining");
    f.wing.lowsecExpedition.status = status;
    f.wing.hold = 0;
    f.authority.tick({ nowMs: 4000 });
    assert.equal(f.mission().phase, "planning", status);
    assert.equal(f.trips.report(f.wing.flightID).data.oreTripActive === true, false);
    assert.equal(f.calls.releases, 1);
    if (status === "lost") {
      assert.equal(f.mission().lastError, "MINER_LOST");
      assert.equal(f.mission().nextAssignmentAtMs, 4000 + 60 * minute);
    }
  }
});

test("a native ore return awaiting its dock deposit retains its cargo owner", () => {
  const f = fixture("returning");
  f.wing.lastMissionJourney = { ownerID: f.id, status: "returned" };
  delete f.wing.missionJourney;
  f.authority.tick({ nowMs: 100 * minute });
  assert.equal(f.trips.report(f.wing.flightID).data.oreTripActive, true);
  assert.equal(f.mission().phase, "returning");
  assert.equal(f.calls.releases, 0);
});

test("an active ore report cannot override a native failure or loss", () => {
  for (const lost of [false, true]) {
    const f = fixture("mining");
    f.fleet.reportMiner = () => ({ success: true, data: {
      oreTripActive: true, lost, replan: !lost, blocker: "ORE_NATIVE_FAILURE",
    } });
    f.authority.tick({ nowMs: 4000 });
    assert.equal(f.mission().phase, "planning");
    assert.equal(f.mission().lastError, lost ? "MINER_LOST" : "ORE_NATIVE_FAILURE");
    assert.equal(f.calls.releases, 1);
  }
});
