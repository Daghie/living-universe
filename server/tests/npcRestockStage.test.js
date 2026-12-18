"use strict";
require("./helpers/testEnv")();

// b22 R2: the restock pulse stage against a fake port and a spied daemon (SPEC section 2-6, CRITERIA rows).
const test = require("node:test");
const assert = require("node:assert/strict");
// Links the reference data (itemTypes) before anything loads the item registry.
const referenceSkip = require("./helpers/referenceData").requireTables(["itemTypes"]);
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/25-npcRestock");
const rules = require("../src/_secondary/factionMarkets/npcRestock");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");

const HOUR = 3_600_000;
const T0 = 1000 * HOUR;

function seedRow(station, type, quantity, initial = 10, price = 100, region = 7) {
  return { station_id: station, type_id: type, region_id: region, quantity, initial_quantity: initial, price };
}

function fixture(rows, o = {}) {
  const calls = [];
  let dirty = 0;
  const marks = { upserts: [], removes: [] };
  const cfg = rules.readConfig(o.config || {});
  const port = {
    runtimeState: o.runtimeState || {},
    npcRestockEnabled: () => o.enabled !== false,
    npcRestockConfig: () => cfg,
    isEconomyStockKey: (s, t) => (o.economy || new Set()).has(`${s}:${t}`),
    referencePrice: (t) => (o.anchors || {})[t] || 0,
    shopListPrice: (s, t) => (o.shop || {})[`${s}:${t}`] || 0,
    phantomCeilingOf: (t) => (o.phantom || {})[t] || 0,
    markNpcRestockDirty: () => { dirty++; },
    markNpcRestockLine: (key) => { marks.upserts.push(key); },
    markNpcRestockLineRemoved: (key) => { marks.removes.push(key); },
  };
  const books = o.books || {};
  const original = marketDaemonClient.call;
  const impl = async (method, request) => {
    calls.push({ method, request });
    if (o.fail && o.fail[method]) throw new Error(`${method} down`);
    if (method === "ListSeedStocks") {
      const after = (r) => r.station_id > request.after_station_id ||
        (r.station_id === request.after_station_id && r.type_id > request.after_type_id);
      return rows.filter(after).slice(0, request.limit);
    }
    if (method === "GetOrders") return books[`${request.region_id}:${request.type_id}`] || { sells: [], buys: [] };
    if (method === "AdjustSeedStocks") {
      return request.adjustments.map((a) => ({ station_id: a.station_id, type_id: a.type_id, applied: true, quantity: a.new_quantity, price: a.new_price }));
    }
    throw new Error(`unexpected ${method}`);
  };
  return {
    port, calls, cfg, marks, get dirty() { return dirty; },
    install() { marketDaemonClient.call = impl; },
    restore() { marketDaemonClient.call = original; },
    run: (nowMs) => stage.run({ port, pass: new Map(), nowMs, workBudget: null, livingState: {} }),
    adjusts: () => calls.filter((c) => c.method === "AdjustSeedStocks").flatMap((c) => c.request.adjustments),
    count: (m) => calls.filter((c) => c.method === m).length,
  };
}
async function withFx(fx, body) { fx.install(); try { await body(fx); } finally { fx.restore(); } }

test("stage metadata: id npcRestock, order 255 (after trading/procurement/reprice, before persist)", () => {
  assert.equal(stage.id, "npcRestock");
  assert.equal(stage.order, 255);
});

test("O1/N1 switch OFF: 0 daemon calls, no row created, no dirty mark over 10 pulses", async () => {
  const fx = fixture([seedRow(1, 35, 0)], { enabled: false });
  await withFx(fx, async () => {
    for (let i = 0; i < 10; i++) await fx.run(T0 + i * 15_000);
    assert.equal(fx.calls.length, 0);
    assert.equal(fx.port.runtimeState.npcRestock, undefined);
    assert.equal(fx.dirty, 0);
  });
});

test("SC1/SC2 scope + sold-down exactly back to initial; economy/full/zero rows untouched; no create", async () => {
  const rows = [seedRow(1, 34, 0), seedRow(1, 35, 3), seedRow(1, 36, 10), seedRow(1, 37, 0, 0), seedRow(2, 35, 9)];
  const fx = fixture(rows, { economy: new Set(["1:34"]), anchors: { 35: 100, 36: 100 } });
  await withFx(fx, async () => {
    await fx.run(T0);
    const a = fx.adjusts();
    assert.deepEqual(a.map((x) => `${x.station_id}:${x.type_id}`).sort(), ["1:35", "2:35"]);
    for (const x of a) {
      assert.equal(x.new_quantity, 10, "back to initial_quantity");
      assert.equal(x.delta_quantity, null);
      assert.equal(x.allow_create, false);
      assert.match(x.adjustment_id, /^npc-restock:\d+:35:\d+$/);
    }
    assert.equal(fx.count("AdjustSeedStocks"), 1, "one write batch");
  });
});

