"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const owner = EMPLOYERS.find(row => row.specialty === "industry");

function fixture() {
  let state = { stationTrades: {}, funds: { factionID: owner.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  let disk = structuredClone(state), stockDisk = new Map(), stock = new Map();
  let fail = "", allowed = true, fills = 0, placements = 0, limit = Infinity, clock = 123;
  const logs = [];
  const remote = new Map(), placementIDs = new Map(), purchases = new Set();
  const poolOptions = { read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => allowed,
    flush: () => { stockDisk = structuredClone(stock); } };
  let pool = createFactionResources(poolOptions);
  pool.credit({ corporationID: owner.corporationID, stationID: 10, token: "opening",
    items: [{ typeID: 34, quantity: 100 }] });
  const checkpoint = () => {
    if (fail === "checkpoint") throw Error("disk failed");
    if (fail === "placing-checkpoint" && Object.values(state.stationTrades).some(row => row.status === "placing")) {
      fail = ""; throw Error("placing checkpoint failed");
    }
    disk = structuredClone(state);
    if (fail === "after-checkpoint") { fail = ""; throw Error("checkpoint reply lost"); }
  };
  const market = async (method, request) => {
    if (fail === "offline") throw Error("offline");
    if (method === "PlaceOrder") {
      if (!placementIDs.has(request.idempotency_key)) {
        const id = String(++placements); placementIDs.set(request.idempotency_key, id);
        remote.set(id, { state: "open", vol_remaining: request.quantity });
      }
      if (fail === "placement") { fail = ""; throw Error("placement reply lost"); }
      return { order_id: placementIDs.get(request.idempotency_key) };
    }
    const row = remote.get(request.order_id);
    if (method === "CancelOrder") row.state = "cancelled";
    return structuredClone(row);
  };
  const purchase = async row => {
    if (fail === "refuse") throw Error("TRADING_PURCHASE_REJECTED");    // the seller refuses (stays on)
    if (!purchases.has(row.tradeID)) { purchases.add(row.tradeID); fills++; }
    if (fail === "purchase") { fail = ""; throw Error("purchase reply lost"); }
    return { quantity: row.quantity, price: row.price };
  };
  const make = () => createStationExchange({ state, checkpoint, pool, market, purchase,
    accountFor: () => state.funds, canUseStation: () => allowed, saleLimit: () => limit, now: () => clock,
    log: line => logs.push(line) });
  return { get state() { return state; }, get pool() { return pool; }, get exchange() { return make(); }, remote, logs,
    setClock: value => { clock = value; },
    get fills() { return fills; }, get placements() { return placements; }, fail: value => { fail = value; },
    forbid: () => { allowed = false; },
    saleLimit: value => { limit = value; },
    restart() { state = structuredClone(disk); stock = structuredClone(stockDisk); pool = createFactionResources(poolOptions); },
  };
}
const sale = { corporationID: owner.corporationID, stationID: 10, typeID: 34,
  quantity: 30, protectedQuantity: 70, price: 2 };

test("faction mineral floors guard real market placement and cancel unsold offers after factory use", async () => {
  const f = fixture(); f.saleLimit(29);
  await assert.rejects(f.exchange.sell(sale), /MINERAL_RESERVE_PROTECTED/);
  assert.equal(f.placements, 0);
  assert.equal(f.state.funds.cashISK, 1000);
  f.saleLimit(30);
  const row = await f.exchange.sell(sale);
  assert.equal(row.status, "open"); assert.equal(f.placements, 1);
  f.saleLimit(-1); // A factory spent protected ready stock, or raw ore is forbidden.
  f.restart(); await f.exchange.recover();
  assert.equal(f.exchange.list()[0].status, "cancelled");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100);
  assert.equal(f.state.funds.cashISK, 1000, "listing and cancellation invent no buyer income");
});

test("lost sell placement keeps exclusive custody across restart", async () => {
  const f = fixture(); f.fail("placement");
  await assert.rejects(f.exchange.sell(sale), /reply lost/);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 70);
  f.restart(); await f.exchange.recover();
  assert.equal(f.placements, 1);
  assert.equal(f.exchange.list()[0].status, "open");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 70);
});

test("a committed sell reservation survives a lost placing checkpoint at the mineral floor", async () => {
  const f = fixture(); f.saleLimit(30); f.fail("placing-checkpoint");
  await assert.rejects(f.exchange.sell(sale), /placing checkpoint failed/);
  assert.equal(f.placements, 0);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 70);
  f.restart(); f.saleLimit(0); await f.exchange.recover();
  assert.equal(f.exchange.list()[0].status, "open");
  assert.equal(f.placements, 1);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 70);
});

