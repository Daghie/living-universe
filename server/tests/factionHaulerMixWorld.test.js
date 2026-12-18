"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");

test("fresh faction crews choose their named hauler line and issue only finite supplied fits", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const root = "../src/space/npc/ambientTraffic/";
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.clear();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("MIX_TEST_PUBLIC_MARKET_FORBIDDEN"); } } });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ corporationStockLedger: ledger,
    livingEconomyRuntime: economy, spaceRuntime: { scenes: new Map() } });
  // Keep #287's original cohort and its exact finite-stock assertions. #294's
  // larger cohort can share finite Tayras from Market Operations at new homes;
  // livingShuttleHaulersWorld reconciles those grants, issues and balances.
  const population = universe.plan.buildPopulationPlan(5000, 1800000000000, { shuttleHaulersVersion: 0 });
  const npcs = require("../src/space/npc/npcData");
  const fits = require(root + "livingDeploymentFits").createDeploymentFitResolver(npcs);
  const registry = require("../src/space/npc/governance/regionalTrafficDoctrineCatalog");
  const author = require("../src/space/npc/governance/doctrineAuthoring");
  const validate = require("../src/space/npc/governance/npcDoctrineGovernance").validateDoctrine;
  const bands = require(root + "flightFamilies/families/hauler").bands;
  const counts = {}, rows = [];
  const haulers = Object.values(population.flights).filter(flight => flight.haulerMixVersion === 1);
  for (const flight of haulers) {
    const actor = population.actors[flight.actorIDs[0]], factionID = flight.homeFactionID;
    const raceKey = registry.getEmpireKeyForAffiliation(factionID, actor.raceID);
    const index = bands.findIndex(band => band.group === flight.haulerGroupKey);
    const expectedHull = registry.EMPIRE_DEFINITIONS[raceKey].haulers[index];
    assert.equal(actor.shipTypeID, author.itemTypeIDByName(expectedHull), `${factionID}/${flight.haulerGroupKey}`);
    for (const id of flight.actorIDs) {
      const pilot = population.actors[id], profile = npcs.getNpcProfile(pilot.profileID), loadout = npcs.getNpcLoadout(profile.loadoutID);
      assert.equal(validate({ ...loadout, ...loadout.governance, shipTypeID: pilot.shipTypeID, pilotSkills: pilot.pilotSkills }).success, true);
      assert.ok(fits(pilot));
    }
    counts[factionID] ||= Object.fromEntries(bands.map(band => [band.group, 0]));
    counts[factionID][flight.haulerGroupKey]++;
    rows.push({ factionID, flightID: flight.flightID, desired: flight.haulerGroupKey, desiredHull: expectedHull, actorIDs: flight.actorIDs });
  }
  assert.equal(Object.keys(counts).length, 9);
  for (const row of Object.values(counts)) assert.ok(Object.values(row).filter(count => count > 0).length >= 3);
  const choose = require("../src/_secondary/factionHaulerMix").chooseHaulerBand;
  for (const factionID of Object.keys(counts)) {
    const crews = rows.filter(row => row.factionID === Number(factionID));
    assert.deepEqual(crews.map(row => row.desired), crews.map((_, index) => choose(bands, index, crews.length)),
      "the actual faction crew count owns every percentile, including one-pilot tails");
  }
  universe._testing.setRuntimeStateForTest(population, 1800000000000);
  ledger.factionAccess.configure(population);
  const supplied = rows.find(row => row.factionID === 500001 && row.desired === "haulerSecure");
  assert.ok(supplied, "a 5000-pilot faction deal contains a secure hauler crew");
  const pilot = population.actors[supplied.actorIDs[0]], fit = fits(pilot);
  assert.equal(ledger.factionResources.credit({ corporationID: pilot.corporationID, stationID: pilot.homeStationID,
    token: "finite-larger-hauler-fixture", items: fit.items }).success, true);
  const result = universe.machines.ensureCorporationStockGenesis(population, 1800000000000);
  assert.equal(result.deficits, 0);
  assert.equal(pilot.shipTypeID, author.itemTypeIDByName("Bustard"));
  assert.equal(ledger.deployments.getIssue(pilot.corporationID, pilot.stockReservationID).status, "issued");
  const actual = {};
  for (const row of rows) {
    const actor = population.actors[row.actorIDs[0]], profile = npcs.getNpcProfile(actor.profileID);
    const policy = npcs.getNpcLoadout(profile.loadoutID).governance.logisticsProfile;
    actual[row.factionID] ||= {};
    actual[row.factionID][policy.logisticsClass] = (actual[row.factionID][policy.logisticsClass] || 0) + 1;
    const grant = ledger.deployments.getIssue(actor.corporationID, "pilot-genesis:" + actor.actorID);
    const line = registry.getEmpireKeyForAffiliation(row.factionID, actor.raceID);
    assert.equal(grant.shipTypeID, author.itemTypeIDByName(registry.EMPIRE_DEFINITIONS[line].haulers[0]));
    assert.equal(grant.items.find(item => item.typeID === grant.shipTypeID).quantity, 3);
    if (actor !== pilot) assert.equal(policy.logisticsClass, "feeder", "without finite larger stock the crew uses its small hauler");
  }
  const oldTokens = Object.values(population.actors).map(actor => actor.stockReservationID);
  universe.machines.ensureCorporationStockGenesis(population, 1800000001000);
  assert.deepEqual(Object.values(population.actors).map(actor => actor.stockReservationID), oldTokens);
  assert.equal(ledger.factionResources.available(500001, author.itemTypeIDByName("Bustard"), pilot.homeStationID), 0);
  const lostToken = pilot.stockReservationID;
  assert.equal(ledger.deployments.lose({ corporationID: pilot.corporationID, token: lostToken,
    actorID: pilot.actorID, nowMs: 1800000002000 }).success, true);
  pilot.stockDrawn = false; pilot.stockReservationID = null; pilot.stockGeneration = 1; pilot.losses = 1;
  universe.machines.ensureCorporationStockGenesis(population, 1800000003000);
  assert.equal(pilot.shipTypeID, author.itemTypeIDByName("Badger"), "a loss with no supplied Bustard draws a finite small fit");
  assert.equal(pilot.primaryShipTypeID, author.itemTypeIDByName("Bustard"));
  assert.equal(ledger.deployments.getIssue(pilot.corporationID, lostToken).status, "lost");
  assert.equal(ledger.factionResources.available(500001, author.itemTypeIDByName("Bustard"), pilot.homeStationID), 0);
  assert.equal(universe.inspect.getPilotProductionUsage().has(500001, author.itemTypeIDByName("Bustard")), true,
    "the desired primary remains buildable while its pilot flies a small fallback");
  const fallbackToken = pilot.stockReservationID;
  assert.equal(universe.machines.recoverFromFallbackFit(pilot), false, "working trips cannot create a missing larger fit");
  assert.equal(pilot.stockReservationID, fallbackToken);
  assert.equal(ledger.factionResources.credit({ corporationID: pilot.corporationID, stationID: pilot.homeStationID,
    token: "finite-larger-hauler-resupply", items: fit.items }).success, true);
  assert.equal(universe.machines.recoverFromFallbackFit(pilot), true);
  assert.equal(pilot.shipTypeID, author.itemTypeIDByName("Bustard"));
  assert.equal(pilot.primaryDoctrineID, null);
  assert.equal(ledger.deployments.getIssue(pilot.corporationID, fallbackToken).status, "returned");
  assert.equal(ledger.deployments.getIssue(pilot.corporationID, pilot.stockReservationID).status, "issued");
  assert.equal(ledger.factionResources.available(500001, author.itemTypeIDByName("Bustard"), pilot.homeStationID), 0);
  assert.equal(universe.machines.recoverFromFallbackFit(pilot), false, "the completed exchange cannot repeat");
  if (process.env.HAULER_MIX_REPORT) require("node:fs").writeFileSync(process.env.HAULER_MIX_REPORT,
    JSON.stringify({ desired: counts, actual, rows, genesis: result, finiteStockSupplied: { hull: "Bustard", quantity: 1 } }, null, 2));
});
