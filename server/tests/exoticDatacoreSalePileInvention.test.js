"use strict";
require("./helpers/isolatedGameStore");
// b22 C3 3b (P6): invention (planInvention / inventionReady at a station) never counts the unlisted datacore sale pile.
const test = require("node:test");
const assert = require("node:assert/strict");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const goods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
const exoticCatalog = require("../src/_secondary/exoticMaterials/exoticCatalog");
const invention = require("../src/_secondary/exoticMaterials/factionInvention");
const { createExoticIndustry } = require("../src/_secondary/exoticMaterials/exoticIndustry");

const ids = new Map();
exoticCatalog.DATACORES.forEach((name, index) => ids.set(name, 9000 + index));
exoticCatalog.DECRYPTORS.forEach((row, index) => ids.set(row.name, 9100 + index));
for (const row of exoticCatalog.PIRATE_FACTIONS) ids.set(row.ingredient, row.expectedTypeID);
for (const row of exoticCatalog.RELIC_LOOT) ids.set(row.name, row.expectedTypeID);
const catalog = exoticCatalog.createExoticCatalog({ resolveName: name => ids.get(name) || 0 });
const NANITE = ids.get("Datacore - Nanite Engineering"), MOLECULAR = ids.get("Datacore - Molecular Engineering");
const DC2 = goods.find(good => good.name === "Damage Control II").typeID;
const definitions = [
  { blueprintTypeID: 50_000, blueprintName: "T1", maxProductionLimit: 10, activities: { manufacturing: { products: [{ typeID: 70_000 }] }, copying: { time: 60 },
    invention: { time: 60, materials: [NANITE, MOLECULAR].map(typeID => ({ typeID, quantity: 2 })), products: [{ typeID: 50_001, quantity: 10, probability: 0.34 }] } } },
  { blueprintTypeID: 50_001, activities: { manufacturing: { products: [{ typeID: DC2 }] } } },
];
const index = invention.createInventionIndex({ definitions, isDatacore: typeID => catalog.datacores.some(row => row.typeID === typeID) });
const empire = employers.EMPLOYERS.find(row => !row.pirate);
const STATION = 60003760;
const station = { stationID: STATION, corporationID: empire.corporationID };
const good = goods.find(row => row.typeID === DC2);
const candidate = { good, recipe: { finiteRuns: true }, station };
// 3 of each core in stock, 2 of them pile: invention may count 1 of each (needs 2).
const stock = typeID => ({ [NANITE]: 3, [MOLECULAR]: 3 })[typeID] || 0;
const build = pile => createExoticIndustry({ getCatalog: () => catalog, getIndex: () => index, getEmployer: employers.getEmployer, goods,
  unlistedPile: (factionID, stationID, typeID) => factionID === empire.factionID && stationID === STATION ? pile : 0 });

test("P6 planInvention at the station counts stock minus the unlisted pile: 3 in stock, 2 pile -> short; no pile -> ready", () => {
  assert.equal(build(0).planInvention({ candidate, available: stock }).ok, true);
  const plan = build(2).planInvention({ candidate, available: stock });
  assert.equal(plan.ok, false);
  assert.equal(plan.reason, "WAITING_FOR_DATACORES");
});
test("P6 inventionReady (invent ahead) also leaves the pile alone", () => {
  const recipe = { finiteRuns: true };
  assert.equal(build(0).inventionReady({ good, recipe, available: stock, station }), true);
  assert.equal(build(2).inventionReady({ good, recipe, available: stock, station }), false);
});
test("P6 stock the bills already read net of the pile (billStock) is not subtracted twice", () => {
  assert.equal(build(2).planInvention({ candidate, available: () => 2, billStock: true }).ok, true);
});
