"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

test("a pirate factory with no prior salvage builds Small Cargohold Optimization I from the grant, conserving inputs and output", { skip }, async () => {
  const { memoryLedger } = require("./helpers/startingSalvage");
  const pool = memoryLedger().pool;
  const policy = require("../src/_secondary/factionStartingSalvage");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const owner = owners.EMPLOYERS.find(row => row.pirate && row.factionName === "Guristas Pirates");
  const station = { ...catalog.getFactionIndustryStation({ corporationID: owner.corporationID,
    factionID: owner.factionID, stationID: 60012568, pirateFacility: true }), stationID: 60012568 };
  policy.createFactionStartingSalvage({ resources: pool,
    listTypes: () => require("../src/services/inventory/itemTypeRegistry").listItemTypes(),
    workplaces: () => [{ factionID: owner.factionID, bases: [station, { ...station, stationID: 60012571 }] }],
  }).initialize([], 1000, "existing-world");
  const good = catalog.GOODS.find(row => row.name === "Small Cargohold Optimization I"); assert.ok(good);
  const recipe = industry.getRecipe(good, station); assert.ok(recipe);
  assert.deepEqual(recipe.materials.map(row => [row.typeName, row.quantityPerRun]).sort(), [
    ["Alloyed Tritanium Bar", 4], ["Fried Interface Circuit", 6], ["Tripped Power Circuit", 3],
  ]);
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const stock = (_map, id, typeID) => ({ quantity: pool.available(owner.factionID, typeID, id), price: 1 });
  const candidate = { good, recipe, station, runs: 1, outputQuantity: 1, inputs: [], demandDriven: true };
  const job = industry._testing.createManufacturingJob(state, candidate,
    { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 },
    { pilotID: 1, name: "Guristas Manufacturer", skills: {} }, new Map(), stock, 1000);
  assert.ok(job);
  const deps = { getStockRow: stock, addEvent() {}, adjustStock: async adjustment => {
    const details = { corporationID: owner.corporationID, stationID: station.stationID,
      token: adjustment.adjustmentID, authority: "living-economy",
      items: [{ typeID: adjustment.good.typeID, quantity: Math.abs(adjustment.deltaQuantity) }] };
    if (adjustment.deltaQuantity < 0) { pool.reserve(details); pool.consume(details); }
    else pool.credit(details);
    return { success: true };
  } };
  assert.equal(await industry._testing.reserveInputs(state, job, new Map(), deps, 1000), true);
  assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 1), true);
  await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs + 2);
  assert.equal(pool.available(owner.factionID, good.typeID, station.stationID), 1);
  for (const input of recipe.materials) {
    assert.equal(pool.available(owner.factionID, input.typeID, station.stationID), 2500 - input.quantityPerRun);
    assert.equal(pool.available(owner.factionID, input.typeID, 60012571), 2500);
    assert.equal(pool.available(owner.factionID, input.typeID) + input.quantityPerRun, 5000);
  }
  console.log(`EVIDENCE ${JSON.stringify({ faction: owner.factionName, stationID: station.stationID,
    product: good.name, output: 1, consumed: recipe.materials.map(row => ({ itemName: row.typeName, quantity: row.quantityPerRun })) })}`);
});
