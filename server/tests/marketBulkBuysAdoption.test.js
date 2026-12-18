"use strict";
// go1q 74 F1: orphan adoption must skip a market row that matches a pending placement, and must
// log the escrow it cannot attribute instead of minting it. RED on fccb73947: a lost PlaceOrder
// reply leaves a daemon row + intent, and the sweep adopts and cancels it (the later replay then
// records escrow the ledger already released), and a clamped adoption is silent.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { createProcurementJournal } = require("../src/space/npc/ambientTraffic/livingProcurementJournal");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const log = require("../src/utils/logger");

const { withdrawLegacyBids } = procurement._testing;
const NOW = 1_800_000_000_000;
const FACTION = 500001, CORP = 98190102;
const MAIN = 60003760, NON_MAIN = 60000002;
const mainStationPath = require.resolve("../src/_secondary/factionMarkets/mainStation");
require(mainStationPath);
require.cache[mainStationPath].exports = { isMainStation: (stationID) => Number(stationID) === MAIN };

function fixture({ pendingMatch = false } = {}) {
  // The orphan row's escrow (30 x 76 = 2,280) is partly unattributed: the account bucket holds
  // 500 ISK no tracked bid names.
  const account = { factionID: FACTION, cashISK: 1_000, escrowISK: 1_522_780, createdAtMs: NOW, updatedAtMs: NOW };
  const order = (id, extra) => ({ orderID: id, corporationID: CORP, stationID: MAIN, systemID: 30000142,
    typeID: 36, price: 76, remainingQuantity: 30, escrowISK: 2_280, state: "open", createdAtMs: NOW, ...extra });
  const state = { metrics: {}, procurement: {
    corporations: { [CORP]: { corporationID: CORP, fundingFactionID: FACTION } },
    factions: { [FACTION]: account }, orders: {}, pendingPlacements: {},
  } };
  state.procurement.orders[21] = order("21", { remainingQuantity: 20_000, escrowISK: 1_520_000 }); // keeper
  state.procurement.orders[22] = order("22"); // duplicate at the main station
  const pendingOrder = { corporationID: CORP, stationID: MAIN, typeID: 36, price: 76,
    remainingQuantity: 30, escrowISK: 2_280, state: "open", createdAtMs: NOW };
  if (pendingMatch) {
    state.procurement.pendingPlacements["npc-procurement:lost-reply"] = {
      id: "npc-procurement:lost-reply",
      request: { owner_id: CORP, is_corp: true, wallet_division: 1000, station_id: MAIN, type_id: 36,
        price: 76, quantity: 30, min_volume: 1, duration_days: 3_650, range_value: -1, bid: true,
        source: "living_economy" },
      order: pendingOrder,
    };
  }
  const remote = new Map();
  const rowOf = (entry) => ({ order_id: String(entry.orderID), source: "living_economy", owner_id: entry.corporationID,
    station_id: entry.stationID, type_id: entry.typeID, price: entry.price, vol_remaining: entry.remainingQuantity,
    vol_entered: entry.remainingQuantity, issued_at: NOW, bid: true });
  for (const entry of Object.values(state.procurement.orders)) remote.set(String(entry.orderID), rowOf(entry));
  remote.set("99", { order_id: "99", source: "living_economy", owner_id: CORP, station_id: MAIN, type_id: 36,
    price: 76, vol_remaining: 30, vol_entered: 30, issued_at: NOW - 1_000_000, bid: true }); // orphan, untracked
  const cancelled = new Set();
  const call = async (method, args) => {
    if (method === "ListStationOrders") {
      return { buys: [...remote.values()].filter((row) => !cancelled.has(String(row.order_id))) };
    }
    if (method === "CancelOrder") { cancelled.add(String(args.order_id)); return {}; }
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "GetOrder") {
      const row = remote.get(String(args.order_id));
      if (!row) throw Object.assign(Error(`order ${args.order_id} not found`), { code: "MARKET_DAEMON_RPC_REJECTED" });
      return { state: cancelled.has(String(args.order_id)) ? "cancelled" : "open",
        row: { vol_remaining: row.vol_remaining, bid: true, owner_id: row.owner_id,
          type_id: row.type_id, station_id: row.station_id } };
    }
    throw Error("unexpected market call " + method);
  };
  const journal = createProcurementJournal({ state, call, checkpoint() {},
    accountFor: (p, id) => p.corporations[id]?.fundingFactionID ? p.factions[p.corporations[id].fundingFactionID] : null });
  marketDaemonClient.call = call;
  const options = { stations: [{ stationID: MAIN }, { stationID: NON_MAIN }], checkpoint() {},
    reportFailure(_s, _i, error) { throw error; } };
  return { state, account, cancelled, journal, options,
    run: () => withdrawLegacyBids(state, NOW, options, journal, null) };
}

test("adoption: a row matching a pending placement is left to its replay, never adopted and cancelled", async () => {
  const f = fixture({ pendingMatch: true });
  const answer = await f.run();
  assert.equal(answer.duplicates, 1, "the sweep still runs for the rest of the book: " + JSON.stringify(answer));
  assert.equal(answer.adopted, 0, "the pending row is not adopted: " + JSON.stringify(answer));
  assert.equal(f.state.procurement.orders["99"], undefined, "no record is minted for the pending row");
  assert.equal(f.cancelled.has("99"), false, "the pending row is not cancelled");
  assert.equal(f.state.procurement.orders[21].state, "open");
});

test("adoption: a short bucket logs the shortfall and never mints it", async () => {
  const f = fixture();
  const money = (account) => Math.round((account.cashISK + account.escrowISK) * 100) / 100;
  const total = money(f.account);
  const lines = [];
  const originalInfo = log.info;
  log.info = (...args) => { lines.push(args.join(" ")); };
  try {
    const answer = await f.run();
    assert.equal(answer.adopted, 1, "the orphan is adopted: " + JSON.stringify(answer));
    assert.equal(answer.orphans, 1);
  } finally {
    log.info = originalInfo;
  }
  const shortfall = lines.find((line) => /orphan adopt shortfall/.test(line));
  assert.ok(shortfall, "one shortfall line: " + JSON.stringify(lines));
  assert.match(shortfall, /order=99\b/);
  assert.match(shortfall, /shortfall=1780\b/);
  const orphan = f.state.procurement.orders["99"];
  assert.equal(orphan.adopted, true);
  assert.equal(orphan.state, "cancelled");
  assert.equal(f.account.cashISK, 1_000 + 2_280 + 500, "only the attributed 500 ISK returns to cash");
  assert.equal(f.account.escrowISK, 1_520_000, "the keeper's escrow is untouched");
  assert.equal(money(f.account), total, "the 1,780 shortfall is never minted");
});
