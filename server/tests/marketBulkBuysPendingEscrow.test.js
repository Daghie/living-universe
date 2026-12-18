"use strict";
// go1q 74 fix2 (FINAL-74-20261206 finding 1, REPRODUCED): a placement whose PlaceOrder reply is lost
// keeps its escrow on the faction account with only a pendingPlacements intent naming it. escrowHeldBy
// counted tracked orders alone, so the same pass' orphan sweep saw that escrow as "unattributed" and
// handed it to an unrelated untracked row; the replay then recorded the escrow again and the later fill
// clamped account escrow at 0, leaving the faction 2,280 ISK it never paid. RED on 31841ba0f
// (902,340 ISK left, 900,060 expected); GREEN once a pending intent's escrow is not unattributed.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const MAIN = 60003760;
// Unit seam: the real resolver needs the SDE, which testEnv withholds. The resolver itself is
// covered by marketOneStationWorld.test.js; here only the sweep's use of isMainStation matters.
const mainStationPath = require.resolve("../src/_secondary/factionMarkets/mainStation");
require(mainStationPath);
require.cache[mainStationPath].exports = { isMainStation: (stationID) => Number(stationID) === MAIN };
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { createProcurementJournal } = require("../src/space/npc/ambientTraffic/livingProcurementJournal");
const factionAccounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const NOW = 1_800_000_000_000, FACTION = 500001, CORP = 98190102;

test("pending escrow: an orphan adoption never claims a lost placement's escrow, so the fill mints nothing", async () => {
  const cash = 1_000_000;
  const account = { factionID: FACTION, cashISK: cash, escrowISK: 0, createdAtMs: NOW, updatedAtMs: NOW,
    spentISK: 0, unitsBought: 0, lastTradingAllowanceDay: Number.MAX_SAFE_INTEGER, fundingEvents: [],
    ledger: { version: 1, openedAtMs: NOW, baseline: { cashCents: cash * 100, escrowCents: 0 },
      sources: {}, sinks: {}, proceedsCents: 0, paymentsCents: 0,
      treasury: { version: 2, rebalancedAtMs: NOW, emergencyCents: 0, profitMarkCents: 0 },
      contributions: { rows: [], totals: { contributionCents: 0 } }, basis: {} } };
  const state = { metrics: { procurementOrdersPlaced: 0, procurementUnitsBought: 0, procurementIskSpent: 0,
    procurementPlayerUnitsBought: 0, procurementPlayerIskSpent: 0 }, procurement: {
    corporations: { [CORP]: { corporationID: CORP, fundingFactionID: FACTION } },
    factions: { [FACTION]: account }, orders: {}, pendingPlacements: {} } };
  let placeFails = true;
  const orphan = { order_id: "99", source: "living_economy", owner_id: CORP, station_id: MAIN, type_id: 36,
    price: 76, vol_remaining: 30, vol_entered: 30, issued_at: NOW - 1_000_000, bid: true };
  const cancelled = new Set();
  const call = async (method, args) => {
    if (method === "PlaceOrder") { if (placeFails) throw Error("market daemon timeout"); return { order_id: "500" }; }
    if (method === "ListStationOrders") return { buys: cancelled.has("99") ? [] : [orphan] };
    if (method === "CancelOrder") { cancelled.add(String(args.order_id)); return {}; }
    if (method === "GetOrder") return { state: cancelled.has(String(args.order_id)) ? "cancelled" : "open",
      row: { vol_remaining: String(args.order_id) === "99" ? 30 : 1_315, bid: true } };
    throw Error("unexpected " + method);
  };
  marketDaemonClient.call = call;
  const journal = createProcurementJournal({ state, call, checkpoint() {}, accountFor: factionAccounts.accountFor });
  const total = () => Math.round((account.cashISK + account.escrowISK) * 100) / 100;
  // 1. A placement whose PlaceOrder reply is lost (timeout): cash -> escrow, intent pending, no daemon row.
  await assert.rejects(journal.place({ owner_id: CORP, station_id: MAIN, type_id: 34, price: 76, quantity: 1_315 },
    { corporationID: CORP, stationID: MAIN, typeID: 34, price: 76, enteredQuantity: 1_315, remainingQuantity: 1_315,
      escrowISK: 99_940, state: "pending", source: "living_economy", createdAtMs: NOW }));
  assert.equal(account.escrowISK, 99_940);
  // 2. The sweep in the same pass must not treat the pending placement's escrow as unattributed: the
  //    untracked orphan is still withdrawn, but with 0 escrow, because the account holds none for it.
  const swept = await procurement._testing.withdrawLegacyBids(state, NOW, { stations: [{ stationID: MAIN }],
    checkpoint() {}, reportFailure(_s, _i, e) { throw e; } }, journal, null);
  console.log("swept", JSON.stringify(swept), "account", account.cashISK, account.escrowISK);
  assert.equal(swept.adopted, 1, "the orphan market row is still withdrawn: " + JSON.stringify(swept));
  assert.equal(account.escrowISK, 99_940, "the pending placement's escrow is not handed to the orphan");
  assert.equal(state.procurement.orders["99"].escrowISK, 0, "nothing was attributed to the orphan");
  assert.equal(account.cashISK, cash - 99_940, "no cash moved to the orphan");
  // 3. Next pulse: the replay finishes the placement and records the same 99,940 once.
  placeFails = false;
  await journal.recover(NOW + 15_000);
  const replayed = state.procurement.orders["500"];
  console.log("replayed", replayed && replayed.escrowISK, "account escrow", account.escrowISK);
  assert.equal(replayed && replayed.escrowISK, 99_940);
  assert.equal(account.escrowISK, 99_940);
  // 4. A seller fills the replayed bid in full: the faction paid exactly 99,940 for goods, nothing minted.
  const fill = procurement.settleFill(state, { orderID: "500", quantity: 1_315, price: 76, sellerKind: "player" }, NOW + 20_000);
  console.log("fill", fill.success, "account", account.cashISK, account.escrowISK, "total", total());
  assert.equal(fill.success, true);
  assert.equal(account.escrowISK, 0);
  assert.equal(total(), cash - 99_940, "faction wallet after paying 99,940 for the fill (no orphan escrow existed)");
});