test("an ambiguous placing intent cancels immediately when its mineral floor changes", async () => {
  const f = fixture(); f.saleLimit(30); f.fail("placement");
  await assert.rejects(f.exchange.sell(sale), /reply lost/);
  f.restart(); f.saleLimit(-1); await f.exchange.recover();
  assert.equal(f.placements, 1, "replay reconciles the original order rather than duplicating it");
  assert.equal(f.exchange.list()[0].status, "cancelled");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100);
  assert.equal(f.state.funds.cashISK, 1000);
  f.restart(); await f.exchange.recover();
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100);
});

test("reserve protection and failed durability send no sell order", async () => {
  const f = fixture();
  await assert.rejects(f.exchange.sell({ ...sale, quantity: 31 }), /RESERVE_PROTECTED/);
  f.fail("checkpoint"); await assert.rejects(f.exchange.sell(sale), /disk failed/);
  assert.equal(f.placements, 0);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100);
});

test("partial sale receipt credits once and cancellation returns only unsold goods", async () => {
  const f = fixture(), row = await f.exchange.sell(sale);
  f.remote.get(row.orderID).vol_remaining -= 7;
  const fill = { orderID: row.orderID, quantity: 7, price: 2, buyerID: 99, idempotencyKey: "fill" };
  await Promise.all([f.exchange.settleSale(fill), f.exchange.settleSale(fill)]);
  await assert.rejects(f.exchange.settleSale({ ...fill, quantity: 6 }), /COLLISION/);
  assert.equal(f.state.funds.cashISK, 1014);
  await f.exchange.cancel(row.orderID);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 93);
  f.restart(); await f.exchange.recover();
  assert.equal(f.pool.available(owner.factionID, 34, 10), 93);
  assert.equal(f.state.funds.cashISK, 1014);
});

test("unsettled fills and an unavailable daemon cannot release stock", async () => {
  const f = fixture(), row = await f.exchange.sell(sale);
  f.remote.get(row.orderID).vol_remaining = 20;
  assert.equal(await f.exchange.cancel(row.orderID), false);
  assert.equal(row.holdReason, "unsettled-fill");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 70);
  // Independent recovery failures remain visible and pending (documented in
  // docs/LIVING-ECONOMY-PERSISTENCE.md).
  f.fail("offline"); await f.exchange.recover();
  assert.equal(f.state.stageFailures.stationTrading.lastFailure.error, "offline");
  assert.equal(row.status, "cancelling");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 70);
});

test("station loss records unsold cargo loss rather than crediting another station", async () => {
  const f = fixture(), row = await f.exchange.sell(sale);
  f.forbid(); // Losing permission cancels an otherwise open public order.
  await f.exchange.recover();
  assert.equal(row.lostQuantity, 30);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 70);
});

test("paid purchase reserves cash and restarts without paying or crediting twice", async () => {
  const f = fixture(); f.fail("purchase");
  await assert.rejects(f.exchange.buy({ ...sale, orderID: "seed" }), /reply lost/);
  assert.equal(f.state.funds.cashISK, 940); assert.equal(f.state.funds.escrowISK, 60);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100);
  f.restart(); await f.exchange.recover(); f.restart(); await f.exchange.recover();
  assert.equal(f.fills, 1); assert.equal(f.state.funds.spentISK, 60);
  assert.equal(f.state.funds.escrowISK, 0);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 130);
});

test("two buyers cannot spend the same faction cash", async () => {
  const f = fixture();
  const results = await Promise.allSettled([
    f.exchange.buy({ ...sale, orderID: "seed", quantity: 400 }),
    f.exchange.buy({ ...sale, orderID: "seed", quantity: 400 }),
  ]);
  assert.equal(results.filter(row => row.status === "fulfilled").length, 1);
  assert.equal(f.state.funds.cashISK, 200); assert.equal(f.fills, 1);
});


