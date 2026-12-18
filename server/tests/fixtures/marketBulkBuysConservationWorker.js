"use strict";

// go1q 74 F1/R1 world fixture: one process per phase, a REAL economy store on disk between them.
// Phase "withdraw" writes a faction account with a tracked book (keeper, side-station bid,
// duplicate, dust, a due legacy bid) and an untracked legacy row whose escrow only partly fills
// the account's unattributed bucket, runs the sweep, then the expiry recovery. Phase "restart"
// reads the same store cold, runs recovery and the sweep again, and proves nothing was refunded
// twice. Both phases print a RESULT= receipt for the parent test.

require("../helpers/testEnv")({ livingEconomy: true });
const assert = require("node:assert/strict");
const reference = require("../helpers/referenceData").linkWorldData();
assert.equal(reference.available, true, reference.reason);
const economyStore = require("../../src/space/npc/ambientTraffic/livingEconomyState");
const procurementModule = require("../../src/space/npc/ambientTraffic/livingEconomyProcurement");
const { createProcurementJournal } = require("../../src/space/npc/ambientTraffic/livingProcurementJournal");
const accounts = require("../../src/space/npc/ambientTraffic/livingFactionAccounts");
const worldData = require("../../src/space/worldData");
const mainStation = require("../../src/_secondary/factionMarkets/mainStation");
const { marketDaemonClient } = require("../../src/services/market/marketDaemonClient");

const action = process.argv[2];
const NOW = 1_800_000_000_000;
// Past the sweep's own 600 s cadence, so the restart phase can run a second real pass.
const LATER_MS = 700_000;
const FACTION = 500001, CORP = 98190102;

// Two NPC stations of one system whose resolved MAIN station is one of them: the sweep reads only
// main stations, and the side-station tracked bid below must be a real non-main station.
function pickStations() {
  const bySystem = new Map();
  for (const station of worldData.getStations()) {
    const systemID = Number(station.solarSystemID);
    const stationID = Number(station.stationID);
    if (!(systemID > 0) || !(stationID > 0)) continue;
    const list = bySystem.get(systemID) || [];
    list.push(stationID);
    bySystem.set(systemID, list);
  }
  for (const [systemID, ids] of bySystem) {
    const mainID = Number(mainStation.mainStationIDForSystem(systemID));
    if (!(mainID > 0) || !ids.includes(mainID)) continue;
    const sideID = ids.find((id) => id !== mainID);
    if (sideID) return { systemID, mainID, sideID };
  }
  throw new Error("no two-station system with a resolved main station in the reference data");
}

const money = (value) => Math.round(Number(value || 0) * 100) / 100;
function totals(state) {
  const account = state.procurement.factions[FACTION];
  const openEscrowISK = money(Object.values(state.procurement.orders)
    .filter((order) => String(order.state || "") === "open")
    .reduce((sum, order) => sum + Number(order.escrowISK || 0), 0));
  const cashISK = money(account.cashISK), escrowISK = money(account.escrowISK);
  return { cashISK, escrowISK, openEscrowISK, total: money(cashISK + escrowISK) };
}
function orderStates(state) {
  return Object.fromEntries(Object.entries(state.procurement.orders)
    .map(([id, order]) => [id, { state: order.state, escrowISK: money(order.escrowISK), adopted: order.adopted === true }]));
}

let state = null;
function checkpoint() {
  const written = economyStore.writeState(state, { force: true, fullRewrite: true });
  assert.equal(written.success, true, `economy state write: ${JSON.stringify(written)}`);
  const flushed = economyStore.flushDurably();
  assert.equal(flushed.success, true, `economy state flush: ${JSON.stringify(flushed)}`);
}

function buildState({ mainID, sideID, systemID }) {
  const state = economyStore.buildDefaultState();
  state.createdAtMs = NOW;
  state.updatedAtMs = NOW;
  const order = (orderID, extra) => ({
    orderID, corporationID: CORP, stationID: mainID, systemID, typeID: 36, typeName: "Mexallon",
    price: 76, enteredQuantity: 20_000, remainingQuantity: 20_000, escrowISK: 1_520_000,
    state: "open", source: "living_economy", createdAtMs: NOW - 50_000_000, updatedAtMs: NOW - 50_000_000,
    expiresAtMs: NOW + 100 * 86_400_000, ...extra,
  });
  state.procurement = {
    lastReviewAtMs: 0, lastReviewAtMsByRegion: {},
    corporations: { [CORP]: { corporationID: CORP, fundingFactionID: FACTION } },
    // 1,822,696 escrowed by the tracked bids + 500 the account holds but no bid names. The
    // untracked legacy row wants 2,280 (30 x 76); adoption clamps it to the 500 and logs 1,780.
    factions: { [FACTION]: { factionID: FACTION, cashISK: 1_000, escrowISK: 1_823_196,
      createdAtMs: NOW, updatedAtMs: NOW } },
    orders: {
      9001: order("9001"),
      9002: order("9002", { stationID: sideID, typeID: 34, typeName: "Tritanium", price: 2.08,
        enteredQuantity: 100, remainingQuantity: 100, escrowISK: 208 }),
      9003: order("9003", { enteredQuantity: 30, remainingQuantity: 30, escrowISK: 2_280 }),
      9004: order("9004", { typeID: 34, typeName: "Tritanium", price: 2.08,
        enteredQuantity: 100, remainingQuantity: 100, escrowISK: 208 }),
      9005: order("9005", { typeID: 35, typeName: "Pyerite", price: 15, escrowISK: 300_000,
        expiresAtMs: NOW - 1, legacyDuration: true }),
    },
    pendingPlacements: {},
  };
  return state;
}

