"use strict";

require("./helpers/testEnv")();

// Pressure-aware selling (corp selling v2, V-6): the corp's own pressure book,
// the stop price, the per-pass cap at the trader, cached bids moved by the
// corp's own sales, hourly reads of the types it deals in, and regions
// weighed by their curve. State is set directly; the clock is set, never
// waited for.

const test = require("node:test");
const assert = require("node:assert/strict");

const model = require("../src/_secondary/playerCorporations/market/pressureModel");
const { BOOK_PATH, FLUSH_MAX_MS, FLUSH_MS, REPRICE_MS, createPressureBook } = require("../src/_secondary/playerCorporations/market/pressureBook");
const { clears, lowestBid, stopFor, stopNet, stopParts } = require("../src/_secondary/playerCorporations/market/stance");
const { createRealMarket, BID_ACTIVE_MS } = require("../src/_secondary/playerCorporations/market/realMarket");
const { createTrader } = require("../src/_secondary/playerCorporations/market/trader");
const { createMarketSight } = require("../src/_secondary/playerCorporations/market/marketSight");
const { ACTIVE_READ_MS, createPriceBoard } = require("../src/_secondary/playerCorporations/market/priceBoard");
const { createSaleRoute } = require("../src/_secondary/playerCorporations/market/saleRoute");

const T0 = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;
const TYPE = 90000101;
const OTHER = 90000102;
const STATION = 60000001;
const REGION = 10000001;
const HERE = { typeID: TYPE, stationID: STATION, regionID: REGION };

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

const close = (actual, expected, digits = 6) => assert.ok(Math.abs(actual - expected) < 10 ** -digits, `${actual} is not ${expected}`);

// ---- the model's ledger upkeep ----

test("pruneLedger drops entries decayed under 1e-6 and keeps the rest as they are", () => {
  let ledger = model.recordSale(model.emptyLedger(), { typeID: TYPE, stationID: STATION, regionID: REGION, value: 1e9, atMs: T0 });
  ledger = model.recordSale(ledger, { typeID: OTHER, stationID: STATION, regionID: REGION, value: 1e9, atMs: T0 + 30 * 12 * HOUR });
  // 30 half-lives on, the first sale's 0.3 and 0.7 are under 1e-9.
  const pruned = model.pruneLedger(ledger, T0 + 30 * 12 * HOUR);
  assert.deepEqual(Object.keys(pruned.stations), [`${OTHER}:${STATION}`]);
  assert.deepEqual(Object.keys(pruned.regions), [`${OTHER}:${REGION}`]);
  assert.deepEqual(pruned.stations[`${OTHER}:${STATION}`], ledger.stations[`${OTHER}:${STATION}`]);
});

test("ledgerFromSales builds the same ledger as one recordSale per line, out of order included", () => {
  const entries = [
    { atMs: T0 + HOUR, stationID: STATION, regionID: REGION, lines: [{ typeID: TYPE, quantity: 10, anchor: 1e6 }, { typeID: OTHER, value: 5e7 }] },
    { atMs: T0, lines: [{ typeID: TYPE, stationID: STATION, regionID: REGION, value: 2e8 }] },
  ];
  let chained = model.emptyLedger();
  for (const entry of entries) {
    for (const line of entry.lines) {
      chained = model.recordSale(chained, { stationID: entry.stationID, regionID: entry.regionID, atMs: entry.atMs, ...line });
    }
  }
  assert.deepEqual(model.ledgerFromSales(entries), chained);
});

// ---- the stop ----

test("the stop: a sale good of known cost stops at it whatever the hold line; one of unknown cost and the floor sale at the hold line; the stance sets the margin", () => {
  assert.deepEqual(stopFor({ unitCost: 120 }), { hold: false, cost: 120, margin: 1 });
  assert.equal(stopNet(stopFor({ unitCost: 120 }), 100), 120, "cost above the hold line");
  assert.equal(stopNet(stopFor({ unitCost: 80 }), 100), 80, "the hold line above the cost does not count");
  assert.equal(stopNet(stopFor({ unitCost: 80 }), 100, 0.1), 80, "the cost is net: no tax comes off it");
  assert.deepEqual(stopFor({}), { hold: true, cost: 0, margin: 1 }, "no cost known");
  close(stopNet(stopFor({}), 100, 0.1), 90); // the hold line is gross: tax comes off it
  assert.deepEqual(stopFor({ floorSale: true, unitCost: 120 }), { hold: true, cost: 0, margin: 1 }, "general stock has no unit cost");
  close(stopNet(stopFor({ stance: "cautious", unitCost: 120 }), 1000), 126);
  close(stopNet(stopFor({ stance: "cautious" }), 100), 105);
  assert.deepEqual(stopFor({ stance: "aggressive", unitCost: 120, belowFloor: true }), { hold: false, cost: 120, margin: 1 });
  assert.deepEqual(stopFor({ stance: "aggressive" }), { hold: true, cost: 0, margin: 1 }, "at the floor: as Steady");
  assert.deepEqual(stopFor({ stance: "aggressive", belowFloor: true }), { hold: false, cost: 0, margin: 1 }, "below the floor: under the hold line");
  assert.deepEqual(stopFor({ stance: "nonsense" }), stopFor({}), "an unknown stance is Steady");
});

test("the stop's two parts: the hold line against the bid before tax, the unit cost against what a unit nets after tax and the haul", () => {
  const held = stopParts(stopFor({ stance: "cautious" }), 100);
  assert.deepEqual(held, { gross: 105, net: 0 });
  assert.equal(clears(held, { bid: 105, tax: 0.5 }), true, "tax does not count against a market price");
  assert.equal(clears(held, { bid: 104.99, tax: 0 }), false);
  assert.equal(lowestBid(held, { tax: 0.5 }), 105);
  const cost = stopParts(stopFor({ unitCost: 90 }), 1e9);
  assert.deepEqual(cost, { gross: 0, net: 90 });
  assert.equal(clears(cost, { bid: 110, tax: 0.1, haul: 9 }), true, "99 less 9");
  assert.equal(clears(cost, { bid: 110, tax: 0.1, haul: 9.5 }), false);
  close(lowestBid(cost, { tax: 0.1, haul: 9 }), 110);
  assert.deepEqual(stopParts(null, 100), { gross: 100, net: 0 }, "no stop: the hold line alone");
});

// ---- the book ----

test("the book records a sale, stores it pruned, and a new book reads it back", () => {
  const repo = memRepo();
  const clock = { t: T0 };
  const book = createPressureBook({ repo, now: () => clock.t });
  book.record({ typeID: OTHER, stationID: STATION, regionID: REGION, value: 1e9 });
  clock.t = T0 + 30 * 12 * HOUR;
  assert.equal(book.record({ ...HERE, quantity: 1_000, anchor: 1e6 }), true);
  book.flush();
  assert.deepEqual(Object.keys(repo.rows[BOOK_PATH].stations), [`${TYPE}:${STATION}`], "the decayed sale is pruned");
  const again = createPressureBook({ repo, now: () => clock.t });
  close(again.pressureAt(HERE), 1);
  assert.equal(again.record({ typeID: TYPE, quantity: 0, anchor: 1 }), false, "nothing sold: nothing recorded");
});

test("a bid seen again unchanged keeps the anchor it was first seen with, though the corp sold since", () => {
  const clock = { t: T0 };
  const book = createPressureBook({ now: () => clock.t });
  assert.equal(book.observe(HERE, 1e6), 1e6);
  // 1,000 units at 1M: pressure 1 here, which the book has not repriced yet.
  book.record({ ...HERE, quantity: 1_000, anchor: 1e6 });
  assert.equal(book.observe(HERE, 1e6), 1e6, "the daemon has not repriced: same anchor");
  close(book.current(HERE, 1e6), 1e6 * model.impact(1), 3);
  // Repriced, read after the 15-minute cadence: the anchor is about 1M again
  // (the pressure decayed a little since the reprice: within 1%).
  clock.t = T0 + REPRICE_MS;
  const repriced = 1e6 * model.impact(book.pressureAt(HERE));
  assert.ok(Math.abs(book.observe(HERE, repriced) - 1e6) < 1e4);
});

test("a first read, or a new bid within 15 minutes of a corp sale there, is taken as the anchor itself (cautious)", () => {
  const clock = { t: T0 };
  const book = createPressureBook({ now: () => clock.t });
  book.record({ ...HERE, quantity: 1_000, anchor: 1e6 });
  assert.equal(book.observe(HERE, 1e6), 1e6, "never seen, own pressure there: not divided up");
  clock.t = T0 + 60_000;
  assert.equal(book.observe(HERE, 9e5), 9e5, "a new bid a minute after the sale: maybe not repriced yet");
  assert.equal(book.observe({ ...HERE, typeID: OTHER }, 5e5), 5e5, "no own pressure: the bid is the anchor anyway");
});

test("observed anchors are stored with the ledger and read back after a restart", () => {
  const repo = memRepo();
  const clock = { t: T0 };
  const book = createPressureBook({ repo, now: () => clock.t });
  book.observe(HERE, 1e6);
  book.record({ ...HERE, quantity: 1_000, anchor: 1e6 });
  // An hour on, a repriced bid: divided up by the pressure then.
  clock.t = T0 + HOUR;
  const anchor = book.observe(HERE, 7e5);
  assert.ok(anchor > 7e5);
  book.record({ typeID: OTHER, stationID: STATION, regionID: REGION, quantity: 1, anchor: 1 });
  book.flush();
  const again = createPressureBook({ repo, now: () => clock.t });
  assert.equal(again.observe(HERE, 7e5), anchor, "the same bid after a restart keeps its anchor");
});

test("only observations where the corp has pressure are stored: the row grows with sales, not with every bid read", () => {
  const repo = memRepo();
  const clock = { t: T0 };
  const book = createPressureBook({ repo, now: () => clock.t });
  // A thousand bids read across other stations, none of which the corp sold at.
  for (let index = 0; index < 1_000; index += 1) book.observe({ typeID: OTHER, stationID: 61000000 + index, regionID: 10000100 + index }, 5e5);
  book.observe(HERE, 1e6);
  book.record({ ...HERE, quantity: 1_000, anchor: 1e6 });
  book.flush();
  const stored = repo.rows[BOOK_PATH];
  assert.deepEqual(Object.keys(stored.seen), [`${TYPE}:${STATION}:${REGION}`]);
  // In the same region: the region's pressure makes it count.
  book.observe({ typeID: TYPE, stationID: STATION + 1, regionID: REGION }, 9e5);
  book.record({ ...HERE, quantity: 1, anchor: 1e6 });
  book.flush();
  assert.equal(Object.keys(repo.rows[BOOK_PATH].seen).length, 2);
  // After a restart an unstored bid still anchors at itself: there is no own pressure there.
  const again = createPressureBook({ repo, now: () => clock.t });
  assert.equal(again.observe({ typeID: OTHER, stationID: 61000000, regionID: 10000100 }, 5e5), 5e5);
});

