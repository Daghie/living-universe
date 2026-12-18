"use strict";
// b21 market reset install proof: a faction bid released because its market order is gone
// (closeReason PROCUREMENT_MARKET_ORDER_MISSING) shows as ONE INFO line per faction per
// procurement review. Log only: the release itself is unchanged.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const config = require("../src/config");
const log = require("../src/utils/logger");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const accounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const { EMPLOYERS } = require("../src/space/npc/ambientTraffic/factionProductionOwners");

const STATION = 10, DAY = 86_400_000;
const first = EMPLOYERS[0];
const second = EMPLOYERS.find(employer => employer.factionID !== first.factionID);
const LINE = /^\[Procurement\] reset release /;
const line = (employer, n, escrow) => `[Procurement] reset release faction=${employer.factionID} bids=${n} escrowISK=${escrow}`;
const total = (n, escrow, open) => `[Procurement] reset release total bids=${n} escrowISK=${escrow} openBidsNow=${open}`;

function daemonRejection(message) {
  return Object.assign(new Error(message), { code: "MARKET_DAEMON_RPC_REJECTED" });
}

// Two factions, each holding bids on the old market. `live` ids stay on the daemon. A bid with a
// `station` outside the review's station list is not reviewed, so it stays open (the open_now case).
function world(bids, live = []) {
  const state = { procurement: { corporations: {}, orders: {} }, metrics: { procurementOrdersPlaced: 0 } };
  const owners = [first, second];
  const funded = new Map();
  for (const bid of bids) {
    const employer = owners[bid.faction];
    const account = accounts.ensureAccount(state.procurement, employer.corporationID, 0, 1);
    if (!funded.has(account)) { funded.set(account, true); account.cashISK = 1000; account.escrowISK = 0; }
    account.cashISK -= bid.escrowISK; account.escrowISK += bid.escrowISK;
    state.procurement.orders[bid.id] = { orderID: bid.id, corporationID: employer.corporationID,
      stationID: bid.station || STATION, typeID: 34, remainingQuantity: 20, escrowISK: bid.escrowISK, state: "open", price: 10 };
  }
  return { state, live: new Set(live.map(String)), cancelled: new Set() };
}

async function review(w, nowMs) {
  const lines = [], realInfo = log.info, realCall = marketDaemonClient.call;
  const original = { p: config.livingEconomyProcurementEnabled, t: config.livingEconomyStationTradingEnabled };
  Object.assign(config, { livingEconomyProcurementEnabled: true, livingEconomyStationTradingEnabled: false });
  log.info = (...args) => { realInfo.apply(log, args); lines.push(args.join(" ")); };
  marketDaemonClient.call = async (method, params) => {
    const id = String(params.order_id);
    if (!w.live.has(id)) throw daemonRejection(`order ${id} not found`);
    if (method === "CancelOrder") w.cancelled.add(id);
    else if (method !== "GetOrder") throw new Error(`unexpected ${method}`);
    return { state: w.cancelled.has(id) ? "cancelled" : "open", row: { vol_remaining: 20, price: 10 } };
  };
  try {
    await procurement.review(w.state, new Map(), () => ({ quantity: 0 }), null, nowMs,
      { checkpoint: () => {}, stations: [{ stationID: STATION }], forceReview: true });
  } finally {
    log.info = realInfo; marketDaemonClient.call = realCall;
    config.livingEconomyProcurementEnabled = original.p; config.livingEconomyStationTradingEnabled = original.t;
  }
  return lines.filter(line => LINE.test(line));
}
const account = (w, employer) => accounts.accountFor(w.state.procurement, employer.corporationID);

test("a reset review logs one line per faction with its bid count and escrow", async () => {
  const w = world([
    { id: "1", faction: 0, escrowISK: 200 }, { id: "2", faction: 0, escrowISK: 300.5 },
    { id: "3", faction: 1, escrowISK: 150 }, { id: "5", faction: 0, escrowISK: 75, station: 99 },
  ]);
  const lines = await review(w, 5 * DAY);
  assert.deepEqual(lines, [
    line(first, 2, "500.50"), line(second, 1, "150.00"), total(3, "650.50", 1),
  ], "one line per faction (not per bid), then one total; bid 5 is still open");
  assert.equal(account(w, first).escrowISK, 75);
  assert.equal(account(w, second).escrowISK, 0);
});

test("no line when a pass has nothing left to release (N = 0)", async () => {
  assert.deepEqual(await review(world([]), 5 * DAY), [], "no bids at all");
  const w = world([{ id: "1", faction: 0, escrowISK: 200 }, { id: "2", faction: 1, escrowISK: 150 }]);
  assert.equal((await review(w, 5 * DAY)).length, 3, "2 faction lines + the total");
  assert.deepEqual(await review(w, 6 * DAY), [], "already released, so N = 0 on the next pass");
  // A second boot: the world reloads from what was saved, and the bids are already released.
  const rebooted = { ...w, state: structuredClone(w.state) };
  assert.deepEqual(await review(rebooted, 7 * DAY), [], "a 2nd boot releases nothing and logs nothing");
  assert.deepEqual(await review(rebooted, 8 * DAY), []);
});

test("a faction with no missing bid gets no line, and no line says 0", async () => {
  const w = world([{ id: "1", faction: 0, escrowISK: 200 }, { id: "3", faction: 1, escrowISK: 150 }], [3]);
  const lines = await review(w, 5 * DAY);
  assert.deepEqual(lines, [line(first, 1, "200.00"), total(1, "200.00", 0)]);
  assert.equal(lines.some(text => /bids=0 /.test(text)), false);
});

