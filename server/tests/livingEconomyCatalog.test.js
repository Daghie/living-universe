"use strict";
require("./helpers/testEnv")();
// The isolated store has no item table until it is linked: a hull's packaged size
// is resolved through it, so a file on disk alone is not enough (#288).
const reference = require("./helpers/referenceData").linkReferenceData();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const policy = require("../src/services/mining/lowsecResourcePolicy");

test("every spawnable ordinary ore is catalogued, including all named Mercoxit grades", () => {
  for (const family of Object.values(policy.FAMILIES)) {
    for (const id of family.typeIDs.slice(0, policy.BELT_VARIANT_COUNT)) {
      assert.equal(catalog.getGood(id)?.category, catalog.CATEGORY.ORE, String(id));
    }
  }
  const morphite = catalog.TRADE_GOODS.find(g => g.name === "Morphite");
  assert.ok(catalog.isMineralGood(morphite));
  assert.equal(morphite.targetQuantity, 200);
  assert.equal(morphite.productionBatch, 0);
  assert.ok(catalog.PROCUREMENT_INPUT_GOODS.includes(morphite));
});

test("ordinary effective resource outputs and Mercoxit yields agree with native reference data", t => {
  const data = path.resolve(__dirname, "../../_local/gameStore/data");
  const files = ["itemTypes", "reprocessingStatic", "asteroidTypesBySolarSystemID"];
  if (files.some(name => !fs.existsSync(path.join(data, name, "data.json")))) {
    t.skip("native item/reprocessing/belt reference tables unavailable"); return;
  }
  const read = name => JSON.parse(fs.readFileSync(path.join(data, name, "data.json"), "utf8"));
  const items = new Map(read("itemTypes").types.map(row => [row.typeID, row]));
  const profiles = new Map(read("reprocessingStatic").reprocessingTypes.map(row => [row.typeID, row]));
  const ids = new Set(Object.values(policy.FAMILIES).flatMap(f => f.typeIDs));
  for (const row of Object.values(read("asteroidTypesBySolarSystemID").systems)) for (const id of row) ids.add(id);
  for (const id of ids) {
    if (policy.MOON_TYPE_IDS.includes(id)) continue;
    const item = items.get(id), profile = profiles.get(id), good = catalog.getGood(id);
    assert.ok(good, item?.name || String(id));
    assert.equal(good.name, item.name);
    assert.ok(profile?.materials.length, item.name);
    for (const output of profile.materials) {
      assert.ok(catalog.getGood(output.materialTypeID), `${item.name}: registered output`);
      assert.equal(catalog.getGood(output.materialTypeID).name, items.get(output.materialTypeID).name);
    }
  }
  for (const [name, yieldUnits] of [["Mercoxit", 140], ["Mercoxit II-Grade", 147], ["Mercoxit III-Grade", 154]]) {
    const item = [...items.values()].find(row => row.name === name);
    const good = catalog.getGood(item.typeID), profile = profiles.get(item.typeID);
    const morphite = [...items.values()].find(row => row.name === "Morphite");
    assert.equal(good.volume, 40);
    assert.equal(profile.portionSize, 100);
    assert.deepEqual(profile.materials, [{ materialTypeID: morphite.typeID, quantity: yieldUnits }]);
    assert.deepEqual(good.oreReserveYield, { portionSize: profile.portionSize, materials: profile.materials });
    assert.equal(good.priceAnchor, item.basePrice / profile.portionSize);
  }
});

// #288: generated hull rows carry the assembled SDE volume; a hold takes the crate.
const factionGoods = require("../src/space/npc/ambientTraffic/factionProductionGoods.json");
const routePlanner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");
const generatedHull = name => factionGoods.find(row => row.category === "ship" && row.name === name);

test("generated hull rows are read at their packaged volume, and keep the generated one when unresolved", () => {
  const merlin = generatedHull("Merlin");
  assert.equal(merlin.volume, 16500, "the generated row is the assembled size this fix corrects");
  assert.equal(catalog.packagedShipGood(merlin, () => 2500).volume, 2500);
  assert.equal(catalog.packagedShipGood(merlin, () => 0).volume, 16500);
  let lookups = 0;
  const once = catalog.packagedShipGood(merlin, () => { lookups += 1; return 2500; });
  assert.equal(lookups, 0, "nothing is resolved at load");
  assert.equal(once.volume + once.volume, 5000);
  assert.equal(lookups, 1, "resolved once, then cached");
  assert.ok(Object.isFrozen(once));
  assert.deepEqual({ ...once }, { ...catalog.packagedShipGood(merlin, () => 2500) });
  for (const row of factionGoods.filter(g => g.category === "ship")) {
    assert.equal(typeof Object.getOwnPropertyDescriptor(catalog.getGood(row.typeID), "volume").get, "function", row.name);
  }
});

test("a packaged Merlin is a carriable hull request for a three-hull feeder wing; an oversized crate is not", () => {
  const opportunity = good => ({ good, sourceStation: { stationID: 1 }, destinationStation: { stationID: 2 },
    routeSpec: { routeClass: "feeder", riskBand: "highsec", allowedLogisticsClasses: ["feeder"] },
    sourceUnitPrice: good.priceAnchor, sourceAvailable: 3, destinationNeeded: 1, priorityDemandUnits: 1,
    jumps: 1, travelMinutes: 5, score: 1, estimatedGrossMargin: 0 });
  const wing = { logisticsClass: "feeder", capacityM3: 4680, wingHulls: 3, maximumCargoValueISK: 1, shipmentMultiplier: 1 };
  const choose = good => routePlanner.chooseForFlight({}, 1, [opportunity(good)], wing);
  const merlin = catalog.packagedShipGood(generatedHull("Merlin"), () => 2500);
  const candidate = choose(merlin);
  assert.ok(candidate, "the Merlin crate fits");
  assert.equal(candidate.quantity, 1);
  assert.equal(candidate.cargoVolume, 2500);
  assert.equal(choose(catalog.packagedShipGood(generatedHull("Merlin"), () => 0)), null,
    "at its assembled 16,500 m3 the same hull is refused, as on the played world");
  const raven = generatedHull("Raven");
  assert.ok(raven, "a battleship row exists to size");
  assert.equal(choose(catalog.packagedShipGood(raven, () => 50000)), null,
    "a 50,000 m3 crate exceeds the whole 3 x 4,680 m3 wing and is still refused");
});

test("catalogued hulls resolve to their packaged volume against native reference data", t => {
  if (!reference.available) { t.skip(reference.reason || "native item reference table unavailable"); return; }
  assert.equal(catalog.getGood(603).volume, 2500, "Merlin");
  assert.equal(catalog.getGood(621).volume, 10000, "Caracal");
  assert.equal(catalog.getGood(648).volume, 20000, "Badger");
});