test("LU: which corp sold where is kept with the book, read back after a restart, and goes with the pressure", () => {
  const repo = memRepo();
  const clock = { t: T0 };
  const book = createPressureBook({ repo, now: () => clock.t });
  book.record({ ...HERE, quantity: 10, anchor: 1e6, corporationID: 98000001 });
  book.record({ typeID: OTHER, stationID: STATION, regionID: REGION, quantity: 10, anchor: 1e6, corporationID: 98000002 });
  book.flush();
  const again = createPressureBook({ repo, now: () => clock.t });
  assert.deepEqual(Object.keys(again.ownLedger(98000001).regions), [`${TYPE}:${REGION}`]);
  assert.deepEqual(Object.keys(again.ownLedger(98000001).stations), [`${TYPE}:${STATION}`], "its own station share too");
  assert.deepEqual(Object.keys(again.ownLedger(98000002).regions), [`${OTHER}:${REGION}`]);
  // Twenty days on the pressure has decayed out of the ledger, and the corps' places with it.
  clock.t = T0 + 20 * 24 * HOUR;
  again.record({ typeID: OTHER, stationID: STATION + 1, regionID: REGION + 1, quantity: 10, anchor: 1e6, corporationID: 98000002 });
  again.flush();
  assert.deepEqual(again.ownLedger(98000001), { stations: {}, regions: {} });
  assert.deepEqual(Object.keys(repo.rows[BOOK_PATH].byCorp), ["98000002"]);
  assert.deepEqual(Object.keys(repo.rows[BOOK_PATH].byCorp[98000002].regions), [`${OTHER}:${REGION + 1}`]);
});

test("LU: a pass's sales are stored in one write, not one per sold line", () => {
  const repo = memRepo();
  let writes = 0;
  const write = repo.write;
  repo.write = (...args) => { writes += 1; return write(...args); };
  const armed = [];
  const book = createPressureBook({ repo, now: () => T0, schedule: (fn) => armed.push(fn) });
  for (let line = 0; line < 12; line += 1) book.record({ typeID: TYPE + line, stationID: STATION, regionID: REGION, quantity: 10, anchor: 1e6, corporationID: 98000001 });
  assert.equal(writes, 0, "nothing written while the pass sells");
  assert.equal(armed.length, 1, "one flush armed for the twelve lines");
  armed.shift()();
  assert.equal(writes, 1);
  assert.equal(Object.keys(repo.rows[BOOK_PATH].stations).length, 12);
  assert.equal(book.flush(), true);
  assert.equal(writes, 1, "nothing new: no second write");
  book.record({ ...HERE, quantity: 1, anchor: 1e6, corporationID: 98000001 });
  assert.equal(armed.length, 1, "the next pass arms one again");
});

test("LU: a refused write stays dirty and arms the next flush, which writes", () => {
  const repo = memRepo();
  const write = repo.write;
  let refuse = 1;
  let writes = 0;
  repo.write = (...args) => {
    writes += 1;
    if (refuse > 0) {
      refuse -= 1;
      return { success: false, errorMsg: "WRITE_ERROR" };
    }
    return write(...args);
  };
  const armed = [];
  const warnings = [];
  const book = createPressureBook({ repo, now: () => T0, schedule: (fn) => armed.push(fn), log: { warn: (text) => warnings.push(text) } });
  book.record({ ...HERE, quantity: 10, anchor: 1e6, corporationID: 98000001 });
  assert.equal(armed.length, 1);
  armed.shift()();
  assert.equal(writes, 1, "refused");
  assert.equal(repo.rows[BOOK_PATH], undefined);
  assert.equal(armed.length, 1, "the next flush is armed, with no new sale");
  assert.match(warnings[0], /not saved: WRITE_ERROR; tried again/);
  armed.shift()();
  assert.equal(writes, 2);
  assert.ok(repo.rows[BOOK_PATH].stations[`${TYPE}:${STATION}`], "written by the re-armed flush");
  assert.equal(armed.length, 0, "nothing more armed");
});

test("LU: a write that keeps failing is logged once and tried again later each time, up to a minute; a landed write resets both", () => {
  const repo = memRepo();
  const write = repo.write;
  let refuse = true;
  repo.write = (...args) => (refuse ? { success: false, errorMsg: "WRITE_ERROR" } : write(...args));
  const armed = [];
  const warnings = [];
  const book = createPressureBook({ repo, now: () => T0, schedule: (fn, ms) => armed.push({ fn, ms }), log: { warn: (text) => warnings.push(text) } });
  book.record({ ...HERE, quantity: 10, anchor: 1e6, corporationID: 98000001 });
  const delays = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const next = armed.shift();
    delays.push(next.ms);
    next.fn();
  }
  assert.deepEqual(delays, [FLUSH_MS, 4000, 8000, 16000, 32000, FLUSH_MAX_MS, FLUSH_MAX_MS, FLUSH_MAX_MS]);
  assert.equal(warnings.length, 1, "one warning for the whole run of failures");
  assert.match(warnings[0], /not saved: WRITE_ERROR; tried again, logged once until a write lands/);
  refuse = false;
  armed.shift().fn();
  assert.ok(repo.rows[BOOK_PATH], "written");
  // The next sale flushes at FLUSH_MS again, and a new failure warns again.
  refuse = true;
  book.record({ ...HERE, quantity: 1, anchor: 1e6, corporationID: 98000001 });
  const again = armed.shift();
  assert.equal(again.ms, FLUSH_MS);
  again.fn();
  assert.equal(warnings.length, 2);
});

test("LU: over gameStore's write rules the cached pressure row changes only by a write: a sale after a flush leaves it as written, and the next flush writes", () => {
  const { gameStoreRepo } = require("./helpers/playerCorp/gameStoreRepo");
  const repo = gameStoreRepo();
  const clock = { t: T0 };
  repo.seed("playerCorpPlanning", BOOK_PATH, { stations: {}, regions: {}, seen: {}, byCorp: { 98000001: { stations: {}, regions: { [`${OTHER}:${REGION}`]: { p: 1, atMs: T0 } } } } });
  const book = createPressureBook({ repo, now: () => clock.t, schedule: () => {} });
  book.record({ ...HERE, quantity: 10, anchor: 1e6, corporationID: 98000001 });
  const cached = () => repo.read("playerCorpPlanning", BOOK_PATH).data;
  assert.deepEqual(Object.keys(cached().byCorp[98000001].regions), [`${OTHER}:${REGION}`], "a sale in memory does not change the stored row");
  book.flush();
  assert.deepEqual(repo.dirty, [BOOK_PATH]);
  const written = JSON.parse(JSON.stringify(cached()));
  // Another sale of the same corp: its share changes in memory only.
  book.record({ ...HERE, quantity: 10, anchor: 1e6, corporationID: 98000001 });
  assert.deepEqual(cached(), written, "the cached row is as written until the next flush");
  book.flush();
  assert.deepEqual(repo.dirty, [BOOK_PATH, BOOK_PATH], "and that flush is a real write");
  // A flush whose only change is the corps' shares: the first corp's share decays out while another corp keeps the region pressed.
  clock.t = T0 + 5 * 24 * HOUR;
  book.record({ ...HERE, stationID: STATION + 1, quantity: 1_000, anchor: 1e6, corporationID: 98000002 });
  book.flush();
  clock.t = T0 + 12 * 24 * HOUR;
  book.record({ typeID: OTHER + 1, stationID: STATION, regionID: REGION, quantity: 1, anchor: 1, atMs: T0 - 400 * 24 * HOUR, corporationID: 98000002 });
  book.flush();
  assert.equal(repo.dirty.length, 4, "written");
  const stored = repo.disk.get(`playerCorpPlanning${BOOK_PATH}`);
  assert.deepEqual(Object.keys(stored.byCorp), ["98000002"], "the decayed share is gone on disk");
  assert.ok(stored.regions[`${TYPE}:${REGION}`], "the region is still pressed");
});

test("LU: the book is flushed by a shutdown hook, and a later start replaces the hook", () => {
  const { flushOnShutdown } = require("../src/_secondary/playerCorporations/wiring");
  const hooks = new Map();
  const gameStore = {
    registerShutdownHook: (name, handler) => {
      if (hooks.has(name)) throw new Error(`shutdown hook already registered: ${name}`);
      hooks.set(name, handler);
      return () => hooks.delete(name);
    },
  };
  const repo = memRepo();
  const book = createPressureBook({ repo, now: () => T0, schedule: () => {} });
  assert.equal(flushOnShutdown(gameStore, "player-corp:market-pressure", () => book.flush()), true);
  book.record({ ...HERE, quantity: 10, anchor: 1e6, corporationID: 98000001 });
  assert.equal(repo.rows[BOOK_PATH], undefined, "not yet: the flush is still armed");
  hooks.get("player-corp:market-pressure")("SIGTERM");
  assert.ok(repo.rows[BOOK_PATH], "written at shutdown");
  // LU Corp built again: the hook is replaced, not refused.
  const again = createPressureBook({ repo, now: () => T0, schedule: () => {} });
  assert.equal(flushOnShutdown(gameStore, "player-corp:market-pressure", () => again.flush()), true);
  assert.equal(hooks.size, 1);
  // A hook whose flush throws does not throw at shutdown.
  assert.equal(flushOnShutdown(gameStore, "player-corp:market-pressure", () => { throw new Error("store gone"); }, { warn() {} }), true);
  assert.doesNotThrow(() => hooks.get("player-corp:market-pressure")("SIGTERM"));
});

test("LU: one corp's later sales in a region never keep another corp's place there alive", () => {
  const clock = { t: T0 };
  const book = createPressureBook({ now: () => clock.t });
  const A = 98000001;
  const B = 98000002;
  book.record({ ...HERE, quantity: 10, anchor: 1e6, corporationID: A });
  // Corp B keeps selling the same type in the same region, every day for three weeks.
  for (let day = 1; day <= 21; day += 1) {
    clock.t = T0 + day * 24 * HOUR;
    book.record({ typeID: TYPE, stationID: STATION + 1, regionID: REGION, quantity: 10, anchor: 1e6, corporationID: B });
  }
  book.flush();
  assert.ok(book.pressureAt(HERE) > 0, "the region is still pressed, by B");
  assert.deepEqual(Object.keys(book.ownLedger(B).regions), [`${TYPE}:${REGION}`]);
  assert.deepEqual(Object.keys(book.ownLedger(B).stations), [`${TYPE}:${STATION + 1}`], "B's own station, not A's");
  assert.deepEqual(book.ownLedger(A), { stations: {}, regions: {} }, "A's own share has decayed out");
});

test("LU: ownLedger hands out a copy: changing it never changes the book", () => {
  const book = createPressureBook({ now: () => T0 });
  book.record({ ...HERE, quantity: 10, anchor: 1e6, corporationID: 98000001 });
  const before = JSON.parse(JSON.stringify(book.ownLedger(98000001)));
  const handed = book.ownLedger(98000001);
  handed.regions[`${TYPE}:${REGION}`].p = 999;
  delete handed.stations[`${TYPE}:${STATION}`];
  handed.regions.extra = { p: 1, atMs: T0 };
  assert.deepEqual(book.ownLedger(98000001), before);
  // An empty share is a fresh object too.
  const none = book.ownLedger(98000009);
  none.regions.x = { p: 1, atMs: T0 };
  assert.deepEqual(book.ownLedger(98000009), { stations: {}, regions: {} });
});

