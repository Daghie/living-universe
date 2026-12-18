"use strict";
// go1q 74 F1: withdraw legacy faction bids. RED on the base tree: nothing cancels an off-main bid, a
// duplicate at one main station, or an orphan row the economy state never tracked (the live 1-31 unit
// Mexallon rows). Every refund moves escrow to cash on the same faction account, once, and a restart
// cannot repeat it.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const procurement = require("../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { createProcurementJournal } = require("../src/space/npc/ambientTraffic/livingProcurementJournal");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");

const { withdrawLegacyBids } = procurement._testing;
const NOW = 1_800_000_000_000;
const FACTION = 500001, CORP = 98190102;
const MAIN = 60003760, NON_MAIN = 60000002;
// Unit seam: the real resolver needs the SDE, which testEnv withholds. The resolver itself is
// covered by marketOneStationWorld.test.js; here only the sweep's use of isMainStation matters.
const mainStationPath = require.resolve("../src/_secondary/factionMarkets/mainStation");
require(mainStationPath);
require.cache[mainStationPath].exports = { isMainStation: (stationID) => Number(stationID) === MAIN };
let currentCall = null;
marketDaemonClient.call = (method, args) => currentCall(method, args);
const money = (account) => Math.round((account.cashISK + account.escrowISK) * 100) / 100;

function fixture() {
  const account = { factionID: FACTION, cashISK: 1_000, escrowISK: 1_523_196, createdAtMs: NOW, updatedAtMs: NOW };
  const state = { metrics: {}, procurement: {
    corporations: { [CORP]: { corporationID: CORP, fundingFactionID: FACTION } },
    factions: { [FACTION]: account }, orders: {},
  } };
  const order = (id, extra) => ({ orderID: id, corporationID: CORP, stationID: MAIN, systemID: 30000142,
    typeID: 36, price: 76, remainingQuantity: 20_000, escrowISK: 1_520_000, state: "open", createdAtMs: NOW, ...extra });
  state.procurement.orders[20] = order("20", { stationID: NON_MAIN, typeID: 34, price: 2.08, remainingQuantity: 100, escrowISK: 208 });
  state.procurement.orders[21] = order("21"); // keeper: 20,000 Mexallon
  state.procurement.orders[22] = order("22", { remainingQuantity: 30, escrowISK: 2_280 }); // duplicate
  state.procurement.orders[23] = order("23", { typeID: 34, price: 2.08, remainingQuantity: 100, escrowISK: 208 }); // dust
  const remote = new Map();
  const rowOf = (o) => ({ order_id: String(o.orderID), source: "living_economy", owner_id: o.corporationID,
    station_id: o.stationID, type_id: o.typeID, price: o.price, vol_remaining: o.remainingQuantity,
    vol_entered: o.remainingQuantity, issued_at: NOW, bid: true });
  for (const o of Object.values(state.procurement.orders)) remote.set(String(o.orderID), rowOf(o));
  remote.set("99", { order_id: "99", source: "living_economy", owner_id: CORP, station_id: MAIN, type_id: 36,
    price: 76, vol_remaining: 30, vol_entered: 30, issued_at: NOW - 1_000_000, bid: true }); // orphan, untracked
  const cancelled = new Set();
  const calls = [];
  const call = async (method, args) => {
    calls.push(method);
    if (method === "ListStationOrders") return { buys: [...remote.values()].filter((r) => !cancelled.has(String(r.order_id))) };
    if (method === "CancelOrder") { cancelled.add(String(args.order_id)); return {}; }
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "GetOrder") {
      const row = remote.get(String(args.order_id));
      if (!row) throw Object.assign(Error(`order ${args.order_id} not found`), { code: "MARKET_DAEMON_RPC_REJECTED" });
      return { state: cancelled.has(String(args.order_id)) ? "cancelled" : "open",
        row: { vol_remaining: row.vol_remaining, bid: true, owner_id: row.owner_id, type_id: row.type_id, station_id: row.station_id } };
    }
    throw Error("unexpected market call " + method);
  };
  const journal = createProcurementJournal({ state, call, checkpoint() {},
    accountFor: (p, id) => p.corporations[id]?.fundingFactionID ? p.factions[p.corporations[id].fundingFactionID] : null,
  });
  const options = { stations: [{ stationID: MAIN }, { stationID: NON_MAIN }], checkpoint() {}, reportFailure(_s, _i, e) { throw e; } };
  currentCall = call;
  return { state, account, journal, options, cancelled, calls, call,
    run: () => withdrawLegacyBids(state, NOW, options, journal, null) };
}

