"use strict";

// Start stock of a new world: which stations open with minerals, how much, and that it is not refilled.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { planStartStock, START_FRACTIONS, MAX_STATION_SHARE, roleOf, ROLE } = require("../src/_secondary/factionMarkets/localStartStock");
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const baseConfig = require("../src/config");

const CATEGORY = { LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral", AMMO: "ammo", DRONE: "drone" };
const TRIT = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4, targetQuantity: 10000 };
const ZYD = { typeID: 39, name: "Zydrine", category: "high_mineral", priceAnchor: 1600, targetQuantity: 1000 };
const GUN = { typeID: 99, name: "Gun", category: "ammo", priceAnchor: 100, targetQuantity: 50 };

function station(stationID, extra = {}) {
  return { stationID, systemID: stationID, regionID: 1, name: `S${stationID}`, hubTier: "local", production: {}, demand: { low_mineral: 1, high_mineral: 1, ammo: 1 }, ...extra };
}
function catalogOf(stations, goods = [TRIT, ZYD, GUN]) {
  return {
    CATEGORY, STATIONS: Object.freeze(stations), GOODS: Object.freeze(goods), REGIONAL_HUBS: Object.freeze(stations.filter((s) => s.hubTier === "regional")),
    isMineralGood: (g) => g.category === "low_mineral" || g.category === "high_mineral",
    getTargetQuantity: (s, g) => Math.round(g.targetQuantity * (s.demand[g.category] || 0)),
    getProductionMultiplier: (s, category) => Number(s.production[category]) || 0,
    getInitialQuantity: () => 0,
  };
}
function crowd() {
  const stations = [
    station(1, { archetype: "mineral_reserve", production: { low_mineral: 1.5 } }),
    station(2, { name: "Alpha Mineral Reserve" }),
    station(3, { archetype: "border_logistics" }),
    station(4, { hubTier: "regional" }),
    station(5, { production: { ammo: 1 } }),
    station(6),
  ];
  for (let id = 100; id < 130; id += 1) stations.push(station(id, { production: { drone: 0.5 } }));
  return stations;
}

test("roles: supplier of that mineral, reserve, border, hub, factory; nothing else", () => {
  const catalog = catalogOf(crowd());
  const by = (id, good) => roleOf(catalog.STATIONS.find((s) => s.stationID === id), catalog, good);
  assert.equal(by(1, TRIT), ROLE.SUPPLIER);
  assert.equal(by(1, ZYD), ROLE.MINERAL_RESERVE, "a low-mineral producer is only a reserve for high minerals");
  assert.equal(by(2, TRIT), ROLE.MINERAL_RESERVE);
  assert.equal(by(3, TRIT), ROLE.BORDER);
  assert.equal(by(4, TRIT), ROLE.HUB);
  assert.equal(by(5, TRIT), ROLE.FACTORY);
  assert.equal(by(6, TRIT), null, "a plain station has no real use and opens empty");
});

test("only minerals open in stock, sized by role from the station's own target", () => {
  const catalog = catalogOf(crowd());
  const plan = planStartStock({ catalog, maxStationShare: 1 });
  assert.ok(plan.rows.every((row) => catalog.isMineralGood(row.good)));
  const row = (id, good) => plan.rows.find((r) => r.station.stationID === id && r.good === good);
  assert.equal(row(1, TRIT).quantity, Math.round(10000 * START_FRACTIONS.supplier));
  assert.equal(row(2, TRIT).quantity, Math.round(10000 * START_FRACTIONS.mineralReserve));
  assert.equal(row(4, ZYD).quantity, Math.round(1000 * START_FRACTIONS.hub));
  assert.equal(row(6, TRIT), undefined);
  // Hubs open with far less than today's rule (80% of target).
  assert.ok(row(4, TRIT).quantity < 0.8 * 10000);
  assert.deepEqual(planStartStock({ catalog, maxStationShare: 1 }).rows.map((r) => [r.station.stationID, r.good.typeID, r.quantity]),
    plan.rows.map((r) => [r.station.stationID, r.good.typeID, r.quantity]), "deterministic");
});