test("LU: a book row saved with region shares only still reads; the corp has no station share until it sells again", () => {
  const repo = memRepo();
  repo.rows[BOOK_PATH] = {
    stations: { [`${TYPE}:${STATION}`]: { p: 0.003, atMs: T0 } },
    regions: { [`${TYPE}:${REGION}`]: { p: 0.007, atMs: T0 } },
    byCorp: { 98000001: { regions: { [`${TYPE}:${REGION}`]: { p: 0.007, atMs: T0 } } } },
  };
  const book = createPressureBook({ repo, now: () => T0 });
  assert.deepEqual(Object.keys(book.ownLedger(98000001).regions), [`${TYPE}:${REGION}`]);
  assert.deepEqual(book.ownLedger(98000001).stations, {});
});

test("lossOn: the next 10M lose less where the corp's own pressure has already flattened the curve", () => {
  const book = createPressureBook({ now: () => T0 });
  const pressed = { ...HERE, typeID: OTHER };
  book.record({ ...pressed, quantity: 1_000, anchor: 1e6 });
  const fresh = book.lossOn(HERE, 1e6);
  const flattened = book.lossOn(pressed, 1e6 * model.impact(1));
  assert.ok(fresh > 0 && flattened > 0);
  assert.ok(flattened < fresh, `${flattened} < ${fresh}`);
});

// ---- the trader's cap ----

const HQ = 60003760;
const HQ_REGION = 10000002;
const CORP = 98000001;
const TRADER = 2129000109;

function traderWorld({ price = 1e8, volume = 1000, lows = [8e7], pressure = null, taxRate = 0.08 } = {}) {
  const realMarket = createRealMarket({
    marketDaemon: {
      call: async (method) => {
        if (method === "GetOrders") return { buys: [{ order_id: "1", price, vol_remaining: volume, min_volume: 1, range_value: 32767, station_id: HQ }], sells: [] };
        return { rows: lows.map((low, index) => ({ day: `2026-11-0${index + 1}`, low_price: low, avg_price: low })) };
      },
    },
    topology: { isBidOrderInRange: () => true },
    getStationByID: (id) => (id === HQ ? { stationID: HQ, solarSystemID: 30000142, regionID: HQ_REGION } : null),
    pressure,
    now: () => T0,
  });
  const trader = createTrader({
    realMarket,
    standIn: { rolesFor: () => 0n, sessionFor: () => ({ success: true, data: { session: {} } }) },
    marketProxy: {},
    taxRateFor: () => taxRate,
    pickTrader: () => ({ memberID: TRADER }),
    getCorporationRecord: () => ({ corporationID: CORP, stationID: HQ }),
    traderRole: 1n,
    pressure,
    regionOf: (stationID) => (stationID === HQ ? HQ_REGION : 0),
  });
  return { trader, realMarket };
}

test("the trader sells a type only down to where the modelled next unit falls to the stop; the next pass, nothing more until the bid recovers", async () => {
  const book = createPressureBook({ now: () => T0 });
  const { trader } = traderWorld({ pressure: book });
  // Anchor 100M, depth 10 units; the stop is the 80M hold line, compared with
  // the gross bid (tax does not count against it): units 0 to 5 bid 100M, 95.2M,
  // 90.9M, 87.0M, 83.5M, 80.2M; the 7th is under it.
  const quoted = await trader.quote({ corporationID: CORP, typeID: TYPE, quantity: 10, stop: { hold: true, cost: 0, margin: 1 } });
  assert.equal(quoted.ok, true);
  assert.equal(quoted.quantity, 6);
  assert.equal(quoted.capped, true);
  assert.equal(quoted.anchor, 1e8);
  book.record({ typeID: TYPE, stationID: HQ, regionID: HQ_REGION, quantity: 6, anchor: quoted.anchor });
  // The book still shows 100M (repriced every 15 minutes); the curve does not.
  const again = await trader.quote({ corporationID: CORP, typeID: TYPE, quantity: 10, stop: { hold: true, cost: 0, margin: 1 } });
  assert.deepEqual(again, { ok: false, reason: "HELD", bestNet: 92_000_000, holdBelow: 73_600_000, pressed: true });
});

test("with no usable stop (no hold line, no cost) a pass still sells only down to 90% of the anchor", async () => {
  const book = createPressureBook({ now: () => T0 });
  const { trader } = traderWorld({ pressure: book, lows: [] });
  // Anchor 100M, depth 10 units: -ln((0.9 - 0.5) / 0.5) x 10 = 2.23, so units 0 to 2 (the 4th bids 88.9M).
  const quoted = await trader.quote({ corporationID: CORP, typeID: TYPE, quantity: 1_000, stop: { hold: true, cost: 0, margin: 1 } });
  assert.equal(quoted.quantity, 3);
  assert.equal(quoted.capUnits, 3);
});

test("a sale good whose unit cost is over the top bid is held at its cost", async () => {
  const { trader } = traderWorld({ lows: [1e7] });
  const held = await trader.quote({ corporationID: CORP, typeID: TYPE, quantity: 1, stop: { hold: true, cost: 95_000_000, margin: 1 } });
  assert.deepEqual(held, { ok: false, reason: "HELD", bestNet: 92_000_000, holdBelow: 95_000_000, atCost: true });
});

// ---- cached bids and hourly reads ----

test("a corp sale moves the cached bid book at once, by the model", async () => {
  const book = createPressureBook({ now: () => T0 });
  const { realMarket } = traderWorld({ pressure: book });
  await realMarket.learnBids([TYPE], [HQ], 5);
  assert.equal(realMarket.bidBook(TYPE, [HQ]).bids[0].price, 1e8);
  book.record({ typeID: TYPE, stationID: HQ, regionID: HQ_REGION, quantity: 4, anchor: 1e8 });
  close(realMarket.bidBook(TYPE, [HQ]).bids[0].price, 1e8 * model.impact(0.4), 2);
});

test("learnBids: the types the corp deals in go first and are read again after an hour; others keep the 6-hour read", async () => {
  const clock = { t: T0 };
  const asked = [];
  const realMarket = createRealMarket({
    marketDaemon: {
      call: async (method, params) => {
        if (method === "GetOrders") {
          asked.push(params.type_id);
          return { buys: [{ order_id: String(params.type_id), price: 10, vol_remaining: 5, min_volume: 1, range_value: 32767, station_id: HQ }], sells: [] };
        }
        return { rows: [] };
      },
    },
    topology: { isBidOrderInRange: () => true },
    getStationByID: () => ({ stationID: HQ, solarSystemID: 30000142, regionID: HQ_REGION }),
    now: () => clock.t,
  });
  await realMarket.learnBids([TYPE], [HQ], 1, { active: [OTHER] });
  assert.deepEqual(asked, [OTHER], "the active type takes the one call");
  await realMarket.learnBids([TYPE], [HQ], 20, { active: [OTHER] });
  asked.length = 0;
  clock.t = T0 + BID_ACTIVE_MS;
  await realMarket.learnBids([TYPE], [HQ], 20, { active: [OTHER] });
  assert.deepEqual(asked, [OTHER], "an hour on: only the active type is read again");
});

test("the price board reads a type the corp deals in again after an hour, and shows its bid moved by the corp's own sales", async () => {
  const clock = { t: T0 };
  const book = createPressureBook({ now: () => clock.t });
  const sight = createMarketSight({ now: () => clock.t });
  sight.see(CORP, REGION);
  let reads = 0;
  const board = createPriceBoard({
    realMarket: { regionBids: async () => { reads += 1; return [{ price: 1e6, quantity: 50, stationID: STATION }]; } },
    sight, now: () => clock.t, pressure: book,
    isActive: (corpID, typeID) => typeID === TYPE,
  });
  await board.refresh(CORP, [TYPE, OTHER]);
  assert.equal(reads, 2);
  book.record({ ...HERE, quantity: 1_000, anchor: 1e6 });
  close(board.best(CORP, TYPE)[0].price, 1e6 * model.impact(1), 3);
  assert.equal(board.best(CORP, OTHER)[0].price, 1e6, "another type is not moved");
  clock.t = T0 + ACTIVE_READ_MS;
  await board.refresh(CORP, [TYPE, OTHER]);
  assert.equal(reads, 3, "only the type the corp deals in");
});

// ---- where to sell ----

function routeWorld(book) {
  // Two regions next to home: B 2 jumps, C 4 jumps, the same 1M bid.
  const stations = { 60000001: [30000001, 10000001], 60000002: [30000002, 10000002], 60000003: [30000003, 10000003] };
  return createSaleRoute({
    board: { best: () => [{ regionID: 10000002, price: 1e6, stationID: 60000002, quantity: 1_000 }, { regionID: 10000003, price: 1e6, stationID: 60000003, quantity: 1_000 }] },
    regionOf: (stationID) => (stations[stationID] || [])[1] || 0,
    systemOf: (stationID) => (stations[stationID] || [])[0] || 0,
    systemsWithin: () => [{ systemID: 30000002, jumps: 2 }, { systemID: 30000003, jumps: 4 }],
    stationsInSystem: (systemID) => Object.keys(stations).filter((id) => stations[id][0] === systemID).map(Number),
    volumeOf: () => 1,
    taxRate: () => 0,
    cargoM3: () => 1_000_000,
    pressure: book,
  });
}

test("a region the corp just sold into loses to a fresh one, and a run takes only what sells before the curve reaches the stop", () => {
  const book = createPressureBook({ now: () => T0 });
  const route = routeWorld(book);
  const first = route.choose(CORP, { typeID: TYPE, fromStationID: 60000001, homeNet: 0, holdBelow: 9e5 });
  assert.equal(first.regionID, 10000002, "the nearer region first");
  assert.equal(first.anchor, 1e6);
  // The stop 900k: depth 1,000 units, so -ln((0.9 - 0.5) / 0.5) x 1,000 = 223 units, the 224th at the stop.
  assert.equal(first.bidQuantity, 224);
  // 200 units sold there: region B's next unit is 1M x impact(0.2), under C's 1M less the longer haul.
  book.record({ typeID: TYPE, stationID: 60000002, regionID: 10000002, quantity: 200, anchor: 1e6 });
  const next = route.choose(CORP, { typeID: TYPE, fromStationID: 60000001, homeNet: 0, holdBelow: 9e5 });
  assert.equal(next.regionID, 10000003);
});

