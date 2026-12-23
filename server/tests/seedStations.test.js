"use strict";

// b23 O1: a new world's start stock covers up to five seed stations in every region that has
// NPC stations in high-sec or low-sec, each in a different solar system, never in null-sec.

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const seedStations = require("../src/_secondary/factionMarkets/seedStations");
const { planStartStock, roleOf, ROLE, START_FRACTIONS } = require("../src/_secondary/factionMarkets/localStartStock");
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const stateStore = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const baseConfig = require("../src/config");

const { planSeedStations, STATIONS_PER_REGION } = seedStations;

// The same thresholds as securityBands.classifySecurityStatus, without loading the world.
function classify(security) {
  const value = Number(security);
  if (security === null || security === undefined || !Number.isFinite(value)) return null;
  if (value >= 0.45) return "highsec";
  return value > 0 ? "lowsec" : "nullsec";
}

const CATEGORY = { LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral", AMMO: "ammo", DRONE: "drone" };
const TRIT = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4, targetQuantity: 10000 };
const ZYD = { typeID: 39, name: "Zydrine", category: "high_mineral", priceAnchor: 1600, targetQuantity: 1000 };

function station(stationID, regionID, security, extra = {}) {
  return { stationID, systemID: stationID + 1_000_000, regionID, security, name: `S${stationID}`, hubTier: "local",
    production: {}, demand: { low_mineral: 1, high_mineral: 1 }, ...extra };
}

// Region 1: eight high-sec, three low-sec, two null-sec. Hub in high-sec.
// Region 2: two high-sec, six low-sec. The catalog hub sits in low-sec.
// Region 3: low-sec only, seven systems.
// Region 4: null-sec only, with a null-sec hub.
// Region 5: three eligible systems only (one high-sec, two low-sec) and null-sec.
// Region 6: high-sec only, two systems.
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

const plan = (stations, extra = {}) => planSeedStations({ stations, classify, ...extra });
const region = (result, regionID) => result.regions.find((entry) => entry.regionID === regionID);

test("every region with eligible stations gets min(5, eligible systems) seed stations", () => {
  const stations = world();
  const result = plan(stations);
  const eligibleSystems = new Map();
  for (const entry of stations) {
    if (!["highsec", "lowsec"].includes(classify(entry.security))) continue;
    if (!eligibleSystems.has(entry.regionID)) eligibleSystems.set(entry.regionID, new Set());
    eligibleSystems.get(entry.regionID).add(entry.systemID);
  }
  assert.deepEqual(result.regions.map((entry) => entry.regionID), [...eligibleSystems.keys()].sort((a, b) => a - b));
  for (const [regionID, systems] of eligibleSystems) {
    assert.equal(region(result, regionID).stationIDs.length, Math.min(STATIONS_PER_REGION, systems.size), `region ${regionID}`);
  }
  assert.equal(region(result, 1).stationIDs.length, 5);
  assert.equal(region(result, 5).stationIDs.length, 3, "a region with three eligible systems gets three");
  assert.equal(region(result, 6).stationIDs.length, 2);
  assert.equal(result.stationIDs.size, 5 + 5 + 5 + 3 + 2);
});

test("no null-sec station is ever a seed station, and a null-sec-only region gets none", () => {
  const stations = world();
  const result = plan(stations);
  const byID = new Map(stations.map((entry) => [entry.stationID, entry]));
  for (const stationID of result.stationIDs) assert.ok(byID.get(stationID).security > 0, `station ${stationID}`);
  assert.equal(region(result, 4), undefined, "the null-sec-only region is not in the plan");
  assert.ok(!result.stationIDs.has(400), "not even its regional hub");
  // Security exactly 0, a wormhole and an unknown security are not eligible either.
  const odd = plan([station(1, 9, 0), station(2, 9, -1), station(3, 9, undefined), station(4, 9, null), station(5, 9, "x")],
    { classify: (security) => (security === -1 ? "wormhole" : classify(security)) });
  assert.equal(odd.stationIDs.size, 0);
  assert.deepEqual(odd.regions, []);
});

test("high-sec first; low-sec only fills up to five; a low-sec-only region gets five low-sec", () => {
  const result = plan(world());
  assert.deepEqual([region(result, 1).highsec, region(result, 1).lowsec], [5, 0], "eight high-sec systems: no low-sec");
  assert.deepEqual([region(result, 2).highsec, region(result, 2).lowsec], [2, 3], "two high-sec, then three low-sec");
  assert.deepEqual(region(result, 2).stationIDs.slice(0, 2).sort(), [200, 201]);
  assert.equal(region(result, 2).stationIDs[2], 225, "the low-sec catalog hub is the first low-sec fill");
  assert.deepEqual([region(result, 3).highsec, region(result, 3).lowsec], [0, 5]);
  assert.deepEqual([region(result, 5).highsec, region(result, 5).lowsec], [1, 2]);
});

