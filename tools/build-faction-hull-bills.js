"use strict";

// Reviewed native-value substitutions; this never reads or writes a world.
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");

const PIRATE_HULL_NAMES = Object.freeze([
  "Gila", "Rattlesnake", "Worm", "Alligator",
  "Cynabal", "Machariel", "Dramiel", "Khizriel",
  "Bhaalgorn", "Ashimmu", "Cruor", "Phantasm", "Nightmare", "Succubus",
  "Vigilant", "Vindicator", "Daredevil",
]);

function createHullBillBuilder({ types, definitions, bills, getGood }) {
  const byID = new Map(types.map(row => [row.typeID, row]));
  const byName = new Map(types.map(row => [row.name, row]));
  const byProduct = new Map(definitions.filter(row => row.activities?.manufacturing)
    .map(row => [row.productTypeID, row]));
  // Keep the reviewed quotes stable when an unrelated market anchor moves.
  const quotes = new Map(Object.entries(bills.prices).map(([id, row]) =>
    [Number(id), { unitValueISK: row.valueISK, priceSource: row.source }]));
  for (const entry of Object.values(bills.entries)) for (const input of entry.eveMaterials) {
    if (!quotes.has(input.typeID)) quotes.set(input.typeID,
      { unitValueISK: input.unitValueISK, priceSource: input.priceSource });
  }
  function buildEntry(name, priceAnchorISK = null) {
    const type = byName.get(name);
    assert.ok(type?.published, `Unknown or unpublished hull: ${name}`);
    const definition = byProduct.get(type.typeID);
    const activity = definition?.activities.manufacturing;
    const outputPerRun = activity?.products.find(row => row.typeID === type.typeID)?.quantity;
    assert.equal(outputPerRun, 1, `${name}: one hull per native run`);
    priceAnchorISK ??= bills.entries[type.typeID]?.priceAnchorISK || getGood(type.typeID)?.priceAnchor;
    assert.ok(priceAnchorISK > 0, `${name}: missing price anchor`);
    const eveMaterials = (activity.materials || []).map(input => {
      const ingredient = byID.get(input.typeID);
      const anchor = getGood(input.typeID)?.priceAnchor;
      const quote = quotes.get(input.typeID) || {
        unitValueISK: Number(anchor) || Number(ingredient?.basePrice),
        priceSource: anchor ? "LU static anchor" : "SDE basePrice",
      };
      assert.ok(quote.unitValueISK > 0, `${name}: unpriced ingredient ${input.typeID}`);
      return { typeID: input.typeID, name: ingredient.name, quantity: input.quantity, ...quote };
    });
    const physical = eveMaterials.filter(input => /NET Resonator$/.test(input.name));
    const value = inputs => inputs.reduce((sum, input) => sum + input.quantity * input.unitValueISK, 0);
    const eveValueISK = value(eveMaterials), physicalValueISK = value(physical);
    const mineralValueISK = eveMaterials.length ? eveValueISK - physicalValueISK : priceAnchorISK * 0.82;
    const materials = bills.mix.map(input => ({ typeID: input.typeID,
      typeName: bills.prices[input.typeID].name,
      quantityPerRun: Math.ceil(mineralValueISK * input.share / bills.prices[input.typeID].valueISK),
    })).concat(physical.map(input => ({ typeID: input.typeID, typeName: input.name,
      quantityPerRun: input.quantity })));
    return { name, blueprintTypeID: definition.blueprintTypeID, outputPerRun,
      rule: eveMaterials.length ? "native-ingredient-value" : "fabrication-fallback-empty-native-bill",
      priceAnchorISK, eveMaterials, eveValueISK, physicalValueISK, mineralValueISK, materials };
  }
  return { buildEntry, typeID: name => byName.get(name)?.typeID };
}

function main(args) {
  assert.ok(args.length === 1 && ["--check", "--write"].includes(args[0]),
    "Usage: node tools/build-faction-hull-bills.js --check|--write");
  const root = path.join(__dirname, "..");
  const file = path.join(root, "server/src/_secondary/factionHullBills.json");
  const original = fs.readFileSync(file, "utf8"), bills = JSON.parse(original);
  const read = table => JSON.parse(fs.readFileSync(path.join(root, "_local/gameStore/data", table, "data.json")));
  const builder = createHullBillBuilder({ types: read("itemTypes").types,
    definitions: read("industryBlueprints").blueprintDefinitions, bills,
    getGood: require("../server/src/space/npc/ambientTraffic/livingEconomyCatalog").getGood });
  const entries = Object.fromEntries(Object.entries(bills.entries).map(([id, entry]) =>
    [id, builder.buildEntry(entry.name)]));
  assert.equal(JSON.stringify({ ...bills, entries }, null, 2) + "\n", original,
    "Existing bills must reproduce byte for byte before any write");
  console.log(`Reproduced ${Object.keys(entries).length} existing hull bills byte for byte.`);
  if (args[0] === "--write") {
    for (const name of PIRATE_HULL_NAMES) entries[builder.typeID(name)] = builder.buildEntry(name);
    fs.writeFileSync(file, JSON.stringify({ ...bills, entries }, null, 2) + "\n");
    console.log(`Wrote ${Object.keys(entries).length} reviewed hull bills.`);
  }
}

if (require.main === module) main(process.argv.slice(2));
module.exports = { createHullBillBuilder, PIRATE_HULL_NAMES };