test("the route weighs a moved board bid by the anchor the board read, and leaves the board's bid as it was", async () => {
  const book = createPressureBook({ now: () => T0 });
  const sight = createMarketSight({ now: () => T0 });
  sight.see(CORP, 10000002);
  const board = createPriceBoard({
    realMarket: { regionBids: async () => [{ price: 1e6, quantity: 1_000, stationID: 60000002 }] },
    sight, now: () => T0, pressure: book,
  });
  await board.refresh(CORP, [TYPE]);
  book.record({ typeID: TYPE, stationID: 60000002, regionID: 10000002, quantity: 200, anchor: 1e6 });
  const moved = board.best(CORP, TYPE)[0].price;
  const route = createSaleRoute({
    board,
    regionOf: (stationID) => ({ 60000001: 10000001, 60000002: 10000002 }[stationID] || 0),
    systemOf: (stationID) => ({ 60000001: 30000001, 60000002: 30000002 }[stationID] || 0),
    systemsWithin: () => [{ systemID: 30000002, jumps: 2 }],
    stationsInSystem: (systemID) => (systemID === 30000002 ? [60000002] : []),
    volumeOf: () => 1, taxRate: () => 0, cargoM3: () => 1_000_000, pressure: book,
  });
  const choice = route.choose(CORP, { typeID: TYPE, fromStationID: 60000001, homeNet: 0, holdBelow: 0 });
  assert.equal(choice.anchor, 1e6);
  close(choice.net + choice.haulCost, moved, 3);
  assert.equal(board.best(CORP, TYPE)[0].price, moved, "the board's bid is unchanged by the route's look");
});

// ---- the trader's passes (lib/jobs/surplusSales) ----

const { createSurplusSales } = require("../src/_secondary/playerCorporations/jobs/surplusSales");

const CEO = 1;
const VELD = 1230;
const TRIT = 34;
const INDUSTRY_FLAG = 115;
const TRADE_FLAG = 119;
const MODULE = 2048;

// quotes: typeID -> the quote's answer (a function of the request, or an object);
// stacks: the Industry division; trade: the trade division (at the HQ).
function salesWorld({ balance = 1e12, stacks = [], trade = [], quotes = {}, pressure = null, extra = {} } = {}) {
  const repo = memRepo();
  const clock = { t: T0 };
  const items = new Map([...stacks.map((item) => ({ flagID: INDUSTRY_FLAG, ...item })), ...trade.map((item) => ({ flagID: TRADE_FLAG, ...item }))]
    .map((item) => [item.itemID, { ownerID: CORP, ...item }]));
  const wallet = { balance };
  const calls = { quotes: [], sells: [] };
  const trader = {
    quote: async (request) => {
      calls.quotes.push(request);
      const answer = quotes[request.typeID];
      if (!answer) return { ok: false, reason: "NO_BUYER" };
      return typeof answer === "function" ? answer(request) : answer;
    },
    sell: async (request) => {
      calls.sells.push(request);
      const item = items.get(request.itemID);
      const sold = Math.min(item ? item.quantity : 0, request.quantity);
      if (item) item.quantity -= sold;
      wallet.balance += sold * request.price;
      return { success: true, data: { answered: sold > 0 } };
    },
  };
  const sales = createSurplusSales({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: HQ } : null),
    corpWallet: { getBalance: () => wallet.balance },
    trader,
    industryFlag: () => INDUSTRY_FLAG,
    tradeFlag: () => TRADE_FLAG,
    itemStore: () => ({ findItemById: (itemID) => items.get(itemID) || null }),
    listIndustryStacks: () => [...items.values()].filter((item) => item.flagID === INDUSTRY_FLAG && item.quantity > 0),
    tradeStacks: () => [...items.values()].filter((item) => item.flagID === TRADE_FLAG && item.quantity > 0),
    getBoard: () => ({ jobs: [], minerals: [] }),
    isMineral: (typeID) => typeID === TRIT,
    isOre: (typeID) => typeID === VELD,
    regionOf: (stationID) => (stationID === HQ ? HQ_REGION : 0),
    pressure,
    repo,
    now: () => clock.t,
    ...extra,
  });
  const outbox = () => Object.entries(repo.rows).filter(([path]) => path.startsWith(`/sales/${CORP}/`)).map(([, sale]) => sale);
  return { sales, repo, clock, items, wallet, calls, outbox };
}

const ok = (price, extra = {}) => (request) => ({ ok: true, price, quantity: request.quantity, value: price * request.quantity, taxRate: 0, traderID: TRADER, bestPrice: price, ...extra });

test("trade-division goods no bid buys are offered again every pass, even after their line expired", async () => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }], quotes: { [MODULE]: { ok: false, reason: "HELD", bestNet: 5, holdBelow: 9 } } });
  w.sales.useQueue({});
  assert.deepEqual(await w.sales.tradeOrders(CORP), [], "no order: nobody flies for a held line");
  const [first] = w.outbox();
  assert.deepEqual(first.lines.map((line) => [line.itemID, line.quantity, line.stage, line.flagID]), [[501, 10, "wanted", TRADE_FLAG]]);
  await w.sales.tradeOrders(CORP);
  assert.equal(w.outbox().length, 1, "still the one line: not offered twice");
  assert.equal(w.calls.quotes.filter((quote) => quote.typeID === MODULE).length, 2, "quoted again on the second pass");
  // 30 days on the line expires; the same pass offers the stack again.
  w.clock.t = T0 + 31 * 24 * HOUR;
  await w.sales.tradeOrders(CORP);
  const [again] = w.outbox();
  assert.notEqual(again.key, first.key);
  assert.deepEqual(again.lines.map((line) => [line.itemID, line.quantity, line.stage]), [[501, 10, "wanted"]]);
});

test("LU: a corp there before the trade division has it off: a stack in division 5 is not offered until the CEO picks it", async () => {
  const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
  const layouts = memRepo();
  // Saved before the trade role existed.
  layouts.rows[`/divisions/${CORP}`] = { layout: { industry: 1, blueprints: 2, assets: 3, consumables: 4 } };
  const divisions = createDivisions({ getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null), repo: layouts });
  const trade = () => divisions.flagFor(CORP, "trade");
  const w = salesWorld({
    trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }],
  });
  const stacksIn = () => (trade() ? [...w.items.values()].filter((item) => item.flagID === trade() && item.quantity > 0) : []);
  // A fresh pass each time, its trade stacks read through the division.
  const offered = async () => {
    const made = salesWorld({ trade: [...w.items.values()].filter((item) => item.quantity > 0), quotes: { [MODULE]: ok(150) }, extra: { tradeFlag: trade, tradeStacks: () => stacksIn() } });
    made.sales.useQueue({});
    await made.sales.tradeOrders(CORP);
    return made.outbox().flatMap((sale) => sale.lines.map((line) => line.itemID));
  };
  assert.equal(TRADE_FLAG, 119, "division 5");
  assert.deepEqual(await offered(), [], "off: nothing in division 5 is offered");
  assert.equal(divisions.setLayout({ corporationID: CORP, characterID: CEO + 1, layout: { trade: 5 } }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.deepEqual(await offered(), [], "a member who is not the CEO turns nothing on");
  assert.equal(divisions.setLayout({ corporationID: CORP, characterID: CEO, layout: { trade: 5 } }).success, true);
  assert.deepEqual(await offered(), [501], "the CEO picked division 5: its goods are for sale");
});

test("a sale good is quoted with a stop at its unit cost; the floor sale's lines at the hold line", async () => {
  const w = salesWorld({
    balance: 0,
    stacks: [{ itemID: 11, typeID: VELD, categoryID: 25, quantity: 1_000 }],
    trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }],
    quotes: { [MODULE]: ok(150), [VELD]: ok(10) },
  });
  w.sales.useQueue({});
  w.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1_000 });
  await w.sales.sellProducts({ corporationID: CORP, key: "job:1", typeID: MODULE, quantity: 10, stacks: [...w.items.values()], unitCost: 120 });
  await w.sales.tradeOrders(CORP);
  const stopOfType = (typeID) => w.calls.quotes.find((quote) => quote.typeID === typeID).stop;
  assert.deepEqual(stopOfType(MODULE), { hold: false, cost: 120, margin: 1 });
  assert.deepEqual(stopOfType(VELD), { hold: true, cost: 0, margin: 1 });
});

test("the Cautious stance asks 5% over the stop", async () => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }], quotes: { [MODULE]: ok(150) } });
  w.repo.rows[`/marketStance/${CORP}`] = { stance: "cautious" };
  w.sales.useQueue({});
  assert.equal(w.sales.stanceOf(CORP), "cautious");
  await w.sales.tradeOrders(CORP);
  assert.equal(w.calls.quotes[0].stop.margin, 1.05);
});

test("the CEO sets the market stance; it is saved where the trader reads it (V-9)", () => {
  const w = salesWorld({});
  assert.equal(w.sales.stanceOf(CORP), "steady");
  assert.equal(w.sales.setStance({ corporationID: CORP, characterID: CEO + 1, stance: "aggressive" }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(w.sales.setStance({ corporationID: CORP, characterID: CEO, stance: "reckless" }).errorMsg, "PLAYER_CORP_STANCE_INVALID");
  assert.deepEqual(w.sales.setStance({ corporationID: CORP, characterID: CEO, stance: "Aggressive" }), { success: true, data: { stance: "aggressive" } });
  assert.equal(w.repo.rows[`/marketStance/${CORP}`].stance, "aggressive");
  assert.equal(w.sales.stanceOf(CORP), "aggressive");
});

test("the floor sale closes the gap cheapest damage first, not ore first", async () => {
  const book = createPressureBook({ now: () => T0 });
  // Tritanium's curve at the HQ is already pressed flat by the corp's own sales.
  book.record({ typeID: TRIT, stationID: HQ, regionID: HQ_REGION, quantity: 10_000, anchor: 1e5 });
  const w = salesWorld({
    balance: 0,
    stacks: [{ itemID: 11, typeID: VELD, categoryID: 25, quantity: 1_000 }, { itemID: 12, typeID: TRIT, categoryID: 4, quantity: 1_000 }],
    quotes: { [VELD]: ok(1e5), [TRIT]: ok(1e5 * model.impact(1)) },
    pressure: book,
  });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  w.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1_000_000 });
  await w.sales.tick(CORP);
  assert.deepEqual(w.calls.sells.map((sell) => sell.typeID), [TRIT], "Tritanium loses less on the next 10M, and covers the gap alone");
});

test("each unit the trader sells is recorded as the corp's own pressure, against the anchor its quote saw", async () => {
  const book = createPressureBook({ now: () => T0 });
  const w = salesWorld({
    balance: 0,
    stacks: [{ itemID: 11, typeID: VELD, categoryID: 25, quantity: 1_000 }],
    quotes: { [VELD]: ok(9e5, { anchor: 1e6 }) },
    pressure: book,
  });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  w.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1e12 });
  await w.sales.tick(CORP);
  assert.equal(w.calls.sells[0].quantity, 1_000);
  // 1,000 units at the 1M anchor: 1e9 ISK, pressure 1 at the HQ.
  close(book.pressureAt({ typeID: VELD, stationID: HQ, regionID: HQ_REGION }), 1);
});