test("a corrupt recovering trade cannot block a healthy purchase or spend its cash twice", async () => {
  const f = fixture();
  f.state.stationTrades.bad = { tradeID: 'bad', kind: 'sell', corporationID: owner.corporationID,
    stationID: 10, typeID: 34, quantity: 0, price: 2, status: 'reserving' };
  f.fail('purchase'); await assert.rejects(f.exchange.buy({ ...sale, orderID: 'seed' }), /reply lost/);
  await f.exchange.recover();
  assert.equal(f.state.stageFailures.stationTrading.lastFailure.itemID, 'bad');
  assert.equal(f.state.stationTrades.bad.status, 'reserving');
  assert.equal(f.state.funds.cashISK, 940); assert.equal(f.state.funds.escrowISK, 0);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 130);
  f.restart(); await f.exchange.recover();
  assert.equal(f.fills, 1); assert.equal(f.state.funds.spentISK, 60);
  assert.equal(f.pool.available(owner.factionID, 34, 10), 130);
});

// #255 Phase 0: faction asks expire on schedule like player orders, through the
// daemon sweep or, with an older daemon, a fallback cancel. Goods return once.
function expiryFixture({ sweepExpires = true, expiry = true } = {}) {
  const state = { stationTrades: {}, funds: { factionID: owner.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  const stock = new Map(), remote = new Map(), requests = [];
  let clock = 0, sweeps = 0;
  const pool = createFactionResources({ read: id => structuredClone(stock.get(id)),
    write: (id, value) => { stock.set(id, structuredClone(value)); return true; },
    remove: id => stock.delete(id), authorize: () => true, flush: () => {} });
  pool.credit({ corporationID: owner.corporationID, stationID: 10, token: "opening", items: [{ typeID: 34, quantity: 100 }] });
  const market = async (method, request) => {
    requests.push({ method, ...request });
    if (method === "PlaceOrder") {
      const id = String(remote.size + 1);
      remote.set(id, { state: "open", vol_remaining: request.quantity, durationDays: request.duration_days });
      return { order_id: id };
    }
    if (method === "SweepExpiredOrders") {
      sweeps += 1;
      if (sweepExpires) for (const row of remote.values()) if (row.state === "open" && row.due) row.state = "expired";
      return { expired_count: 0 };
    }
    const row = remote.get(request.order_id);
    if (method === "CancelOrder") row.state = "cancelled";
    return structuredClone(row);
  };
  const exchange = createStationExchange({ state, checkpoint: () => {}, pool, market, purchase: async () => null,
    accountFor: () => state.funds, canUseStation: () => true, now: () => clock, orderExpiry: () => expiry });
  return { state, pool, remote, requests, exchange, get sweeps() { return sweeps; }, at(value) { clock = value; } };
}
const DAY = 86_400_000;

test("a faction ask expires on schedule through the daemon sweep and returns unsold goods once", async () => {
  const f = expiryFixture();
  const row = await f.exchange.sell(sale);
  assert.equal(f.requests[0].duration_days, 30);
  assert.equal(row.expiresAtMs, 30 * DAY);
  f.at(30 * DAY - 1); await f.exchange.recover();
  assert.equal(f.sweeps, 0); assert.equal(row.status, "open");
  f.remote.get("1").due = true;
  f.at(30 * DAY); await f.exchange.recover();
  assert.equal(f.sweeps, 1);
  assert.equal(row.status, "expired");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100);
  await f.exchange.recover();
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100, "an expired ask returns its goods once");
});

test("a fill racing an ask's expiry holds, then reconciles and returns only proven unsold goods", async () => {
  const f = expiryFixture();
  const row = await f.exchange.sell(sale);
  // A buyer's fill of 10 committed in the daemon just before the sweep.
  Object.assign(f.remote.get("1"), { due: true, vol_remaining: 20 });
  f.at(30 * DAY + 7 * 3_600_000); await f.exchange.recover();
  assert.equal(row.status, "open");
  assert.equal(row.holdReason, "unsettled-fill");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 70);
  assert.equal(f.requests.filter(request => request.method === "CancelOrder").length, 0, "a held ask is not fallback-cancelled");
  await f.exchange.settleSale({ orderID: "1", quantity: 10, price: 2, buyerID: 9, idempotencyKey: "racing-fill" });
  await f.exchange.recover();
  assert.equal(row.status, "expired");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 90);
});

test("an older daemon that never sweeps faction asks gets a fallback cancel after the grace", async () => {
  const f = expiryFixture({ sweepExpires: false });
  const row = await f.exchange.sell(sale);
  f.at(30 * DAY + 3_600_000); await f.exchange.recover();
  assert.equal(row.status, "open");
  f.at(30 * DAY + 7 * 3_600_000); await f.exchange.recover();
  assert.equal(row.status, "cancelled");
  assert.equal(row.closeReason, "expiry-fallback");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100);
});

