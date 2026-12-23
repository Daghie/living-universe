"use strict";

// Starter shop price revision 2 (owner, 28 Oct 2026) in a running world: LU never re-prices a shop
// type at the two shop stations of a world that has the shop, and a shop made with older prices is
// corrected once at boot (prices only; quantities untouched; the new shop types created).

require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const vendor = require("../src/_secondary/factionMarkets/starterVendor");
const correction = require("../src/_secondary/factionMarkets/starterVendorPriceCorrection");
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const stateStore = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const baseConfig = require("../src/config");

const JITA = 60003760;
const NEW_CALDARI = 60000682;
const OTHER = 70000001;
const SHOP = [JITA, NEW_CALDARI];
const byName = (name) => vendor.getItems().find((item) => item.name === name);
const LASER = byName("Gatling Pulse Laser I");
const NEW_TYPES = new Set(vendor.getItems().filter((item) => /^Datacore - | Decryptor$/.test(item.name)).map((item) => item.typeID));
assert.equal(NEW_TYPES.size, 31);

// An LU good that is also a shop type, and one that is not.
const SHOP_GOOD = { typeID: LASER.typeID, name: LASER.name, category: "module", priceAnchor: 250000, targetQuantity: 100 };
const TRIT = { typeID: 34, name: "Tritanium", category: "low_mineral", priceAnchor: 4, targetQuantity: 10000 };

function station(stationID, extra = {}) {
  return Object.freeze({ stationID, systemID: stationID, regionID: 10000002, security: 0.9, name: `S${stationID}`,
    hubTier: "local", production: {}, demand: { low_mineral: 1, module: 1 }, ...extra });
}
function fixtureCatalog() {
  return {
    CATEGORY: { LOW_MINERAL: "low_mineral", HIGH_MINERAL: "high_mineral" },
    STATIONS: Object.freeze([station(JITA, { archetype: "mineral_reserve" }), station(NEW_CALDARI), station(OTHER)]),
    GOODS: Object.freeze([TRIT, SHOP_GOOD]), TRADE_GOODS: Object.freeze([TRIT, SHOP_GOOD]),
    getProducerCeiling: () => 0, REGIONAL_HUBS: Object.freeze([]),
    isMineralGood: (good) => good.category === "low_mineral" || good.category === "high_mineral",
    getTargetQuantity: (s, good) => Math.round(good.targetQuantity * (s.demand[good.category] || 0)),
    getProductionMultiplier: () => 0, getInitialQuantity: () => 0,
  };
}

// A daemon with the real row semantics of state.rs: create_only keeps an existing row, a null price
// keeps the row's price, a missing row without allow_create fails, GetSeedStocks omits missing keys.
function daemon({ failOn = null } = {}) {
  const rows = new Map();
  const calls = [];
  const key = (s, t) => `${s}:${t}`;
  const apply = (a) => {
    const existing = rows.get(key(a.station_id, a.type_id));
    if (existing && a.create_only) return { ...existing, applied: false };
    if (!existing && !a.allow_create) throw Error(`seed stock not found for station ${a.station_id} type ${a.type_id}`);
    const base = existing || { station_id: a.station_id, type_id: a.type_id, region_id: 10000002, quantity: 0, price: 100 };
    const quantity = a.new_quantity != null ? a.new_quantity : base.quantity + (a.delta_quantity || 0);
    const row = { ...base, quantity, price: a.new_price != null ? a.new_price : base.price };
    rows.set(key(a.station_id, a.type_id), row);
    return { ...row, applied: true };
  };
  const client = { call: async (method, request) => {
    if (method === "ConsolidateStations") return { moved: 0, foreign_seed: true, dry_run: true };
    calls.push({ method, request });
    if (failOn && failOn(method, request)) throw Error(`daemon down (${method})`);
    if (method === "RemoveStarterSeed") return { status: "removed", removed: {} };
    if (method === "ListSeedStocks") {
      return [...rows.values()].sort((a, b) => a.station_id - b.station_id || a.type_id - b.type_id)
        .filter((r) => r.station_id > request.after_station_id ||
          (r.station_id === request.after_station_id && r.type_id > request.after_type_id))
        .slice(0, Math.min(request.limit, 1000));
    }
    if (method === "GetSeedStocks") {
      assert.ok(request.keys.length <= 256, "reads in chunks of 256");
      return request.keys.map((k) => rows.get(key(k.station_id, k.type_id))).filter(Boolean).map((r) => ({ ...r }));
    }
    if (method === "AdjustSeedStock") return apply(request);
    assert.equal(method, "AdjustSeedStocks");
    if (request.adjustments.length > 512) throw Error("adjust seed stocks request exceeds 512 adjustments");
    const before = new Map(rows);
    try { return request.adjustments.map(apply); } catch (error) { rows.clear(); for (const [k, v] of before) rows.set(k, v); throw error; }
  } };
  return { rows, calls, client, key };
}
function logger() {
  const lines = [];
  const at = (level) => (text) => lines.push([level, String(text)]);
  return { lines, log: { info: at("info"), warn: at("warn"), error: at("error"), debug: () => {}, success: at("info") } };
}
function runtimeFor(d, { mode = "auto", log = logger().log, catalog = fixtureCatalog() } = {}) {
  return runtimeModule.createLivingEconomyRuntime({
    config: { ...baseConfig, livingEconomyEnabled: true, xEveEnabled: false, livingEconomyLocalPricing: mode },
    catalog, marketDaemonClient: d.client, log,
  });
}
// A saved world with the given policy record (a world played before this build).
function savedWorld(policy) {
  require("./helpers/removeEconomyWorld")();
  const old = stateStore.buildDefaultState();
  old.createdAtMs = 123_456;
  old.catalogRevision = 9;
  old.localPricingPolicy = policy;
  assert.equal(stateStore.writeState(old, { force: true }).success, true);
}
const FRESH_POLICY = () => ({ enabled: true, opening: "new-world", recordedAtMs: 5, starterVendorRevision: 2,
  starterSeedRemovalRevision: 1, starterSeedRemoval: { revision: 1, atMs: 6, status: "removed", removed: {} } });

