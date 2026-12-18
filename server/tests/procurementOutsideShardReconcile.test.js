"use strict";
// b22 C2 / #362: faction bids at stations outside EVERY planning shard were never reconciled.
// Each review now reconciles at most 8 of them per pass, round-robin by order id with a persisted
// cursor, using the same journal.reconcile as an in-shard bid (release a bid the daemon no longer
// has, keep a live one). Fail closed: a checkpoint that returns false or throws runs no external step.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const config = require("../src/config");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const accounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const IN_SHARD = 10, OTHER_SHARD = 20, OUTSIDE = 99, DAY = 86_400_000;
const PER_PASS = procurement.OUTSIDE_SHARD_RECONCILES_PER_PASS;
const employer = EMPLOYERS[0];

function daemonRejection(message) {
  return Object.assign(new Error(message), { code: "MARKET_DAEMON_RPC_REJECTED" });
}

// bids: [{ id, station, escrowISK }]. `live` ids stay on the daemon.
function world(bids, live = []) {
  const state = { procurement: { corporations: {}, orders: {} }, metrics: { procurementOrdersPlaced: 0 } };
  const account = accounts.ensureAccount(state.procurement, employer.corporationID, 0, 1);
  account.cashISK = 100000; account.escrowISK = 0;
  for (const bid of bids) {
    account.cashISK -= bid.escrowISK; account.escrowISK += bid.escrowISK;
    state.procurement.orders[bid.id] = { orderID: String(bid.id), corporationID: employer.corporationID,
      stationID: bid.station ?? OUTSIDE, typeID: 34, remainingQuantity: 20, escrowISK: bid.escrowISK,
      state: "open", price: 10 };
  }
  return { state, live: new Set(live.map(String)), calls: [], checkpoints: 0, checkpoint: () => {} };
}

// One review of the shard whose stations are [IN_SHARD]; shards together cover IN_SHARD + OTHER_SHARD.
async function review(w, nowMs, { planning = [IN_SHARD, OTHER_SHARD], stations = [IN_SHARD] } = {}) {
  const realCall = marketDaemonClient.call;
  const original = { p: config.livingEconomyProcurementEnabled, t: config.livingEconomyStationTradingEnabled };
  Object.assign(config, { livingEconomyProcurementEnabled: true, livingEconomyStationTradingEnabled: false });
  const before = w.calls.length;
  marketDaemonClient.call = async (method, params) => {
    const id = String(params.order_id);
    w.calls.push({ method, id });
    if (method === "CancelOrder" && w.allowCancel) { w.cancelled = (w.cancelled || new Set()).add(id); return {}; }
    if (method !== "GetOrder") throw new Error(`unexpected ${method}`);
    if (w.cancelled && w.cancelled.has(id)) return { state: "cancelled", row: { vol_remaining: 20, price: 10 } };
    if (w.answer && w.answer(id) !== undefined) { const r = w.answer(id); if (r instanceof Error) throw r; return r; }
    if (!w.live.has(id)) throw daemonRejection(`order ${id} not found`);
    return { state: "open", row: { vol_remaining: 20, price: 10 } };
  };
  try {
    await procurement.review(w.state, new Map(), () => ({ quantity: 0 }), null, nowMs, {
      checkpoint: (...args) => { w.checkpoints += 1; return w.checkpoint(...args); },
      stations: stations.map(stationID => ({ stationID })),
      planningStationIDs: planning === null ? undefined : () => new Set(planning),
      forceReview: true,
    });
  } finally {
    marketDaemonClient.call = realCall;
    config.livingEconomyProcurementEnabled = original.p; config.livingEconomyStationTradingEnabled = original.t;
  }
  return w.calls.slice(before).filter(call => call.method === "GetOrder").map(call => call.id);
}
const openIDs = w => Object.values(w.state.procurement.orders).filter(o => o.state === "open").map(o => o.orderID);
const bidRange = (from, count, extra = {}) => Array.from({ length: count },
  (_, i) => ({ id: String(from + i), escrowISK: 10, ...extra }));
