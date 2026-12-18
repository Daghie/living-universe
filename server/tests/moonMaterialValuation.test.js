"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const moon = require("../src/_secondary/factionMarkets/moonMaterials");
const { MOON_QUOTA_BY_TIER } = require("../src/_secondary/factionMarkets/policy");

// The committed LU goods table, not the SDE: runs in CI with no reference data.
const goods = require(path.join(__dirname, "../src/space/npc/ambientTraffic/lowsecMiningGoods.json"))
  .filter(good => good.category === "moon_material");

test("every catalogued moon material has a tier by name, and its anchor agrees with the pinned price", () => {
  assert.equal(goods.length, 20);
  for (const good of goods) {
    const tier = moon.tierOf(good.name);
    assert.ok(tier, `${good.name} has a tier`);
    assert.equal(good.priceAnchor, moon.referencePrice(good.name), `${good.name}'s anchor is the reviewed snapshot price`);
  }
  assert.equal(Object.values(moon.TIERS).flat().length, 20);
});

test("all twenty generated moon ore values retain every real refine output at 50% yield", () => {
  const ores = require("../src/space/npc/ambientTraffic/lowsecMiningGoods.json").filter(good => good.typeID >= 45490 && good.typeID <= 45513);
  assert.equal(ores.length, 20);
  // Build 3396210 native portions, including the ordinary-mineral coproducts.
  const zeolites = ores.find(good => good.name === "Zeolites");
  assert.equal(zeolites.priceAnchor, moon.moonOreValue({ batchUnits: 100, yieldRate: 0.5,
    outputs: [{ name: "Pyerite", quantity: 8000 }, { name: "Mexallon", quantity: 400 }, { name: "Atmospheric Gases", quantity: 65 }],
    priceOf: name => ({ Pyerite: 21, Mexallon: 76 }[name] ?? moon.referencePrice(name)) }));
  for (const ore of ores) assert.ok(ore.priceAnchor > 0, ore.name);
});

// #255 owner Q13: per-faction quotas per material.
test("moon-material quotas follow the owner's tiers", () => {
  assert.deepEqual(MOON_QUOTA_BY_TIER, { R4: 10_000, R8: 5_000, R16: 5_000, R32: 3_000, R64: 1_000 });
  assert.equal(moon.quotaFor("Hydrocarbons"), 10_000);
  assert.equal(moon.quotaFor("Cobalt"), 5_000);
  assert.equal(moon.quotaFor("Cadmium"), 5_000);
  assert.equal(moon.quotaFor("Mercury"), 3_000);
  assert.equal(moon.quotaFor("Thulium"), 1_000);
  assert.equal(moon.quotaFor("Tritanium"), null);
});

// #255 owner Q11: real snapshot prices as they are. Until the table is filled
// from a pinned snapshot, no moon material has a listing price.
test("the moon price table lists all twenty materials and withholds unreviewed prices", () => {
  const table = moon.loadPrices();
  assert.equal(table.byName.size, 20);
  for (const good of goods) assert.ok(table.byName.has(good.name), good.name);
  if (table.source?.status === "unreviewed") {
    for (const good of goods) assert.equal(moon.referencePrice(good.name, table), null);
  } else {
    assert.ok(table.source.sha256 && table.source.url, "an imported table records its snapshot");
    // "incomplete" leaves a material the snapshot did not quote unpriced, and so unsold.
    for (const good of goods) {
      if (table.source.status === "reviewed" || !table.source.missing.includes(good.name)) {
        assert.ok(moon.referencePrice(good.name, table) > 0, good.name);
      }
    }
  }
});

// #258 M8: raw moon ore is worth its refined outputs, by-products included.
test("raw moon ore value is the sum of its outputs at the reference prices and yield", () => {
  const prices = { Hydrocarbons: 500, Pyerite: 10, Mexallon: 80 };
  const value = moon.moonOreValue({ batchUnits: 100, yieldRate: 0.5, priceOf: name => prices[name],
    outputs: [{ name: "Hydrocarbons", quantity: 65 }, { name: "Pyerite", quantity: 200 }, { name: "Mexallon", quantity: 30 }] });
  assert.equal(value, (65 * 500 + 200 * 10 + 30 * 80) * 0.5 / 100);
  assert.equal(moon.moonOreValue({ batchUnits: 100, priceOf: () => null, outputs: [{ name: "Cobalt", quantity: 1 }] }), null,
    "an unpriced output gives no value rather than a wrong one");
  assert.throws(() => moon.moonOreValue({ batchUnits: 0, priceOf: () => 1, outputs: [] }), /MOON_ORE_VALUE_INVALID/);
});

test("the snapshot importer prices moon materials by name at Jita 4-4 and records its source", () => {
  const { buildTable } = require("../../tools/faction-markets/import-moon-prices");
  const table = require("../src/_secondary/factionMarkets/moonMaterialPrices.json");
  const csvText = ["order_id,duration,is_buy_order,issued,location_id,min_volume,price,range,system_id,type_id,volume_remain,volume_total",
    "1,90,false,x,60003760,1,520.5,region,30000142,16633,10,10",
    "2,90,false,x,60003760,1,510,region,30000142,16633,10,10",
    "3,90,true,x,60003760,1,490,station,30000142,16633,10,10",
    "4,90,false,x,60008494,1,1,region,30002187,16633,10,10",
    "5,90,true,x,60003760,1,9000,station,30000142,16650,10,10"].join("\n");
  const source = { url: "https://data.everef.net/market-orders/example.v3.csv.bz2", capturedAt: "2026-09-15T00:00:00Z",
    sha256: "a".repeat(64) };
  const result = buildTable({ csvText, source, table, goods });
  const row = name => result.materials.find(material => material.name === name);
  assert.equal(row("Hydrocarbons").priceISK, 500, "midpoint of 490 bid and 510 ask; Amarr's 1 ISK ask is elsewhere");
  assert.equal(row("Dysprosium").priceISK, 9000, "a one-sided quote uses that side");
  assert.equal(row("Cobalt").priceISK, null);
  assert.equal(result.source.status, "incomplete");
  assert.equal(result.source.sha256, source.sha256);
  assert.throws(() => buildTable({ csvText, source: { url: "x" }, table, goods }), /sha256/);
});