test("T1'/R2 48 h rule + cursor wrap: restocked twice only after 48 h of sim time", async () => {
  const fx = fixture([seedRow(1, 35, 3)], { anchors: { 35: 100 } });
  await withFx(fx, async () => {
    await fx.run(T0);                 // visits page, restocks
    await fx.run(T0 + 15_000);        // cursor at end: wraps (page empty)
    await fx.run(T0 + 30_000);        // second pass sees the line (still "sold down" in fixture): not due
    assert.equal(fx.adjusts().length, 1);
    await fx.run(T0 + 49 * HOUR);
    await fx.run(T0 + 49 * HOUR + 15_000);
    assert.equal(fx.adjusts().length, 2, "due again after 48 h");
    assert.notEqual(fx.adjusts()[0].adjustment_id, fx.adjusts()[1].adjustment_id);
  });
});

test("T2 offline gap: after 10 h server-off the first pulse is still <= 1 page and <= K lines", async () => {
  const rows = Array.from({ length: 300 }, (_, i) => seedRow(1, 1000 + i, 0));
  const fx = fixture(rows, { anchors: Object.fromEntries(rows.map((r) => [r.type_id, 100])) });
  await withFx(fx, async () => {
    await fx.run(T0);
    await fx.run(T0 + 10 * HOUR);
    assert.ok(fx.count("ListSeedStocks") <= 2);
    assert.ok(fx.adjusts().length <= 64);
  });
});

test("T3/N2-N5 bounds: 1 pulse with 100 due lines -> <=32 lines, <=8 books, 1 page, 1 write", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => seedRow(1, 2000 + i, 0, 10, 100, 7 + (i % 20)));
  const fx = fixture(rows, { anchors: Object.fromEntries(rows.map((r) => [r.type_id, 100])) });
  await withFx(fx, async () => {
    await fx.run(T0);
    assert.equal(fx.count("ListSeedStocks"), 1);
    assert.ok(fx.count("GetOrders") <= 8, `books ${fx.count("GetOrders")}`);
    assert.ok(fx.adjusts().length <= 32);
    assert.ok(fx.count("AdjustSeedStocks") <= 1);
    assert.ok(fx.port.runtimeState.npcRestock.skipped.noBook > 0, "lines whose book was not read waited");
  });
});

test("P1/R4 prices from the book: above bestAsk and bestBid by the markup; seed/phantom orders ignored", async () => {
  const books = { "7:35": { sells: [{ source: "player", price: 120 }, { source: "seed", price: 1 }], buys: [{ source: "living_economy", price: 130 }, { source: "phantom", price: 900 }] } };
  const fx = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 }, books });
  await withFx(fx, async () => {
    await fx.run(T0);
    assert.equal(fx.adjusts()[0].new_price, 136.5);
  });
});

test("P3 band: skipped, counted, blocker logged once per line per day", async () => {
  const books = { "7:35": { sells: [{ source: "player", price: 500 }], buys: [] } };
  const fx = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 }, books });
  const log = require("../src/utils/logger");
  const seen = []; const orig = log.info;
  log.info = (...a) => { if (/NPC_RESTOCK_PRICE_BAND/.test(String(a[0]))) seen.push(a[0]); return orig.apply(log, a); };
  try {
    await withFx(fx, async () => {
      for (let i = 0; i < 4; i++) { await fx.run(T0 + i * 15_000); await fx.run(T0 + i * 15_000 + 1); }
      assert.equal(fx.adjusts().length, 0);
      assert.equal(seen.length, 1, "one log line per line per day");
      assert.ok(fx.port.runtimeState.npcRestock.skipped.band >= 1);
    });
  } finally { log.info = orig; }
});

test("SH1 shop line keeps its list price (new_price null) and is skipped when the list breaks the floor", async () => {
  const books = { "7:35": { sells: [], buys: [{ source: "player", price: 50 }] }, "7:36": { sells: [], buys: [{ source: "player", price: 99 }] } };
  const fx = fixture([seedRow(60003760, 35, 0), seedRow(60003760, 36, 0)], {
    anchors: { 35: 100, 36: 100 }, shop: { "60003760:35": 100, "60003760:36": 100 },
    books: { "7:35": books["7:35"], "7:36": books["7:36"] },
  });
  await withFx(fx, async () => {
    await fx.run(T0);
    const a = fx.adjusts();
    assert.equal(a.length, 1);
    assert.equal(a[0].type_id, 35);
    assert.equal(a[0].new_price, null);
    assert.ok(fx.port.runtimeState.npcRestock.skipped.shopLock >= 1);
  });
});

