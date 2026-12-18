"use strict";
// go1q 74 F1/S3: the orphan read follows the daemon's truncated / next_after_type_id paging. A
// station whose book is cut at 2,000 rows keeps the lowest type IDs, so an orphan above the cut
// (Jita's Liquid Ozone / Strontium rows) is only visible on the next page. RED on fccb73947: the
// sweep reads the first page once and never asks for the rest.
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { createProcurementJournal } = require("../src/space/npc/ambientTraffic/livingProcurementJournal");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");

const { withdrawLegacyBids } = procurement._testing;
const NOW = 1_800_000_000_000;
const FACTION = 500001, CORP = 98190102;
const MAIN = 60003760;
const mainStationPath = require.resolve("../src/_secondary/factionMarkets/mainStation");
require(mainStationPath);
require.cache[mainStationPath].exports = { isMainStation: (stationID) => Number(stationID) === MAIN };

function fixture() {
  // Keeper at type 34 (page one); the orphan is type 36 (above the cut), so only the second page
  // of the station answer holds it.
  const account = { factionID: FACTION, cashISK: 1_000, escrowISK: 834_280, createdAtMs: NOW, updatedAtMs: NOW };
  const keeper = { orderID: "21", corporationID: CORP, stationID: MAIN, systemID: 30000142, typeID: 34,
    price: 2.08, remainingQuantity: 400_000, escrowISK: 832_000, state: "open", createdAtMs: NOW };
  const state = { metrics: {}, procurement: {
    corporations: { [CORP]: { corporationID: CORP, fundingFactionID: FACTION } },
    factions: { [FACTION]: account }, orders: { 21: keeper }, pendingPlacements: {},
  } };
  const remote = new Map([["21", { order_id: "21", source: "living_economy", owner_id: CORP, station_id: MAIN,
    type_id: 34, price: 2.08, vol_remaining: 400_000, vol_entered: 400_000, issued_at: NOW, bid: true }]]);
  remote.set("99", { order_id: "99", source: "living_economy", owner_id: CORP, station_id: MAIN, type_id: 36,
    price: 76, vol_remaining: 30, vol_entered: 30, issued_at: NOW - 1_000_000, bid: true }); // orphan, page two
  const cancelled = new Set();
  const pages = [];
  const call = async (method, args) => {
    if (method === "ListStationOrders") {
      pages.push({ ...args });
      const rows = [...remote.values()].filter((row) => !cancelled.has(String(row.order_id)));
      if (!args.after_type_id) {
        return { buys: rows.filter((row) => row.type_id <= 35), sells: [], truncated: true, next_after_type_id: 35 };
      }
      return { buys: rows.filter((row) => row.type_id > 35), sells: [], truncated: false };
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
  const options = { stations: [{ stationID: MAIN }], checkpoint() {}, reportFailure(_s, _i, error) { throw error; } };
  return { state, account, pages, run: () => withdrawLegacyBids(state, NOW, options, journal, null) };
}

test("orphan paging: a truncated station answer is followed to the page that holds the orphan", async () => {
  const f = fixture();
  const answer = await f.run();
  assert.equal(f.pages.length, 2, "the second page is requested: " + JSON.stringify(f.pages));
  assert.equal(f.pages[0].after_type_id, undefined, "the first page starts at the lowest type IDs");
  assert.equal(f.pages[1].after_type_id, 35, "the cut is passed back as after_type_id");
  assert.equal(answer.stations, 2, "two station reads: " + JSON.stringify(answer));
  assert.equal(answer.adopted, 1, "the page-two orphan is adopted: " + JSON.stringify(answer));
  assert.equal(answer.orphans, 1);
  const orphan = f.state.procurement.orders["99"];
  assert.equal(orphan.adopted, true);
  assert.equal(orphan.state, "cancelled");
  assert.equal(f.state.procurement.orders[21].state, "open");
});
