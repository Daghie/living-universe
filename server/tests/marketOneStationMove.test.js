"use strict";
require("./helpers/testEnv")({ livingEconomy: true });

// One station per solar system, part 2 (owner order 29 Nov 2026, option A): old faction asks at a non-main station are
// cancelled through the exchange, and the returned stock moves to the main station (pool.moveStock, one token).
// Rows A1-A13. Plan: internal-docs/briefs/ANSWER-market-expiry-20261129.md section 2-4.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const src = path.join(__dirname, "../src");
const { createStationExchange } = require(path.join(src, "space/npc/ambientTraffic/livingStationExchange"));
const { createFactionResources } = require(path.join(src, "space/npc/ambientTraffic/livingFactionResources"));
const { EMPLOYERS } = require(path.join(src, "services/corporation/empireEmployers"));
const employers = require(path.join(src, "space/npc/ambientTraffic/factionProductionOwners"));
const owner = EMPLOYERS.find((row) => row.specialty === "industry");
const FROM = 10, MAIN = 20, TYPE = 34;
const NM = path.join(src, "_secondary/factionMarkets/nonMainStockMove");
const mod = () => require(NM);
const { BOOT_DEFER_MS } = require(path.join(src, "_secondary/factionMarkets/bootDefer"));
const copy = (v) => (v == null ? v : structuredClone(v));

// A world with a stock ledger that has a cache (this process) and a disk (what survives a restart), a daemon stand-in
// and the exchange. fail: "write" = the next pool write is refused (rolled back); "after" = the next flush commits then throws.
function world({ authorizeMain = true } = {}) {
  let cache = new Map(), disk = new Map(), fail = "", trades = {}, writes = 0, failAtWrite = 0, clock = 2000;
  const orders = new Map();
  const calls = [];
  const logs = [];
  const ports = {
    read: (id) => copy(cache.get(id)),
    write: (id, v) => { writes++; if (failAtWrite && writes === failAtWrite) { failAtWrite = 0; return false; } cache.set(id, copy(v)); return true; },
    remove: (id) => { cache.delete(id); return true; },
    flush: () => {
      disk = new Map([...cache].map(([id, row]) => [id, copy(row)]));
      if (fail === "after") { fail = ""; throw Error("interrupted-after-commit"); }
    },
    authorize: (employer, station) => (station === MAIN ? authorizeMain : true),
  };
  const w = { state: null, pool: null, exchange: null, funds: { factionID: owner.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 }, calls, logs, orders };
  const diskTrades = {};
  const save = (id) => { diskTrades[id] = copy(w.state.stationTrades[id]); };
  function boot() {
    w.state = { stationTrades: copy(trades) };
    w.pool = createFactionResources(ports);
    w.exchange = createStationExchange({ state: w.state, checkpoint: save, pool: w.pool, accountFor: () => w.funds, canUseStation: () => true,
      isMainStation: (id) => id === MAIN, purchase: async () => ({}), now: () => 1000, log() {},
      market: async (method, request) => {
        calls.push([method, String(request.order_id)]);
        const order = orders.get(String(request.order_id));
        if (method === "CancelOrder") { order.state = "cancelled"; return {}; }
        return { state: order.state, vol_remaining: order.vol_remaining };
      } });
    w.sweep = () => mod().createNonMainStockMove({ state: w.state, exchange: w.exchange, pool: w.pool, employerOf: employers.getEmployer,
      isMainStation: (id) => id === MAIN, mainStationIDOf: () => MAIN, save, log: { info: (line) => logs.push(line) }, now: () => clock });
  }
  const armedStates = new WeakSet();
  boot();
  Object.assign(w, {
    save, boot,
    // F1 (e49f79880): the sweep's first pass only arms the 10-minute boot deferral. A row drives one arming pass,
    // then a clock at boot+10 min, so the work it asserts is the same work it asserted before the defer.
    run: (options = {}) => w.runSweep(w.sweep(), options),
    runSweep: async (sweep, options = {}) => {
      if (!armedStates.has(w.state)) {
        armedStates.add(w.state);
        await sweep.run({});
        clock += BOOT_DEFER_MS;
      }
      return sweep.run(options);
    },
    restart() { cache = new Map([...disk].map(([id, row]) => [id, copy(row)])); trades = copy(diskTrades); boot(); },
    fail: (value) => { fail = value; },
    failWrite: (n) => { writes = 0; failAtWrite = n; },
    stock: (station) => w.pool.available(owner.factionID, TYPE, station),
    // an open faction ask at FROM holding `quantity` reserved units, plus `extra` loose units of stock
    ask(id, orderID, quantity, extra = 0, station = FROM) {
      w.pool.credit({ corporationID: owner.corporationID, stationID: station, token: `open-${id}`, items: [{ typeID: TYPE, quantity: quantity + extra }] });
      w.pool.reserve({ corporationID: owner.corporationID, stationID: station, token: id, items: [{ typeID: TYPE, quantity }] });
      w.state.stationTrades[id] = { tradeID: id, kind: "sell", corporationID: owner.corporationID, stationID: station, typeID: TYPE,
        quantity, remainingQuantity: quantity, price: 5, status: "open", orderID: orderID, expiresAtMs: 9e15, receipts: {} };
      trades[id] = copy(w.state.stationTrades[id]); diskTrades[id] = copy(w.state.stationTrades[id]);
      orders.set(orderID, { state: "open", vol_remaining: quantity });
    },
  });
  return w;
}
const total = (w) => w.stock(FROM) + w.stock(MAIN);

