"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createProcurementJournal } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingProcurementJournal"));

// The shape marketDaemonClient gives a request the daemon answered with an error.
function daemonRejection(message) {
  return Object.assign(new Error(message), { code: "MARKET_DAEMON_RPC_REJECTED" });
}

function fixture() {
  let state = { procurement: { corporations: { 1: { cashISK: 1000, escrowISK: 0 } }, orders: {} },
    metrics: { procurementOrdersPlaced: 0 } };
  let disk = structuredClone(state), failCheckpoint = false, loseReply = false, offline = false;
  const remote = new Map(), keys = new Map();
  let nextID = 1;
  const call = async (method, args) => {
    if (offline) throw new Error("offline");
    if (method === "PlaceOrder") {
      let id = keys.get(args.idempotency_key);
      if (!id) {
        id = String(nextID++); keys.set(args.idempotency_key, id);
        remote.set(id, { state: "open", row: { vol_remaining: args.quantity, price: args.price } });
      }
      if (loseReply) { loseReply = false; throw new Error("reply lost"); }
      return { order_id: id };
    }
    if (!remote.has(args.order_id)) throw daemonRejection(`order ${args.order_id} not found`);
    if (method === "CancelOrder") remote.get(args.order_id).state = "cancelled";
    return structuredClone(remote.get(args.order_id));
  };
  const build = () => createProcurementJournal({ state, call,
    accountFor: (p, id) => p.corporations[id],
    checkpoint: () => { if (failCheckpoint) throw new Error("disk failed"); disk = structuredClone(state); },
  });
  return { get state() { return state; }, remote, keys, build, call,
    restart() { state = structuredClone(disk); return build(); },
    failCheckpoint(value) { failCheckpoint = value; },
    loseReply() { loseReply = true; }, offline(value) { offline = value; },
    request: { owner_id: 1, station_id: 10, type_id: 34, bid: true, price: 10, quantity: 20 },
    order: { corporationID: 1, stationID: 10, typeID: 34, price: 10, remainingQuantity: 20, escrowISK: 200 },
  };
}

test("lost placement reply retains escrow and replays the same order after restart", async () => {
  const f = fixture(); f.loseReply();
  await assert.rejects(f.build().place(f.request, f.order), /reply lost/);
  assert.equal(f.state.procurement.corporations[1].cashISK, 800);
  assert.equal(f.remote.size, 1);
  await f.restart().recover(10);
  assert.equal(f.remote.size, 1);
  assert.equal(f.keys.size, 1);
  assert.equal(f.state.procurement.orders[1].remainingQuantity, 20);
  assert.equal(f.state.procurement.corporations[1].escrowISK, 200);
  assert.equal(f.state.metrics.procurementOrdersPlaced, 1);
  await f.restart().recover(11);
  assert.equal(f.state.metrics.procurementOrdersPlaced, 1);
});

test("a failed durability fence sends no market request", async () => {
  const f = fixture(); f.failCheckpoint(true);
  await assert.rejects(f.build().place(f.request, f.order), /disk failed/);
  assert.equal(f.remote.size, 0);
  f.failCheckpoint(false);
  await f.restart().recover(10);
  assert.equal(f.state.procurement.corporations[1].cashISK, 1000);
  assert.equal(f.remote.size, 0);
});

// C1c regression (#394 closed as not-a-bug, LU Market 08 Nov): the production checkpoint THROWS when the
// durable write fails (livingFactionCheckpoint), so place() aborts before PlaceOrder and recover() later
// places the journaled intent exactly once under the same idempotency key.
test("failed checkpoint: no PlaceOrder; the next recover places exactly once and the ledger balances", async () => {
  const f = fixture(); f.failCheckpoint(true);
  await assert.rejects(f.build().place(f.request, f.order), /disk failed/);
  assert.equal(f.remote.size, 0);
  assert.equal(f.keys.size, 0, "no PlaceOrder request was sent");
  f.failCheckpoint(false);
  const journal = f.build();
  await journal.recover(10);
  await journal.recover(11);
  assert.equal(f.remote.size, 1, "exactly one order");
  assert.equal(f.keys.size, 1, "one idempotency key");
  const corp = f.state.procurement.corporations[1];
  assert.equal(corp.cashISK + corp.escrowISK, 1000, "cash + escrow balanced");
  assert.equal(corp.escrowISK, 200);
});