const escrow = w => accounts.accountFor(w.state.procurement, employer.corporationID).escrowISK;

test("(1) an outside-shard bid the daemon no longer has is released within ceil(N/8) passes, once", async () => {
  const N = 20, passes = Math.ceil(N / PER_PASS);
  const w = world(bidRange(100, N));
  const open = [];
  for (let pass = 1; pass <= passes; pass += 1) {
    await review(w, (5 + pass) * DAY);
    open.push(openIDs(w).length);
  }
  assert.deepEqual(open, [12, 4, 0], "8 per pass, all gone after ceil(20/8) = 3 passes");
  assert.equal(escrow(w), 0, "every bid's escrow went back to cash");
  assert.equal(accounts.accountFor(w.state.procurement, employer.corporationID).cashISK, 100000, "released once, not twice");
  assert.deepEqual(await review(w, 20 * DAY), [], "nothing left, so no more GetOrder");
});

test("(1b) a live outside-shard bid keeps its escrow, a missing one next to it is released", async () => {
  const w = world(bidRange(1, 4), [2, 4]);
  await review(w, 5 * DAY);
  assert.deepEqual(openIDs(w).sort(), ["2", "4"]);
  assert.equal(escrow(w), 20, "only the two live bids still hold escrow");
});

test("(2) the cursor wraps and is fair: every outside bid is visited, evenly, across a restart", async () => {
  const N = 20, ids = bidRange(100, N).map(b => b.id);
  const w = world(bidRange(100, N), ids);
  const seen = new Map(ids.map(id => [id, 0]));
  const passOrder = [];
  for (let pass = 0; pass < 6; pass += 1) {
    if (pass === 2) w.state = structuredClone(w.state); // a reboot: the cursor lives in the saved state
    const visited = await review(w, (5 + pass) * DAY);
    passOrder.push(visited);
    for (const id of visited) seen.set(id, seen.get(id) + 1);
  }
  assert.deepEqual(new Set(passOrder.slice(0, 3).flat()), new Set(ids), "the first ceil(20/8) = 3 passes visit every bid");
  assert.equal(new Set(passOrder.slice(0, 3).flat()).size, N, "and none twice inside that sweep");
  const counts = [...seen.values()];
  assert.ok(Math.max(...counts) - Math.min(...counts) <= 1, `fair: visit counts ${counts.join(",")} differ by at most 1`);
  assert.deepEqual(passOrder[2].slice(-4), ["100", "101", "102", "103"], "the 3rd pass wrapped past the last bid back to the first");
  assert.equal(passOrder[3][0], "104", "and the 4th continues after the cursor");
  assert.equal(openIDs(w).length, N, "live bids all stay open");
});

test("(3) at most 8 outside bids are reconciled per pass (cost bound), however many exist", async () => {
  const w = world(bidRange(1, 60), bidRange(1, 60).map(b => b.id));
  for (let pass = 0; pass < 4; pass += 1) {
    const visited = await review(w, (5 + pass) * DAY);
    assert.equal(visited.length, PER_PASS, `pass ${pass + 1}: exactly ${PER_PASS} GetOrder calls`);
  }
  const few = world(bidRange(1, 3), ["1", "2", "3"]);
  assert.equal((await review(few, 5 * DAY)).length, 3, "fewer than 8 outside: only those");
});