test("LU: a sale whose removal from the outbox the store refused records its pressure once, when it is removed", async () => {
  const records = [];
  const w = salesWorld({
    balance: 0,
    stacks: [{ itemID: 11, typeID: VELD, categoryID: 25, quantity: 1_000 }],
    quotes: { [VELD]: ok(9e5, { anchor: 1e6 }) },
    pressure: { record: (sale) => records.push(sale) },
  });
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  w.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 1e12 });
  const remove = w.repo.remove;
  let refused = 0;
  w.repo.remove = (table, path) => {
    if (!refused && path.startsWith(`/sales/${CORP}/`)) {
      refused += 1;
      return { success: false, errorMsg: "REFUSED" };
    }
    return remove(table, path);
  };
  await w.sales.tick(CORP);
  assert.equal(refused, 1);
  assert.equal(w.calls.sells.length, 1, "sold");
  assert.deepEqual(records, [], "still on the outbox: nothing recorded yet");
  await w.sales.tick(CORP);
  assert.deepEqual(records.map((sale) => sale.quantity), [1_000], "removed, recorded once");
  await w.sales.tick(CORP);
  assert.equal(records.length, 1);
  assert.equal(w.calls.sells.length, 1, "not sold again");
});

test("a trader's visit shares the pressure cap between the stacks of one type at the hub", async () => {
  const w = salesWorld({
    trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }, { itemID: 502, typeID: MODULE, quantity: 10 }],
    quotes: { [MODULE]: (request) => ({ ...ok(150)(request), quantity: Math.min(6, request.quantity), value: 150 * Math.min(6, request.quantity), capUnits: 6, capped: request.quantity > 6 }) },
  });
  w.sales.useQueue({});
  await w.sales.tradeOrders(CORP);
  await w.sales.tradeStart(CORP, { orderID: `trade:${HQ}`, payload: { stationID: HQ } }, { memberID: TRADER });
  assert.equal(w.calls.sells.reduce((sum, sell) => sum + sell.quantity, 0), 6, "6 in all, not 6 a stack");
  const waiting = w.outbox().flatMap((sale) => sale.lines).filter((line) => line.stage === "wanted");
  assert.equal(waiting.reduce((sum, line) => sum + line.quantity, 0), 14, "the rest waits for a later pass");
});

test("units the trade-division offer sells are taken off a held sale job's count once they left its office", async () => {
  let offered = 0;
  const w = salesWorld({
    trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }],
    // The bids take 4 units on the first quote, the rest on the next.
    quotes: { [MODULE]: (request) => { const take = Math.min(request.quantity, offered++ ? 6 : 4); return { ...ok(150)(request), quantity: take, value: 150 * take }; } },
    extra: { productStacks: (corpID, stationID) => (stationID ? [] : [...w.items.values()].filter((item) => item.flagID === TRADE_FLAG && item.quantity > 0)) },
  });
  // A sale job built at another office; its 10 units reached the HQ.
  w.repo.rows[`/saleHeld/${CORP}`] = { entries: { "job:1": { typeID: MODULE, quantity: 10, stationID: 60000002, sinceMs: T0 } } };
  await w.sales.tick(CORP);
  assert.equal(w.calls.sells.reduce((sum, sell) => sum + sell.quantity, 0), 10);
  assert.equal(w.repo.rows[`/saleHeld/${CORP}`], undefined, "nothing left for sellHeld to sell again");
});

test("a sale job's cost counts once however often its products are offered", async () => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }] });
  w.sales.useQueue({});
  const offer = () => w.sales.sellProducts({ corporationID: CORP, key: "job:1", typeID: MODULE, quantity: 10, stacks: [...w.items.values()], unitCost: 120 });
  await offer();
  await offer();
  assert.equal(w.repo.rows[`/saleCost/${CORP}`][MODULE].units, 10);
});

test("a floor sale never takes units off a sale good's cost", async () => {
  const w = salesWorld({ balance: 0, stacks: [{ itemID: 12, typeID: TRIT, categoryID: 4, quantity: 1_000 }], quotes: { [TRIT]: ok(10) } });
  w.repo.rows[`/saleCost/${CORP}`] = { [TRIT]: { unitCost: 8, units: 100, atMs: T0 } };
  w.sales.setReserve({ corporationID: CORP, characterID: CEO, percent: 0 });
  w.sales.setFloor({ corporationID: CORP, characterID: CEO, floor: 500 });
  await w.sales.tick(CORP);
  assert.ok(w.calls.sells.length > 0);
  assert.equal(w.repo.rows[`/saleCost/${CORP}`][TRIT].units, 100);
});

test("a sale job whose units all sold is not costed again when re-offered", async () => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }] });
  w.sales.useQueue({});
  const offer = () => w.sales.sellProducts({ corporationID: CORP, key: "job:1", typeID: MODULE, quantity: 10, stacks: [...w.items.values()], unitCost: 120 });
  await offer();
  w.repo.rows[`/saleCost/${CORP}`][MODULE].units = 0; // every unit sold
  await offer();
  assert.equal(w.repo.rows[`/saleCost/${CORP}`][MODULE].units, 0);
});

test("a sale cost without a stamp still sets the stop", async () => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }], quotes: { [MODULE]: ok(150) } });
  w.repo.rows[`/saleCost/${CORP}`] = { [MODULE]: { unitCost: 120, units: 10 } };
  w.sales.useQueue({});
  await w.sales.tradeOrders(CORP);
  assert.equal(w.calls.quotes[0].stop.cost, 120);
});

test("a unit cost not added to for 30 days no longer sets the stop", async () => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }], quotes: { [MODULE]: ok(150) } });
  w.repo.rows[`/saleCost/${CORP}`] = { [MODULE]: { unitCost: 120, units: 10, atMs: T0 } };
  w.clock.t = T0 + 31 * 24 * HOUR;
  w.sales.useQueue({});
  await w.sales.tradeOrders(CORP);
  assert.equal(w.calls.quotes[0].stop.cost, 0);
});

// ---- one stop for goods built for sale (planner, trader, runs) ----

// A corp whose trade division holds 140 of MODULE; the HQ's one bid pays
// 1,095,820 (1,046,727 after 4.48% tax) and the corp's own last sale, the
// only one in the history, was at 1,097,040. unitCost 0: not known.
function lastSaleWorld({ unitCost = 0, stance = null } = {}) {
  const market = traderWorld({ price: 1_095_820, lows: [1_097_040], taxRate: 0.0448 });
  const sells = [];
  const live = salesWorld({
    trade: [{ itemID: 501, typeID: MODULE, quantity: 140 }],
    extra: {
      trader: {
        quote: (request) => market.trader.quote(request),
        sell: async (request) => {
          sells.push(request);
          const item = live.items.get(request.itemID);
          item.quantity -= request.quantity;
          return { success: true, data: { answered: true } };
        },
      },
    },
  });
  if (stance) live.repo.rows[`/marketStance/${CORP}`] = { stance };
  if (unitCost) live.repo.rows[`/saleCost/${CORP}`] = { [MODULE]: { unitCost, units: 140, atMs: T0 } };
  live.sales.useQueue({});
  const visit = () => live.sales.tradeStart(CORP, { orderID: `trade:${HQ}`, payload: { stationID: HQ } }, { memberID: TRADER });
  return { ...live, sells, visit };
}

test("a good built for sale sells at a bid that covers its unit cost, though the corp's own last sale set a hold line above the bid", async () => {
  const w = lastSaleWorld({ unitCost: 956_891 });
  const orders = await w.sales.tradeOrders(CORP);
  assert.equal(orders.length, 1, "a trader is sent");
  await w.visit();
  assert.deepEqual(w.sells.map((sell) => [sell.quantity, sell.price]), [[140, 1_095_820]]);
  assert.deepEqual(w.outbox(), [], "all sold");
});

test("a good built for sale is never sold under its unit cost; Cautious asks 5% over it", async () => {
  const dear = lastSaleWorld({ unitCost: 1_050_000 });
  assert.deepEqual(await dear.sales.tradeOrders(CORP), []);
  assert.match(dear.sales.blockedOf(CORP)[0].text, /^Holding .*: the best bid nets 1046727\.26 ISK, under its unit cost of 1050000 ISK$/);
  assert.equal(dear.sales.blockedOf(CORP)[0].atCost, true);
  const steady = lastSaleWorld({ unitCost: 1_000_000 });
  assert.equal((await steady.sales.tradeOrders(CORP)).length, 1, "1,000,000 is covered");
  const cautious = lastSaleWorld({ unitCost: 1_000_000, stance: "cautious" });
  assert.deepEqual(await cautious.sales.tradeOrders(CORP), [], "1,050,000 is not");
  assert.match(cautious.sales.blockedOf(CORP)[0].text, /under its unit cost plus 5% of 1050000 ISK$/);
});

test("a sale good of unknown cost keeps the 30-day hold line", async () => {
  const w = lastSaleWorld();
  assert.deepEqual(await w.sales.tradeOrders(CORP), []);
  const [held] = w.sales.blockedOf(CORP);
  assert.equal(held.reason, "HELD");
  assert.match(held.text, /under the 30-day low/);
  assert.equal(held.atCost, undefined);
});

test("saleStop gives the sale builds the stop the trader will use: the batch's cost, blended with what is on hand, at the corp's stance", async () => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 20 }], quotes: { [MODULE]: ok(150) } });
  w.sales.useQueue({});
  const deliver = (key, unitCost) => w.sales.sellProducts({ corporationID: CORP, key, typeID: MODULE, quantity: 10, stacks: [...w.items.values()], unitCost });
  const traderStop = async () => {
    w.calls.quotes.length = 0;
    await w.sales.tradeOrders(CORP);
    return w.calls.quotes[0].stop;
  };
  assert.deepEqual(w.sales.saleStop(CORP, MODULE, { unitCost: 120, units: 10 }), { hold: false, cost: 120, margin: 1 });
  assert.deepEqual(w.sales.saleStop(CORP, MODULE), { hold: true, cost: 0, margin: 1 }, "nothing on hand, no cost");
  await deliver("job:1", 200);
  // Ten more at 120 will be held to the average, 160: no build planned down to 120.
  const planned = w.sales.saleStop(CORP, MODULE, { unitCost: 120, units: 10 });
  assert.deepEqual(planned, { hold: false, cost: 160, margin: 1 });
  await deliver("job:2", 120);
  assert.deepEqual(await traderStop(), planned);
  assert.equal(w.sales.saleStop(CORP, MODULE, { unitCost: 300, units: 10 }).cost, 300, "nor under its own cost");
  w.repo.rows[`/marketStance/${CORP}`] = { stance: "cautious" };
  assert.deepEqual(await traderStop(), w.sales.saleStop(CORP, MODULE));
  assert.equal(w.sales.saleStop(CORP, MODULE).margin, 1.05);
});

// ---- types nobody buys ----

const REGION_B = 10000003;
const REGION_C = 10000004;
const OLD_TOOL = 11476; // left in the Industry division by an old sale job

