"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const npcData = require("../src/space/npc/npcData");
const fittedShipProfile = require("../src/space/npc/governance/fittedShipProfile");
const {
  createKnownSpaceIceEligibility,
} = require("../src/space/npc/ambientTraffic/livingKnownSpaceIceEligibility");
const {
  createMiningOffGridCycleService,
} = require("../src/services/mining/miningOffGridCycle");
const {
  buildMiningModuleSnapshot,
} = require("../src/services/mining/miningDogma");
const {
  forSpecialty,
} = require("../src/services/corporation/empireEmployers");
const {
  resolveItemByTypeID,
} = require("../src/services/inventory/itemTypeRegistry");
const {
  buildOffGridDroneMiningSnapshots,
} = require("../src/services/drone/droneDogma");

const unavailable = reference.available ? false : (
  reference.reason || "item types, dogma, and NPC doctrine rows are not linked in"
);
const CALDARI_MINING_EMPLOYER = forSpecialty(500001, "mining");

function profileForDoctrine(doctrineID) {
  const loadout = npcData.listNpcLoadouts().find(row => (
    String(row && row.governance && row.governance.doctrineID || "") === doctrineID
  ));
  return loadout && npcData.listNpcProfiles().find(row => (
    String(row && row.loadoutID || "") === String(loadout.loadoutID)
  ));
}

function actor(actorID, doctrineID, role = "miner") {
  const profile = profileForDoctrine(doctrineID);
  assert.ok(profile, `NPC profile missing for ${doctrineID}`);
  return { actorID, profileID: profile.profileID, shipTypeID: profile.shipTypeID, role };
}

function buildFixture(actors, overrides = {}) {
  const flight = {
    flightID: "ice-flight",
    family: "miner",
    phase: "docked",
    materialized: false,
    currentSystemID: 30_000_142,
    homeCorporationID: CALDARI_MINING_EMPLOYER.corporationID,
    homeFactionID: 500001,
    actorIDs: actors.map(row => row.actorID),
  };
  const state = {
    actors: Object.fromEntries(actors.map(row => [row.actorID, row])),
    flights: { [flight.flightID]: flight },
  };
  const offGrid = createMiningOffGridCycleService({
    buildMiningModuleSnapshot,
    resolveItemByTypeID,
    buildOffGridDroneMiningSnapshots,
  });
  const eligibility = createKnownSpaceIceEligibility({
    state: () => state,
    actors: current => current.actorIDs.map(actorID => state.actors[actorID]).filter(Boolean),
    authorizeDestination: overrides.authorizeDestination || (() => true),
    departureBlocker: overrides.departureBlocker || (() => null),
    profile: npcData.getNpcProfile,
    loadout: npcData.getNpcLoadout,
    buildSnapshots: options => offGrid.buildOffGridYieldSnapshots(options),
    skillMap: fittedShipProfile.resolveActorSkillMap,
    supplied: overrides.supplied || (() => true),
    holdUnits: () => overrides.holdUnits || 0,
  });
  return { eligibility, flight, state };
}

const REQUEST = Object.freeze({
  missionID: "MM-ice",
  corporationID: 1000009,
  factionID: 500001,
  stationID: 60000880,
});

test("retiring miners are excluded from fresh ice discovery but retain their own existing work", () => {
  const flight = { flightID: "retiring", family: "miner", phase: "docked",
    retirementOperationID: "retirement" };
  const service = createKnownSpaceIceEligibility({
    state: () => ({ flights: { retiring: flight } }), authorizeDestination: () => true,
    actors: () => [{ actorID: "pilot", role: "miner" }],
    buildSnapshots: () => [{}],
  });
  assert.equal(service.qualify(flight, REQUEST).errorMsg, "ICE_FLEET_RETIRING");
  assert.equal(service.list(REQUEST).fleets.length, 0);
  assert.equal(service.list(REQUEST).rejections[0].reason, "ICE_FLEET_RETIRING");
  flight.knownSpaceIceExpedition = { ownerID: REQUEST.missionID };
  assert.equal(service.qualify(flight, REQUEST).success, true);
  assert.equal(service.list(REQUEST).fleets.length, 0);
});

test("the authored ice wing qualifies through its real fit", { skip: unavailable }, () => {
  assert.equal(CALDARI_MINING_EMPLOYER.corporationID, 98190101);
  const f = buildFixture([
    actor("support", "jita_mining_support_orca_v2", "mining_support"),
    actor("ice-1", "jita_ice_miner_mackinaw_v2"),
    actor("ice-2", "jita_ice_miner_mackinaw_v2"),
  ]);

  assert.deepEqual(f.eligibility.qualify(f.flight, REQUEST), { success: true });
  assert.deepEqual(f.eligibility.list(REQUEST).fleets, [{
    flightID: "ice-flight",
    systemID: 30_000_142,
    corporationID: CALDARI_MINING_EMPLOYER.corporationID,
    factionID: 500001,
    operationalBaseStationID: 0,
  }]);
});

test("an ordinary ore fit and a mixed flight do not acquire ice capability", { skip: unavailable }, () => {
  const oreOnly = buildFixture([
    actor("ore", "jita_miner_corporate_retriever_v2"),
  ]);
  assert.equal(
    oreOnly.eligibility.qualify(oreOnly.flight, REQUEST).errorMsg,
    "NO_ICE_HARVESTING_CAPABILITY",
  );

  const mixedActors = [
    actor("ice", "jita_ice_miner_mackinaw_v2"),
    { actorID: "escort", role: "combat", profileID: "unused" },
  ];
  const mixed = buildFixture(mixedActors);
  assert.equal(
    mixed.eligibility.qualify(mixed.flight, REQUEST).errorMsg,
    "MIXED_OR_NON_MINING_FLIGHT",
  );
});

test("revoked destination, work contract, supply, cargo, and availability stay live", { skip: unavailable }, () => {
  let authorized = true;
  let supplied = true;
  let contractBlocker = null;
  const f = buildFixture([
    actor("ice", "jita_ice_miner_mackinaw_v2"),
  ], {
    authorizeDestination: () => authorized,
    supplied: () => supplied,
    departureBlocker: () => contractBlocker,
  });

  assert.equal(f.eligibility.qualify(f.flight, REQUEST).success, true);
  authorized = false;
  assert.equal(f.eligibility.qualify(f.flight, REQUEST).errorMsg, "DESTINATION_NOT_AUTHORIZED");
  authorized = true;
  contractBlocker = "ROLE_WORK_ROUTE_CHANGED";
  assert.equal(f.eligibility.qualify(f.flight, REQUEST).errorMsg, "ROLE_WORK_ROUTE_CHANGED");
  contractBlocker = null;
  supplied = false;
  assert.equal(f.eligibility.qualify(f.flight, REQUEST).errorMsg, "ICE_FLEET_NOT_SUPPLIED");

  supplied = true;
  f.flight.phase = "virtual_transit";
  assert.equal(f.eligibility.list(REQUEST).rejections[0].reason, "ICE_FLEET_NOT_AVAILABLE");
});