test("(4) control: in-shard bids are reconciled exactly as before; other-shard bids are not touched by the cursor", async () => {
  // 12 in-shard bids (more than 8, all missing) are all released in one pass, like before.
  const inShard = world(bidRange(1, 12, { station: IN_SHARD }));
  await review(inShard, 5 * DAY);
  assert.equal(openIDs(inShard).length, 0, "the in-shard loop is not capped at 8");
  // A bid at a station of ANOTHER planning shard belongs to that shard's review, not to the cursor.
  const other = world([{ id: "1", station: OTHER_SHARD, escrowISK: 10 }, { id: "2", station: OUTSIDE, escrowISK: 10 }]);
  assert.deepEqual(await review(other, 5 * DAY), ["2"], "only the bid outside every shard is visited");
  assert.deepEqual(openIDs(other), ["1"]);
  // Callers that pass no planning set (old callers, other tests) keep the old behaviour exactly.
  const legacy = world(bidRange(1, 3));
  assert.deepEqual(await review(legacy, 5 * DAY, { planning: null }), []);
  assert.equal(openIDs(legacy).length, 3);
});

test("(5) a bid with a settlement in flight is left alone", async () => {
  const w = world(bidRange(1, 2));
  w.state.procurement.orders["1"].settlementInFlightAtMs = 5 * DAY - 1000;
  assert.deepEqual(await review(w, 5 * DAY), ["2"]);
  assert.deepEqual(openIDs(w), ["1"]);
});

test("(6) fail closed: a checkpoint that returns false or throws lets no outside GetOrder run", async () => {
  for (const mode of ["false", "throw"]) {
    const w = world(bidRange(1, 3));
    w.checkpoint = () => { if (mode === "throw") throw new Error("disk failed"); return false; };
    // The review's own closing checkpoint may rethrow; the point is that no GetOrder ran.
    await review(w, 5 * DAY).catch(() => {});
    assert.deepEqual(w.calls, [], `${mode}: no external step`);
    assert.equal(openIDs(w).length, 3, `${mode}: nothing released`);
    assert.equal(w.state.procurement.outsideShardCursor, undefined, `${mode}: cursor did not move`);
  }
  // A checkpoint that reports false only when a release is saved: the pass stops at that bid (one GetOrder,
  // not three) and the cursor does not move past it, so the next pass retries it first.
  const w = world(bidRange(1, 3));
  w.checkpoint = ids => ids.length ? false : true;
  await review(w, 5 * DAY).catch(() => {});
  assert.equal(w.calls.length, 1, "stopped after the first failed save");
  assert.equal(w.state.procurement.outsideShardCursor, undefined);
});

test("(1c) the cursor is what reaches a missing bid behind live ones (mutant: cursor never advances -> RED)", async () => {
  // 8 live bids sort first and stay open; the 12 missing bids behind them are reachable only if
  // the cursor moves on. Without it every pass re-reads the same first 8.
  const live = bidRange(100, 8), missing = bidRange(108, 12);
  const w = world([...live, ...missing], live.map(b => b.id));
  for (let pass = 1; pass <= Math.ceil(20 / PER_PASS); pass += 1) await review(w, (5 + pass) * DAY);
  assert.deepEqual(openIDs(w).sort(), live.map(b => b.id), "all missing bids released within ceil(N/8) passes");
});

// ---- Perf criteria (f97edd35): per-pass cost does not grow with the number of bids ----
const { reconcileOutsideShardBids } = procurement._testing;
function bigWorld(total, outsideCount) {
  const orders = {}, touched = new Map();
  for (let i = 0; i < total; i += 1) {
    const id = String(1000 + i), outside = i >= total - outsideCount;
    orders[id] = { orderID: id, stationID: outside ? OUTSIDE : IN_SHARD, state: "open", remainingQuantity: 20 };
  }
  let walks = 0, unions = 0;
  const watched = new Proxy(orders, { ownKeys(target) { walks += 1; return Reflect.ownKeys(target); } });
  const guarded = {};
  for (const id of Object.keys(orders)) {
    guarded[id] = new Proxy(orders[id], { get(target, key) { touched.set(id, (touched.get(id) || 0) + 1); return target[key]; } });
  }
  const proxy = new Proxy(guarded, { ownKeys(target) { walks += 1; return Reflect.ownKeys(target); } });
  const calls = [];
  const journal = { reconcile: async order => { calls.push(order.orderID); return true; } };
  const run = (nowMs) => {
    calls.length = 0; touched.clear(); walks = 0; unions = 0;
    return reconcileOutsideShardBids({}, { orders: proxy }, nowMs,
      { planningStationIDs: () => { unions += 1; return new Set([IN_SHARD]); }, checkpoint: () => true }, journal, () => false)
      .then(() => ({ calls: calls.length, touched: touched.size, walks, unions }));
  };
  return { run };
}