test("G1 guard: with a phantom ceiling and no orders the NPC ask is above the ceiling", async () => {
  const fx = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 }, phantom: { 35: 120 } });
  await withFx(fx, async () => {
    await fx.run(T0);
    assert.ok(fx.adjusts()[0].new_price > 120);
  });
});

test("I1 idempotent: a crash after the daemon write, before the local record, retries with the same id", async () => {
  const fx = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 } });
  await withFx(fx, async () => {
    await fx.run(T0);
    const first = fx.adjusts()[0].adjustment_id;
    fx.port.runtimeState.npcRestock = undefined; fx.port.runtimeState.npcRestockLines = undefined; // the local record was lost
    await fx.run(T0 + 15_000);
    await fx.run(T0 + 30_000);
    assert.equal(fx.adjusts()[1].adjustment_id, first, "same window = same id; the daemon dedupes it");
  });
});

test("F1 fail closed: a book error, a page error and a write error each skip with no retry storm and no record", async () => {
  for (const [method, counter] of [["GetOrders", "book"], ["ListSeedStocks", "page"], ["AdjustSeedStocks", "write"]]) {
    const fx = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 }, fail: { [method]: true } });
    await withFx(fx, async () => {
      await fx.run(T0);
      assert.equal(fx.count(method), 1, `${method} called once`);
      assert.equal(fx.port.runtimeState.npcRestock.errors[counter], 1);
      assert.deepEqual(fx.port.runtimeState.npcRestockLines, {}, "nothing recorded as restocked");
      if (method !== "AdjustSeedStocks") assert.equal(fx.adjusts().length, 0);
    });
  }
});

test("N8/T5 dirty only on change: a pulse with nothing to restock never marks the row; a restock does", async () => {
  const fx = fixture([seedRow(1, 35, 10)], { anchors: { 35: 100 } });
  await withFx(fx, async () => {
    for (let i = 0; i < 5; i++) await fx.run(T0 + i * 15_000);
    assert.equal(fx.dirty, fx.port.runtimeState.npcRestock.pass.count, "the only marks are the end-of-table wraps (about one per 13 h on the real table)");
    assert.equal(fx.adjusts().length, 0);
  });
  const fx2 = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 } });
  await withFx(fx2, async () => { await fx2.run(T0); assert.ok(fx2.dirty >= 1); });
});

test("T4/I1 restart: the cursor and map survive a JSON round trip and no line restocks twice in a window", async () => {
  const fx = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 } });
  await withFx(fx, async () => {
    await fx.run(T0);
    fx.port.runtimeState = { npcRestock: JSON.parse(JSON.stringify(fx.port.runtimeState.npcRestock)), npcRestockLines: JSON.parse(JSON.stringify(fx.port.runtimeState.npcRestockLines)) };
    for (let i = 1; i < 6; i++) await fx.run(T0 + i * 15_000);
    assert.equal(fx.adjusts().length, 1);
  });
});

test("L1 ledger: the stage reads and writes nothing but the seed-stock daemon calls and its own row", async () => {
  const fx = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 } });
  await withFx(fx, async () => {
    await fx.run(T0);
    assert.deepEqual([...new Set(fx.calls.map((c) => c.method))].sort(), ["AdjustSeedStocks", "GetOrders", "ListSeedStocks"]);
    assert.deepEqual(Object.keys(fx.port.runtimeState).sort(), ["npcRestock", "npcRestockLines"], "no escrow, wallet, order or other state touched");
  });
});

test("M1 monitor row: counts, cursor and last restock are reported", async () => {
  const fx = fixture([seedRow(1, 35, 0)], { anchors: { 35: 100 } });
  await withFx(fx, async () => {
    await fx.run(T0);
    const row = rules.monitorRow(fx.port.runtimeState.npcRestock, T0, rules.trackedCount(fx.port.runtimeState.npcRestockLines));
    assert.equal(row.restockedToday, 1);
    assert.deepEqual(Object.keys(row.skipped).sort(), ["band", "noAnchor", "noBook", "shopLock", "trackFull"]);
    assert.equal(row.lastRestockAtMs, T0);
    assert.equal(row.trackedLines, 1);
    assert.ok("lastScanCursor" in row && "scanPassMs" in row);
  });
});

test("PERF N7 per-pulse game-thread work is small (median printed)", async (t) => {
  const rows = Array.from({ length: 256 }, (_, i) => seedRow(1, 3000 + i, 0));
  const fx = fixture(rows, { anchors: Object.fromEntries(rows.map((r) => [r.type_id, 100])) });
  await withFx(fx, async () => {
    const times = [];
    for (let i = 0; i < 9; i++) { const s = process.hrtime.bigint(); await fx.run(T0 + i * 15_000); times.push(Number(process.hrtime.bigint() - s) / 1e6); }
    times.sort((a, b) => a - b);
    t.diagnostic(`npcRestock pulse median ${times[4].toFixed(3)} ms`);
    assert.ok(times[4] <= 2, `median ${times[4]} ms`);
  });
});