// A corp on the work queue that has seen the HQ's region and region B; books:
// `${regionID}:${typeID}` -> bids there (none: nobody). down.on: the daemon
// answers nothing.
function noBuyerWorld({ trade = [{ itemID: 501, typeID: MODULE, quantity: 10 }], stacks = [], books = {}, quotes = {}, down = { on: false }, withBoard = true, extra = {} } = {}) {
  const clock = { t: T0 };
  const sight = createMarketSight({ now: () => clock.t });
  const board = createPriceBoard({
    now: () => clock.t, sight,
    realMarket: { regionBids: async (typeID, regionID) => (down.on ? null : books[`${regionID}:${typeID}`] || []) },
  });
  const see = (...regions) => { for (const regionID of regions) sight.see(CORP, regionID); };
  see(HQ_REGION, REGION_B);
  const w = salesWorld({ trade, stacks, quotes, extra: { now: () => clock.t, ...(withBoard ? { marketSight: sight, priceBoard: board } : {}), ...extra } });
  w.sales.useQueue({});
  // A pass, with the board's background reads done.
  const pass = async () => {
    const orders = await w.sales.tradeOrders(CORP);
    if (withBoard) await board.refresh(CORP, [MODULE, OTHER, OLD_TOOL]);
    return orders;
  };
  const lines = () => w.outbox().flatMap((sale) => sale.lines);
  const asked = (typeID) => w.calls.quotes.filter((quote) => quote.typeID === typeID).length;
  const mark = (typeID) => (w.repo.rows[`/salesNoBuyer/${CORP}`] || {})[typeID];
  return { ...w, clock, sight, board, see, pass, lines, asked, mark };
}

test("a trade-division type nobody buys leaves the outbox, stays listed once and feeds the scouts; it comes back by itself after a day", async () => {
  const w = noBuyerWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }, { itemID: 502, typeID: MODULE, quantity: 4 }] });
  for (let pass = 0; pass < 2; pass += 1) await w.pass();
  assert.ok(w.mark(MODULE), "checked in every seen region: kept");
  for (let pass = 0; pass < 3; pass += 1) {
    await w.pass();
    assert.deepEqual(w.lines(), [], "no line waits for it, and none is made");
    const listed = w.sales.blockedOf(CORP);
    assert.equal(listed.length, 1, "listed once");
    assert.match(listed[0].text, /^No buyer for type 2048 in the 2 regions seen in the last day$/);
    assert.equal(listed[0].items.reduce((sum, item) => sum + item.quantity, 0), 14, "with every unit of it");
    assert.deepEqual(w.sales.unsoldLines(CORP), [{ typeID: MODULE, quantity: 14, minPrice: 0 }]);
  }
  assert.deepEqual([w.items.get(501).quantity, w.items.get(502).quantity], [10, 4], "the goods stay where they are");
  const asked = w.asked(MODULE);
  // A day on the mark lapses (the board's reads stay fresh: read again meanwhile).
  w.clock.t = T0 + 25 * HOUR;
  w.see(HQ_REGION, REGION_B);
  await w.pass();
  assert.deepEqual(w.lines().map((line) => [line.itemID, line.quantity]), [[501, 10], [502, 4]], "offered again");
  assert.ok(w.asked(MODULE) > asked, "and quoted again");
  for (let pass = 0; pass < 2; pass += 1) await w.pass();
  assert.deepEqual(w.lines(), [], "still nobody: kept again");
});

test("a kept type is offered and quoted again once a new region is seen, or a bid shows on the board", async () => {
  const books = {};
  const w = noBuyerWorld({ books });
  for (let pass = 0; pass < 3; pass += 1) await w.pass();
  assert.deepEqual(w.lines(), []);
  const asked = w.asked(MODULE);
  w.see(REGION_C);
  await w.pass();
  assert.equal(w.lines().length, 1);
  assert.ok(w.asked(MODULE) > asked);
  for (let pass = 0; pass < 2; pass += 1) await w.pass();
  assert.deepEqual(w.lines(), [], "region C has no buyer either");
  books[`${REGION_B}:${MODULE}`] = [{ price: 500, quantity: 5, stationID: 60000031 }];
  w.clock.t = T0 + 23 * HOUR; // the mark still stands
  for (const regionID of [HQ_REGION, REGION_B, REGION_C]) w.board.forget(regionID, MODULE);
  await w.board.refresh(CORP, [MODULE]);
  await w.pass();
  assert.equal(w.lines().length, 1, "a bid in region B: a line again, for a run to weigh");
});

test("an old sale job's product nobody buys, left in the Industry division, is not offered again by itself: its line waits, not quoted, unlisted", async () => {
  const w = noBuyerWorld({ trade: [], stacks: [{ itemID: 601, typeID: OLD_TOOL, quantity: 30 }] });
  await w.sales.sellProducts({ corporationID: CORP, key: "job:old", typeID: OLD_TOOL, quantity: 30, stacks: [...w.items.values()] });
  assert.equal(w.lines().length, 1);
  for (let pass = 0; pass < 2; pass += 1) await w.pass();
  assert.ok(w.mark(OLD_TOOL));
  const asked = w.asked(OLD_TOOL);
  for (let pass = 0; pass < 3; pass += 1) await w.pass();
  await w.sales.tradeStart(CORP, { orderID: `trade:${HQ}`, payload: { stationID: HQ } }, { memberID: TRADER });
  assert.deepEqual(w.lines().map((line) => [line.itemID, line.quantity, line.stage]), [[601, 30, "wanted"]]);
  assert.equal(w.asked(OLD_TOOL), asked, "neither by a pass nor by a trade visit");
  assert.deepEqual(w.sales.blockedOf(CORP), []);
  assert.equal(w.items.get(601).quantity, 30);
});

test("a kept type takes no part in a trade visit, and a pause on one of its lines never clears the mark", async () => {
  const w = noBuyerWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }], quotes: { [OTHER]: ok(150) }, stacks: [{ itemID: 602, typeID: OTHER, quantity: 5 }] });
  for (let pass = 0; pass < 2; pass += 1) await w.pass();
  const marked = w.mark(MODULE);
  assert.ok(marked);
  // A line left by an earlier version, pausing after a try.
  w.repo.rows[`/sales/${CORP}/old`] = { key: "old", why: "trade division", urgent: false, startedAtMs: T0, lines: [{ itemID: 501, typeID: MODULE, quantity: 10, flagID: TRADE_FLAG, stage: "wanted", wantedAtMs: T0, retryAtMs: T0 + 30 * 60_000 }] };
  await w.sales.sellProducts({ corporationID: CORP, key: "job:2", typeID: OTHER, quantity: 5, stacks: [...w.items.values()] });
  const asked = w.asked(MODULE);
  await w.sales.tradeStart(CORP, { orderID: `trade:${HQ}`, payload: { stationID: HQ } }, { memberID: TRADER });
  assert.deepEqual(w.calls.sells.map((sell) => sell.typeID), [OTHER]);
  assert.equal(w.asked(MODULE), asked, "the visit passes it by");
  await w.pass();
  assert.deepEqual(w.mark(MODULE), marked, "the mark stands");
  assert.deepEqual(w.lines(), [], "its pausing line leaves too");
});

test("a held bid, or a type that says nothing of its buyers, keeps and clears the mark as it should: RETRY and an outage leave it, HELD clears it", async () => {
  const quotes = { [MODULE]: { ok: false, reason: "MARKET_DOWN" } };
  const w = noBuyerWorld({ quotes });
  w.repo.rows[`/salesNoBuyer/${CORP}`] = { [MODULE]: { regions: [HQ_REGION], markedAtMs: T0 } };
  await w.pass(); // region B is not among the mark's: quoted, no answer
  assert.deepEqual(w.mark(MODULE), { regions: [HQ_REGION], markedAtMs: T0 }, "no answer says nothing");
  quotes[MODULE] = { ok: false, reason: "HELD", bestNet: 5, holdBelow: 9 };
  await w.pass();
  assert.equal(w.mark(MODULE), undefined, "a bid, even under the stop, is a buyer");
});

test("a market outage, or a corp without a price board, drops nothing from the outbox", async () => {
  const down = { on: true };
  const w = noBuyerWorld({ down, quotes: { [MODULE]: { ok: false, reason: "MARKET_DOWN" } } });
  for (let pass = 0; pass < 4; pass += 1) await w.pass();
  assert.equal(w.mark(MODULE), undefined);
  assert.equal(w.lines().length, 1, "the line waits for the market");
  const blind = noBuyerWorld({ withBoard: false });
  for (let pass = 0; pass < 4; pass += 1) await blind.pass();
  assert.equal(blind.lines().length, 1, "no board: nobody can say it has no buyer anywhere");
  assert.equal(blind.sales.blockedOf(CORP)[0].reason, "NO_BUYER");
});

test("a held sale job's units of a kept type that reached a trade hub get no line; the trade division offers them again after the mark", async () => {
  const HUB = 60003761;
  const w = noBuyerWorld({
    trade: [{ itemID: 501, typeID: MODULE, quantity: 10, stationID: HUB }],
    extra: {
      tradeHubs: () => [{ stationID: HUB, isHQ: false }],
      regionOf: () => HQ_REGION,
      productStacks: (corpID, stationID) => [...w.items.values()].filter((item) => item.stationID === stationID && item.quantity > 0),
      tradeStacks: (corpID, stationID) => [...w.items.values()].filter((item) => item.stationID === stationID && item.quantity > 0),
    },
  });
  for (let pass = 0; pass < 3; pass += 1) await w.pass();
  assert.ok(w.mark(MODULE));
  w.repo.rows[`/saleHeld/${CORP}`] = { entries: { "job:9": { typeID: MODULE, quantity: 10, stationID: HQ, sinceMs: T0 } } };
  await w.pass();
  assert.deepEqual(w.lines(), []);
  assert.equal(w.repo.rows[`/saleHeld/${CORP}`], undefined, "no longer held: the trade division has it");
  assert.equal(w.sales.saleUnits(CORP)[MODULE], 10, "counted once");
  w.clock.t = T0 + 25 * HOUR;
  w.see(HQ_REGION, REGION_B);
  await w.pass();
  assert.deepEqual(w.lines().map((line) => [line.itemID, line.quantity, line.stationID]), [[501, 10, HUB]]);
});

test("LU: with the trade division off, a held product of a kept type that reached a hub still gets a line: it keeps the goods there", async () => {
  const HUB = 60003761;
  let flag = TRADE_FLAG;
  const at = (stationID) => [...w.items.values()].filter((item) => item.stationID === stationID && item.quantity > 0);
  const w = noBuyerWorld({
    trade: [{ itemID: 501, typeID: MODULE, quantity: 10, stationID: HUB }],
    extra: {
      tradeHubs: () => [{ stationID: HUB, isHQ: false }],
      regionOf: () => HQ_REGION,
      tradeFlag: () => flag,
      productStacks: (corpID, stationID) => at(stationID),
      tradeStacks: (corpID, stationID) => (flag ? at(stationID) : []),
    },
  });
  for (let pass = 0; pass < 3; pass += 1) await w.pass();
  assert.ok(w.mark(MODULE));
  assert.deepEqual(w.lines(), []);
  flag = 0;
  w.repo.rows[`/saleHeld/${CORP}`] = { entries: { "job:9": { typeID: MODULE, quantity: 10, stationID: HQ, sinceMs: T0 } } };
  await w.pass();
  assert.deepEqual(w.lines().map((line) => [line.itemID, line.quantity, line.stationID]), [[501, 10, HUB]]);
});