test("withdraw: off-main, duplicate, dust and one orphan are cancelled; the largest main bid stays", async () => {
  const f = fixture();
  assert.ok(NON_MAIN, "a real non-main Jita station exists in the reference data");
  assert.equal(money(f.account), 1_524_196);
  const answer = await f.run();
  assert.equal(answer.offMain, 1);
  assert.equal(answer.duplicates, 1, "one extra Mexallon bid");
  assert.equal(answer.dust, 1, "the 100-unit Tritanium bid is below the 250k ISK floor");
  assert.equal(answer.stations, 1, "one main station read: " + JSON.stringify(answer));
  assert.equal(answer.adopted, 1, "the untracked market row is adopted, then cancelled: " + JSON.stringify(answer));
  assert.equal(answer.orphans, 1);
  assert.equal(f.state.procurement.orders[21].state, "open", "the 20,000-unit keeper stays");
  assert.equal(f.state.procurement.orders[20].state, "cancelled");
  assert.equal(f.state.procurement.orders[22].state, "cancelled");
  assert.equal(f.state.procurement.orders[23].state, "cancelled");
  const orphan = f.state.procurement.orders["99"];
  assert.equal(orphan.state, "cancelled");
  assert.equal(orphan.adopted, true);
  assert.equal(orphan.escrowISK, 0, "the adopted escrow is released once");
  assert.equal(f.account.escrowISK, 1_520_000, "only the keeper's escrow remains");
  assert.equal(money(f.account), 1_524_196, "cash + escrow unchanged by every withdraw");
  assert.equal(f.cancelled.has("99"), true);
});

test("withdraw is idempotent: a second pass cancels nothing and the ledger does not move", async () => {
  const f = fixture();
  await f.run();
  const before = { cash: f.account.cashISK, escrow: f.account.escrowISK };
  const second = await f.run();
  assert.equal(second.cancelled, 0);
  assert.equal(f.account.cashISK, before.cash);
  assert.equal(f.account.escrowISK, before.escrow);
  assert.equal(f.state.procurement.orders[21].state, "open");
});

test("conservation: withdraw and an expiry cancel leave cash + escrow unchanged across a restart", async () => {
  const f = fixture();
  const total = money(f.account);
  await f.run();
  assert.equal(money(f.account), total, "withdraw conserves");
  f.state.procurement.orders[30] = { ...f.state.procurement.orders[21], orderID: "30", remainingQuantity: 30,
    escrowISK: 2_280, expiresAtMs: NOW - 1, state: "open", createdAtMs: NOW };
  f.account.cashISK -= 2_280;
  f.account.escrowISK += 2_280;
  const accountFor = (p, id) => p.corporations[id]?.fundingFactionID ? p.factions[p.corporations[id].fundingFactionID] : null;
  await createProcurementJournal({ state: f.state, call: f.call, checkpoint() {}, orderExpiry: () => true, accountFor })
    .recover(NOW);
  assert.equal(money(f.account), total, "expiry conserves");
  const restarted = structuredClone(f.state);
  await createProcurementJournal({ state: restarted, call: f.call, checkpoint() {}, orderExpiry: () => true, accountFor })
    .recover(NOW + 1);
  assert.equal(money(restarted.procurement.factions[FACTION]), total, "a restart refunds nothing twice");
});

test("boot: a cancel interrupted after the state save is finished by recover, once", async () => {
  const f = fixture();
  f.state.procurement.orders[24] = { ...f.state.procurement.orders[21], orderID: "24", remainingQuantity: 30,
    escrowISK: 2_280, state: "cancelling", createdAtMs: NOW };
  f.account.escrowISK += 2_280;
  await f.journal.recover(NOW);
  assert.equal(f.state.procurement.orders[24].state, "cancelled");
  assert.equal(f.state.procurement.orders[24].escrowISK, 0);
  const after = { cash: f.account.cashISK, escrow: f.account.escrowISK };
  await f.journal.recover(NOW + 1_000);
  assert.deepEqual({ cash: f.account.cashISK, escrow: f.account.escrowISK }, after, "no second refund");
});