// The "Fresh" world: the v3 shop made with the old prices, some of it sold, no datacores.
function freshShop(d, { oldPrice = (item) => (item.typeID % 3 === 0 ? item.priceISK : item.priceISK * 2 + 1) } = {}) {
  for (const stationID of SHOP) {
    for (const item of vendor.getItems()) {
      if (NEW_TYPES.has(item.typeID)) continue;
      d.rows.set(d.key(stationID, item.typeID), { station_id: stationID, type_id: item.typeID, region_id: 10000002,
        quantity: item.typeID % 7 === 0 ? 0 : item.quantity - 1, price: oldPrice(item) });
    }
  }
  d.rows.set(d.key(OTHER, SHOP_GOOD.typeID), { station_id: OTHER, type_id: SHOP_GOOD.typeID, region_id: 10000002,
    quantity: 3, price: 123 });
}
const adjustmentsOf = (d) => d.calls.filter((c) => c.method === "AdjustSeedStocks").flatMap((c) => c.request.adjustments);
const correctionAdjustments = (d) => adjustmentsOf(d).filter((a) => /starter-price-correction/.test(a.adjustment_id));

test("boot correction: re-prices only differing shop rows, creates the 62 new rows, quantities untouched, receipt once", async () => {
  savedWorld(FRESH_POLICY());
  const d = daemon();
  freshShop(d);
  const before = new Map([...d.rows].map(([k, row]) => [k, { ...row }]));
  const { lines, log } = logger();
  const runtime = runtimeFor(d, { log });
  runtime.getEventJournal();
  assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.starterVendorPriceRevision, undefined);
  const stockMap = new Map([...d.rows].map(([k, row]) => [k, { ...row }]));
  await runtime._testing.initializeMissingRegionalStock(stockMap, null, 1_000);

  const sent = correctionAdjustments(d);
  const differing = [...before.values()].filter((row) => SHOP.includes(row.station_id)
    && Math.abs(row.price - vendor.listPrice(row.type_id)) >= 0.005);
  assert.ok(differing.length > 1000 && differing.length < 2 * (vendor.getItems().length - 31), "a real mix");
  const priceOnly = sent.filter((a) => !a.create_only);
  assert.equal(priceOnly.length, differing.length, "only rows whose price differs");
  assert.ok(priceOnly.every((a) => a.delta_quantity === 0 && a.new_quantity === null && a.allow_create === false));
  const created = sent.filter((a) => a.create_only);
  assert.equal(created.length, 62, "23 datacores + 8 decryptors at both stations");
  assert.ok(created.every((a) => NEW_TYPES.has(a.type_id) && a.allow_create === true));
  assert.equal(new Set(sent.map((a) => a.adjustment_id)).size, sent.length, "one idempotent ID per row");
  assert.ok(d.calls.filter((c) => c.method === "AdjustSeedStocks").every((c) => c.request.adjustments.length <= 256));

  for (const [k, row] of before) {
    const now = d.rows.get(k);
    assert.equal(now.quantity, row.quantity, `quantity of ${k} untouched`);
    if (SHOP.includes(row.station_id)) assert.equal(now.price, vendor.listPrice(row.type_id), `${k} at the list price`);
    else assert.equal(now.price, row.price, "another station keeps its price");
  }
  for (const stationID of SHOP) {
    for (const typeID of NEW_TYPES) {
      const row = d.rows.get(d.key(stationID, typeID));
      const item = vendor.getItems().find((i) => i.typeID === typeID);
      assert.deepEqual([row.quantity, row.price], [item.quantity, item.priceISK], item.name);
    }
  }
  const policy = runtime._testing.getRuntimeState().localPricingPolicy;
  assert.equal(policy.starterVendorPriceRevision, 2);
  const unchanged = 2 * (vendor.getItems().length - 31) - differing.length;
  assert.deepEqual(policy.starterVendorPriceCorrection, { revision: 2, atMs: 1_000, repriced: differing.length,
    created: 62, unchanged });
  const info = lines.filter(([level, text]) => level === "info" && /Starter shop prices corrected/.test(text));
  assert.equal(info.length, 1);
  assert.match(info[0][1], new RegExp(`${differing.length} repriced, 62 created, ${unchanged} unchanged`));
  assert.equal(stateStore.readState().localPricingPolicy.starterVendorPriceRevision, 2, "the receipt is saved");

  // The creation step after it finds the shop complete.
  assert.equal(adjustmentsOf(d).filter((a) => /auto-regional-stock/.test(a.adjustment_id) && SHOP.includes(a.station_id)
    && a.type_id !== TRIT.typeID && NEW_TYPES.has(a.type_id)).length, 0, "no second create of the new rows");

  // Second boot: nothing read, nothing re-priced.
  const callsBefore = d.calls.length;
  const again = runtimeFor(d);
  again.getEventJournal();
  await again._testing.initializeMissingRegionalStock(new Map(d.rows), null, 2_000);
  const later = d.calls.slice(callsBefore);
  assert.equal(later.filter((c) => c.method === "GetSeedStocks").length, 0);
  assert.equal(later.flatMap((c) => c.request.adjustments || []).filter((a) => /starter-price-correction/.test(a.adjustment_id)).length, 0);
});