test("(P1) a warm pass walks no bids and touches at most 8 outside bids (+ bounded skips); mutant: full scan per pass -> RED", async () => {
  const w = bigWorld(1600, 40);
  const cold = await w.run(1_000_000);
  assert.equal(cold.walks, 1, "the list is built by ONE walk");
  assert.equal(cold.unions, 1, "and the union of shard stations is built once");
  for (let pass = 1; pass <= 6; pass += 1) {
    const warm = await w.run(1_000_000 + pass * 1000);
    assert.equal(warm.walks, 0, `warm pass ${pass}: no walk over all bids`);
    assert.equal(warm.unions, 0, `warm pass ${pass}: union of shard stations not rebuilt`);
    assert.ok(warm.touched <= PER_PASS + 8, `warm pass ${pass}: touched ${warm.touched} bids`);
    assert.equal(warm.calls, PER_PASS, "one reconcile (one GetOrder, no batch RPC exists) per picked bid, 8 max");
  }
  const rebuilt = await w.run(1_000_000 + 700_000);
  assert.equal(rebuilt.walks, 1, "after the TTL: exactly one rebuild walk");
});

test("(P2) timing at owner scale (160 bids) and 10x (1,600), synthetic: per-pass main-thread cost", async () => {
  const out = [];
  for (const total of [160, 1600]) {
    const w = bigWorld(total, Math.floor(total / 10));
    const t0 = process.hrtime.bigint();
    await w.run(1_000_000);
    const coldMs = Number(process.hrtime.bigint() - t0) / 1e6;
    const t1 = process.hrtime.bigint();
    for (let i = 1; i <= 50; i += 1) await w.run(1_000_000 + i * 1000);
    const warmMs = Number(process.hrtime.bigint() - t1) / 1e6 / 50;
    out.push(`${total} bids: rebuild pass ${coldMs.toFixed(2)} ms, warm pass ${warmMs.toFixed(3)} ms (proxy-instrumented, so an upper bound)`);
    assert.ok(warmMs <= (total === 160 ? 2 : 5), out.at(-1));
  }
  console.log(out.join("\n"));
});

// ---- Market criteria (dc9a8ed8) ----
test("(M1) in-flight and closed bids are skipped and do NOT count toward the 8", async () => {
  const w = world(bidRange(1, 10));
  w.state.procurement.orders["1"].settlementInFlightAtMs = 5 * DAY - 1000;
  w.state.procurement.orders["2"].state = "cancelled";
  const visited = await review(w, 5 * DAY);
  assert.equal(visited.length, PER_PASS, "8 reconciled although 2 candidates were skipped");
  assert.ok(!visited.includes("1") && !visited.includes("2"));
});

test("(M2) one log line only when something outside was released", async () => {
  const log = require("../src/utils/logger"), realInfo = log.info, lines = [];
  log.info = (...args) => { lines.push(args.join(" ")); };
  try {
    const live = world(bidRange(1, 3), [1, 2, 3]);
    await review(live, 5 * DAY);
    assert.equal(lines.filter(l => /outside-shard reconcile/.test(l)).length, 0, "quiet pass: no line");
    const gone = world(bidRange(1, 3), [2]);
    await review(gone, 5 * DAY);
    assert.deepEqual(lines.filter(l => /outside-shard reconcile/.test(l)),
      ["[Procurement] outside-shard reconcile visited=3 released=2"]);
  } finally { log.info = realInfo; }
});

