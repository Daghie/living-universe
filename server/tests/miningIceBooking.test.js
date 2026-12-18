"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
const { createKnownSpaceIceExpeditions } = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceExpeditions");

function fixture({ materializations = false } = {}) {
  const rows = new Map(), calls = { plans: 0, claims: 0, journeys: 0, ranks: 0, flushes: 0 };
  let durable = true, routeAllowed = true, qualified = true;
  const store = {
    getMission: id => structuredClone(rows.get(id)),
    listMissions: () => [...rows.values()].map(row => structuredClone(row)),
    saveMission(row) { rows.set(row.missionID, structuredClone(row)); return { success: true }; },
    flush() { calls.flushes++; return { success: durable }; },
    pruneClosedMissions() {},
  };
  const flights = Object.fromEntries(["miner-a", "miner-b"].map(flightID => [flightID, {
    flightID, family: "miner", phase: "docked", currentSystemID: 1, homeCorporationID: 20,
    homeFactionID: 500003,
  }]));
  const field = { systemID: 10, siteID: 100, instanceID: 1000, rotationIndex: 0,
    position: { x: 1, y: 0, z: 0 }, remainingUnitsByTypeID: { 16266: 1000 },
    members: [{ entityID: 101, yieldTypeID: 16266, remainingQuantity: 1000 }] };
  const service = createKnownSpaceIceExpeditions({
    state: () => ({ flights }), candidateSystems: () => materializations ? [10, 20] : [10],
    listFleets: () => Object.values(flights).map(flight => ({ flightID: flight.flightID,
      systemID: 1, corporationID: 20, factionID: 500003 })),
    rankSystem(_flight, systemID) {
      calls.ranks++;
      return routeAllowed ? { success: true, pathSystemIDs: [1, systemID], jumpCount: 1 }
        : { success: false, errorMsg: "ICE_FIELD_ROUTE_NOT_PERMITTED" };
    },
    ensureSystem: () => ({ success: true }), listFields: systemID => systemID === 10 ? [field] : [],
    rankField: () => ({ success: true, withinSystemCostMs: 1 }),
    maxCandidatePairs: materializations ? 100 : 1, maxMaterializations: materializations ? 1 : 100,
    qualifyFlight: () => qualified ? { success: true } : { success: false, errorMsg: "ICE_FLEET_NOT_SUPPLIED" },
    destinationStation: () => ({ stationID: 60000001, systemID: 1 }), holdUnits: () => 0,
    checkpoint: () => true, mark() {},
    journeys: { assign(id, spec) { calls.journeys++; flights[id].missionJourney = spec; return { success: true }; } },
  });
  const fleet = {
    planKnownSpaceIce(request) { calls.plans++; return service.plan(request); },
    claimMiner(request) { calls.claims++; return service.claim(request); },
    reportMiner: id => service.report(id),
    releaseMiner: () => ({ success: true }),
  };
  const dependencies = { store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0, assignmentRetryMs: 1 };
  let authority = createMiningMissionAuthority(dependencies);
  const result = authority.requestMission({ typeID: 16266, resourceFamily: "ice", factionID: 500003,
    reason: "operator-request", corporationID: 20, stationID: 60000001, requestedUnits: 2, nowMs: 1000 });
  assert.equal(result.success, true);
  const id = result.data.missionID;
  function reserve() {
    authority.tick({ nowMs: 1001 });
    assert.equal(store.getMission(id).lastError, "ICE_DISCOVERY_BACKLOG");
    authority.tick({ nowMs: 1002 });
    assert.equal(store.getMission(id).iceClaim.status, "active");
    assert.equal(calls.journeys, 0, "the booking must be durable before dispatch");
    return store.getMission(id).iceClaim.claimID;
  }
  return { store, calls, field, flights, service, id, reserve,
    get authority() { return authority; },
    restart() { authority = createMiningMissionAuthority(dependencies); authority.resume(); },
    durability(value) { durable = value; }, route(value) { routeAllowed = value; }, supply(value) { qualified = value; },
    mission: () => store.getMission(id) };
}