// ---- what one pass sells, however low the stop ----

const COST = (cost) => ({ hold: false, cost, margin: 1 });

test("a good whose unit cost is far under the bid still sells only down to 90% of the anchor a pass, and goes on as the bid recovers", async () => {
  const clock = { t: T0 };
  const book = createPressureBook({ now: () => clock.t });
  const { trader } = traderWorld({ pressure: book, lows: [] });
  const ask = (quantity = 1_000) => trader.quote({ corporationID: CORP, typeID: TYPE, quantity, stop: COST(1e6) });
  // 100M, depth 10 units: 100M, 95.2M, 90.9M; the 4th bids 87M.
  const first = await ask();
  assert.deepEqual([first.ok, first.quantity, first.capUnits], [true, 3, 3]);
  book.record({ typeID: TYPE, stationID: HQ, regionID: HQ_REGION, quantity: 3, anchor: 1e8 });
  const resting = await ask();
  assert.equal(resting.resting, true, "over its stop: it rests");
  assert.equal(resting.pressed, undefined);
  close(resting.restNet, Math.round(1e8 * model.impact(0.3) * 0.92 * 100) / 100, 2);
  // It recovers by itself, and everything sells in time.
  let sold = 3;
  let passes = 0;
  while (sold < 30 && passes < 500) {
    passes += 1;
    clock.t += HOUR;
    const quoted = await ask(30 - sold);
    if (!quoted.ok) continue;
    sold += quoted.quantity;
    book.record({ typeID: TYPE, stationID: HQ, regionID: HQ_REGION, quantity: quoted.quantity, anchor: quoted.anchor });
  }
  assert.equal(sold, 30, `${sold} sold in ${passes} hourly passes`);
});

test("a bid pressed down to the stop is pressed out, one only under the pass's share rests; a bid refused for its minimum volume is neither", async () => {
  const at = async (pressureUnits, stop, options = {}) => {
    const book = createPressureBook({ now: () => T0 });
    const world = traderWorld({ pressure: book, lows: [], ...options });
    await world.trader.quote({ corporationID: CORP, typeID: TYPE, quantity: 1, stop }); // the anchor as first seen
    if (pressureUnits) book.record({ typeID: TYPE, stationID: HQ, regionID: HQ_REGION, quantity: pressureUnits, anchor: 1e8 });
    return world.trader.quote({ corporationID: CORP, typeID: TYPE, quantity: 5, stop });
  };
  const words = ({ pressed, resting, atCost, minVolume }) => ({ pressed, resting, atCost, minVolume });
  const none = { pressed: undefined, resting: undefined, atCost: undefined, minVolume: undefined };
  assert.deepEqual(words(await at(5, COST(60e6))), { ...none, resting: true }, "80M modelled, the stop 65M");
  assert.deepEqual(words(await at(5, COST(80e6))), { ...none, pressed: true }, "the stop 87M");
  assert.deepEqual(words(await at(0, COST(95e6))), { ...none, atCost: true });
  const few = createRealMarket({
    marketDaemon: { call: async (method) => (method === "GetOrders" ? { buys: [{ order_id: "1", price: 1e8, vol_remaining: 100, min_volume: 50, range_value: 32767, station_id: HQ }], sells: [] } : { rows: [] }) },
    topology: { isBidOrderInRange: () => true }, getStationByID: () => ({ stationID: HQ, solarSystemID: 30000142, regionID: HQ_REGION }), now: () => T0,
  });
  const book = createPressureBook({ now: () => T0 });
  const trader = createTrader({
    realMarket: few, standIn: { rolesFor: () => 0n, sessionFor: () => null }, marketProxy: {}, taxRateFor: () => 0.08, pickTrader: () => ({ memberID: TRADER }),
    getCorporationRecord: () => ({ stationID: HQ }), traderRole: 1n, pressure: book, regionOf: () => HQ_REGION,
  });
  const ask = (quantity, cost) => trader.quote({ corporationID: CORP, typeID: TYPE, quantity, stop: COST(cost) });
  assert.deepEqual(words(await ask(5, 1e6)), { ...none, minVolume: 50 });
  // 60 units, a stop that 50 units clear: the pass's share (3 units) would never reach the minimum.
  const least = await ask(60, 1e6);
  assert.deepEqual([least.ok, least.quantity, least.capUnits], [true, 50, 50]);
  assert.deepEqual(words(await ask(60, 80e6)), { ...none, minVolume: 50 }, "the stop itself lets two go: not the minimum");
});

test("the words for a resting or minimum-volume line name neither a stop nor a cost, and neither is unsold stock for the scouts", async () => {
  const quotes = {};
  const w = noBuyerWorld({ quotes });
  quotes[MODULE] = { ok: false, reason: "HELD", bestNet: 92, holdBelow: 50, resting: true, restNet: 80 };
  await w.pass();
  let [listed] = w.sales.blockedOf(CORP);
  assert.match(listed.text, /^Resting type 2048: .* not to its stop; more sells as it recovers$/);
  assert.deepEqual([listed.resting, listed.pressedOut, listed.atCost], [true, undefined, undefined]);
  assert.deepEqual(w.sales.unsoldLines(CORP), []);
  quotes[MODULE] = { ok: false, reason: "HELD", bestNet: 92, holdBelow: 50, minVolume: 50 };
  await w.pass();
  [listed] = w.sales.blockedOf(CORP);
  assert.match(listed.text, /takes no fewer than 50 at once$/);
  assert.deepEqual([listed.minVolume, listed.pressedOut, listed.atCost], [50, undefined, undefined]);
});

test("a type that rests at home is weighed for a run against what it nets there yet, not against nothing", async () => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }], quotes: { [MODULE]: { ok: false, reason: "HELD", bestNet: 92, holdBelow: 50, resting: true, restNet: 80 } } });
  const asked = [];
  w.sales.useQueue({});
  w.sales.useSaleRuns({ minGain: 0, route: { choose: (corpID, request) => { asked.push(request.homeNet); return { home: true }; } } });
  await w.sales.tradeOrders(CORP);
  assert.deepEqual(asked, [80]);
});

test("a region only under the pass's share is no candidate until it recovers; asked whether it would ever carry, it counts", () => {
  const clock = { t: T0 };
  const book = createPressureBook({ now: () => clock.t });
  const route = routeWorld(book);
  const choose = (extra = {}) => route.choose(CORP, { typeID: TYPE, fromStationID: 60000001, homeNet: 0, unitCost: 1e5, ...extra });
  // 1M, depth 1,000 units: 224 of them down to 900k, though the cost is 100k.
  assert.equal(choose().bidQuantity, 224);
  for (const [stationID, regionID] of [[60000002, 10000002], [60000003, 10000003]]) book.record({ typeID: TYPE, stationID, regionID, quantity: 300, anchor: 1e6 });
  assert.equal(choose().home, true, "both rest");
  assert.equal(choose({ resting: true }).home, false);
  clock.t = T0 + 12 * HOUR;
  assert.equal(choose().home, false, "half the pressure is gone");
});

// ---- no-buyer marks and lines, hub by hub ----

test("a type held at one hub and without a buyer at another is not marked: a bid is a buyer", async () => {
  const HUB = 60003761;
  const bidAt = { [HQ]: true };
  const w = noBuyerWorld({
    trade: [{ itemID: 501, typeID: MODULE, quantity: 10, stationID: HQ }, { itemID: 502, typeID: MODULE, quantity: 10, stationID: HUB }],
    quotes: { [MODULE]: (request) => (bidAt[request.stationID] ? { ok: false, reason: "HELD", bestNet: 5, holdBelow: 9 } : { ok: false, reason: "NO_BUYER" }) },
    extra: {
      tradeHubs: () => [{ stationID: HQ, isHQ: true }, { stationID: HUB, isHQ: false }],
      regionOf: () => HQ_REGION,
      tradeStacks: (corpID, stationID) => [...w.items.values()].filter((item) => item.stationID === (stationID || HQ)),
    },
  });
  for (let pass = 0; pass < 4; pass += 1) {
    await w.pass();
    assert.equal(w.mark(MODULE), undefined);
  }
  assert.equal(w.lines().length, 2, "both wait, and are quoted");
  // A visit to the hub that has none sees only its own side: it marks nothing.
  await w.sales.tradeStart(CORP, { orderID: `trade:${HUB}`, payload: { stationID: HUB } }, { memberID: TRADER });
  assert.equal(w.mark(MODULE), undefined);
  bidAt[HQ] = false;
  await w.pass();
  assert.ok(w.mark(MODULE), "no bid anywhere any more");
});

test("a kept type's line at a station goods are no longer sold from stays: nothing would offer it again", async () => {
  const OLD_HUB = 60003762;
  const w = noBuyerWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 10 }, { itemID: 502, typeID: MODULE, quantity: 5, stationID: OLD_HUB }], extra: {
    regionOf: () => HQ_REGION,
    tradeStacks: (corpID, stationID) => [...w.items.values()].filter((item) => (item.stationID || 0) === stationID),
  } });
  w.repo.rows[`/sales/${CORP}/old`] = { key: "old", why: "trade division", urgent: false, startedAtMs: T0, lines: [{ itemID: 502, typeID: MODULE, quantity: 5, flagID: TRADE_FLAG, stationID: OLD_HUB, stage: "wanted", wantedAtMs: T0 }] };
  for (let pass = 0; pass < 4; pass += 1) await w.pass();
  assert.ok(w.mark(MODULE));
  assert.deepEqual(w.lines().map((line) => line.itemID), [502]);
  assert.deepEqual(w.sales.blockedOf(CORP).map((line) => line.items.map((item) => [item.itemID, item.quantity])), [[[501, 10], [502, 5]]], "listed with the rest");
});

// ---- /saleCost: units that are gone weigh on no new batch ----

const costWorld = (extra = {}) => {
  const w = salesWorld({ trade: [{ itemID: 501, typeID: MODULE, quantity: 1_000 }], quotes: { [MODULE]: ok(150) }, extra });
  w.sales.useQueue({});
  w.deliver = (key, quantity, unitCost, request = {}) => w.sales.sellProducts({ corporationID: CORP, key, typeID: MODULE, quantity, unitCost, stacks: [...w.items.values()], ...request });
  w.row = () => w.repo.rows[`/saleCost/${CORP}`][MODULE];
  return w;
};