// Hardening (A3: persistState answers false during shutdown): a checkpoint that REPORTS false is a failed fence too.
test("a checkpoint that reports false (fails closed) sends no PlaceOrder", async () => {
  const f = fixture();
  let placeCalls = 0;
  const journal = require("../src/space/npc/ambientTraffic/livingProcurementJournal").createProcurementJournal({
    state: f.state, checkpoint: () => false,
    call: async (method) => { if (method === "PlaceOrder") placeCalls++; throw new Error("no market call expected"); },
    accountFor: (p, id) => p.corporations[id] });
  await assert.rejects(journal.place(f.request, f.order), /PROCUREMENT_CHECKPOINT_FAILED/);
  assert.equal(placeCalls, 0);
});

// finishPlacement (also the resume path): a pending intent whose checkpoint fails (throws OR reports false)
// sends no PlaceOrder; the next good checkpoint places it once, same key, escrow neither lost nor doubled.
for (const mode of ["throws", "reports false"]) {
  test(`resume with a checkpoint that ${mode}: no PlaceOrder; the next good resume places once`, async () => {
    const f = fixture();
    let bad = false, placedWhileBad = 0;
    const journal = require("../src/space/npc/ambientTraffic/livingProcurementJournal").createProcurementJournal({
      state: f.state, call: (method, args) => { if (bad && method === "PlaceOrder") placedWhileBad++; return f.call(method, args); },
      checkpoint: () => { if (bad) { if (mode === "throws") throw new Error("disk failed"); return false; } },
      accountFor: (p, id) => p.corporations[id] });
    // Journal the intent, then lose the reply so it is left pending.
    f.loseReply();
    await assert.rejects(journal.place(f.request, f.order), /reply lost/);
    assert.equal(Object.keys(f.state.procurement.pendingPlacements).length, 1);
    assert.equal(f.keys.size, 1);
    bad = true;
    await journal.recover(10); // failItem isolates the abort; the intent stays pending
    assert.equal(placedWhileBad, 0, "no PlaceOrder call while the fence fails");
    assert.equal(Object.keys(f.state.procurement.pendingPlacements).length, 1, "the intent stays pending");
    assert.equal(f.keys.size, 1, "no second PlaceOrder while the fence fails");
    bad = false;
    await journal.recover(11);
    await journal.recover(12);
    assert.equal(f.keys.size, 1, "one idempotency key across abort and resume");
    assert.equal(f.remote.size, 1);
    const corp = f.state.procurement.corporations[1];
    assert.equal(corp.cashISK + corp.escrowISK, 1000);
    assert.equal(corp.escrowISK, 200);
  });
}

// A save failure AFTER PlaceOrder succeeded (the order exists): resume must not place a second order.
test("save(order) fails after PlaceOrder: recover() leaves one order with the same id", async () => {
  const f = fixture();
  let failAfterPlace = true;
  const journal = require("../src/space/npc/ambientTraffic/livingProcurementJournal").createProcurementJournal({
    state: f.state, call: f.call,
    checkpoint: () => { if (failAfterPlace && f.remote.size === 1) throw new Error("disk failed after place"); },
    accountFor: (p, id) => p.corporations[id] });
  await assert.rejects(journal.place(f.request, f.order), /disk failed after place/);
  assert.equal(f.remote.size, 1);
  const firstID = [...f.remote.keys()][0];
  failAfterPlace = false;
  await journal.recover(10);
  await journal.recover(11);
  assert.equal(f.remote.size, 1, "still exactly one order");
  assert.equal(f.keys.size, 1, "same idempotency key");
  assert.deepEqual(Object.keys(f.state.procurement.orders), [firstID], "recorded under the same order id");
  const corp = f.state.procurement.corporations[1];
  assert.equal(corp.cashISK + corp.escrowISK, 1000);
});

test("daemon outage cannot turn an open order into a cash refund", async () => {
  const f = fixture(), journal = f.build();
  const order = await journal.place(f.request, f.order);
  f.offline(true);
  await assert.rejects(journal.reconcile(order, 10), /offline/);
  assert.equal(order.state, "open");
  assert.equal(f.state.procurement.corporations[1].cashISK, 800);
  await assert.rejects(journal.cancel(order, 11), /offline/);
  f.offline(false);
  await f.restart().recover(12);
  assert.equal(f.state.procurement.corporations[1].cashISK, 1000);
  assert.equal(f.state.procurement.corporations[1].escrowISK, 0);
  await f.restart().recover(13);
  assert.equal(f.state.procurement.corporations[1].cashISK, 1000);
});

test("an order a rebuilt market no longer has releases its escrow once", async () => {
  for (const action of ["reconcile", "cancel"]) {
    const f = fixture(), journal = f.build(), order = await journal.place(f.request, f.order);
    f.remote.clear();
    assert.equal(await journal[action](order, 10), true);
    assert.equal(order.state, "cancelled");
    assert.equal(order.closeReason, "PROCUREMENT_MARKET_ORDER_MISSING");
    assert.equal(order.escrowISK, 0);
    assert.equal(f.state.procurement.corporations[1].cashISK, 1000);
    assert.equal(f.state.procurement.corporations[1].escrowISK, 0);
    await f.restart().recover(11);
    assert.equal(f.state.procurement.corporations[1].cashISK, 1000);
  }
});

