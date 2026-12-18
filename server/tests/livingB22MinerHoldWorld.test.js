"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// b22 B1 #269 H3 (R3, miner at its belt): a threatened non-journey miner on its duty keeps to its belt system through
// the staging window (its route does not advance: no return leg, no dock) and carries on after call-off. Fixture =
// livingDangerDutyWorld's home-duty miner. Single world file: EVEJS_TEST_WORLD=1, no server boot.

const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;
const helpers = require("./helpers/livingWorld");

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("b22-miner-hold-world-teardown");
  assert.equal(result.success, true, JSON.stringify(result));
});

// A materialized empire home-duty mining wing with a player on its grid (#334).
function fixture(t, { actorCount = 2, systemID = helpers.DEFAULT_SYSTEM_ID, beltID = 0, factionID = 500001, tier = "specialist", yieldTypeIDs = [] } = {}) {
  const space = require("../src/space/runtime");
  const world = require("../src/space/worldData");
  const homeSystem = systemID, now = 1_800_000_000_000;
  const home = world.getStationsForSystem(homeSystem)[0];
  const belt = world.getAsteroidBeltsForSystem(homeSystem).find(row => !beltID || row.itemID === beltID);
  assert.ok(belt, "the test system needs an asteroid belt");
  const scene = space.ensureScene(homeSystem);
  require("../src/services/mining/miningResourceSiteService").handleSceneCreated(scene);
  const employer = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS
    .find(row => row.factionID === factionID && row.specialty === "mining");
  const profiles = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const data = require("../src/space/npc/npcData");
  const doctrineID = require("../src/space/npc/governance/multiRoleMiningDoctrineCatalog")
    .getMiningFits(tier).ore.doctrineID;
  const actors = Array.from({ length: actorCount }, (_unused, i) => {
    const profileID = profiles.getLivingProfileID(doctrineID), profile = data.getNpcProfile(profileID);
    return helpers.actor(`duty-pilot-${i}`, { ...data.getNpcLoadout(profile.loadoutID).governance,
      role: "miner", profileID, shipTypeID: profile.shipTypeID, skillTier: tier,
      homeStationID: home.itemID, flightID: "duty-wing", currentSystemID: homeSystem,
      corporationID: employer.corporationID, factionID, pilot: { characterID: 99090301 + i } });
  });
  const flight = helpers.flight("duty-wing", actors, { spawnGroupID: "living_jita_miner_wing_barge", currentSystemID: homeSystem, routeID: "duty-route", currentNodeIndex: 0,
    direction: 1, phase: "duty", materialized: false, entityIDs: [], nextTransitionAtMs: now + 3_600_000,
    homeCorporationID: employer.corporationID, homeFactionID: factionID, homeSystemID: homeSystem,
    empireTerritoryRevision: 1, homeStationID: home.itemID, operationalBaseStationID: home.itemID });
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createLivingEconomyRuntime } = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const economy = createLivingEconomyRuntime({ marketDaemonClient: new Proxy({}, {
    get: () => () => { throw Error("FORBIDDEN_TEST_MARKET"); } }) });
  economy._testing.setRuntimeStateForTest(helpers.buildEconomyState({ ready: true }), now);
  const universe = createLivingUniverseRuntime({ spaceRuntime: space,
    config: { miningMissionsEnabled: true, livingUniverseMaterializationsPerTick: 10 },
    livingEconomyRuntime: economy, log: { info() {}, debug() {}, warn() {} } });
  const corporateTerritories = { rules: { empireTerritoryRevision: 1, hosting: [{
    corporationID: employer.corporationID, stationID: home.itemID,
    ownerCorporationID: home.corporationID, reason: "controlled authorized fixture" }] },
    corporations: [{ corporationID: employer.corporationID, factionID: employer.factionID, specialty: "mining",
      bases: [{ stationID: home.itemID, systemID: homeSystem, operatingSystemIDs: [homeSystem], routeIDs: [flight.routeID] }] }] };
  const { state } = helpers.installUniverse({ runtime: universe, actors, flights: [flight], nowMs: now, corporateTerritories });
  const ledger = universe.machines.getCorporationStockLedger(); ledger.clear();
  ledger.factionAccess.configure(state);
  assert.equal(ledger.factionAccess.authorize(employer, home.itemID), true);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, now).issued, actorCount);
  const route = { routeID: flight.routeID, kind: "duty", systemID: homeSystem, systemIDs: [homeSystem],
    stationID: home.itemID, dutyAnchorID: belt.itemID, resourceFamily: "ore", station: home,
    entityIDs: [], yieldTypeIDs: typeof yieldTypeIDs === "function" ? yieldTypeIDs(scene) : yieldTypeIDs };
  universe._testing.setRouteDefinitionsForTest([route]);
  scene.sessions.set(99090101, { characterID: 99090101 });
  let time = now;
  t.mock.method(scene, "getCurrentSimTimeMs", () => time);
  t.after(() => { universe.machines.cleanupPhysicalFlight(flight); scene.sessions.clear(); });
  return { space, scene, universe, flight, route, state, actors, economy, home, belt,
    now, clock: { get: () => time, set: value => { time = value; } } };
}



const ALENTENE = { systemID: 30005304, beltID: 40335396, factionID: 500004, tier: "competent", actorCount: 2 };

function threaten(f) {
  f.scene.sessions.clear();                       // nobody watching: the duty stays virtual
  const flight = f.flight;
  flight.phase = "duty"; flight.materialized = false; flight.encounterID = "LUC-1";
  flight.nextTransitionAtMs = f.now + 1_000;
  f.state.encounters["LUC-1"] = { encounterID: "LUC-1", phase: "staging", defendersKeepWorking: true, wingsTravel: true,
    targetSystemID: flight.currentSystemID, attackerFlightID: "none", defenderFlightID: flight.flightID,
    attackerFlightIDs: [], defenderFlightIDs: [flight.flightID], participantSnapshots: {} };
  const space = { scenes: new Map() };
  return { space, run(at) { f.clock.set(at); f.universe.machines.rebuildFlightSchedule(at); f.universe.machines.runScheduledFlights(space, at); } };
}

test("R3 miner: a threatened miner on its belt duty stays through the whole staging window", { skip }, t => {
  const f = fixture(t, ALENTENE);
  const w = threaten(f);
  for (let at = f.now + 2_000; at <= f.now + 600_000; at += 5_000) w.run(at);
  assert.equal(f.flight.phase, "duty", "no return leg, no dock");
  assert.equal(f.flight.currentSystemID, ALENTENE.systemID);
  assert.equal(f.flight.encounterID, "LUC-1");
});

test("R3 miner control: after call-off the duty carries on (its own next step runs)", { skip }, t => {
  const f = fixture(t, ALENTENE);
  const w = threaten(f);
  for (let at = f.now + 2_000; at <= f.now + 60_000; at += 5_000) w.run(at);
  assert.equal(f.flight.phase, "duty");
  f.state.encounters["LUC-1"].phase = "resolved"; f.flight.encounterID = null;
  f.flight.nextTransitionAtMs = f.now + 61_000;
  for (let at = f.now + 65_000; at <= f.now + 200_000; at += 5_000) w.run(at);
  assert.notEqual(f.flight.phase, "duty", `it moved on: ${f.flight.lastTransitionReason}`);
});