test("boot correction: an unmarked world and a revision-1 world are not touched", async () => {
  for (const policy of [
    { enabled: true, opening: "new-world", recordedAtMs: 5 },
    { enabled: true, opening: "new-world", recordedAtMs: 5, starterVendorRevision: 1 },
    { enabled: false, opening: "existing-world-preserved", recordedAtMs: 5 },
  ]) {
    savedWorld(policy);
    const d = daemon();
    freshShop(d);
    const before = JSON.stringify([...d.rows]);
    const runtime = runtimeFor(d);
    runtime.getEventJournal();
    await runtime._testing.initializeMissingRegionalStock(new Map(d.rows), null, 1_000);
    assert.equal(d.calls.filter((c) => c.method === "GetSeedStocks").length, 0, JSON.stringify(policy));
    assert.equal(correctionAdjustments(d).length, 0);
    assert.equal(JSON.stringify([...d.rows].filter(([k]) => d.rows.get(k).type_id !== TRIT.typeID)),
      JSON.stringify(JSON.parse(before).filter(([, row]) => row.type_id !== TRIT.typeID)));
    assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.starterVendorPriceRevision, undefined);
  }
});

test("boot correction: a daemon error logs a WARN, leaves no receipt, start-up goes on, the next boot retries", async () => {
  savedWorld(FRESH_POLICY());
  let failing = true;
  const d = daemon({ failOn: (method, request) => failing && method === "AdjustSeedStocks"
    && request.adjustments.some((a) => /starter-price-correction/.test(a.adjustment_id)) });
  freshShop(d);
  const quantities = new Map([...d.rows].map(([k, row]) => [k, row.quantity]));
  const { lines, log } = logger();
  const runtime = runtimeFor(d, { log });
  runtime.getEventJournal();
  await runtime._testing.initializeMissingRegionalStock(new Map(d.rows), null, 1_000);
  assert.equal(runtime._testing.getRuntimeState().localPricingPolicy.starterVendorPriceRevision, undefined);
  assert.equal(lines.filter(([level, text]) => level === "warn" && /price correction failed/.test(text)).length, 1);
  for (const [k, quantity] of quantities) assert.equal(d.rows.get(k).quantity, quantity);

  failing = false;
  const next = runtimeFor(d);
  next.getEventJournal();
  await next._testing.initializeMissingRegionalStock(new Map(d.rows), null, 2_000);
  assert.equal(next._testing.getRuntimeState().localPricingPolicy.starterVendorPriceRevision, 2);
  for (const stationID of SHOP) assert.equal(d.rows.get(d.key(stationID, LASER.typeID)).price, LASER.priceISK);
  for (const [k, quantity] of quantities) assert.equal(d.rows.get(k).quantity, quantity);
});

