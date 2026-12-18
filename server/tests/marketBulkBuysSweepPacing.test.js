"use strict";
// go1q 74 F1/R2: the legacy-bid sweep has its own 10-minute cadence, independent of forceReview
// (the pulse is 15 s and the procurement stage forces every review). RED on fccb73947: a second
// forced review 15 s later ran the whole sweep again (8 tracked cancels + 8 station reads per
// pulse, ~40x the design's one pass per 10 min).
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { createProcurementJournal } = require("../src/space/npc/ambientTraffic/livingProcurementJournal");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");

const NOW = 1_800_000_000_000;
const FACTION = 500001, CORP = 98190102;
const MAIN = 60003760, NON_MAIN = 60000002;
// Unit seam: the real resolver needs the SDE, which testEnv withholds. The resolver itself is
// covered by marketOneStationWorld.test.js; here only the sweep's use of isMainStation matters.
const mainStationPath = require.resolve("../src/_secondary/factionMarkets/mainStation");
require(mainStationPath);
require.cache[mainStationPath].exports = { isMainStation: (stationID) => Number(stationID) === MAIN };

function fixture() {
  const account = { factionID: FACTION, cashISK: 1_000, escrowISK: 1_520_000, createdAtMs: NOW, updatedAtMs: NOW };
  const keeper = { orderID: "21", corporationID: CORP, stationID: MAIN, systemID: 30000142, typeID: 36,
    price: 76, remainingQuantity: 20_000, escrowISK: 1_520_000, state: "open", createdAtMs: NOW };
  const state = { metrics: {}, procurement: {
    corporations: { [CORP]: { corporationID: CORP, fundingFactionID: FACTION } },
    factions: { [FACTION]: account }, orders: { 21: keeper }, pendingPlacements: {},
  } };
  const remote = new Map([["21", { order_id: "21", source: "living_economy", owner_id: CORP, station_id: MAIN,
    type_id: 36, price: 76, vol_remaining: 20_000, vol_entered: 20_000, issued_at: NOW, bid: true }]]);
  const cancelled = new Set();
  const calls = [];
  const call = async (method, args) => {
    calls.push({ method, args });
    if (method === "ListStationOrders") {
      return { buys: [...remote.values()].filter((row) => !cancelled.has(String(row.order_id))) };
    }
    if (method === "CancelOrder") { cancelled.add(String(args.order_id)); return {}; }
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "GetOrders") return { buys: [], sells: [] };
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
    accountFor: (p, id) => p.corporations[id]?.fundingFactionID ? p.factions[p.corporations[id].fundingFactionID] : null,
  });
  marketDaemonClient.call = call;
  const options = { stations: [{ stationID: MAIN, systemID: 30000142, regionID: 10000002 }],
    forceReview: true, withdrawLegacyBids: true, checkpoint() {},
    reportFailure(_s, _i, error) { throw error; } };
  // getStockRow: stock far above every target, so the review has no candidate and this row sees
  // only the reconcile + sweep halves of the pulse.
  const review = (nowMs) => procurement.review(state, new Map(), () => ({ quantity: 1_000_000_000 }), () => {}, nowMs, options);
  const stationReads = () => calls.filter((entry) => entry.method === "ListStationOrders").length;
  return { state, account, remote, review, stationReads };
}

test("pacing: two forced 15 s pulses run the sweep once; the next pass is 10 minutes later", async () => {
  const f = fixture();
  await f.review(NOW);
  assert.equal(f.stationReads(), 1, "the first pulse reads the main station once");
  // A sentinel side-station legacy bid: if the sweep runs on the next 15 s pulse it withdraws it.
  f.state.procurement.orders[25] = { orderID: "25", corporationID: CORP, stationID: NON_MAIN, systemID: 30000142,
    typeID: 34, price: 2.08, remainingQuantity: 100, escrowISK: 100, state: "open", createdAtMs: NOW + 1 };
  f.remote.set("25", { order_id: "25", source: "living_economy", owner_id: CORP, station_id: NON_MAIN,
    type_id: 34, price: 2.08, vol_remaining: 100, vol_entered: 100, issued_at: NOW + 1, bid: true });
  f.account.escrowISK += 100;
  await f.review(NOW + 15_000);
  assert.equal(f.stationReads(), 1, "the 15 s pulse does not read the station again");
  assert.equal(f.state.procurement.orders[25].state, "open", "the side-station bid waits for the 10 min pass");
  await f.review(NOW + 600_000);
  assert.equal(f.state.procurement.orders[25].state, "cancelled", "the 10 min pass withdraws it");
});