test("a low-sec catalog hub is left out when high-sec fills all five places", () => {
  const stations = [station(1, 7, 0.2, { hubTier: "regional" })];
  for (let i = 0; i < 6; i += 1) stations.push(station(10 + i, 7, 0.8));
  const result = plan(stations);
  assert.equal(region(result, 7).lowsec, 0);
  assert.ok(!result.stationIDs.has(1));
});

test("all seed stations of a region are in different solar systems", () => {
  // Three stations share one system; the list is not the catalog's one-per-system list.
  const stations = [
    station(1, 8, 0.9, { systemID: 50 }), station(2, 8, 0.9, { systemID: 50 }), station(3, 8, 0.9, { systemID: 50 }),
    station(4, 8, 0.8, { systemID: 51 }), station(5, 8, 0.7, { systemID: 52 }), station(6, 8, 0.3, { systemID: 53 }),
  ];
  const result = plan(stations);
  const byID = new Map(stations.map((entry) => [entry.stationID, entry]));
  const systems = region(result, 8).stationIDs.map((stationID) => byID.get(stationID).systemID);
  assert.equal(new Set(systems).size, systems.length);
  assert.equal(systems.length, 4, "four eligible systems, four seed stations");
  for (const entry of plan(world()).regions) {
    const all = world();
    const picked = entry.stationIDs.map((stationID) => all.find((s) => s.stationID === stationID).systemID);
    assert.equal(new Set(picked).size, picked.length, `region ${entry.regionID}`);
  }
});

test("busiest first: catalog hub, stations in the system, station kind, gates, security, id", () => {
  const stations = [
    station(1, 1, 0.5, { hubTier: "regional" }),
    station(2, 1, 0.6),
    station(3, 1, 0.6, { name: "X Assembly Plant" }),
    station(4, 1, 0.6, { name: "X Warehouse" }),
    station(5, 1, 0.6),
    station(6, 1, 0.9),
    station(7, 1, 0.9),
    station(8, 1, 1.0),
  ];
  const stationCount = new Map([[stations[1].systemID, 9]]);
  const gates = new Map([[stations[4].systemID, 6]]);
  const result = plan(stations, { perRegion: 8,
    stationCountOf: (systemID) => stationCount.get(systemID) || 1,
    gateCountOf: (systemID) => gates.get(systemID) || 2 });
  assert.deepEqual(region(result, 1).stationIDs, [1, 2, 3, 4, 5, 8, 6, 7]);
  assert.ok(seedStations.kindScore({ name: "Caldari Navy Assembly Plant" }) > seedStations.kindScore({ name: "Trading Post" }));
});

test("the same input gives the same plan, in any input order", () => {
  const first = plan(world());
  const second = plan(world());
  const reversed = plan(world().reverse());
  assert.deepEqual(second.regions, first.regions);
  assert.deepEqual(reversed.regions, first.regions);
  assert.deepEqual([...reversed.stationIDs].sort((a, b) => a - b), [...first.stationIDs].sort((a, b) => a - b));
});

// ---- the start stock that follows the plan ------------------------------------------------------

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

// The seed world plus stations with a role of their own, some of them in null-sec.
function stockWorld() {
  return [
    ...world(),
    station(700, 1, 0.3, { archetype: "border_logistics" }),
    station(701, 1, -0.3, { name: "Null Mineral Reserve" }),
    station(702, 4, -0.4, { production: { ammo: 1 } }),
    station(703, 4, -0.4, { archetype: "mineral_reserve", production: { low_mineral: 1.5 } }),
  ];
}

