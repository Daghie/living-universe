"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();

test("a real population's planetary plans preserve every pilot, employer, role and issued fit", {
  skip: reference.available ? false : reference.reason,
}, t => {
  const ambient = "../src/space/npc/ambientTraffic/";
  const population = require(ambient + "livingUniverseRuntime").createLivingUniverseRuntime()
    .plan.buildPopulationPlan(1000, 1_800_000_000_000);
  const ledger = require(ambient + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const pi = require("../src/_secondary/planetaryOperators/runtime");
  const service = pi.createDefault();
  const before = JSON.stringify(population);
  const factions = pi.factionIDs();
  for (let i = 0; i < factions.length; i++) service.pass({ ledger, livingState: population, nowMs: 1_800_000_000_000 });
  assert.equal(JSON.stringify(population), before, "designation may not mutate pilots, flights, employers or fits");
  const world = require("../src/space/worldData");
  const planner = require(ambient + "livingEconomyRoutePlanner");
  const catalog = require(ambient + "livingEconomyCatalog");
  const reports = [];
  for (const factionID of factions) {
    const { plan } = service.report(factionID);
    assert.ok(plan, String(factionID));
    assert.equal(plan.operators.length, 2, String(factionID));
    assert.equal(plan.blocker, null, `${factionID}: ${plan.blocker}`);
    assert.deepEqual(plan.missingNames, [], String(factionID));
    assert.deepEqual(plan.blocked, [], String(factionID));
    for (const planet of plan.planets) {
      const actual = world.getCelestialByID(planet.planetID);
      assert.ok(actual, String(planet.planetID));
      assert.equal(actual.typeID, planet.typeID);
      assert.equal(actual.solarSystemID, planet.systemID);
      assert.equal(world.getStationByID(planet.berthStationID)?.solarSystemID, planet.systemID);
    }
    const keys = plan.operators.map(row => row.operatorKey);
    const routes = plan.planets.map(planet => ({ planetID: planet.planetID, name: world.getCelestialByID(planet.planetID)?.itemName,
      berth: planet.berthStationID, route: Boolean(planner.buildRouteSpec(catalog.getStation(planet.berthStationID), catalog.getStation(plan.hubStationID), factionID)) }));
    service.planFaction(factionID, { ...population, flights: Object.fromEntries(Object.entries(population.flights).reverse()) }, [], 1_800_000_000_000);
    assert.deepEqual(service.report(factionID).plan.operators.map(row => row.operatorKey), keys);
    reports.push({ factionID, operators: keys, planets: routes, lanes: plan.lanes.length, missing: plan.missingNames, blocked: plan.blocked });
  }
  assert.equal(JSON.stringify(population), before);
  t.diagnostic(JSON.stringify({ population: Object.keys(population.actors).length, factions: reports }));
});
