"use strict";

// Phase 1 against the real catalog and gate map: the opening stock adds up, prices differ the way
// the owner asked, and the runtime and the market bootstrap script price every row alike.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

test("real catalog: start stock is smaller than today's, spread wide, and no station above 35%", { skip }, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const { planStartStock, MAX_STATION_SHARE } = require("../src/_secondary/factionMarkets/localStartStock");
  const plan = planStartStock({ catalog });
  const TODAY_ISK = 490_570_240;
  const total = plan.rows.reduce((sum, row) => sum + row.quantity * row.good.priceAnchor, 0);
  assert.ok(total > 0 && total < TODAY_ISK, `total ${total}`);
  const holders = new Set(plan.rows.map((row) => row.station.stationID));
  assert.ok(holders.size > 10 * catalog.REGIONAL_HUBS.length, `${holders.size} stations`);
  assert.ok(plan.rows.every((row) => catalog.isMineralGood(row.good) && row.quantity >= 1));
  const byGood = new Map();
  for (const row of plan.rows) byGood.set(row.good.typeID, [...(byGood.get(row.good.typeID) || []), row]);
  assert.equal(byGood.size, catalog.GOODS.filter((good) => catalog.isMineralGood(good)).length);
  for (const rows of byGood.values()) {
    const units = rows.reduce((sum, row) => sum + row.quantity, 0);
    for (const row of rows) assert.ok(row.quantity <= units * MAX_STATION_SHARE + 0.5);
  }
  // Hubs open with less than the 80% of target they open with today.
  for (const row of plan.rows.filter((r) => r.station.hubTier === "regional")) {
    assert.ok(row.quantity < Math.round(catalog.getTargetQuantity(row.station, row.good) * 0.8));
  }
  assert.deepEqual(planStartStock({ catalog }).rows.map((r) => r.quantity), plan.rows.map((r) => r.quantity));
});

test("real catalog: opening prices differ by 5-20% across the bulk, and the cheapest sits near the reference", { skip }, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const stock = require("../src/_secondary/factionMarkets/localStartStock");
  const { createDefaultLocalPricer } = require("../src/space/npc/ambientTraffic/livingEconomyLocalPricer");
  const { measure } = require("../../tools/faction-markets/localBaseline");
  const result = measure({ catalog, plan: stock.planStartStock({ catalog }), pricer: createDefaultLocalPricer(catalog) });
  for (const item of result.items) {
    assert.ok(item.bulkGap >= 0.05 && item.bulkGap <= 0.20, `${item.name} gap ${item.bulkGap}`);
    assert.ok(item.priceVsReference.min <= 1.15, `${item.name} cheapest ${item.priceVsReference.min}`);
    assert.ok(item.priceVsReference.max <= 2.0 && item.priceVsReference.min >= 0.8);
  }
  assert.ok(result.busiestShareMax <= 0.35);
});

test("real catalog: the runtime and the bootstrap script agree on every sampled price, ON and OFF", { skip }, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const bootstrap = require("../scripts/bootstrapLivingEconomyMarket");
  const base = require("../src/config");
  const make = (mode) => require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    config: { ...base, livingEconomyLocalPricing: mode },
  });
  const on = make("on"), off = make("off");
  const goods = catalog.GOODS.filter((good, index) => index % 7 === 0 || catalog.isMineralGood(good));
  let compared = 0;
  for (let index = 0; index < catalog.STATIONS.length; index += 17) {
    const station = catalog.STATIONS[index];
    for (const good of goods) {
      for (const quantity of [0, 50, catalog.getTargetQuantity(station, good), 10_000_000]) {
        assert.equal(on._testing.computePrice(good, station, quantity),
          bootstrap.computePrice(good, station, quantity, { localPricing: "on" }));
        const legacy = off._testing.computePrice(good, station, quantity);
        assert.equal(legacy, bootstrap.computePrice(good, station, quantity, { localPricing: "off" }));
        const target = Math.max(1, catalog.getTargetQuantity(station, good));
        const old = Math.max(0.01, Math.round(good.priceAnchor * Math.max(0.8, Math.min(1.6, 1 + ((1 - Math.max(0, quantity / target)) * 0.35))) * 100) / 100);
        assert.equal(legacy, old, "OFF is exactly today's price");
        compared += 1;
      }
    }
  }
  assert.ok(compared > 1000);
});

test("real catalog: a farther or more dangerous station never lists below a nearer, safer one", { skip }, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const { createDefaultLocalPricer } = require("../src/space/npc/ambientTraffic/livingEconomyLocalPricer");
  const pricer = createDefaultLocalPricer(catalog);
  const good = catalog.GOODS.find((entry) => entry.name === "Tritanium");
  // Every station holds exactly its target, so scarcity is 1.00 everywhere and only distance and danger differ.
  const rows = catalog.STATIONS.filter((station) => catalog.getTargetQuantity(station, good) > 0)
    .map((station) => pricer.parts(good, station, catalog.getTargetQuantity(station, good)));
  assert.ok(rows.length > 500);
  for (const band of ["highsec", "lowsec", "nullsec"]) {
    const sorted = rows.filter((row) => row.band === band).sort((a, b) => a.jumps - b.jumps);
    assert.ok(sorted.length > 10, band);
    for (let i = 1; i < sorted.length; i += 1) assert.ok(sorted[i].price >= sorted[i - 1].price - 1e-9, `${band} ${sorted[i].jumps}`);
  }
  const priceAt = (band, jumps) => rows.find((row) => row.band === band && row.jumps === jumps)?.price;
  for (const jumps of [1, 2, 3, 4]) {
    const [high, low, nul] = ["highsec", "lowsec", "nullsec"].map((band) => priceAt(band, jumps));
    if (high && low) assert.ok(high < low);
    if (low && nul) assert.ok(low < nul);
  }
});