test("with a seed plan, every seed station opens with the hub share and null-sec keeps its old opening stock", () => {
  const catalog = catalogOf(stockWorld());
  const seedPlan = plan(catalog.STATIONS);
  const rows = planStartStock({ catalog, seedPlan, maxStationShare: 1 }).rows;
  const holders = new Set(rows.map((row) => row.station.stationID));
  for (const stationID of seedPlan.stationIDs) assert.ok(holders.has(stationID), `seed station ${stationID} has stock`);
  for (const stationID of seedPlan.stationIDs) {
    assert.ok(classify(catalog.STATIONS.find((s) => s.stationID === stationID).security) !== "nullsec", `seed pick ${stationID} is null-sec`);
  }
  // Null-sec hub, reserves and factory keep exactly the rows and quantities they had before the seed rule.
  assert.ok(holders.has(400) && holders.has(701) && holders.has(702) && holders.has(703), "null-sec keeps its rows");
  const nullRows = (list) => list.filter((row) => classify(row.station.security) === "nullsec")
    .map((row) => `${row.station.stationID}:${row.good.typeID}:${row.quantity}:${row.role}`).sort();
  const oldRows = planStartStock({ catalog, maxStationShare: 1 }).rows;
  assert.ok(nullRows(oldRows).length > 0);
  assert.deepEqual(nullRows(rows), nullRows(oldRows));
  const quantity = (stationID, good) => rows.find((row) => row.station.stationID === stationID && row.good === good).quantity;
  assert.equal(quantity(107, TRIT), Math.round(10000 * START_FRACTIONS.hub));
  assert.equal(quantity(306, ZYD), Math.round(1000 * START_FRACTIONS.hub));
  // A station with a stronger role keeps it; one outside the plan with no role stays empty.
  assert.equal(quantity(700, TRIT), Math.round(10000 * START_FRACTIONS.border));
  assert.ok(!holders.has(100) && !holders.has(300));
  assert.equal(roleOf(catalog.STATIONS.find((s) => s.stationID === 107), catalog, TRIT, seedPlan), ROLE.HUB);
  // Each eligible region opens at min(5, eligible systems) hub-share stations.
  for (const entry of seedPlan.regions) {
    const hubShare = entry.stationIDs.filter((id) => quantity(id, TRIT) === Math.round(10000 * START_FRACTIONS.hub));
    assert.equal(hubShare.length, Math.min(STATIONS_PER_REGION, entry.eligibleSystems), `region ${entry.regionID}`);
  }
});

test("without a seed plan the start stock is unchanged: one hub per region, null-sec included", () => {
  const catalog = catalogOf(stockWorld());
  const rows = planStartStock({ catalog, maxStationShare: 1 }).rows;
  const holders = new Set(rows.map((row) => row.station.stationID));
  assert.ok(holders.has(400) && holders.has(701) && holders.has(702) && holders.has(703), "null-sec keeps its rows");
  assert.ok(holders.has(103) && !holders.has(100), "only the hub of region 1, not its other stations");
});

// ---- only a world created with the rule gets it -------------------------------------------------

function daemon() {
  const calls = [];
  return { calls, client: { call: async (method, request) => {
    if (method === "ConsolidateStations") return { moved: 0, foreign_seed: true, dry_run: true };
    calls.push({ method, request });
    return request.adjustments.map((a) => ({ station_id: a.station_id, type_id: a.type_id, quantity: a.new_quantity, price: a.new_price, applied: true }));
  } } };
}
// The runtime's own lookups, replaced so the test needs no reference data.
const worldData = { getStations: () => stockWorld().map((s) => ({ stationID: s.stationID, solarSystemID: s.systemID })) };
const marketTopology = { getNeighborSystemIDs: () => new Set([1, 2]), getJumpCount: () => 1, getShortestPath: () => [] };
function runtimeFor(mode, d, catalog) {
  return runtimeModule.createLivingEconomyRuntime({
    config: { ...baseConfig, livingEconomyEnabled: true, xEveEnabled: false, livingEconomyLocalPricing: mode },
    catalog, marketDaemonClient: d.client, worldData, marketTopology,
  });
}
const key = (rows) => rows.map((a) => `${a.station_id}:${a.type_id}:${a.new_quantity}`).sort();
const sentOf = (d) => d.calls.filter((call) => call.method === "AdjustSeedStocks").flatMap((call) => call.request.adjustments);
const planned = (catalog, seedPlan) => planStartStock({ catalog, seedPlan }).rows
  .map((row) => `${row.station.stationID}:${row.good.typeID}:${row.quantity}`).sort();

// A saved world made under the old rule: local pricing ON with the seed-station mark. Nothing writes
// that mark any more (17 Dec 2026: a new world's seed is left as installed), so the test writes it.
function writeSeedStationsWorld() {
  require("./helpers/removeEconomyWorld")();
  const old = stateStore.buildDefaultState();
  old.createdAtMs = 123_456;
  old.catalogRevision = runtimeModule.CATALOG_REVISION;
  old.localPricingPolicy = { enabled: true, opening: "new-world", recordedAtMs: 5, seedStationsRevision: seedStations.REVISION };
  assert.equal(stateStore.writeState(old, { force: true }).success, true);
}

test("a NEW world is not marked and gets no start stock at all; its seed is left as installed", async () => {
  require("./helpers/removeEconomyWorld")();
  const d = daemon();
  const catalog = catalogOf(stockWorld());
  const runtime = runtimeFor("auto", d, catalog);
  runtime.getEventJournal();
  const record = runtime._testing.getRuntimeState().localPricingPolicy;
  assert.equal(record.seedStationsRevision, undefined);
  assert.equal(record.seedLeftAsInstalled, true);
  await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(sentOf(d).length, 0);
  require("./helpers/removeEconomyWorld")();
});