test("A1 cancel + move: a non-main ask is cancelled through the exchange and its stock is credited at the main station", async () => {
  const w = world(); w.ask("t1", "7", 50);
  assert.equal(w.stock(FROM), 0, "reserved units are out of the available balance");
  const result = await w.run({});
  assert.equal(w.state.stationTrades.t1.status, "cancelled");
  assert.equal(w.stock(FROM), 0); assert.equal(w.stock(MAIN), 50);
  assert.deepEqual(w.calls.filter(([m]) => m === "CancelOrder"), [["CancelOrder", "7"]]);
  assert.equal(w.state.stationTrades.t1.oneStation.phase, "moved");
  assert.equal(result.moved, 1); assert.equal(result.quantity, 50);
});

test("A2 conservation: units per faction/type before == after; ISK is unchanged", async () => {
  const w = world(); w.ask("t1", "7", 50, 25); w.ask("t2", "8", 10);
  const before = total(w) + 50 + 10; // available + the two reservations
  const cash = JSON.stringify(w.funds);
  await w.run({});
  assert.equal(total(w), before, "every unit is still somewhere in the faction's custody");
  assert.equal(JSON.stringify(w.funds), cash, "no ISK created or lost");
});

test("A3 only the units the ask returned move; other stock at the non-main station stays", async () => {
  const w = world(); w.ask("t1", "7", 50, 30);
  await w.run({});
  assert.equal(w.stock(FROM), 30); assert.equal(w.stock(MAIN), 50);
});

test("A4 player orders and bids are never touched: only the exchange's own order ids are cancelled", async () => {
  const w = world(); w.ask("t1", "7", 5); w.orders.set("99", { state: "open", vol_remaining: 9 });
  // a faction buy row and a sell row of a corporation that is no faction employer sit at the same non-main station
  w.state.stationTrades.b1 = { tradeID: "b1", kind: "buy", corporationID: owner.corporationID, stationID: FROM, typeID: TYPE, quantity: 4,
    remainingQuantity: 4, price: 5, status: "open", orderID: "97" };
  w.state.stationTrades.x1 = { tradeID: "x1", kind: "sell", corporationID: 999999999, stationID: FROM, typeID: TYPE, quantity: 4,
    remainingQuantity: 4, price: 5, status: "open", orderID: "98", expiresAtMs: 9e15, receipts: {} };
  await w.run({});
  assert.ok(!w.calls.some(([, id]) => ["99", "97", "98"].includes(id)));
  assert.equal(w.orders.get("99").state, "open");
  assert.equal(w.state.stationTrades.b1.oneStation, undefined); assert.equal(w.state.stationTrades.x1.oneStation, undefined);
  assert.equal(w.state.stationTrades.x1.status, "open");
});

