"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";

test("a real fresh population has nine mineral policies, miners and complete loss bursts without grants", { skip }, async t => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  universe._testing.setRuntimeStateForTest(population, 1_700_000_000_000);
  const state = require(root + "livingEconomyState").buildDefaultState();
  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime();
  runtime._testing.setRuntimeStateForTest(state, 1_700_000_000_000);
  const port = runtime._testing.buildPulsePort();
  const ledger = port.getCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const before = ledger.factionResources.listBalances();
  const policy = await port.refreshMineralPolicy(population, 1_700_000_000_000);
  assert.equal(policy.factions.length, 9);
  for (const faction of policy.factions) {
    t.diagnostic(JSON.stringify({ factionID: faction.factionID, bases: faction.bases.length, miners: faction.miners,
      burst: faction.burst, workingTritanium: faction.minerals[0].working }));
    assert.ok(faction.bases.length > 0);
    assert.ok(faction.miners.length > 0);
    assert.ok(faction.burst.fits >= 24);
    assert.deepEqual(faction.burst.blockers, []);
    assert.equal(faction.minerals[0].strategic, 500_000_000);
    assert.equal(faction.minerals[7].strategic, 500_000);
  }
  assert.deepEqual(ledger.factionResources.listBalances(), before);
  const work = structuredClone(policy.work);
  // This is the real runtime port: zero roster, yield, recipe or balance scans
  // across a thousand ticks inside the capture interval.
  for (let i = 1; i <= 1000; i++) assert.equal(await port.refreshMineralPolicy(population, 1_700_000_000_000 + i), policy);
  assert.deepEqual(policy.work, work);
  const reloaded = require(root + "livingEconomyState")._testing.normalizeState(structuredClone(state));
  assert.deepEqual(reloaded.mineralReservePolicy, policy, "policy survives the normal persistence contract");
});

test("native corridor ore yields every mineral and has legal routes from all nine faction homes", { skip }, t => {
  const world = require("../src/space/worldData"), policy = require("../src/services/mining/lowsecResourcePolicy");
  const corridors = require(root + "livingLowsecCorridors").forWorld(world);
  const population = require(root + "livingUniverseRuntime").createLivingUniverseRuntime().plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const { FACTIONS } = require("../src/_secondary/mineralReservePolicy");
  const { MINERALS } = require("../src/_secondary/mineralReserveConfig");
  const refining = require(root + "livingEconomyReprocessing"), native = require("../src/services/reprocessing");
  const oreIDs = policy.enrichmentPlan("corridor").candidates.map(row => row.typeID);
  for (const mineral of MINERALS) assert.ok(oreIDs.some(id => refining.describeOrePortion(native, id, 0.5)?.perPortion.get(mineral.typeID) > 0), mineral.name);
  const reach = require(root + "territoryReach"), permission = require(root + "livingLowsecExpeditionPermission");
  for (const factionID of FACTIONS) {
    const miners = Object.values(population.flights).filter(f => f.homeFactionID === factionID && f.family === "miner");
    const targets = factionID < 500005 ? corridors.admittedSystemIDs()
      : corridors.corridors.find(row => row.pirateFactionID === factionID).admitted.map(row => row.systemID);
    let route = null, miner;
    for (const flight of miners) {
      if (factionID < 500005) {
        for (const target of targets) { route = permission.plan(world, factionID, flight.currentSystemID, target); if (route) break; }
      } else {
        const paths = reach.paths(reach.reach(corridors.graph, [flight.currentSystemID],
          id => !corridors.excludes(id) && ["lowsec", "nullsec"].includes(corridors.classify(id)), 32));
        route = targets.map(id => paths.get(id)).find(Boolean);
      }
      if (route) { miner = flight; break; }
    }
    assert.ok(route?.length, `faction ${factionID}: NO_LEGAL_MORPHITE_ROUTE`);
    assert.ok(policy.describeSystemResources({ band: "corridor", staticTypeIDs: [] }).beltTypeIDs.includes(11396));
    t.diagnostic(JSON.stringify({ factionID, corporationID: miner.homeCorporationID, morphiteOre: 11396, systemIDs: route }));
  }
  const factoryRecipes = require(root + "factionProductionRecipes"), catalog = require(root + "livingEconomyCatalog");
  for (const good of catalog.GOODS.filter(good => good.factionRecipe?.kind === "advanced")) {
    const recipe = factoryRecipes.recipe(good, catalog, undefined, 1, 98190102);
    assert.ok(recipe.materials.length);
    assert.ok(recipe.materials.every(row => catalog.getGood(row.typeID)?.category !== catalog.CATEGORY.ORE), good.name);
  }
});