test("no stable anchor (no shop price, no catalog/SDE price): the line is skipped with NPC_RESTOCK_NO_ANCHOR, never anchored on its own price", async () => {
  const fx = fixture([seedRow(1, 35, 0), seedRow(1, 36, 0)], { anchors: { 36: 100 } });
  await withFx(fx, async () => {
    await fx.run(T0);
    assert.deepEqual(fx.adjusts().map((a) => a.type_id), [36]);
    assert.equal(fx.port.runtimeState.npcRestock.skipped.noAnchor, 1);
    assert.equal("anchors" in fx.port.runtimeState.npcRestock, false);
  });
});

test("the real port anchors a skillbook on its SDE base price", { skip: referenceSkip }, () => {
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  const port = economy._testing.buildPulsePort();
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const book = registry.resolveItemByTypeID(3386); // the Mining skillbook
  assert.ok(Number(book.basePrice) > 0, "the SDE carries a base price for skillbooks");
  assert.equal(port.referencePrice(3386), Number(book.basePrice));
});

test("a line re-sold after the 96 h prune walks around the SAME stable anchor (no drift over many cycles)", async () => {
  const rows = [seedRow(1, 36, 0, 10, 100)];
  const fx = fixture(rows, { anchors: { 36: 100 } });
  await withFx(fx, async () => {
    let now = T0;
    for (let cycle = 0; cycle < 60; cycle++) {
      if (fx.port.runtimeState.npcRestock) fx.port.runtimeState.npcRestock.cursor = null;
      const before = fx.adjusts().length;
      await fx.run(now);
      assert.equal(fx.adjusts().length, before + 1, `cycle ${cycle}: restocked`);
      const price = fx.adjusts().at(-1).new_price;
      assert.ok(price >= 80 - 1e-9 && price <= 125 + 1e-9, `cycle ${cycle}: ${price} left [80,125] x the stable anchor`);
      rows[0].price = price; rows[0].quantity = 0;   // sells out again at its new price
      now += 100 * HOUR;                             // past the 96 h prune: the map forgets the line
      fx.port.runtimeState.npcRestock.cursor = null;
      await fx.run(now);                             // this pulse prunes the old entry and restocks again
      rows[0].quantity = 0;
      now += 100 * HOUR;
    }
  });
});

test("N10 (Market+Perf): a full table of young lines defers with NPC_RESTOCK_TRACK_FULL; 32 age out per pulse and restocks resume", async () => {
  const fx = fixture([seedRow(1, 36, 0)], { anchors: { 36: 100 } });
  await withFx(fx, async () => {
    const st = (fx.port.runtimeState.npcRestock = rules.newState());
    const lines = (fx.port.runtimeState.npcRestockLines = {});
    for (let i = 0; i < rules.MAX_ENTRIES; i++) rules.recordRestock(st, lines, `9:${i}`, T0 - 5 * HOUR);
    await fx.run(T0);
    assert.equal(fx.adjusts().length, 0, "no write while the table is full of young lines");
    assert.equal(st.skipped.trackFull, 1);
    assert.equal(fx.marks.removes.length, 0, "young lines are never pruned");
    st.cursor = null;
    await fx.run(T0 + 44 * HOUR);   // the filler is now 49 h old: this pulse prunes 32, making room
    assert.equal(fx.marks.removes.length, 32, "<= 32 deletes per pulse");
    // the prune runs after the restock decision in a pulse; the next pulse sees the room
    st.cursor = null;
    await fx.run(T0 + 44 * HOUR + 15_000);
    assert.equal(fx.adjusts().length, 1);
    assert.equal(fx.marks.upserts.length, 1);
    assert.ok(rules.trackedCount(lines) <= rules.MAX_ENTRIES);
  });
});

test("N10 per pulse: at most 32 upserts and 32 deletes are marked, whatever the table holds", async () => {
  const rows = Array.from({ length: 100 }, (_, i) => seedRow(1, 5000 + i, 0, 10, 100, 7));
  const fx = fixture(rows, { anchors: Object.fromEntries(rows.map((r) => [r.type_id, 100])), books: {} });
  await withFx(fx, async () => {
    const st = (fx.port.runtimeState.npcRestock = rules.newState());
    const lines = (fx.port.runtimeState.npcRestockLines = {});
    for (let i = 0; i < 5000; i++) rules.recordRestock(st, lines, `9:${i}`, T0 - 60 * HOUR);
    await fx.run(T0);
    assert.ok(fx.marks.upserts.length <= 32, `upserts ${fx.marks.upserts.length}`);
    assert.equal(fx.marks.removes.length, 32);
    assert.equal(fx.dirty, 1, "one flat-row mark");
  });
});