test("a world made under the seed-station rule keeps creating its seed-station stock, the same on a second boot", async () => {
  const runs = [];
  for (let run = 0; run < 2; run += 1) {
    writeSeedStationsWorld();
    const d = daemon();
    const catalog = catalogOf(stockWorld());
    const runtime = runtimeFor("auto", d, catalog);
    runtime.getEventJournal();
    assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.seedStationsRevision, seedStations.REVISION);
    await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
    const sent = sentOf(d).filter((a) => [34, 39].includes(a.type_id));
    assert.deepEqual(key(sent), planned(catalog, plan(catalog.STATIONS,
      { stationCountOf: () => 1, gateCountOf: () => 2 })));
    const byID = new Map(catalog.STATIONS.map((s) => [s.stationID, s]));
    assert.ok(sent.some((a) => byID.get(a.station_id).security <= 0), "null-sec keeps its old opening rows");
    assert.ok(sent.every((a) => a.create_only === true && a.allow_create === true));
    runs.push(key(sent));
  }
  assert.deepEqual(runs[1], runs[0], "two fresh worlds open with the same rows");
  require("./helpers/removeEconomyWorld")();
});

test("an existing world is never marked and keeps its start stock rule, even switched on", async () => {
  for (const mode of ["auto", "on"]) {
    require("./helpers/removeEconomyWorld")();
    const old = stateStore.buildDefaultState();
    old.createdAtMs = 123_456;
    old.catalogRevision = runtimeModule.CATALOG_REVISION;
    assert.equal(stateStore.writeState(old, { force: true }).success, true);
    const d = daemon();
    const catalog = catalogOf(stockWorld());
    const runtime = runtimeFor(mode, d, catalog);
    runtime.getEventJournal();
    assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.seedStationsRevision, undefined, mode);
    await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
    const sent = sentOf(d).filter((a) => [34, 39].includes(a.type_id));
    assert.deepEqual(key(sent), mode === "on" ? planned(catalog, null) : [], mode);
  }
  require("./helpers/removeEconomyWorld")();
});

test("a world made before the rule (policy on, no seed mark) keeps the one-hub start stock", () => {
  assert.equal(seedStations.isEligible({ enabled: true, opening: "new-world", starterVendorRevision: 2 }), false);
  assert.equal(seedStations.isEligible({ enabled: false, seedStationsRevision: 1 }), false);
  assert.equal(seedStations.isEligible({ enabled: true, seedStationsRevision: 1 }), true);
});

// ---- the real catalog (needs reference data; skipped without it) --------------------------------

const realWorld = require("./helpers/referenceData").linkWorldData();
const skip = realWorld.available ? false : realWorld.reason;

test("real catalog: five seed stations per region where they exist, none in null-sec, null-sec stock kept, under today's start value", { skip }, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const { classifySecurityStatus } = require("../src/space/securityBands");
  const realWorldData = require("../src/space/worldData");
  const topology = require("../src/services/market/marketTopology");
  const counts = new Map();
  for (const row of realWorldData.getStations()) counts.set(Number(row.solarSystemID), (counts.get(Number(row.solarSystemID)) || 0) + 1);
  const build = () => planSeedStations({ stations: catalog.STATIONS, classify: classifySecurityStatus,
    stationCountOf: (systemID) => counts.get(systemID) || 0,
    gateCountOf: (systemID) => topology.getNeighborSystemIDs(systemID).size });
  const seedPlan = build();
  assert.deepEqual(build().regions, seedPlan.regions);
  const byID = new Map(catalog.STATIONS.map((entry) => [entry.stationID, entry]));
  for (const entry of seedPlan.regions) {
    assert.equal(entry.stationIDs.length, Math.min(STATIONS_PER_REGION, entry.eligibleSystems));
    assert.equal(new Set(entry.stationIDs.map((id) => byID.get(id).systemID)).size, entry.stationIDs.length);
    if (entry.lowsec > 0) assert.ok(entry.highsec < STATIONS_PER_REGION);
  }
  const rows = planStartStock({ catalog, seedPlan }).rows;
  assert.ok(seedPlan.regions.every((entry) => entry.stationIDs.every((id) => ["highsec", "lowsec"].includes(classifySecurityStatus(byID.get(id).security)))));
  assert.ok(rows.some((row) => classifySecurityStatus(row.station.security) === "nullsec"), "null-sec keeps its old opening stock");
  // The existing ceiling of the new-world start stock (LOCAL-MARKET-PRICES.md): today's 490.6M ISK.
  const total = rows.reduce((sum, row) => sum + row.quantity * row.good.priceAnchor, 0);
  assert.ok(total > 0 && total < 490_570_240, `start stock at anchor value: ${total}`);
});
