"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateMining } = require("../src/_secondary/pirateMining");
const { createPirateIcePriority } = require("../src/_secondary/miningMissions/pirateIcePriority");
const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
const { createKnownSpaceIceEligibility } = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceEligibility");
const { createKnownSpaceIceExpeditions } = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");

function fixture(factionID, { bounded = false } = {}) {
  const wing = { flightID: "ice-capable", family: "miner", rung: 3, homeFactionID: factionID,
    homeCorporationID: 10, currentSystemID: 1, operationalBaseStationID: 100,
    phase: "docked", pirateMining: { resource: "ore" }, actorIDs: ["miner"] };
  const oreOnly = { ...wing, flightID: "ore-only", actorIDs: ["ore-only"], pirateMining: { resource: "ore" } };
  const flights = { [wing.flightID]: wing, [oreOnly.flightID]: oreOnly }, rows = new Map();
  const calls = { ore: [], ice: [], plans: 0 };
  let routeAllowed = true, supplied = true;
  const store = {
    listMissions: () => [...rows.values()].map(row => structuredClone(row)),
    listUnsettledMissions: closed => [...rows.values()].filter(row => !closed.has(row.phase) || row.pendingFlightRelease)
      .map(row => structuredClone(row)),
    getMission: id => structuredClone(rows.get(id)),
    saveMission(row) { rows.set(row.missionID, structuredClone(row)); return { success: true }; },
    flush: () => ({ success: true }), pruneClosedMissions() {},
  };
  const eligibility = createKnownSpaceIceEligibility({ state: () => ({ flights }),
    actors: f => [{ role: "miner", shipTypeID: f === oreOnly ? 2 : 1 }],
    buildSnapshots: spec => spec.shipTypeID === 1 ? [{}] : [],
    authorizeDestination: () => true, supplied: () => supplied, holdUnits: () => 0 });
  const field = { systemID: 2, siteID: 200, instanceID: 2000, rotationIndex: 0,
    position: { x: 1, y: 0, z: 0 }, remainingUnitsByTypeID: { 16266: 1000 },
    members: [{ entityID: 201, yieldTypeID: 16266, remainingQuantity: 1000 }] };
  const ice = createKnownSpaceIceExpeditions({ state: () => ({ flights }),
    candidateSystems: () => bounded ? [2, 3] : [2], listFleets: eligibility.list,
    rankSystem(_f, systemID) { return routeAllowed ? { success: true, pathSystemIDs: [1, systemID], jumpCount: 1 }
      : { success: false, errorMsg: "ICE_FIELD_ROUTE_NOT_PERMITTED" }; },
    ensureSystem: () => ({ success: true }), listFields: id => id === 2 ? [field] : [],
    rankField: () => ({ success: true }), qualifyFlight: eligibility.qualify,
    maxCandidatePairs: bounded ? 1 : 100,
    destinationStation: () => ({ stationID: 100, systemID: 1 }), holdUnits: () => 0,
    checkpoint: () => true, mark() {},
    journeys: { assign(id, spec) { calls.ice.push(id); flights[id].missionJourney = spec; return { success: true }; } },
  });
  const fleet = { planKnownSpaceIce(request) {
    calls.plans++; const result = ice.plan(request);
    if (result.success) result.data.pirateTrip = true;
    return result;
  }, claimMiner: ice.claim, reportMiner: ice.report, releaseMiner: () => ({ success: true }) };
  const authority = createMiningMissionAuthority({ store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0 });
  const created = authority.requestMission({ typeID: 16266, resourceFamily: "ice", factionID,
    corporationID: 10, stationID: 100, requestedUnits: 2, reason: "operator-request", nowMs: 1000 });
  assert.equal(created.success, true);
  const prioritize = createPirateIcePriority({ enabled: () => true, store: () => store, authority: () => authority,
    home: f => f.currentSystemID === 1, holdUnits: () => 0, qualify: eligibility.qualify });
  const d = { state: () => ({ flights }), mark() {}, holdUnits: () => 0, supplied: () => true,
    prioritizeIce: prioritize, destinations: () => [{ systemID: 2, systemIDs: [1, 2] }],
    site: () => ({ systemID: 2, anchorID: 201, typeID: 1230 }),
    journeys: { assign(id, spec) { calls.ore.push(id); flights[id].missionJourney = spec; return { success: true }; } } };
  return { wing, oreOnly, flights, store, authority, calls, d, id: created.data.missionID,
    dispatch: createPirateMining(d), route(value) { routeAllowed = value; }, supply(value) { supplied = value; } };
}