test("boot correction module: calls of at most 256, one in flight, a refused receipt save still applies prices", async () => {
  const calls = [];
  const lines = [];
  const rows = new Map();
  for (const stationID of SHOP) for (const item of vendor.getItems()) rows.set(`${stationID}:${item.typeID}`, { station_id: stationID, type_id: item.typeID, price: 1, quantity: 5 });
  const run = correction.createStarterPriceCorrection({
    call: async (method, request) => {
      calls.push({ method, size: (request.keys || request.adjustments).length });
      if (method === "GetSeedStocks") return request.keys.map((k) => rows.get(`${k.station_id}:${k.type_id}`));
      return request.adjustments.map((a) => ({ ...a, applied: true }));
    },
    persist: () => false,
    log: { info: (text) => lines.push(["info", text]), warn: (text) => lines.push(["warn", text]) },
    makeAdjustmentID: (...parts) => parts.join(":"),
  });
  const state = { localPricingPolicy: FRESH_POLICY() };
  const stations = SHOP.map((stationID) => ({ stationID, regionID: 10000002 }));
  const [first, second] = await Promise.all([run({ state, enabled: true, stations, nowMs: 7 }),
    run({ state, enabled: true, stations, nowMs: 7 })]);
  assert.equal(first, second, "one in-flight correction");
  assert.ok(calls.every((c) => c.size <= correction.CHUNK && correction.CHUNK <= 256));
  assert.equal(first.repriced, 2 * vendor.getItems().length);
  assert.equal(calls.filter((c) => c.method === "AdjustSeedStocks").length, Math.ceil((2 * vendor.getItems().length) / 256));
  assert.equal(lines.filter(([level]) => level === "warn").length, 1, "the unsaved receipt is reported");
  assert.equal(await run({ state, enabled: false, stations, nowMs: 8 }), null, "local pricing off: nothing");
});

test("a new world gets no shop, no stock and no correction pass: its seed is left as installed", async () => {
  require("./helpers/removeEconomyWorld")();
  const d = daemon();
  const runtime = runtimeFor(d);
  runtime.getEventJournal();
  const policy = runtime._testing.getRuntimeState().localPricingPolicy;
  assert.equal(policy.starterVendorRevision, undefined);
  assert.equal(policy.starterVendorPriceRevision, undefined);
  assert.equal(policy.seedLeftAsInstalled, true);
  await runtime._testing.initializeMissingRegionalStock(new Map(), null, 1_000);
  assert.equal(d.calls.filter((c) => c.method === "GetSeedStocks").length, 0);
  assert.equal(correctionAdjustments(d).length, 0);
  assert.equal(adjustmentsOf(d).length, 0, "no LU row is written to the seed");
});

// ---- no LU re-pricing at the shop stations ------------------------------------------------------

async function repriceWorld(policy) {
  savedWorld(policy);
  const d = daemon();
  const catalog = fixtureCatalog();
  let targetReads = 0;
  const counted = { ...catalog, getTargetQuantity: (s, good) => { targetReads += 1; return catalog.getTargetQuantity(s, good); } };
  const runtime = runtimeFor(d, { mode: "off", catalog: counted });
  runtime.getEventJournal();
  const stockMap = new Map();
  for (const s of catalog.STATIONS) {
    for (const good of catalog.GOODS) {
      const row = { station_id: s.stationID, type_id: good.typeID, region_id: 10000002, quantity: 1, price: 1 };
      d.rows.set(d.key(s.stationID, good.typeID), { ...row });
      stockMap.set(d.key(s.stationID, good.typeID), { ...row });
    }
  }
  const port = runtime._testing.buildPulsePort();
  targetReads = 0;
  await port.repriceShortages(stockMap, 1_000, null, null);
  const reads = targetReads;
  const repriced = new Set(d.calls.filter((c) => c.method === "AdjustSeedStock").map((c) => d.key(c.request.station_id, c.request.type_id)));
  return { d, runtime, port, stockMap, repriced, targetReads: reads, catalog };
}