test("another rejection leaves the order open and its escrow held", async () => {
  const f = fixture(), order = await f.build().place(f.request, f.order);
  for (const message of ["order 99 not found", "market database is locked"]) {
    const journal = createProcurementJournal({ state: f.state, checkpoint: () => {},
      accountFor: (p, id) => p.corporations[id],
      call: async () => { throw daemonRejection(message); },
    });
    await assert.rejects(journal.reconcile(order, 10), new RegExp(message));
    await assert.rejects(journal.cancel({ ...order }, 10), new RegExp(message));
    assert.equal(order.state, "open");
    assert.equal(f.state.procurement.corporations[1].cashISK, 800);
  }
});

test("unsettled external fills hold custody through cancellation and expiry", async () => {
  for (const terminal of ["cancelled", "expired"]) {
    const f = fixture(), journal = f.build(), order = await journal.place(f.request, f.order);
    f.remote.get("1").row.vol_remaining = 15;
    f.remote.get("1").state = terminal;
    assert.equal(await journal.reconcile(order, 10), false);
    assert.equal(order.remainingQuantity, 20);
    assert.equal(order.escrowISK, 200);
    assert.equal(f.state.procurement.corporations[1].cashISK, 800);
    assert.equal(order.reconciliationError, "PROCUREMENT_FILL_SETTLEMENT_PENDING");
  }
});

test("one failed placement stays escrowed while another completes and restart preserves both identities", async () => {
  const f=fixture();f.offline(true);
  await assert.rejects(f.build().place(f.request,f.order),/offline/);
  await assert.rejects(f.build().place({...f.request,type_id:35},{...f.order,typeID:35}),/offline/);
  const intents=Object.values(f.state.procurement.pendingPlacements), warnings=[], keys=new Set();
  let fail=true;
  const journal=state=>createProcurementJournal({state,accountFor:(p,id)=>p.corporations[id],
    checkpoint:()=>{},reportFailure:(...row)=>warnings.push(row),
    call:async (_method,args)=>{
      if(fail&&args.type_id===34)throw Error("one supplier unavailable");
      keys.add(args.idempotency_key);return {order_id:args.type_id===34?"10":"11"};
    }});
  await journal(f.state).recover(100);
  assert.equal(Object.keys(f.state.procurement.pendingPlacements).length,1);
  assert.equal(f.state.procurement.orders[11].remainingQuantity,20);
  assert.equal(f.state.procurement.corporations[1].cashISK,600);
  assert.equal(f.state.procurement.corporations[1].escrowISK,400);
  assert.equal(warnings.length,1);assert.equal(warnings[0][1].id,intents[0].id);
  const restarted=structuredClone(f.state);fail=false;
  await journal(restarted).recover(101);await journal(restarted).recover(102);
  assert.equal(keys.size,2);assert.equal(Object.keys(restarted.procurement.orders).length,2);
  assert.equal(Object.keys(restarted.procurement.pendingPlacements).length,0);
  assert.equal(restarted.procurement.corporations[1].cashISK+restarted.procurement.corporations[1].escrowISK,1000);
  assert.equal(restarted.metrics.procurementOrdersPlaced,2);
});

// #255 Phase 0 / owner Q6: faction bids last 30 days. Existing long bids get 30
// days from the upgrade, so nothing expires at once.
function expiryFixture({ sweepExpires = true } = {}) {
  let state = { procurement: { corporations: { 1: { cashISK: 1000, escrowISK: 0 } }, orders: {} },
    metrics: { procurementOrdersPlaced: 0 } };
  let disk = structuredClone(state), nextID = 1, sweeps = 0, enabled = true;
  const remote = new Map();
  const call = async (method, args) => {
    if (method === "PlaceOrder") {
      const id = String(nextID++);
      remote.set(id, { state: "open", row: { vol_remaining: args.quantity, price: args.price }, durationDays: args.duration_days });
      return { order_id: id };
    }
    if (method === "SweepExpiredOrders") {
      sweeps += 1;
      if (sweepExpires) for (const order of remote.values()) if (order.state === "open" && order.due) order.state = "expired";
      return { expired_count: 0 };
    }
    if (method === "CancelOrder") remote.get(args.order_id).state = "cancelled";
    return structuredClone(remote.get(args.order_id));
  };
  const build = () => createProcurementJournal({ state, call, orderExpiry: () => enabled,
    accountFor: (p, id) => p.corporations[id], checkpoint: () => { disk = structuredClone(state); } });
  return { get state() { return state; }, remote, build, get sweeps() { return sweeps; },
    enable(value) { enabled = value; },
    restart() { state = structuredClone(disk); return build(); },
    request: { owner_id: 1, station_id: 10, type_id: 34, bid: true, price: 10, quantity: 20 },
    order: { corporationID: 1, stationID: 10, typeID: 34, price: 10, remainingQuantity: 20, escrowISK: 200 } };
}