test("(M3) a checkpoint that THROWS on a release: cursor stays on that bid and the next pass retries it", async () => {
  const w = world(bidRange(1, 3));
  let fail = true;
  w.checkpoint = ids => { if (ids.length && fail) throw new Error("disk failed"); return true; };
  await review(w, 5 * DAY).catch(() => {});
  assert.equal(w.state.procurement.outsideShardCursor, undefined, "cursor did not pass the failed bid");
  assert.equal(w.calls.length, 1, "pass stopped there");
  fail = false;
  // The failed save left bid 1 released in memory (journal design); the next successful checkpoint
  // persists it. It is not open any more, so it is skipped: nothing is released twice.
  const second = await review(w, 5 * DAY + 1000);
  assert.deepEqual(second, ["2", "3"], "the pass continues with the remaining open bids");
  assert.equal(escrow(w), 0);
  assert.equal(accounts.accountFor(w.state.procurement, employer.corporationID).cashISK, 100000, "ledger balanced, each bid released once");
});

// ---- Test Orch criteria (e960af82) ----
test("(T3) an outage or any other rejection is NOT a release; only the exact \"order N not found\" is (mutant: release on any error -> RED)", async () => {
  for (const [name, error] of [["outage", new Error("offline")],
    ["other rejection", daemonRejection("rate limited")], ["not-found for another id", daemonRejection("order 999 not found")]]) {
    const w = world(bidRange(1, 3), [1, 2, 3]);
    w.answer = () => error;
    await review(w, 5 * DAY);
    assert.equal(openIDs(w).length, 3, name + ": nothing released");
    assert.equal(escrow(w), 30, name + ": escrow kept");
  }
});

test("(T4) with no outside bid, a pass makes no outside read (only the in-shard reads)", async () => {
  const w = world(bidRange(1, 3, { station: OTHER_SHARD }).concat(bidRange(10, 2, { station: IN_SHARD })), [1, 2, 3, 10, 11]);
  assert.deepEqual([...new Set(await review(w, 5 * DAY))].sort(), ["10", "11"], "only the in-shard bids are read (the in-shard path itself reads a non-candidate bid twice: reconcile + cancel look)");
});

test("(T5) a foreign id (the reset daemon reissued it to someone else) is released once, like not-found", async () => {
  const w = world(bidRange(1, 2), [1, 2]);
  w.answer = id => id === "1" ? { state: "open", owner_id: 424242, row: { vol_remaining: 20, price: 10 } } : undefined;
  await review(w, 5 * DAY);
  assert.deepEqual(openIDs(w), ["2"]);
  await review(w, 6 * DAY);
  assert.equal(accounts.accountFor(w.state.procurement, employer.corporationID).cashISK, 100000 - 10, "released once");
});

test("(T6) the set changes mid-rotation: bid under the cursor closes, one is removed, a new one appears -> all remaining visited", async () => {
  const ids = bidRange(100, 20).map(b => b.id);
  const w = world(bidRange(100, 20), ids);
  const first = await review(w, 5 * DAY);
  assert.equal(first.length, PER_PASS);
  w.state.procurement.orders[first.at(-1)].state = "cancelled";   // under the cursor
  delete w.state.procurement.orders["108"];                       // next in line removed
  w.state.procurement.orders["200"] = { orderID: "200", corporationID: employer.corporationID, stationID: OUTSIDE,
    typeID: 34, remainingQuantity: 20, escrowISK: 0, state: "open", price: 10 };
  w.live.add("200");
  const seen = new Set(first);
  const remaining = openIDs(w).filter(id => !seen.has(id));
  for (let pass = 1; pass <= Math.ceil(remaining.length / PER_PASS) + 1; pass += 1) {
    for (const id of await review(w, (6 + pass) * DAY)) seen.add(id);
  }
  for (const id of remaining) assert.ok(seen.has(id), "bid " + id + " was visited");
});