test("ask expiry waits for its flag, and unsold relists may use 90-day orders", async () => {
  const f = expiryFixture({ expiry: false });
  const row = await f.exchange.sell({ ...sale, durationDays: 90 });
  assert.equal(f.requests[0].duration_days, 90);
  assert.equal(row.expiresAtMs, 90 * DAY);
  f.at(200 * DAY); await f.exchange.recover();
  assert.equal(f.sweeps, 0); assert.equal(row.status, "open");
  await assert.rejects(f.exchange.sell({ ...sale, quantity: 1, durationDays: 7 }), /TRADING_DURATION_INVALID/);
});

test("finding a sale's order does not walk terminal trade history", async () => {
  const f = expiryFixture();
  let reads = 0;
  for (let index = 0; index < 5000; index++) {
    const row = { tradeID: `old:${index}`, orderID: String(10_000 + index), status: "expired", price: 2 };
    Object.defineProperty(row, "kind", { enumerable: true, get() { reads++; return "sell"; } });
    f.state.stationTrades[row.tradeID] = row;
  }
  await f.exchange.sell(sale);
  assert.ok(f.exchange.findOrder("10007"), "the index covers rows that existed before it");
  const built = reads;
  for (let lookup = 0; lookup < 100; lookup++) {
    assert.equal(f.exchange.findOrder("1").tradeID.startsWith("station-sale:"), true);
  }
  assert.equal(reads, built, "lookups after the first build touch no history rows");
  const { forgetStationOrder } = require("../src/space/npc/ambientTraffic/livingStationExchange");
  assert.equal(forgetStationOrder(f.state, f.state.stationTrades["old:7"]), true, "retention drops its derived ID too");
  assert.equal(forgetStationOrder(f.state, f.state.stationTrades["old:7"]), false, "no stale entry remains");
  delete f.state.stationTrades["old:7"];
  assert.equal(f.exchange.findOrder("10007"), undefined, "a pruned row is never returned");
});

// b30: every station-exchange refusal names itself in the log (the reason was only on the trade row), capped per minute.
const rejectedLines = f => f.logs.filter(line => line.startsWith("[StationExchange] rejected "));
test("b30: a purchase refused at the seller and a refused bid sale each write one rejected line with the reason", async () => {
  const f = fixture(); f.fail("refuse");
  await assert.rejects(f.exchange.buy({ ...sale, orderID: "seed" }), /TRADING_PURCHASE_REJECTED/);
  const bought = f.exchange.list().find(row => row.kind === "buy");
  assert.equal(bought.status, "rejected");
  assert.equal(f.state.funds.cashISK, 1000, "the refusal still refunds (behaviour unchanged)");
  const bid = await f.exchange.sellToBid({ ...sale, orderID: "bid" });   // the default bid adapter refuses
  assert.equal(bid.status, "rejected");
  assert.equal(f.pool.available(owner.factionID, 34, 10), 100, "the bid's goods came back (behaviour unchanged)");
  const lines = rejectedLines(f);
  assert.equal(lines.length, 2);
  assert.equal(lines[0], `[StationExchange] rejected trade=${bought.tradeID} kind=buy faction=${owner.factionID} ` +
    "station=10 type=34 quantity=30 reason=TRADING_PURCHASE_REJECTED");
  assert.equal(lines[1], `[StationExchange] rejected trade=${bid.tradeID} kind=bidfill faction=${owner.factionID} ` +
    "station=10 type=34 quantity=30 reason=TRADING_SOURCE_UNSUPPORTED");
});

test("b30: a refusal storm writes at most 20 rejected lines a minute, then names how many it dropped", async () => {
  const f = fixture(); f.fail("refuse");
  for (let i = 0; i < 25; i++) await assert.rejects(f.exchange.buy({ ...sale, orderID: "seed" }), /TRADING_PURCHASE_REJECTED/);
  assert.equal(f.exchange.list().filter(row => row.status === "rejected").length, 25, "every refusal still settles");
  assert.equal(f.state.funds.cashISK, 1000);
  assert.equal(rejectedLines(f).length, 20);
  assert.equal(f.logs.length, 20, "no summary inside the minute");
  f.setClock(123 + 60_000);
  await assert.rejects(f.exchange.buy({ ...sale, orderID: "seed" }), /TRADING_PURCHASE_REJECTED/);
  assert.deepEqual(f.logs.slice(20, 21), ["[StationExchange] rejected-suppressed count=5 window_s=60"]);
  assert.equal(rejectedLines(f).length, 21, "the next minute logs again");
  assert.equal(f.logs.length, 22);
});