test("units that left without being counted off weigh on no new batch: the stop is what the goods on hand cost", async () => {
  const w = costWorld();
  await w.deliver("j1", 1_000, 100);
  // All 1,000 left by hand; 50 new ones at 200 arrive.
  w.items.get(501).quantity = 0;
  w.repo.rows[`/sales/${CORP}`] = undefined;
  for (const key of Object.keys(w.repo.rows)) if (key.startsWith(`/sales/${CORP}/`)) delete w.repo.rows[key];
  w.items.set(502, { itemID: 502, typeID: MODULE, quantity: 50, flagID: TRADE_FLAG, ownerID: CORP });
  await w.deliver("j2", 50, 200);
  assert.deepEqual([w.row().unitCost, w.row().units], [200, 50]);
  assert.equal(w.sales.saleStop(CORP, MODULE).cost, 200);
  assert.equal(w.sales.saleStop(CORP, MODULE, { unitCost: 100, units: 50 }).cost, 150, "what a batch at 100 would average to");
  // Units really there still count.
  w.items.get(502).quantity = 150;
  await w.deliver("j3", 100, 110);
  assert.deepEqual([w.row().unitCost, w.row().units], [140, 150]);
});

test("LU: with the trade division off, a unit cost is averaged as it stands and the stop plans with it", async () => {
  const w = costWorld({ tradeFlag: () => 0, tradeStacks: () => [] });
  await w.deliver("j1", 1_000, 100);
  assert.equal(w.sales.saleStop(CORP, MODULE, { unitCost: 50, units: 1_000 }).cost, 75, "the units in other divisions still weigh");
  await w.deliver("j2", 1_000, 50);
  assert.deepEqual([w.row().unitCost, w.row().units], [75, 2_000]);
});

test("a batch on a run counts as still there", async () => {
  const w = costWorld();
  await w.deliver("j1", 1_000, 100);
  for (const key of Object.keys(w.repo.rows)) if (key.startsWith(`/sales/${CORP}/`)) delete w.repo.rows[key];
  w.items.get(501).quantity = 0;
  w.sales.useSaleRuns({ route: { choose: () => ({ home: true }) }, carriedUnits: (corpID, typeID) => (corpID === CORP && typeID === MODULE ? 1_000 : 0) });
  w.items.set(502, { itemID: 502, typeID: MODULE, quantity: 1_000, flagID: TRADE_FLAG, ownerID: CORP });
  await w.deliver("j2", 1_000, 200);
  assert.deepEqual([w.row().unitCost, w.row().units], [150, 2_000]);
});

test("a count that cannot be read, or does not show the new batch, wipes no real cost", async () => {
  const broken = { on: false };
  const readable = (w) => [...w.items.values()].filter((item) => item.flagID === TRADE_FLAG && item.quantity > 0);
  const w = costWorld({ tradeStacks: () => { if (broken.on) throw new Error("no office"); return readable(w); } });
  await w.deliver("j1", 1_000, 100);
  w.items.get(501).quantity = 2_000;
  broken.on = true;
  await w.deliver("j2", 1_000, 200);
  assert.deepEqual([w.row().unitCost, w.row().units], [150, 2_000], "thrown: as it stands");
  const blind = costWorld({ tradeStacks: () => [] });
  await blind.deliver("j1", 1_000, 100);
  for (const key of Object.keys(blind.repo.rows)) if (key.startsWith(`/sales/${CORP}/`)) delete blind.repo.rows[key];
  await blind.deliver("j2", 1_000, 200, { stacks: [] });
  assert.deepEqual([blind.row().unitCost, blind.row().units], [150, 2_000], "the new units are not in it: not trusted");
  const runs = costWorld();
  await runs.deliver("j1", 1_000, 100);
  runs.items.get(501).quantity = 2_000;
  runs.sales.useSaleRuns({ route: { choose: () => ({ home: true }) }, carriedUnits: () => { throw new Error("store down"); } });
  await runs.deliver("j2", 1_000, 200);
  assert.deepEqual([runs.row().unitCost, runs.row().units], [150, 2_000]);
});

test("takeCost: once per key, refused while the row cannot be read or written, nothing for a type without a cost", async () => {
  const w = costWorld();
  await w.deliver("j1", 1_000, 100);
  assert.equal(w.sales.takeCost(CORP, { key: "r1:0:sold", typeID: MODULE, quantity: 400 }), true);
  assert.equal(w.sales.takeCost(CORP, { key: "r1:0:sold", typeID: MODULE, quantity: 400 }), true);
  assert.equal(w.row().units, 600);
  const { read, write } = w.repo;
  w.repo.read = (table, path) => { if (path === `/saleCost/${CORP}`) throw new Error("store down"); return read(table, path); };
  assert.equal(w.sales.takeCost(CORP, { key: "r1:1:sold", typeID: MODULE, quantity: 100 }), false);
  w.repo.read = read;
  w.repo.write = (table, path, value) => (path === `/saleCost/${CORP}` ? { success: false } : write(table, path, value));
  assert.equal(w.sales.takeCost(CORP, { key: "r1:1:sold", typeID: MODULE, quantity: 100 }), false);
  w.repo.write = write;
  assert.equal(w.row().units, 600);
  assert.equal(w.sales.takeCost(CORP, { key: "r1:1:sold", typeID: MODULE, quantity: 900 }), true);
  assert.deepEqual([w.row().units, w.row().unitCost], [0, 0]);
  await w.deliver("j1", 1_000, 100);
  assert.equal(w.row().units, 0, "its job still counts once");
  w.items.get(501).quantity = 10;
  await w.deliver("j2", 10, 300);
  assert.equal(w.sales.takeCost(CORP, { key: "r1:1:sold", typeID: MODULE, quantity: 900 }), true);
  assert.equal(w.row().units, 10, "a key asked again after a new batch takes nothing of it");
  assert.equal(w.sales.takeCost(CORP, { key: "r2:0:sold", typeID: OTHER, quantity: 5 }), true);
});

test("the pass's share holds only a good of known cost: a floor sale and a good of unknown cost go down to their hold line in one pass, and never rest", async () => {
  const floorSale = stopFor({ floorSale: true });
  const unknownCost = stopFor({});
  // Quantities as without the share, by hold line: 80M, 65M, 40M (under half the anchor: no limit), none known (90% of the anchor).
  for (const [lows, units] of [[[8e7], 6], [[6.5e7], 13], [[4e7], 500], [[], 3]]) {
    for (const stop of [floorSale, unknownCost]) {
      const book = createPressureBook({ now: () => T0 });
      const { trader } = traderWorld({ pressure: book, lows });
      const ask = () => trader.quote({ corporationID: CORP, typeID: TYPE, quantity: 500, stop });
      const quoted = await ask();
      assert.deepEqual([quoted.quantity, quoted.capUnits], [units, units === 500 ? undefined : units], `hold line ${lows[0] || "unknown"}`);
      // Pressed past 90% but over the hold line the rest sells on; at its stop it is pressed out.
      book.record({ typeID: TYPE, stationID: HQ, regionID: HQ_REGION, quantity: 3, anchor: 1e8 });
      const next = await ask();
      assert.deepEqual([next.ok, next.resting, next.restNet], [units !== 3, undefined, undefined]);
      if (units === 3) assert.equal(next.pressed, true);
      else assert.equal(next.quantity, units === 500 ? 500 : units - 3);
    }
  }
  // Aggressive below the floor, cost unknown: no stop, 90% of the anchor.
  const { trader } = traderWorld({ pressure: createPressureBook({ now: () => T0 }) });
  assert.equal((await trader.quote({ corporationID: CORP, typeID: TYPE, quantity: 500, stop: stopFor({ stance: "aggressive", belowFloor: true }) })).quantity, 3);
  // A run's region: 511 of 1,000 units down to an 800k hold line, pressed or not.
  const book = createPressureBook({ now: () => T0 });
  const route = routeWorld(book);
  const choose = (holdBelow) => route.choose(CORP, { typeID: TYPE, fromStationID: 60000001, homeNet: 0, holdBelow });
  assert.equal(choose(8e5).bidQuantity, 511);
  assert.equal(choose(4e5).bidQuantity, 1_000, "the bid's own volume");
  for (const [stationID, regionID] of [[60000002, 10000002], [60000003, 10000003]]) book.record({ typeID: TYPE, stationID, regionID, quantity: 300, anchor: 1e6 });
  assert.equal(choose(8e5).bidQuantity, 211);
});

test("units sold and not taken off the cost yet are there once: a batch added meanwhile does not take them off a second time", async () => {
  const gone = (w) => { for (const key of Object.keys(w.repo.rows)) if (key.startsWith(`/sales/${CORP}/`)) delete w.repo.rows[key]; };
  const soldLine = (extra) => ({ itemID: 501, typeID: MODULE, quantity: 100, wanted: 100, flagID: TRADE_FLAG, before: 200, price: 150, value: 15_000, wantedAtMs: T0, sentAtMs: T0, ...extra });
  const saved = (w, line, sale = {}) => { w.repo.rows[`/sales/${CORP}/s`] = { key: "s", why: "x", urgent: false, startedAtMs: T0, lines: [line], ...sale }; };
  // 200 at 100; the trader's call sold 100 of them and was cut off; 60 at 200 arrive before it is read back.
  for (const line of [soldLine({ stage: "sending" }), soldLine({ stage: "done", sold: 100, soldValue: 15_000 })]) {
    const w = costWorld();
    w.items.get(501).quantity = 200;
    await w.deliver("j1", 200, 100);
    gone(w);
    saved(w, line);
    w.items.get(501).quantity = 100;
    w.items.set(502, { itemID: 502, typeID: MODULE, quantity: 60, flagID: TRADE_FLAG, ownerID: CORP });
    await w.deliver("j2", 60, 200);
    assert.deepEqual([w.row().units, w.row().unitCost], [260, 123.08], line.stage);
    await w.sales.tradeOrders(CORP);
    assert.deepEqual([w.row().units, w.row().unitCost], [160, 123.08], "then off, once");
  }
  // A whole stack gone in the cut-off call counts as its line, once.
  const whole = costWorld();
  whole.items.get(501).quantity = 100;
  await whole.deliver("j1", 100, 100);
  gone(whole);
  saved(whole, soldLine({ stage: "sending", before: 100 }));
  whole.items.get(501).quantity = 0;
  whole.items.set(502, { itemID: 502, typeID: MODULE, quantity: 60, flagID: TRADE_FLAG, ownerID: CORP });
  whole.repo.rows[`/saleCost/${CORP}`][MODULE].units = 900; // 800 of them long gone
  await whole.deliver("j2", 60, 200);
  assert.equal(whole.row().units, 160);
  // A floor sale's line owes nothing.
  const floor = costWorld();
  floor.items.get(501).quantity = 200;
  await floor.deliver("j1", 200, 100);
  gone(floor);
  saved(floor, soldLine({ stage: "done", sold: 100 }), { urgent: true });
  floor.items.get(501).quantity = 100;
  floor.items.set(502, { itemID: 502, typeID: MODULE, quantity: 60, flagID: TRADE_FLAG, ownerID: CORP });
  await floor.deliver("j2", 60, 200);
  assert.equal(floor.row().units, 160);
});