test("(T7) restart straight after a pass: every remaining bid is visited within ceil(N/8)+1 passes", async () => {
  const ids = bidRange(100, 20).map(b => b.id), w = world(bidRange(100, 20), ids);
  const seen = new Set(await review(w, 5 * DAY));
  w.state = structuredClone(w.state);
  for (let pass = 1; pass <= Math.ceil(12 / PER_PASS) + 1; pass += 1) for (const id of await review(w, (5 + pass) * DAY)) seen.add(id);
  assert.equal(seen.size, 20);
});

test("(T8) a station that joined a shard is reconciled once per pass, by the shard path only", async () => {
  const w = world([{ id: "1", station: OUTSIDE, escrowISK: 10 }], [1]);
  assert.deepEqual(await review(w, 5 * DAY), ["1"], "outside: the cursor reads it once");
  const joined = await review(w, 6 * DAY, { planning: [IN_SHARD, OTHER_SHARD, OUTSIDE], stations: [IN_SHARD, OUTSIDE] });
  const baseline = world([{ id: "1", station: IN_SHARD, escrowISK: 10 }], [1]);
  assert.deepEqual(joined, await review(baseline, 6 * DAY), "now in a shard: the same reads as a plain in-shard bid, none extra from the cursor");
});

test("(T9) a live outside bid is never cancelled or repriced (only GetOrder is ever called)", async () => {
  const w = world(bidRange(1, 4), [1, 2, 3, 4]);
  await review(w, 5 * DAY);
  assert.ok(w.calls.every(c => c.method === "GetOrder"), "no CancelOrder / PlaceOrder");
  assert.equal(w.state.procurement.orders["1"].price, 10);
});

test("(T10) a live outside bid with a stale price keeps price, state and escrow (no reprice, no cancel)", async () => {
  const w = world([{ id: "1", escrowISK: 10 }], [1]);
  w.state.procurement.orders["1"].price = 1; // far from any current price: an in-shard bid would be repriced/cancelled
  for (let pass = 0; pass < 3; pass += 1) await review(w, (5 + pass) * DAY);
  const order = w.state.procurement.orders["1"];
  assert.deepEqual([order.state, order.price, order.escrowISK], ["open", 1, 10]);
  assert.ok(w.calls.every(c => c.method === "GetOrder"));
});

test("(T11) expiry only through the journal path: OFF never expires an outside bid, ON expires a due legacy one once", async () => {
  const flag = "livingEconomyFactionOrderExpiryEnabled", original = config[flag];
  try {
    config[flag] = false;
    const off = world([{ id: "1", escrowISK: 10 }], [1]);
    off.state.procurement.orders["1"].expiresAtMs = 1;
    await review(off, 50 * DAY);
    assert.equal(off.state.procurement.orders["1"].state, "open", "OFF: never expires");
    assert.ok(off.calls.every(c => c.method === "GetOrder"));
    config[flag] = true;
    const on = world([{ id: "1", escrowISK: 10 }], [1]);
    on.allowCancel = true;
    Object.assign(on.state.procurement.orders["1"], { expiresAtMs: 1, legacyDuration: true });
    await review(on, 50 * DAY);
    await review(on, 51 * DAY);
    assert.equal(on.state.procurement.orders["1"].state, "cancelled", "ON: expired through the journal");
    assert.equal(accounts.accountFor(on.state.procurement, employer.corporationID).cashISK, 100000, "escrow returned once");
    assert.equal(on.calls.filter(c => c.method === "CancelOrder").length, 1, "one CancelOrder, from the journal path only");
  } finally { config[flag] = original; }
});

test("(T12) with no outside bid a pass makes no extra checkpoint call", async () => {
  const bids = bidRange(1, 2, { station: OTHER_SHARD }).concat(bidRange(10, 2, { station: IN_SHARD }));
  const withOption = world(bids, [1, 2, 10, 11]), without = world(structuredClone(bids), [1, 2, 10, 11]);
  await review(withOption, 5 * DAY);
  await review(without, 5 * DAY, { planning: null });
  assert.equal(withOption.checkpoints, without.checkpoints, "same checkpoint count as the old code path");
});