for (const factionID of [500010, 500011, 500012, 500019, 500020]) {
  test(`pirate ${factionID} sends a home wing for open ice before its other pirate jobs`, () => {
    const f = fixture(factionID);
    f.dispatch(2000);
    assert.deepEqual(f.calls.ice, ["ice-capable"]);
    assert.equal(f.store.getMission(f.id).phase, "assigned");
    assert.equal(f.wing.knownSpaceIceExpedition.pirate, true);
    assert.equal(f.wing.missionID, undefined, "pirate ice keeps its exclusive native trip owner");
    assert.ok(!f.calls.ore.includes(f.wing.flightID));
    assert.ok(f.calls.ore.includes(f.oreOnly.flightID), "other wings keep supplying ore");
  });
}

test("bounded ice search holds capable home wings until their field booking can dispatch", () => {
  const f = fixture(500020, { bounded: true });
  f.dispatch(2000);
  assert.equal(f.calls.ice.length, 0);
  assert.ok(!f.calls.ore.includes(f.wing.flightID));
  assert.ok(f.calls.ore.includes(f.oreOnly.flightID));
  f.dispatch(17000);
  assert.deepEqual(f.calls.ice, [f.wing.flightID]);
  assert.equal(f.store.getMission(f.id).phase, "assigned");
});

test("source refusals, unavailable ice fits and cancelled needs let home wings supply ore", () => {
  for (const reason of ["route", "fit", "cancelled"]) {
    const f = fixture(500012);
    if (reason === "route") f.route(false);
    if (reason === "fit") f.supply(false);
    if (reason === "cancelled") f.authority.cancelMission(f.id, { nowMs: 1500 });
    f.dispatch(2000);
    assert.equal(f.calls.ice.length, 0, reason);
    assert.ok(f.calls.ore.includes(f.wing.flightID), reason);
  }
});

test("an ice availability backoff is retried when an eligible wing docks home", () => {
  const f = fixture(500019);
  const row = f.store.getMission(f.id);
  row.lastError = "NO_AUTHORIZED_ICE_SUPPLIER"; row.nextAssignmentAtMs = 600000;
  f.store.saveMission(row);
  f.dispatch(2000);
  assert.deepEqual(f.calls.ice, [f.wing.flightID]);
  assert.equal(f.store.getMission(f.id).phase, "assigned");
});

test("priority leaves a travelling wing's ore and owner intact", () => {
  const f = fixture(500010);
  f.wing.phase = "mission_travel";
  f.wing.lowsecExpedition = { ownerID: "ore-trip", status: "returning", deliveredUnits: 0 };
  const before = structuredClone(f.wing);
  f.dispatch(2000);
  assert.deepEqual(f.wing, before);
  assert.equal(f.calls.ice.length, 0);
  assert.ok(f.calls.ore.includes(f.oreOnly.flightID));
});

test("the extra ice planning passes leave unrelated ore orders untouched", () => {
  const f = fixture(500011);
  const ore = { missionID: "existing-ore", phase: "assigned", resourceFamily: "ore", typeID: 1230,
    flightID: "other-ore-wing", phaseEnteredAtMs: 0, requestedUnits: 100, deliveredUnits: 0 };
  f.store.saveMission(ore);
  f.dispatch(2000000);
  assert.deepEqual(f.store.getMission(ore.missionID), ore);
  assert.deepEqual(f.calls.ice, [f.wing.flightID]);
});
