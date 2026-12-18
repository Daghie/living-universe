"use strict";
// go1q 74 (owner 6 Dec 2026): raw-material procurement bids buy in lots, not dust. RED on the base
// tree: a 7,000-unit Mexallon shortage placed 7,000 (now one 20,000 lot), a 30-unit war demand placed
// 30 (now one lot), and a wallet that could only afford 26 units placed a 26-unit bid (now skipped).
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const { stationView } = require("../src/_secondary/mineralReservePolicy");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");

const { minimumLot, bulkQuantity } = procurement._testing;
const owner = EMPLOYERS.find(e => e.specialty === "industry");
const NOW = 1_800_000_000_000;
const base = { ...owner, stationID: 60003760, systemID: 30000142, regionID: 10000002, factionResourceAccess: true };
const mexallon = catalog.getGood(36);

function fixture({ stock = 0, cash = 10_000_000_000, priority = null, secondStationID = 0 } = {}) {
  const bases = [{ ...base, working: { 36: 40_000 }, quantities: { 36: 40_000 } }];
  if (secondStationID > 0) {
    bases.push({ ...base, stationID: secondStationID, working: { 36: 40_000 }, quantities: { 36: 40_000 } });
  }
  const policy = { revision: 1, factions: [{ factionID: owner.factionID, bases }] };
  const view = stationView(base, policy);
  const views = bases.map((row) => stationView({ ...base, stationID: row.stationID }, policy));
  const placed = [];
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async (method, input) => {
    if (method === "GetOrders") return { buys: [], sells: [] };
    if (method === "PlaceOrder") { placed.push(input); return { order_id: String(101 + placed.length) }; }
    if (method === "ListStationOrders") return { buys: [] };
    if (method === "GetOrder") return { state: "open", row: { vol_remaining: input.quantity || 0, bid: true } };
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
  const run = () => procurement.review(state, new Map(), () => ({ quantity: stock }), () => {}, NOW, {
    stations: views, forceReview: true, checkpoint() {}, reportFailure(_s, _i, error) { throw error; },
    priorityRequirements: priority ? [{ stationID: view.stationID, corporationID: owner.corporationID, typeID: 36,
      remainingQuantity: priority, demandCreatedAtMs: NOW - 100 * 3_600_000 }] : [],
  });
  return { run, placed, state, restore: () => { marketDaemonClient.call = original; } };
}

test("lot: the catalog shipment and the class floors set one Mexallon lot; a smaller shortage rounds up", () => {
  const lot = minimumLot(mexallon, 76);
  assert.equal(lot, 20_000, "Mexallon shipment 20,000 > 250k ISK floor 3,290");
  assert.equal(bulkQuantity(7_000, 40_000, lot), 20_000);
  assert.equal(bulkQuantity(30, 40_000, lot), 20_000, "no 30-unit bid");
  assert.equal(bulkQuantity(19_000, 40_000, lot), 20_000, "never above the station target");
  assert.equal(bulkQuantity(30_000, 40_000, lot), 40_000, "two lots fill the target exactly");
  assert.equal(minimumLot(catalog.getGood(34), 2.08), 120_193, "Tritanium: the 250k ISK floor, not dust");
  assert.equal(minimumLot(catalog.getGood(40), 3_140), 400, "Megacyte: its 400-unit shipment, the 250k floor is 80");
  assert.equal(bulkQuantity(500, 800, 400), 800, "Megacyte target 800 caps the rounded lot");
});

test("review: a 7,000-unit Mexallon shortage places one 20,000 lot (base placed 7,000)", async () => {
  const f = fixture({ stock: 33_000 });
  try {
    await f.run();
    assert.equal(f.placed.length, 1);
    assert.equal(f.placed[0].quantity, 20_000);
    assert.equal(f.placed[0].price, 76, "empty book prices at the anchor");
  } finally { f.restore(); }
});

test("review: a 30-unit war demand still buys one lot, never a 30-unit bid (base placed 30)", async () => {
  const f = fixture({ priority: 30 });
  try {
    await f.run();
    assert.equal(f.placed.length, 1);
    assert.equal(f.placed[0].quantity, 20_000);
  } finally { f.restore(); }
});

test("review: a wallet that can only afford 26 units skips the bid instead of placing dust", async () => {
  const f = fixture({ stock: 33_000, cash: 10_000 });
  try {
    await f.run();
    assert.equal(f.placed.length, 0, "no 26-unit Mexallon bid");
  } finally { f.restore(); }
});

test("review: the 25% per-review cap binds the second candidate (score: first bid takes the 20% share)", async () => {
  // 500,000 ISK: the first candidate's ordinary 20% share is 100,000 (1,315 units at 76), leaving
  // only 25,000 of the 125,000 review room; the second candidate clamps below the 400-unit class
  // floor and is skipped. With REVIEW_BUDGET_SHARE removed both candidates place 1,315-unit bids.
  const f = fixture({ stock: 33_000, cash: 500_000, secondStationID: 60003761 });
  try {
    const answer = await f.run();
    assert.equal(f.placed.length, 1, "one bid in the review: " + JSON.stringify(answer));
    assert.equal(f.placed[0].quantity, 1_315, "the first candidate's 20% routine share");
    assert.equal(f.placed[0].station_id, 60003760);
  } finally { f.restore(); }
});
