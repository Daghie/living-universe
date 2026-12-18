"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// Danger map and home-duty miners (owner Idea 10; LU Industry Pilot Logic point 5): a docked miner
// whose belt system is red stays docked (danger-wait), and a miner coming home with its trip done
// still arrives and settles while the system is red (the off-grid settle is never blocked).

const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;
const helpers = require("./helpers/livingWorld");
const { createDangerMap, setSharedForTests, RED_MS } = require("../src/_secondary/livingDangerMap");

test.after(async () => {
  const result = await require("../src/gameStore").shutdown("danger-duty-world-teardown");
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

test("a docked home-duty miner waits while its belt system is red, leaves when it ends; arrival settle still runs", { skip }, t => {
  const f = fixture(t, ALENTENE);
  const clock = { t: f.now };
  const danger = createDangerMap({ now: () => clock.t, log: () => {} });
  setSharedForTests(danger);
  t.after(() => setSharedForTests(null));
  const flight = f.flight;
  danger.onAttack({ factionID: ALENTENE.factionID, systemID: ALENTENE.systemID, atMs: clock.t });
  // docked at home and due to depart
  flight.phase = "docked";
  flight.nextTransitionAtMs = clock.t;
  flight.materialized = false;
  f.universe.machines.tickVirtual(f.space, f.route, flight, clock.t);
  assert.equal(flight.lastTransitionReason, "danger-wait");
  assert.equal(flight.phase, "docked", "still docked");
  assert.ok(flight.nextTransitionAtMs > clock.t && flight.nextTransitionAtMs <= clock.t + RED_MS, "wakes at the red's end");
  // the arrival side is untouched: a miner returning home settles at once even though the system is red
  f.scene.sessions.clear(); // nobody watching: the return stays virtual
  flight.phase = "virtual_duty_return";
  flight.nextTransitionAtMs = clock.t;
  flight.lastTransitionReason = "test";
  const trips = f.universe.getStatus ? 0 : 0;
  f.universe.machines.tickVirtual(f.space, f.route, flight, clock.t + 1);
  assert.equal(flight.phase, "docked", "arrival and settle ran: " + flight.lastTransitionReason);
  assert.notEqual(flight.lastTransitionReason, "danger-wait");
  void trips;
});
