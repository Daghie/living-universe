"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test"), assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";

test("all seven named refined ice products receive independent targets in a real faction population", { skip }, async () => {
  const catalog = require(root + "livingEconomyCatalog");
  const names = ["Heavy Water", "Liquid Ozone", "Strontium Clathrates", "Nitrogen Isotopes",
    "Helium Isotopes", "Oxygen Isotopes", "Hydrogen Isotopes"];
  const resolve = require("../src/space/npc/governance/doctrineAuthoring").itemTypeIDByName;
  const goods = names.map(name => {
    const good = catalog.getGood(resolve(name, "refined ice sale target"));
    assert.equal(good.name, name); assert.equal(good.category, catalog.CATEGORY.ICE_PRODUCT);
    assert.ok(good.priceAnchor > 0); return good;
  });
  assert.equal(catalog.TRADE_GOODS.filter(g => g.category === catalog.CATEGORY.ICE_PRODUCT).length, 7);
  const time = 1_700_000_000_000;
  const population = require(root + "livingUniverseRuntime").createLivingUniverseRuntime().plan.buildPopulationPlan(1000, time);
  const state = require(root + "livingEconomyState").buildDefaultState();
  const runtime = require(root + "livingEconomyRuntime").createLivingEconomyRuntime();
  runtime._testing.setRuntimeStateForTest(state, time);
  const port = runtime._testing.buildPulsePort(), ledger = port.getCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const before = ledger.factionResources.listBalances();
  const policy = await port.refreshMineralPolicy(population, time);
  for (const faction of policy.factions) {
    assert.ok(faction.bases.length > 0);
    for (const good of goods) {
      const material = faction.materials.find(row => row.typeID === good.typeID);
      assert.ok(material, `${faction.factionID} ${good.name}`);
      assert.equal(material.sellFloor, material.working);
      assert.equal(material.working, faction.bases.reduce((sum, base) => sum + base.working[good.typeID], 0));
      assert.ok(material.working >= faction.bases.length * good.targetQuantity);
      assert.equal(material.ready, 0);
      assert.ok(faction.bases.every(base => base.quantities[good.typeID] >= good.targetQuantity));
    }
  }
  assert.deepEqual(ledger.factionResources.listBalances(), before, "targets grant no ice or money");
  const reloaded = require(root + "livingEconomyState")._testing.normalizeState(structuredClone(state));
  assert.deepEqual(reloaded.mineralReservePolicy, policy);
  const work = structuredClone(policy.work);
  for (let i = 1; i <= 1000; i++) assert.equal(await port.refreshMineralPolicy(population, time + i), policy);
  assert.deepEqual(policy.work, work, "ticks inside the capture interval do not rebuild targets");
});
