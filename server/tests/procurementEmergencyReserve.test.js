"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { stationView } = require("../src/_secondary/mineralReservePolicy");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const owner = EMPLOYERS.find(e => e.specialty === "industry");

// #255 owner Q18: the emergency budget is held aside from every spender.
test("procurement bids escrow only spendable cash, never the emergency reserve", async t => {
  const NOW = 1800000000000, CASH = 100_000_000, EMERGENCY_CENTS = (CASH - 100_000) * 100;
  const base = { ...owner, stationID: 60003760, systemID: 30000142, regionID: 10000002, factionResourceAccess: true };
  const policy = { revision: 1, factions: [{ factionID: owner.factionID, bases: [{ ...base,
    working: { 34: 50_000_000 }, quantities: { 34: 50_000_000 } }] }] };
  const view = stationView(base, policy), good = catalog.getGood(34);
  const inputs = catalog.PROCUREMENT_INPUT_GOODS, calls = [];
  catalog.PROCUREMENT_INPUT_GOODS = [good];
  t.mock.method(marketDaemonClient, "call", async (method, input) => {
    calls.push({ method, input });
    if (method === "GetOrders") return { buys: [], sells: [] };
    if (method === "PlaceOrder") return { order_id: "101" };
    throw Error("unexpected market call " + method);
  });
  const account = { factionID: owner.factionID, cashISK: CASH, escrowISK: 0, createdAtMs: NOW, updatedAtMs: NOW,
    lastTradingAllowanceDay: Number.MAX_SAFE_INTEGER, fundingEvents: [],
    ledger: { version: 1, openedAtMs: NOW, baseline: { cashCents: CASH * 100, escrowCents: 0 },
      sources: {}, sinks: {}, proceedsCents: 0, paymentsCents: 0,
      treasury: { version: 2, rebalancedAtMs: NOW, emergencyCents: EMERGENCY_CENTS, profitMarkCents: 0 },
      contributions: { rows: [], totals: { contributionCents: 0 } }, basis: {} } };
  const state = { metrics: {}, procurement: { corporations: {}, factions: { [owner.factionID]: account },
    factionInitialFundingAllowed: false } };
  try {
    await procurement.review(state, new Map(), () => ({ quantity: 0 }), () => {}, NOW, {
      stations: [view], forceReview: true, checkpoint() {}, reportFailure(_stage, _item, error) { throw error; },
    });
    const orders = calls.filter(c => c.method === "PlaceOrder");
    assert.equal(orders.length, 1, "a spendable balance still buys");
    assert.ok(Math.round(account.escrowISK * 100) <= CASH * 100 - EMERGENCY_CENTS,
      `escrow ${account.escrowISK} must fit inside the 100,000 ISK above the reserve`);
    assert.ok(Math.round(account.cashISK * 100) >= EMERGENCY_CENTS, "the reserve is still covered by cash");
  } finally { catalog.PROCUREMENT_INPUT_GOODS = inputs; }
});
