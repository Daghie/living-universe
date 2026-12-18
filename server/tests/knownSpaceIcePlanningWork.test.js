"use strict";

// Known-space ice planning runs up to four times per mission tick. Qualifying
// every docked idle miner and resolving the delivery destination for every
// fleet x system pair are the repeated lookups; each is shared inside one
// planning call and nothing survives it.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData();
const skip = linked.available ? reference.requireTables([
  "dungeonAuthority", "dungeonClientContent",
]) || false : linked.reason;
const world = require("./helpers/livingWorld");

function setup() {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const space = require("../src/space/runtime");
  const npcData = require("../src/space/npc/npcData");
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_ice_miner_mackinaw_v2");
  const profile = npcData.getNpcProfile(profileID);
  const governance = npcData.getNpcLoadout(profile.loadoutID).governance;
  const destination = catalog.getStation(60000880);
  const typeID = catalog.TRADE_GOODS.find(row => row.typeName === "White Glaze" || row.name === "White Glaze").typeID;
  const supplier = 98190101;
  const now = Date.now();
  const economy = createLivingEconomyRuntime();
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy,
    config: { miningMissionsEnabled: true } });
  const actor = world.actor("ice-plan-pilot", { ...governance, skillTier: "specialist",
    flightID: "ice-plan-flight", role: "miner", profileID, shipTypeID: profile.shipTypeID,
    primaryShipTypeID: profile.shipTypeID, corporationID: supplier, factionID: 500001,
    homeStationID: destination.stationID, currentSystemID: destination.systemID,
    pilot: { characterID: 990002 } });
  const flight = world.flight("ice-plan-flight", [actor], { family: "miner", routeID: "ice_halaima",
    homeCorporationID: supplier, homeFactionID: 500001, homeStationID: destination.stationID,
    operationalBaseStationID: destination.stationID, empireTerritoryRevision: 1,
    currentSystemID: destination.systemID, currentNodeIndex: 0, direction: 1, phase: "docked",
    entityIDs: [], materialized: false, nextTransitionAtMs: now });
  const { state } = world.installUniverse({ runtime, actors: [actor], flights: [flight], nowMs: now,
    corporateTerritories: {
      rules: { empireTerritoryRevision: 1, hosting: [{ corporationID: supplier,
        stationID: destination.stationID, ownerCorporationID: destination.corporationID,
        reason: "Explicit same-faction Halaima mining fixture permission" }] },
      corporations: [{ corporationID: supplier, bases: [{ stationID: destination.stationID,
        systemID: destination.systemID, kind: "headquarters", specialty: "mining",
        operatingSystemIDs: [destination.systemID] }] }],
    } });
  world.installEconomy({ runtime: economy, nowMs: now });
  const route = { routeID: "ice_halaima", kind: "duty", systemID: destination.systemID,
    systemIDs: [destination.systemID], stationID: destination.stationID,
    endpointStationIDs: [destination.stationID], dutyAnchorID: 5_400_000_000_001,
    resourceFamily: "ice", generatedResourceSite: true };
  runtime._testing.setRouteDefinitionsForTest([route]);
  flight.roleWorkContracts = require("../src/space/npc/ambientTraffic/livingRoleWorkContracts")
    .buildFlightDeclarations(["miner"], route, {
      stationID: destination.stationID, hostingFamily: flight.family });
  runtime.machines.getCorporationStockLedger().factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 1);
  const request = { missionID: "MM-plan-work", corporationID: destination.corporationID, factionID: 500001,
    stationID: destination.stationID, destinationStationID: destination.stationID,
    destinationSystemID: destination.systemID, typeID, typeName: "White Glaze", requestedUnits: 2,
    resourceFamily: "ice", nowMs: now };
  return { runtime, state, catalog, destination, request, flight };
}

test("planning resolves the delivery destination once per planning call, not per fleet x system pair", { skip }, t => {
  const f = setup();
  let destinationLookups = 0;
  const original = f.catalog.getStation;
  t.mock.method(f.catalog, "getStation", (...args) => {
    if (Number(args[0]) === f.destination.stationID) destinationLookups += 1;
    return original.apply(f.catalog, args);
  });
  const result = f.runtime.missions.planKnownSpaceIce(f.request);
  const visited = Number(result.data?.diagnostics?.candidatePairsVisited ||
    result.data?.diagnostics?.totalCandidatePairsVisited) || 0;
  assert.ok(visited > 5, `the planning call must rank many fleet x system pairs, saw ${visited}`);
  t.diagnostic(`${destinationLookups} destination lookups for ${visited} ranked pairs`);
  assert.ok(destinationLookups <= 3,
    `${destinationLookups} destination lookups for ${visited} ranked pairs`);
});

test("a permission revoked between planning calls is seen by the next call", { skip }, () => {
  const f = setup();
  const before = f.runtime.missions.planKnownSpaceIce(f.request);
  assert.notEqual(before.errorMsg, "NO_AUTHORIZED_ICE_SUPPLIER", JSON.stringify(before.data?.diagnostics));
  assert.ok(f.state.corporateTerritories.rules.hosting.length > 0);
  f.state.corporateTerritories.rules.hosting = [];
  const after = f.runtime.missions.planKnownSpaceIce(f.request);
  assert.equal(after.errorMsg, "NO_AUTHORIZED_ICE_SUPPLIER");
});

test("a mining company's ice request can claim its authorized hosted base", { skip }, () => {
  const f = setup();
  f.request.corporationID = f.flight.homeCorporationID;
  assert.notEqual(f.destination.corporationID, f.request.corporationID);
  const before = f.runtime.missions.planKnownSpaceIce(f.request);
  assert.equal(before.success, true, JSON.stringify(before));
  const claim = f.runtime.missions.claimMinerFlightForMission(f.flight.flightID,
    f.request.missionID, f.request.typeID, { ...f.request, dynamicIceJourney: true });
  assert.equal(claim.success, true, claim.errorMsg);
  f.runtime.missions.releaseMinerFlightClaim(f.flight.flightID, f.request.missionID);
  f.state.corporateTerritories.rules.hosting = [];
  assert.equal(f.runtime.missions.planKnownSpaceIce(f.request).errorMsg, "NO_AUTHORIZED_ICE_SUPPLIER");
  assert.deepEqual(f.runtime.missions.claimMinerFlightForMission(f.flight.flightID,
    f.request.missionID, f.request.typeID, { ...f.request, dynamicIceJourney: true }),
  { success: false, errorMsg: "MINER_DESTINATION_CORPORATION_MISMATCH" });
});