function makeDaemon(current) {
  const remote = new Map();
  const cancelled = new Set();
  for (const order of Object.values(current.procurement.orders)) {
    if (String(order.state || "") !== "open") continue;
    remote.set(String(order.orderID), {
      order_id: String(order.orderID), source: "living_economy", owner_id: order.corporationID,
      station_id: order.stationID, type_id: order.typeID, price: order.price,
      vol_remaining: order.remainingQuantity, vol_entered: order.enteredQuantity,
      issued_at: order.createdAtMs, bid: true,
    });
  }
  if (action === "withdraw") {
    // An untracked legacy row at the main station: the 22-23 Nov Mexican-style leftover.
    remote.set("9099", { order_id: "9099", source: "living_economy", owner_id: CORP,
      station_id: current.procurement.orders[9001].stationID, type_id: 36, price: 76,
      vol_remaining: 30, vol_entered: 30, issued_at: NOW - 50_000_000, bid: true });
  }
  const calls = [];
  const call = async (method, args) => {
    calls.push({ method, args });
    if (method === "ListStationOrders") {
      return { buys: [...remote.values()].filter((row) => !cancelled.has(String(row.order_id))),
        sells: [], truncated: false };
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
  return { call, calls };
}

async function run() {
  const { mainID, sideID, systemID } = pickStations();
  if (action === "withdraw") {
    state = buildState({ mainID, sideID, systemID });
    checkpoint(); // the fixture reaches the store before any daemon call
  } else {
    state = economyStore.readState({ strict: true }); // the cold restart: only what the store holds
  }
  const daemon = makeDaemon(state);
  marketDaemonClient.call = daemon.call;
  const journal = createProcurementJournal({
    state, checkpoint, call: daemon.call, accountFor: accounts.accountFor, reportFailure() {},
    orderExpiry: () => true,
  });
  const options = {
    stations: [{ stationID: mainID, systemID }, { stationID: sideID, systemID }],
    checkpoint, reportFailure() {},
  };
  const before = totals(state);

  if (action === "withdraw") {
    const swept = await procurementModule._testing.withdrawLegacyBids(state, NOW, options, journal, null);
    const afterWithdraw = totals(state);
    assert.equal(afterWithdraw.total, before.total, "withdraw conserves the faction wallet + escrow");
    assert.equal(afterWithdraw.escrowISK, afterWithdraw.openEscrowISK, "every open escrow is attributed");
    assert.equal(swept.offMain, 1, "the side-station tracked bid is withdrawn: " + JSON.stringify(swept));
    assert.equal(swept.duplicates, 1, "the duplicate is withdrawn");
    assert.equal(swept.dust, 1, "the dust bid is withdrawn");
    assert.equal(swept.adopted, 1, "the untracked legacy row is adopted");
    assert.equal(state.procurement.orders[9001].state, "open", "the single healthy main bid stays");
    assert.equal(state.procurement.orders[9002].state, "cancelled");
    assert.equal(state.procurement.orders[9003].state, "cancelled");
    assert.equal(state.procurement.orders[9004].state, "cancelled");
    assert.equal(state.procurement.orders[9099].state, "cancelled");
    assert.equal(state.procurement.orders[9099].escrowISK, 0, "the adopted row released its clamped 500 once");

    await journal.recover(NOW);
    const afterExpiry = totals(state);
    assert.equal(afterExpiry.total, before.total, "expiry conserves the faction wallet + escrow");
    assert.equal(state.procurement.orders[9005].state, "cancelled", "the due legacy bid expires through the journal");
    assert.equal(state.procurement.orders[9005].escrowISK, 0);
    assert.equal(afterExpiry.escrowISK, afterExpiry.openEscrowISK);
    checkpoint();
    console.log(`RESULT=${JSON.stringify({ action, mainID, sideID, before, afterWithdraw, afterExpiry,
      orders: orderStates(state) })}`);
    return;
  }

  // The restart: nothing closed may still hold escrow, and the second pass must move no money.
  for (const [id, order] of Object.entries(state.procurement.orders)) {
    if (String(order.state || "") === "open") continue;
    assert.equal(money(order.escrowISK), 0, `closed order ${id} holds no escrow after the restart`);
  }
  await journal.recover(NOW + LATER_MS);
  await procurementModule._testing.withdrawLegacyBids(state, NOW + LATER_MS, options, journal, null);
  const after = totals(state);
  assert.equal(after.total, before.total, "a restart refunds nothing twice");
  assert.equal(after.cashISK, before.cashISK, "the restart pays no second refund into cash");
  assert.equal(after.escrowISK, before.escrowISK, "the restart holds the same escrow");
  assert.equal(state.procurement.orders[9001].state, "open");
  console.log(`RESULT=${JSON.stringify({ action, before, after, orders: orderStates(state) })}`);
}

run().then(() => require("../../src/gameStore").shutdown("market-bulkbuys-conservation-fixture"))
  .catch((error) => { console.error(error); process.exitCode = 1; });