const DAY = 86_400_000;

test("an existing long bid gets 30 days from the upgrade, then returns its escrow once", async () => {
  const f = expiryFixture();
  f.enable(false);
  const order = await f.build().place(f.request, f.order);
  await f.build().recover(5 * DAY);
  assert.equal(order.expiresAtMs, undefined, "expiry stays off until its flag is on");
  f.enable(true);
  const upgradeMs = 10 * DAY;
  await f.build().recover(upgradeMs);
  // Changed assertion (b24 B2): was upgradeMs + 30 * DAY. Still protects "30 days of grace from the upgrade, persisted,
  // never extended by a restart, escrow back once"; the owner (15 Nov) added a stable 0-7 day spread per order ID.
  const spread = require("../src/_secondary/factionMarkets/orderDuration").spreadMs(f.state.procurement.orders[1].orderID);
  assert.ok(spread >= 0 && spread < 7 * DAY);
  const dueMs = upgradeMs + 30 * DAY + spread;
  assert.equal(f.state.procurement.orders[1].expiresAtMs, dueMs);
  assert.equal(f.state.procurement.orders[1].legacyDuration, true);
  await f.restart().recover(upgradeMs + 29 * DAY);
  assert.equal(f.state.procurement.orders[1].state, "open");
  assert.equal(f.state.procurement.orders[1].expiresAtMs, dueMs, "a restart never extends it");
  assert.equal(f.state.procurement.corporations[1].cashISK, 800);
  if (spread > 0) {
    await f.restart().recover(dueMs - 1);
    assert.equal(f.state.procurement.orders[1].state, "open", "not before its spread day");
  }
  await f.restart().recover(dueMs);
  assert.equal(f.state.procurement.orders[1].state, "cancelled");
  assert.equal(f.state.procurement.orders[1].closeReason, "PROCUREMENT_ORDER_EXPIRED");
  assert.equal(f.remote.get("1").state, "cancelled");
  await f.restart().recover(dueMs + DAY);
  assert.deepEqual([f.state.procurement.corporations[1].cashISK, f.state.procurement.corporations[1].escrowISK], [1000, 0]);
});

test("a 30-day bid is expired by one daemon sweep per pass and settles once", async () => {
  const f = expiryFixture(), journal = f.build();
  const orders = [];
  for (const typeID of [34, 35]) {
    orders.push(await journal.place({ ...f.request, type_id: typeID },
      { ...f.order, typeID, expiresAtMs: 30 * DAY }));
  }
  await journal.recover(30 * DAY - 1);
  assert.equal(f.sweeps, 0);
  for (const order of f.remote.values()) order.due = true;
  await f.restart().recover(30 * DAY);
  assert.equal(f.sweeps, 1, "one sweep serves every due order in the pass");
  assert.deepEqual(Object.values(f.state.procurement.orders).map(order => order.state), ["expired", "expired"]);
  assert.deepEqual([f.state.procurement.corporations[1].cashISK, f.state.procurement.corporations[1].escrowISK], [1000, 0]);
});

test("an older daemon that never sweeps faction bids gets a fallback cancel, and a racing fill holds", async () => {
  const f = expiryFixture({ sweepExpires: false }), journal = f.build();
  await journal.place(f.request, { ...f.order, expiresAtMs: 30 * DAY });
  await journal.place({ ...f.request, type_id: 35 }, { ...f.order, typeID: 35, expiresAtMs: 30 * DAY });
  // A player's fill reached the daemon but not yet the economy.
  f.remote.get("2").row.vol_remaining = 15;
  await f.restart().recover(30 * DAY + 1);
  assert.equal(f.state.procurement.orders[1].state, "open", "inside the grace the daemon sweep is awaited");
  await f.restart().recover(30 * DAY + 7 * 3_600_000);
  assert.equal(f.state.procurement.orders[1].state, "cancelled");
  assert.equal(f.state.procurement.orders[2].state, "open");
  assert.equal(f.state.procurement.orders[2].reconciliationError, "PROCUREMENT_FILL_SETTLEMENT_PENDING");
  assert.equal(f.state.procurement.corporations[1].escrowISK, 200, "the racing bid keeps its escrow");
  assert.equal(f.state.procurement.corporations[1].cashISK, 800);
});