test("re-pricing: a shop world never re-prices a shop type at the shop stations, but does elsewhere; same scan", async () => {
  const shop = await repriceWorld(FRESH_POLICY());
  assert.ok(!shop.repriced.has(`${JITA}:${LASER.typeID}`) && !shop.repriced.has(`${NEW_CALDARI}:${LASER.typeID}`));
  assert.ok(shop.repriced.has(`${OTHER}:${LASER.typeID}`), "another station still follows LU prices");
  assert.ok(shop.repriced.has(`${JITA}:${TRIT.typeID}`), "a non-shop good at a shop station still does");
  assert.equal(shop.d.rows.get(`${JITA}:${LASER.typeID}`).price, 1);

  const none = await repriceWorld({ enabled: false, opening: "existing-world-preserved", recordedAtMs: 5 });
  assert.ok(none.repriced.has(`${JITA}:${LASER.typeID}`), "a world without the shop is unchanged");
  assert.ok(none.repriced.has(`${OTHER}:${LASER.typeID}`) && none.repriced.has(`${JITA}:${TRIT.typeID}`));

  // Work count: the skip is a lookup inside the existing stations x goods scan, not a new scan. Each
  // scanned row reads its target once; a re-priced row reads it twice more (the legacy pricer for the
  // candidate and again for the write). The two skipped shop rows are never priced.
  const scan = shop.catalog.STATIONS.length * shop.catalog.GOODS.length;
  assert.equal(none.targetReads, scan + 2 * scan);
  assert.equal(shop.targetReads, scan + 2 * (scan - 2));
});

test("deliveries, deposits and batches at a shop station move the quantity and keep the shop price", async () => {
  const { d, port, stockMap, catalog } = await repriceWorld(FRESH_POLICY());
  const [jita, other] = [catalog.STATIONS[0], catalog.STATIONS[2]];
  d.calls.length = 0;
  await port.adjustStock({ adjustmentID: "t1", station: jita, good: SHOP_GOOD, deltaQuantity: 5, reason: "test delivery", stockMap });
  await port.adjustStock({ adjustmentID: "t2", station: other, good: SHOP_GOOD, deltaQuantity: 5, reason: "test delivery", stockMap });
  await port.adjustStocks([
    { adjustmentID: "t3", station: jita, good: SHOP_GOOD, deltaQuantity: -2, reason: "test sale", stockMap },
    { adjustmentID: "t4", station: jita, good: TRIT, deltaQuantity: 7, reason: "test deposit", stockMap },
  ]);
  const sent = d.calls.flatMap((c) => c.request.adjustments || [c.request]);
  const at = (id) => sent.find((a) => a.adjustment_id === id);
  assert.equal(at("t1").new_price, null, "the daemon keeps the shop row's price");
  assert.equal(at("t3").new_price, null);
  assert.ok(at("t2").new_price > 0 && at("t4").new_price > 0, "elsewhere LU still prices");
  assert.deepEqual([d.rows.get(`${JITA}:${LASER.typeID}`).quantity, d.rows.get(`${JITA}:${LASER.typeID}`).price], [4, 1]);
  // A shop row this cache has never seen gets the list price, not the daemon's static fallback.
  stockMap.delete(`${NEW_CALDARI}:${LASER.typeID}`);
  await port.adjustStock({ adjustmentID: "t5", station: catalog.STATIONS[1], good: SHOP_GOOD, deltaQuantity: 1, reason: "test", stockMap });
  assert.equal(d.calls.at(-1).request.new_price, LASER.priceISK);
});

test("every seed-stock price the economy sends goes through the shop-price rule", () => {
  const source = fs.readFileSync(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime.js"), "utf8");
  const writes = source.split(/\r?\n/).map((line, index) => [index + 1, line]).filter(([, line]) => /new_price:/.test(line));
  for (const [line, text] of writes) {
    assert.ok(/seedStockPrice\(|isFixedShopPrice\(|entry\.priceISK !== undefined/.test(text),
      `livingEconomyRuntime.js:${line} sets a seed price outside the shop-price rule: ${text.trim()}`);
  }
  assert.equal(writes.length, 6);
});
