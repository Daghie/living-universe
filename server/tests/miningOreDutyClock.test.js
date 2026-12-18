"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
const minute = 60_000;

function fixture(phase, relocating = false) {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime")
    .createLivingUniverseRuntime({ spaceRuntime: { scenes: new Map() } });
  const world = require("./helpers/livingWorld");
  const wing = world.flight("duty-wing", [], { phase, currentSystemID: 30000140,
    homeFactionID: 500001, homeCorporationID: 10, operationalBaseStationID: 60000001,
    missionStartCycle: 0, missionTypeID: 1230, missionResourceFamily: "ore",
    missionDestinationStationID: 60000001, currentNodeIndex: 0,
    ...(relocating ? { dutyRelocation: { missionID: "order", startedAtMs: 2000 },
      dynamicRouteSpec: { systemIDs: [30000140, 30000141] } } : {}),
  });
  world.installUniverse({ runtime, flights: [wing], nowMs: 1000 });
  const rows = new Map();
  const store = { listMissions: () => [...rows.values()].map(row => structuredClone(row)),
    getMission: id => structuredClone(rows.get(id)), pruneClosedMissions() {},
    saveMission(row) { rows.set(row.missionID, structuredClone(row)); return { success: true }; } };
  let releases = 0;
  const authority = createMiningMissionAuthority({ store, resourceIntelligence: {},
    minerFleet: { reportMiner: runtime.missions.reportMinerFlight,
      releaseMiner(id, options) { releases++; return runtime.missions.releaseMinerFlightClaim(id, options.missionID); } } });
  const created = authority.requestMission({ typeID: 1230, resourceFamily: "ore", corporationID: 10,
    factionID: 500001, stationID: 60000001, requestedUnits: 136, reason: "operator-request", nowMs: 1000 });
  assert.equal(created.success, true);
  const id = created.data.missionID;
  wing.missionID = id;
  if (relocating) wing.dutyRelocation.missionID = id;
  store.saveMission({ ...created.data, phase: "assigned", flightID: wing.flightID, phaseEnteredAtMs: 2000 });
  return { runtime, wing, authority, store, id, get releases() { return releases; },
    report: () => runtime.missions.reportMinerFlight(wing.flightID).data,
    mission: () => store.getMission(id) };
}

for (const [phase, relocation] of [["virtual_transit", true], ["virtual_duty_departure", false], ["warping_to_duty", false]]) {
  test(`ordinary ore ${phase} keeps its departed order and credits the later dock receipt`, () => {
    const f = fixture(phase, relocation);
    f.authority.tick({ nowMs: 100 * minute });
    assert.equal(f.report().oreTripActive, true);
    assert.equal(f.mission().phase, "assigned");
    assert.equal(f.releases, 0);
    f.wing.dutyRelocation = null;
    f.wing.phase = "docked";
    f.wing.miningManifest = { cycleID: "native-ore-drop", cycleNumber: 1, depositStatus: "credited",
      deliveredUnits: 136, requestedTypeID: 1230, ore: [{ typeID: 1230, quantity: 136 }] };
    f.authority.tick({ nowMs: 101 * minute });
    assert.equal(f.mission().phase, "complete");
    assert.equal(f.mission().deliveredUnits, 136);
    assert.deepEqual(f.mission().deliveryReceipts, { "native-ore-drop": 136 });
    assert.equal(f.releases, 1);
  });
}

test("a docked ordinary relocation without departure still expires at ninety minutes", () => {
  const f = fixture("docked", true);
  f.authority.tick({ nowMs: 100 * minute });
  assert.equal(f.report().oreTripActive, false);
  assert.equal(f.mission().phase, "planning");
  assert.equal(f.mission().lastError, "MINER_NEVER_ARRIVED");
  assert.equal(f.releases, 1);
});

test("a docked intermediate relocation stop retains the departed trip", () => {
  const f = fixture("docked", true);
  f.wing.currentSystemID = 30000141; f.wing.currentNodeIndex = 1;
  f.authority.tick({ nowMs: 100 * minute });
  assert.equal(f.report().oreTripActive, true);
  assert.equal(f.mission().phase, "assigned");
  assert.equal(f.releases, 0);
});
