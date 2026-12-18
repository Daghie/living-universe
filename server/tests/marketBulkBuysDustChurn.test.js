"use strict";
// go1q 74 fix2 (FINAL-74-20261206 finding 2, REPRODUCED): the sweep's dust rule also cancelled bids that
// placeOrder itself sized below the class floor (a station target smaller than one lot, or a wallet clamp
// that leaves >= floor.units but < floor.isk). The next review placed the same bid again, so the faction
// paid a PlaceOrder + CancelOrder pair every 600 s forever, eating the 8-change/8-cancel budgets and
// flickering the book. RED on 31841ba0f: 3 PlaceOrder + 3 CancelOrder over 20.5 min. GREEN once dust means
// a part-filled remainder or a pre-lot row, never a lot-sized bid the placement path put there on purpose.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { stationView } = require("../src/_secondary/mineralReservePolicy");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const owner = EMPLOYERS.find(e => e.specialty === "industry");
const NOW = 1_800_000_000_000;
const base = { ...owner, stationID: 60003760, systemID: 30000142, regionID: 10000002, factionResourceAccess: true };

function fixture({ typeID, target, stock, cash }) {
  const bases = [{ ...base, working: { [typeID]: target }, quantities: { [typeID]: target } }];
  const policy = { revision: 1, factions: [{ factionID: owner.factionID, bases }] };
  const views = [stationView(base, policy)];
  const rows = new Map(); const placed = []; const cancels = [];
  marketDaemonClient.call = async (method, input) => {
    if (method === "GetOrders") return { buys: [], sells: [] };
    if (method === "PlaceOrder") { const id = String(1000 + placed.length); placed.push(input);
      rows.set(id, { ...input, state: "open" }); return { order_id: id }; }
    if (method === "ListStationOrders") return { buys: [] };
    if (method === "GetOrder") { const r = rows.get(String(input.order_id));
      return { state: r.state, row: { vol_remaining: r.quantity, bid: true } }; }
    if (method === "CancelOrder") { cancels.push(input.order_id); rows.get(String(input.order_id)).state = "cancelled"; return {}; }
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    throw Error("unexpected market call " + method);
  };
  const account = { factionID: owner.factionID, cashISK: cash, escrowISK: 0, createdAtMs: NOW, updatedAtMs: NOW,
    lastTradingAllowanceDay: Number.MAX_SAFE_INTEGER, fundingEvents: [],
    ledger: { version: 1, openedAtMs: NOW, baseline: { cashCents: cash * 100, escrowCents: 0 },
      sources: {}, sinks: {}, proceedsCents: 0, paymentsCents: 0,
      treasury: { version: 2, rebalancedAtMs: NOW, emergencyCents: 0, profitMarkCents: 0 },
      contributions: { rows: [], totals: { contributionCents: 0 } }, basis: {} } };
  const state = { metrics: {}, procurement: { corporations: {}, factions: { [owner.factionID]: account },
    factionInitialFundingAllowed: false } };
  const run = (at) => procurement.review(state, new Map(), () => ({ quantity: stock }), () => {}, at, {
    stations: views, forceReview: true, withdrawLegacyBids: true, checkpoint() {},
    reportFailure(_s, _i, error) { throw error; }, priorityRequirements: [] });
  return { run, placed, cancels, account, state };
}

function openOrders(f) {
  return Object.values(f.state.procurement.orders).filter(o => o.state === "open").length;
}

async function cycle(f) {
  const log = [];
  for (const at of [NOW, NOW + 15_000, NOW + 615_000, NOW + 630_000, NOW + 1_230_000]) {
    await f.run(at);
    log.push(`t+${(at - NOW) / 1000}s placed=${f.placed.length} cancels=${f.cancels.length} open=${openOrders(f)}`);
  }
  console.log(log.join("\n"));
  return log;
}

test("dust: a Megacyte target below one lot (300 < 400) is placed once and never swept as dust", async () => {
  const f = fixture({ typeID: 40, target: 300, stock: 0, cash: 10_000_000_000 });
  const total = Math.round((f.account.cashISK + f.account.escrowISK) * 100) / 100;
  await cycle(f);
  console.log("A placed quantities", f.placed.map(p => p.quantity).join(","), "cancels", f.cancels.length);
  assert.equal(f.placed.length, 1, `one PlaceOrder over 20.5 min (churn: ${f.placed.length} PlaceOrder, ${f.cancels.length} CancelOrder)`);
  assert.equal(f.cancels.length, 0, `no dust cancel of the placed 300-unit bid (${f.cancels.length} CancelOrder)`);
  assert.equal(openOrders(f), 1, "the bid stays open across three sweep windows");
  assert.equal(Math.round((f.account.cashISK + f.account.escrowISK) * 100) / 100, total, "ISK conserved");
});

test("dust: a wallet clamp below the ISK floor (1,315 units = 99,940 ISK < 250k) is placed once, never swept", async () => {
  const f = fixture({ typeID: 36, target: 40_000, stock: 33_000, cash: 500_000 });
  const total = Math.round((f.account.cashISK + f.account.escrowISK) * 100) / 100;
  await cycle(f);
  console.log("B placed quantities", f.placed.map(p => p.quantity).join(","), "cancels", f.cancels.length);
  assert.equal(f.placed.length, 1, `one PlaceOrder over 20.5 min (churn: ${f.placed.length} PlaceOrder, ${f.cancels.length} CancelOrder)`);
  assert.equal(f.cancels.length, 0, `no dust cancel of the wallet-clamped bid (${f.cancels.length} CancelOrder)`);
  assert.equal(openOrders(f), 1, "the bid stays open across three sweep windows");
  assert.equal(Math.round((f.account.cashISK + f.account.escrowISK) * 100) / 100, total, "ISK conserved");
});