test("no station opens with more than 35% of any item's start stock", () => {
  // One huge supplier among many small ones: the cap pulls it down.
  const stations = crowd();
  stations[0] = station(1, { archetype: "mineral_reserve", production: { low_mineral: 1.5 }, demand: { low_mineral: 500, high_mineral: 1 } });
  const catalog = catalogOf(stations);
  const plan = planStartStock({ catalog });
  for (const good of [TRIT, ZYD]) {
    const rows = plan.rows.filter((r) => r.good === good);
    const total = rows.reduce((sum, r) => sum + r.quantity, 0);
    for (const r of rows) assert.ok(r.quantity <= total * MAX_STATION_SHARE + 0.5, `${good.name} ${r.station.stationID}`);
  }
  const uncapped = planStartStock({ catalog, maxStationShare: 1 }).rows.find((r) => r.station.stationID === 1 && r.good === TRIT).quantity;
  assert.ok(plan.rows.find((r) => r.station.stationID === 1 && r.good === TRIT).quantity < uncapped);
});

test("the start stock is spread over many more stations than the regional hubs", () => {
  const catalog = catalogOf(crowd());
  const holders = new Set(planStartStock({ catalog }).rows.map((r) => r.station.stationID));
  assert.ok(holders.size > catalog.REGIONAL_HUBS.length * 10);
});

// ---- the runtime creates it once and never refills it -------------------------------------------

function daemon(catalog) {
  const calls = [];
  return {
    calls,
    client: {
      call: async (method, request) => {
        calls.push({ method, request });
        return request.adjustments.map((a) => ({ station_id: a.station_id, type_id: a.type_id, quantity: a.new_quantity, price: a.new_price, applied: true }));
      },
    },
  };
}

test("a new world's runtime creates the planned rows once; consumed stock is not recreated", async () => {
  const catalog = catalogOf(crowd());
  const d = daemon(catalog);
  const runtime = runtimeModule.createLivingEconomyRuntime({
    config: { ...baseConfig, livingEconomyEnabled: true, xEveEnabled: false, livingEconomyLocalPricing: "on" },
    catalog, marketDaemonClient: d.client,
  });
  const stockMap = new Map();
  const planned = planStartStock({ catalog }).rows;
  const status = await runtime._testing.initializeMissingRegionalStock(stockMap, null, 1_000);
  assert.equal(status.createdRows, planned.length);
  const sent = d.calls.flatMap((c) => c.request.adjustments);
  assert.equal(sent.length, planned.length);
  assert.ok(sent.every((a) => a.create_only === true && a.allow_create === true));
  assert.equal(new Set(sent.map((a) => a.adjustment_id)).size, sent.length);
  // Everything is sold or consumed: rows stay in the table at zero. A restart finds them and adds nothing.
  for (const [key, row] of stockMap) stockMap.set(key, { ...row, quantity: 0 });
  const before = d.calls.length;
  const again = await runtime._testing.initializeMissingRegionalStock(stockMap, null, 2_000);
  assert.equal(again.createdRows, 0);
  assert.equal(again.missingRows, 0);
  assert.equal(d.calls.length, before, "no daemon call on the second start");
  // The periodic regional refresh only reads: it is not a refill path.
  assert.equal(typeof runtime._testing.refreshRegionalStockSlice, "function");
});

test("switched off, the start stock is today's: regional hubs only, by getInitialQuantity", () => {
  const catalog = catalogOf(crowd());
  catalog.getInitialQuantity = (s, g) => (s.hubTier === "regional" && catalog.isMineralGood(g) ? Math.round(catalog.getTargetQuantity(s, g) * 0.8) : 0);
  const runtime = runtimeModule.createLivingEconomyRuntime({
    config: { ...baseConfig, livingEconomyEnabled: true, xEveEnabled: false, livingEconomyLocalPricing: "off" },
    catalog,
  });
  const specs = runtime._testing.AUTOMATIC_REGIONAL_STOCK_SPECS;
  assert.deepEqual(specs.map((s) => [s.station.stationID, s.good.typeID, s.initialQuantity]),
    [[4, 34, 8000], [4, 39, 800]]);
});

test("auto without a recorded policy (an old world, or before boot) is today's hub stock", () => {
  const catalog = catalogOf(crowd());
  catalog.getInitialQuantity = () => 0;
  const runtime = runtimeModule.createLivingEconomyRuntime({ config: { ...baseConfig, xEveEnabled: false }, catalog });
  assert.equal(runtime._testing.AUTOMATIC_REGIONAL_STOCK_SPECS.length, 0);
});
