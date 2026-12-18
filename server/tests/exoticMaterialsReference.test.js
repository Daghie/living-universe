"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const skip = reference.requireTables(["itemTypes", "typeDogma", "industryBlueprints"]);
const database = require("../src/gameStore");
const registry = require("../src/services/inventory/itemTypeRegistry");
const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
const authored = require("../src/_secondary/exoticMaterials/exoticCatalog");
const adapter = require("../src/space/npc/ambientTraffic/livingExoticMaterials");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");

test("every exotic name resolves to its published reference-data family", { skip }, () => {
  const catalog = adapter.getCatalog();
  assert.deepEqual(catalog.problems, []);
  assert.equal(catalog.datacores.length, 17);
  assert.equal(catalog.decryptors.length, 8);
  assert.equal(catalog.pirates.length, 5);
  assert.equal(catalog.relicLoot.length, 2);
  for (const [entries, groupID] of [[catalog.datacores, 333], [catalog.decryptors, 1304],
    [catalog.pirates.map(row => catalog.get(row.ingredientTypeID)), 334], [catalog.relicLoot, 754]]) {
    for (const entry of entries) {
      const item = registry.resolveItemByTypeID(entry.typeID);
      assert.equal(item.name, entry.name);
      assert.equal(item.groupID, groupID, entry.name);
      assert.equal(item.published, true, entry.name);
      assert.equal(itemTypeIDByName(entry.name), entry.typeID);
      if (entry.expectedTypeID) assert.equal(entry.typeID, entry.expectedTypeID, entry.name);
    }
  }
});

test("all eight decryptor modifiers match the installed dogma attributes", { skip }, () => {
  const dogma = database.read("typeDogma", "/").data;
  for (const row of authored.DECRYPTORS) {
    const typeID = itemTypeIDByName(row.name);
    const attributes = dogma.typesByTypeID[typeID].attributes;
    assert.deepEqual([row.probabilityMultiplier, row.materialEfficiency, row.timeEfficiency, row.runs],
      [attributes[1112], attributes[1113], attributes[1114], attributes[1124]], row.name);
  }
});

test("every pirate hull's own NET bill matches its native manufacturing recipe", { skip }, () => {
  const definitions = database.read("industryBlueprints", "/").data.blueprintDefinitions;
  for (const faction of authored.PIRATE_FACTIONS) {
    const ingredientID = itemTypeIDByName(faction.ingredient);
    for (const [name, hullClass] of Object.entries(faction.hulls)) {
      const hullID = itemTypeIDByName(name);
      const definition = definitions.find(row => row.activities?.manufacturing?.products
        ?.some(product => product.typeID === hullID));
      assert.ok(definition, name);
      const net = definition.activities.manufacturing.materials.find(row => row.typeID === ingredientID);
      assert.ok(net, `${name}: ${faction.ingredient}`);
      assert.equal(net.quantity, authored.NET_PER_HULL_CLASS[hullClass], name);
    }
  }
});

test("every non-pirate advanced product has a supported native invention recipe", { skip }, () => {
  const catalog = adapter.getCatalog(), index = adapter.getIndex();
  const advanced = goods.filter(good => good.factionRecipe?.kind === "advanced" && !catalog.pirateHull(good.name));
  // #252 d9789f2b adds the two T2 gas modules to the #261 native-copy catalog.
  const baseline = require("./fixtures/pirateBillEmpireBaseline.json");
  assert.equal(baseline.nativeAdvancedTypeIDs.length, 133, "the original verified native catalog");
  const registered = new Set(advanced.map(good => good.typeID));
  const additions = baseline.phase6.advancedNames.map(name => {
    const good = advanced.find(entry => entry.name === name);
    assert.ok(good, `phase-6 native invention product ${name}`);
    return good.typeID;
  });
  assert.equal(additions.length, 42);
  const droneAdditions = [
    ["Acolyte II", 2205], ["Hornet II", 2466], ["Infiltrator II", 2175],
    ["Valkyrie II", 21640], ["Vespa II", 21638],
  ].map(([name, typeID]) => {
    assert.equal(advanced.find(good => good.name === name)?.typeID, typeID, name);
    assert.equal(index.get(typeID)?.supported, true, `${name}: native invention`);
    return typeID;
  });
  // b30.4 (owner order 23, items 27/34): the deep-core strip miner LU miners fly is invented natively.
  const deepCoreAdditions = [["Modulated Deep Core Strip Miner II", 24305]].map(([name, typeID]) => {
    assert.equal(advanced.find(good => good.name === name)?.typeID, typeID, name);
    assert.equal(index.get(typeID)?.supported, true, `${name}: native invention`);
    return typeID;
  });
  assert.equal(advanced.length, 181, "original 133 plus 17 hulls, 25 fit items, 5 gun-hull drones and 1 deep-core miner");
  assert.deepEqual([...registered].sort((a,b)=>a-b),
    [...baseline.nativeAdvancedTypeIDs,...additions,...droneAdditions,...deepCoreAdditions].sort((a,b)=>a-b));
  for (const typeID of baseline.nativeAdvancedTypeIDs)
    assert.ok(registered.has(typeID), `original advanced product ${typeID} remains registered`);
  for (const name of ["Gas Cloud Scoop II", "Gas Cloud Harvester II"])
    assert.ok(advanced.some(good => good.name === name), name);
  for (const good of advanced) {
    const recipe = index.get(good.typeID);
    assert.ok(recipe, good.name);
    assert.equal(recipe.supported, true, good.name);
    assert.ok(recipe.baseProbability > 0 && recipe.baseProbability <= 1, good.name);
    assert.ok(recipe.datacores.every(core => catalog.get(core.typeID)?.lane === "datacore"), good.name);
  }
});

test("native T1 copy time is per licensed run and the run limit only caps its size", { skip }, () => {
  const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const workforce = require("../src/space/npc/ambientTraffic/livingEconomyIndustrialWorkforce");
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const employer = owners.EMPLOYERS.find(e => e.factionID === 500001 && e.specialty === "industry");
  const source = adapter.getIndex().get(itemTypeIDByName("Hammerhead II"));
  const definition = database.read("industryBlueprints", "/").data.blueprintDefinitions
    .find(d => d.blueprintTypeID === source.sourceBlueprintTypeID);
  assert.equal(source.sourceCopyingSeconds, definition.activities.copying.time);
  const pilot = { pilotID: 1, name: "Copy scientist", skills: {} };
  for (const requested of [1, 10, source.sourceMaxProductionLimit + 1]) {
    const state = stateStore.buildDefaultState();
    const candidate = adapter.industry.sourceCopyCandidate({ station: { stationID: 1,
      corporationID: employer.corporationID }, good: { typeID: itemTypeIDByName("Hammerhead II") } }, source);
    candidate.runs = requested;
    const original = industry._testing.createBlueprintAsset(state, { corporationID: employer.corporationID,
      stationID: 1, blueprintTypeID: source.sourceBlueprintTypeID,
      productTypeID: source.sourceProductTypeID, original: true }, 1);
    const job = industry._testing.createBlueprintJob(state, candidate, original, "copying", pilot, 1);
    const runs = Math.min(requested, source.sourceMaxProductionLimit);
    assert.equal(job.copyRuns, runs);
    assert.equal(job.durationSeconds, Math.max(1, Math.round(definition.activities.copying.time * runs *
      workforce.scienceTimeMultiplier(pilot, "copying") * industry._testing.getTimeScale())));
  }
});