for (const materializations of [false, true]) {
  test(`a saved ice booking dispatches after bounded ${materializations ? "materialization" : "ranking"}, including restart`, () => {
    const f = fixture({ materializations });
    const claimID = f.reserve();
    f.restart();
    f.authority.tick({ nowMs: 1003 });
    assert.equal(f.mission().phase, "assigned");
    assert.equal(f.calls.plans, 2, "dispatch uses the saved plan, without repeating the world search");
    assert.equal(f.calls.journeys, 1);
    assert.equal(f.mission().flightID, "miner-a");
    assert.equal(f.mission().iceClaim.claimID, claimID);
    assert.equal(f.mission().iceClaimHistory, undefined);
    assert.equal(f.flights["miner-a"].knownSpaceIceExpedition.site.siteID, 100);
  });
}

test("a booking with an unfinished durable save cannot dispatch until its flush succeeds", () => {
  const f = fixture();
  f.authority.tick({ nowMs: 1001 });
  f.durability(false);
  assert.deepEqual(f.authority.tick({ nowMs: 1002 }).writeFailures, [
    { missionID: f.id, errorMsg: "DURABLE_FLUSH_FAILED" },
    { missionID: f.id, errorMsg: "DURABLE_FLUSH_FAILED" },
  ], "both the booking and fallback queue marker report their refused flush");
  assert.equal(f.authority.tick({ nowMs: 1003 }).writeFailures.length, 1);
  assert.equal(f.calls.journeys, 0);
  f.durability(true);
  f.authority.tick({ nowMs: 1004 });
  assert.equal(f.mission().lastError, "ICE_DISCOVERY_BACKLOG", "the refused booking was rolled back");
  f.authority.tick({ nowMs: 1005 });
  assert.equal(f.mission().iceClaim.status, "active");
  assert.equal(f.calls.journeys, 0);
  f.authority.tick({ nowMs: 1006 });
  assert.equal(f.mission().phase, "assigned");
  assert.equal(f.calls.journeys, 1);
});

for (const changed of ["generation", "depletion", "route", "crew", "occupied"]) {
  test(`dispatch rechecks a booked field's ${changed} before any journey starts`, () => {
    const f = fixture();
    f.reserve();
    const errors = { generation: "ICE_FIELD_GENERATION_CHANGED", depletion: "ICE_FIELD_SUPPLY_CHANGED",
      route: "ICE_FIELD_ROUTE_NOT_PERMITTED", crew: "ICE_FLEET_NOT_SUPPLIED", occupied: "ICE_FIELD_SUPPLY_CHANGED" };
    if (changed === "generation") f.field.rotationIndex++;
    if (changed === "depletion") f.field.remainingUnitsByTypeID[16266] = 0;
    if (changed === "route") f.route(false);
    if (changed === "crew") f.supply(false);
    if (changed === "occupied") f.flights["miner-b"].knownSpaceIceExpedition = {
      ownerID: "other-order", status: "mining", systemID: 10, site: f.field,
    };
    f.authority.tick({ nowMs: 1003 });
    assert.equal(f.calls.claims, 1, "the native claim validates the saved selection");
    assert.equal(f.calls.journeys, 0);
    assert.equal(f.mission().lastError, errors[changed]);
    assert.equal(f.mission().iceClaim, undefined);
    assert.equal(f.mission().iceClaimHistory.at(-1).closeReason, errors[changed]);
  });
}

test("cancelling a booked ice field releases it without dispatch", () => {
  const f = fixture(); f.reserve();
  assert.equal(f.authority.cancelMission(f.id, { nowMs: 1003 }).success, true);
  f.authority.tick({ nowMs: 1004 });
  assert.equal(f.mission().phase, "failed");
  assert.equal(f.mission().iceClaim, undefined);
  assert.equal(f.mission().iceClaimHistory[0].status, "released");
  assert.equal(f.calls.journeys, 0);
});