test("A5 restart mid-move (the debit write refused, rolled back): after the restart exactly one credit", async () => {
  const w = world(); w.ask("t1", "7", 50);
  const errors = [];
  const sweep = w.sweep();
  await w.runSweep(sweep, { limit: 1 });  // marks + cancels + saves the 'moving' marker, move is over the bound
  assert.equal(w.state.stationTrades.t1.oneStation.phase, "moving");
  assert.equal(w.stock(FROM), 50, "returned to custody at the non-main station");
  w.failWrite(2);
  await w.run({ onError: (row, error) => errors.push(error.message) });
  assert.deepEqual(errors, ["FACTION_RESOURCE_WRITE_FAILED"]);
  assert.equal(w.stock(FROM), 50, "rolled back: no half move");
  assert.equal(w.stock(MAIN), 0);
  w.restart();
  assert.equal(w.state.stationTrades.t1.oneStation.phase, "moving", "the marker survived the restart");
  await w.run({});
  assert.equal(w.stock(FROM), 0); assert.equal(w.stock(MAIN), 50, "exactly one credit");
});

test("A6 restart after the pool committed but before the marker said moved: the replay changes nothing", async () => {
  const w = world(); w.ask("t1", "7", 50);
  await w.runSweep(w.sweep(), { limit: 1 });
  w.fail("after");
  const errors = [];
  await w.run({ onError: (row, error) => errors.push(error.message) });
  assert.deepEqual(errors, ["interrupted-after-commit"]);
  w.restart();
  assert.equal(w.state.stationTrades.t1.oneStation.phase, "moving");
  await w.run({});
  assert.equal(w.stock(FROM), 0); assert.equal(w.stock(MAIN), 50, "still one credit, not two");
  await w.run({});
  assert.equal(w.stock(MAIN), 50);
});

test("A7 a debit left without its credit is finished by the same token (recover)", async () => {
  const w = world(); w.ask("t1", "7", 50);
  await w.runSweep(w.sweep(), { limit: 1 });
  const token = w.state.stationTrades.t1.oneStation.token;
  const half = { corporationID: owner.corporationID, stationID: FROM, destinationStationID: MAIN, token, items: [{ typeID: TYPE, quantity: 50 }] };
  assert.equal(w.pool.transfer(half).status, "in-transit");   // only the debit
  assert.equal(w.stock(FROM), 0); assert.equal(w.stock(MAIN), 0);
  await w.run({});
  assert.equal(w.stock(MAIN), 50); assert.equal(w.stock(FROM), 0);
  assert.equal(w.pool.moveStock(half).replayed, true, "double-run of the same token is a replay");
  assert.equal(w.stock(MAIN), 50);
});

test("A8 second boot moves 0: nothing is sent to the ledger and no log line is written", async () => {
  const w = world(); w.ask("t1", "7", 50);
  await w.run({});
  assert.equal(w.logs.length, 1);
  w.restart(); w.logs.length = 0;
  let moveCalls = 0; const real = w.pool.moveStock; w.pool.moveStock = (d) => { moveCalls++; return real(d); };
  const second = await w.run({});
  assert.equal(moveCalls, 0); assert.equal(second.moved, 0); assert.deepEqual(w.logs, []);
  assert.equal(w.stock(MAIN), 50);
});

test("A9 a closed ask the normal review already closed (no marker) is not ours: its units stay", async () => {
  const w = world(); w.ask("t1", "7", 10);
  w.state.stationTrades.t1.status = "cancelled";   // closed by the review before the sweep
  w.pool.cancel({ corporationID: owner.corporationID, stationID: FROM, token: "t1", items: [{ typeID: TYPE, quantity: 10 }], authority: "station-trading" });
  await w.run({});
  assert.equal(w.stock(FROM), 10); assert.equal(w.stock(MAIN), 0);
});