test("the per-faction escrow in the lines adds up to the total line and to the escrow returned to cash", async () => {
  const w = world([
    { id: "1", faction: 0, escrowISK: 200.25 }, { id: "2", faction: 0, escrowISK: 300.5 },
    { id: "3", faction: 1, escrowISK: 150.1 }, { id: "4", faction: 1, escrowISK: 49.9 },
    { id: "5", faction: 1, escrowISK: 20.05, station: 99 },
  ]);
  const books = () => [first, second].map(employer => account(w, employer));
  const cashBefore = books().map(a => a.cashISK), escrowBefore = books().map(a => a.escrowISK);
  const lines = await review(w, 5 * DAY);
  const cents = text => Math.round(Number(text) * 100);
  const perFaction = lines.slice(0, -1).map(text => {
    const [, faction, n, isk] = text.match(/faction=(\d+) bids=(\d+) escrowISK=([\d.]+)$/);
    return { faction: Number(faction), n: Number(n), cents: cents(isk) };
  });
  const [, totalBids, totalISK, openNow] = lines.at(-1).match(/total bids=(\d+) escrowISK=([\d.]+) openBidsNow=(\d+)$/);
  assert.equal(perFaction.length, 2);
  for (const [i, employer] of [first, second].entries()) {
    const entry = perFaction.find(p => p.faction === employer.factionID);
    assert.equal(entry.cents, cents(books()[i].cashISK - cashBefore[i]), "each line equals the cash that faction got back");
    assert.equal(entry.cents, cents(escrowBefore[i] - books()[i].escrowISK), "and the escrow it released");
  }
  assert.equal(perFaction.reduce((sum, p) => sum + p.n, 0), 4);
  assert.equal(Number(totalBids), 4, "the total line counts all the bids");
  assert.equal(cents(totalISK), perFaction.reduce((sum, p) => sum + p.cents, 0), "the total is the sum of the faction lines");
  assert.equal(cents(totalISK), cents(200.25 + 300.5 + 150.1 + 49.9), "= all the escrow of the missing bids");
  assert.equal(cents(totalISK), cents(books().reduce((sum, a, i) => sum + a.cashISK - cashBefore[i], 0)), "= total returned to cash");
  assert.equal(Number(openNow), 1, "openBidsNow counts the bid that is still open");
  assert.deepEqual(books().map(a => a.escrowISK), [0, 20.05]);
});

test("the release itself is unchanged: same states, escrow and stamps as before the log line", async () => {
  const w = world([
    { id: "1", faction: 0, escrowISK: 200 }, { id: "2", faction: 0, escrowISK: 300 },
    { id: "3", faction: 1, escrowISK: 150 }, { id: "4", faction: 1, escrowISK: 50 },
  ], [4]);
  await review(w, 5 * DAY);
  const orders = Object.fromEntries(Object.entries(w.state.procurement.orders).map(([id, order]) =>
    [id, [order.state, order.closeReason || null, order.escrowISK, order.updatedAtMs || null]]));
  assert.deepEqual(orders, {
    1: ["cancelled", "PROCUREMENT_MARKET_ORDER_MISSING", 0, 5 * DAY],
    2: ["cancelled", "PROCUREMENT_MARKET_ORDER_MISSING", 0, 5 * DAY],
    3: ["cancelled", "PROCUREMENT_MARKET_ORDER_MISSING", 0, 5 * DAY],
    4: ["cancelled", null, 0, 5 * DAY],
  });
  assert.deepEqual([account(w, first).cashISK, account(w, first).escrowISK], [1000, 0]);
  assert.deepEqual([account(w, second).cashISK, account(w, second).escrowISK], [1000, 0]);
});

test("a live bid cancelled on the daemon is a normal cancel and is not counted", async () => {
  const w = world([{ id: "3", faction: 1, escrowISK: 150 }, { id: "4", faction: 1, escrowISK: 50 }], [4]);
  // The live bid has no candidate here, so the review cancels it on the daemon.
  assert.deepEqual(await review(w, 5 * DAY), [line(second, 1, "150.00"), total(1, "150.00", 0)]);
});

test("a world with no procurement state yet reviews as before: not-due, no throw, no line", async () => {
  // review() builds the journal, which reads state.procurement; ensureProcurementState must run first.
  const lines = [], realInfo = log.info;
  log.info = (...args) => { realInfo.apply(log, args); lines.push(args.join(" ")); };
  try {
    const result = await procurement.review({}, new Map(), () => null, () => {}, 1, { checkpoint() {} });
    assert.deepEqual(result, { reviewed: false, reason: "not-due", changes: 0 });
  } finally { log.info = realInfo; }
  assert.deepEqual(lines.filter(text => LINE.test(text)), []);
});

test("only a bid that returned escrow is counted: a missing bid holding 0 ISK is released but not logged", async () => {
  const w = world([{ id: "1", faction: 0, escrowISK: 200 }, { id: "2", faction: 0, escrowISK: 0 }]);
  assert.deepEqual(await review(w, 5 * DAY), [line(first, 1, "200.00"), total(1, "200.00", 0)]);
  assert.equal(w.state.procurement.orders["2"].state, "cancelled", "the release itself is unchanged");
  assert.equal(w.state.procurement.orders["2"].closeReason, "PROCUREMENT_MARKET_ORDER_MISSING");
  const empty = world([{ id: "1", faction: 1, escrowISK: 0 }]);
  assert.deepEqual(await review(empty, 5 * DAY), [], "nothing returned, so no line (and never a bids=0 line)");
  assert.equal(empty.state.procurement.orders["1"].state, "cancelled");
});
