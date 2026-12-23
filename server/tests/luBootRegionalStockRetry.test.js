"use strict";

// LU 102 boot fix (BOOT-LOCK 63): the start-stock batch waits out a longer market database lock. Its write
// is create-only with fixed ids, so repeating it is safe. Only "database is locked" is repeated.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const seedStations = require("../src/_secondary/factionMarkets/seedStations");
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const stateStore = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const { MarketDaemonClient } = require("../src/services/market/marketDaemonClient");
const baseConfig = require("../src/config");

const CATEGORY = { LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral", AMMO: "ammo", DRONE: "drone" };

const TRIT = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4, targetQuantity: 10000 };

const ZYD = { typeID: 39, name: "Zydrine", category: "high_mineral", priceAnchor: 1600, targetQuantity: 1000 };

function station(stationID, regionID, security, extra = {}) {
  return { stationID, systemID: stationID + 1_000_000, regionID, security, name: `S${stationID}`, hubTier: "local",
    production: {}, demand: { low_mineral: 1, high_mineral: 1 }, ...extra };
}

function world() {
  const list = [];
  for (let i = 0; i < 8; i += 1) list.push(station(100 + i, 1, 0.5 + i * 0.05, i === 3 ? { hubTier: "regional" } : {}));
  for (let i = 0; i < 3; i += 1) list.push(station(120 + i, 1, 0.1 + i * 0.1));
  for (let i = 0; i < 2; i += 1) list.push(station(130 + i, 1, -0.2 * (i + 1)));
  for (let i = 0; i < 2; i += 1) list.push(station(200 + i, 2, 0.6));
  for (let i = 0; i < 6; i += 1) list.push(station(220 + i, 2, 0.4 - i * 0.05, i === 5 ? { hubTier: "regional" } : {}));
  for (let i = 0; i < 7; i += 1) list.push(station(300 + i, 3, 0.1 + i * 0.05));
  for (let i = 0; i < 6; i += 1) list.push(station(400 + i, 4, -0.1 * (i + 1), i === 0 ? { hubTier: "regional" } : {}));
  list.push(station(500, 5, 0.9), station(501, 5, 0.3), station(502, 5, 0.2), station(503, 5, 0), station(504, 5, -0.5));
  list.push(station(600, 6, 1), station(601, 6, 0.7));
  return list;
}

function catalogOf(stations, goods = [TRIT, ZYD]) {
  return {
    CATEGORY, STATIONS: Object.freeze(stations), GOODS: Object.freeze(goods),
    REGIONAL_HUBS: Object.freeze(stations.filter((s) => s.hubTier === "regional")),
    isMineralGood: (g) => g.category === "low_mineral" || g.category === "high_mineral",
    getTargetQuantity: (s, g) => Math.round(g.targetQuantity * (s.demand[g.category] || 0)),
    getProductionMultiplier: (s, category) => Number(s.production[category]) || 0,
    getInitialQuantity: () => 0,
  };
}

function stockWorld() {
  return [
    ...world(),
    station(700, 1, 0.3, { archetype: "border_logistics" }),
    station(701, 1, -0.3, { name: "Null Mineral Reserve" }),
    station(702, 4, -0.4, { production: { ammo: 1 } }),
    station(703, 4, -0.4, { archetype: "mineral_reserve", production: { low_mineral: 1.5 } }),
  ];
}

const worldData = { getStations: () => stockWorld().map((s) => ({ stationID: s.stationID, solarSystemID: s.systemID })) };

const marketTopology = { getNeighborSystemIDs: () => new Set([1, 2]), getJumpCount: () => 1, getShortestPath: () => [] };

function writeSeedStationsWorld() {
  stateStore.removeState();
  const old = stateStore.buildDefaultState();
  old.createdAtMs = 123_456;
  old.catalogRevision = runtimeModule.CATALOG_REVISION;
  old.localPricingPolicy = { enabled: true, opening: "new-world", recordedAtMs: 5, seedStationsRevision: seedStations.REVISION };
  assert.equal(stateStore.writeState(old, { force: true }).success, true);
}

// The real client's call() and its retry loop; only the socket is replaced.
function lockedDaemon(failures, message = "database is locked") {
  const client = new MarketDaemonClient();
  const sent = { stock: 0 };
  client.ensureConnected = async () => {};
  client._ensureCompatible = async () => true;
  client._sendRequest = async (method, request) => {
    if (method === "ConsolidateStations") return { moved: 0, foreign_seed: true, dry_run: true };
    const rows = request.adjustments || [];
    if (rows.some((a) => a.create_only === true)) {
      sent.stock += 1;
      if (sent.stock <= failures) throw new Error(message);
    }
    return rows.map((a) => ({ station_id: a.station_id, type_id: a.type_id, quantity: a.new_quantity, price: a.new_price, applied: true }));
  };
  return { client, sent };
}

async function initialize(t, daemon) {
  // The client's back-off timers fire at once.
  t.mock.method(global, "setTimeout", (callback) => { setImmediate(callback); return { unref() {} }; });
  writeSeedStationsWorld();
  t.after(() => stateStore.removeState());
  const runtime = runtimeModule.createLivingEconomyRuntime({
    config: { ...baseConfig, livingEconomyEnabled: true, xEveEnabled: false, livingEconomyLocalPricing: "auto" },
    catalog: catalogOf(stockWorld()), marketDaemonClient: daemon.client, worldData, marketTopology,
  });
  runtime.getEventJournal();
  return runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
}

test("seven locked answers in a row and the start stock is still created", async (t) => {
  const daemon = lockedDaemon(7);
  const status = await initialize(t, daemon);
  assert.ok(status.createdRows > 0, "stock created");
  assert.equal(daemon.sent.stock, 7 + status.batches);
});

test("any other market error is thrown at once", async (t) => {
  const daemon = lockedDaemon(1, "disk I/O error");
  await assert.rejects(initialize(t, daemon), /disk I\/O error/);
  assert.equal(daemon.sent.stock, 1);
});