test("A10 bounded per pass, one summary line at the end, a station the faction cannot use at main is left alone", async () => {
  const w = world();
  for (let i = 0; i < 20; i++) w.ask(`t${i}`, String(100 + i), 3);
  const sweep = w.sweep();
  const first = await w.runSweep(sweep, { limit: 8 });
  assert.equal(first.clean, false); assert.ok(first.attempted <= 8);
  assert.deepEqual(w.logs, [], "no line before the sweep is done");
  for (let pass = 0; pass < 20 && !(await sweep.run({ limit: 8 })).clean; pass++);
  assert.equal(w.stock(MAIN), 60); assert.equal(w.stock(FROM), 0);
  assert.equal(w.logs.length, 1);
  assert.match(w.logs[0], /^\[MarketOneStation\] moved=20 orders_cancelled=20 quantity=60 blocked=0/);
  const b = world({ authorizeMain: false }); b.ask("t1", "7", 5);
  const kept = await b.run({});
  assert.equal(kept.clean, true, "a kept ask does not hold the sweep open"); assert.equal(kept.blocked, 1);
  assert.equal(b.state.stationTrades.t1.status, "open", "the ask stays listed (option B behaviour), not cancelled and stranded");
  assert.equal(b.state.stationTrades.t1.oneStation, undefined);
  assert.deepEqual(b.calls.filter(([m]) => m === "CancelOrder"), []);
  assert.equal(b.stock(MAIN), 0);
});

test("A11 F2: stock used between the deferred step and the move: the quantity is re-clamped, the row finishes, no error, sweep ends", async () => {
  const w = world(); w.ask("t1", "7", 50);
  await w.runSweep(w.sweep(), { limit: 1 });            // cancel done, move deferred over the bound: marker 'moving' quantity 50
  assert.equal(w.state.stationTrades.t1.oneStation.phase, "moving");
  w.pool.reserve({ corporationID: owner.corporationID, stationID: FROM, token: "used", items: [{ typeID: TYPE, quantity: 20 }] }); // a factory takes 20
  const errors = [];
  const result = await w.run({ onError: (row, error) => errors.push(error.message) });
  assert.deepEqual(errors, []);
  assert.equal(w.state.stationTrades.t1.oneStation.phase, "moved");
  assert.equal(w.state.stationTrades.t1.oneStation.quantity, 30);
  assert.equal(w.stock(MAIN), 30); assert.equal(result.clean, true);
  assert.equal(w.logs.length, 1);
});

test("A12 F2: all of the deferred stock used meanwhile: the row ends as 'nothing' (no stuck moving row)", async () => {
  const w = world(); w.ask("t1", "7", 10);
  await w.runSweep(w.sweep(), { limit: 1 });
  w.pool.reserve({ corporationID: owner.corporationID, stationID: FROM, token: "used", items: [{ typeID: TYPE, quantity: 10 }] });
  const errors = [];
  const result = await w.run({ onError: (row, error) => errors.push(error.message) });
  assert.deepEqual(errors, []); assert.equal(w.state.stationTrades.t1.oneStation.phase, "nothing"); assert.equal(result.clean, true);
});

test("A13 F2: re-clamp, then a crash after the pool committed but before 'moved' was saved: restart replays, no collision, one credit", async () => {
  const w = world(); w.ask("t1", "7", 50);
  await w.runSweep(w.sweep(), { limit: 1 });
  w.pool.reserve({ corporationID: owner.corporationID, stationID: FROM, token: "factory-use", items: [{ typeID: TYPE, quantity: 20 }] });
  w.fail("after");
  const errors = [];
  await w.run({ onError: (row, error) => errors.push(error.message) });
  assert.deepEqual(errors, ["interrupted-after-commit"]);
  w.restart();
  const errors2 = [];
  await w.run({ onError: (row, error) => errors2.push(error.message) });
  assert.deepEqual(errors2, []);
  assert.equal(w.state.stationTrades.t1.oneStation.phase, "moved");
  assert.equal(w.stock(MAIN), 30); assert.equal(w.stock(FROM), 0);
});
