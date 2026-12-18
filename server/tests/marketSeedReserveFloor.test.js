"use strict";
// Plan C (b24): the players' quarter on an NPC seed pile is kept by the market program itself.
// A faction purchase asks FillOrder for keep_remaining; a player who buys between the faction's
// re-check and its fill makes the daemon refuse, and the faction's escrow comes back once.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const starter = require("../src/_secondary/factionMarkets/starterVendor");
const log = require("../src/utils/logger");
const proxy = require("../src/services/market/marketProxyService");
const runtimePath = require.resolve("../src/space/npc/ambientTraffic/livingEconomyRuntime");
require(runtimePath);
let currentExchange;
require.cache[runtimePath].exports = { getStationExchange: () => currentExchange };
const employer = EMPLOYERS.find(row => row.specialty === "industry");
const stationID = 60003760, typeID = 34, INITIAL = 24;
const KEEP = starter.seedReserve({ source: "seed", station_id: stationID, type_id: typeID, vol_entered: INITIAL });

let nextOrder = 900;
function fixture({ source = "seed", fill } = {}) {
  const orderID = String(nextOrder++);
  const state = { funds: { factionID: employer.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  const fillRequests = [];
  let credited = 0;
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => state.funds,
    canUseStation: () => true,
    pool: { credit(request) { credited += request.items[0].quantity; return { success: true }; } },
    market: (method, request) => marketDaemonClient.call(method, request),
    purchase: row => proxy.executeFactionPurchase(row) });
  // A living_station sale books the seller side on the exchange; this fixture has no seller row.
  currentExchange = source === "living_station" ? { ...exchange, settleSale: async () => ({}) } : exchange;
  const call = async (method, request) => {
    if (method === "GetOrder") return { order_id: orderID, owner_id: 0, source, state: "open",
      row: { order_id: orderID, station_id: stationID, type_id: typeID, price: 10,
        vol_remaining: INITIAL, vol_entered: INITIAL, bid: false } };
    if (method === "FillOrder") { fillRequests.push(request); return fill(request); }
    throw Error(`unexpected ${method}`);
  };
  const buy = quantity => exchange.buy({ corporationID: employer.corporationID, stationID, typeID,
    quantity, price: 10, orderID, ...(source === "seed" ? { seedOffer: true } : {}) });
  return { state, exchange, fillRequests, call, buy, orderID, credited: () => credited };
}
const committed = request => ({ filled_quantity: request.fill_quantity, vol_remaining: INITIAL - request.fill_quantity,
  price: 10, state: "open" });
async function withDaemon(f, capabilities, body) {
  const original = marketDaemonClient.call, originalCaps = marketDaemonClient._capabilities;
  marketDaemonClient.call = f.call;
  marketDaemonClient._capabilities = capabilities;
  try { await body(); }
  finally {
    marketDaemonClient.call = original;
    marketDaemonClient._capabilities = originalCaps;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
}
const FLOOR_CAPS = ["idempotent-fill-v1", "seed-reserve-floor-v1"];

test("a faction seed purchase asks the daemon to keep the players' quarter", async () => {
  assert.ok(KEEP > 0, "the fixture pile has a reserve");
  const f = fixture({ fill: committed });
  await withDaemon(f, FLOOR_CAPS, async () => {
    const row = await f.buy(3);
    assert.equal(row.status, "settled");
  });
  assert.equal(f.fillRequests.length, 1);
  assert.equal(f.fillRequests[0].keep_remaining, KEEP);
  assert.equal(f.fillRequests[0].expected_price, 10);
  assert.deepEqual([f.state.funds.cashISK, f.state.funds.escrowISK, f.state.funds.spentISK], [970, 0, 30]);
  assert.equal(f.credited(), 3);
});

test("a player fill between the re-check and the fill: the daemon refuses, escrow returns once, skip counted", async () => {
  // GetOrder still shows 24 (24 >= 18 + 6 passes the re-check); a player then bought 4,
  // so the daemon's own floor refuses the 18 before anything moves.
  const f = fixture({ fill: request => { throw Object.assign(
    Error(`order ${request.order_id} reserve floor: 20 remaining, ${KEEP} kept for players`),
    { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false }); } });
  await withDaemon(f, FLOOR_CAPS, async () => {
    await assert.rejects(f.buy(INITIAL - KEEP), /TRADING_QUOTE_CHANGED/);
    const [row] = f.exchange.list();
    assert.equal(row.status, "rejected"); assert.equal(row.reason, "TRADING_QUOTE_CHANGED");
    assert.deepEqual([f.state.funds.cashISK, f.state.funds.escrowISK, f.state.funds.spentISK], [1000, 0, 0]);
    assert.equal(f.credited(), 0, "no goods without a committed fill");
    const skips = f.state.stationTradingBuyingSkips[employer.factionID];
    assert.equal(skips[starter.reserveKind(stationID, typeID)], 1);
    await f.exchange.recover(); await f.exchange.recover();
    assert.equal(f.fillRequests.length, 1, "a rejected purchase is never replayed");
    assert.deepEqual([f.state.funds.cashISK, f.state.funds.escrowISK], [1000, 0], "refunded once");
    assert.equal(skips[starter.reserveKind(stationID, typeID)], 1, "counted once");
  });
});

test("a faction buying a player's sell order sends no floor", async () => {
  const f = fixture({ source: "living_station", fill: committed });
  await withDaemon(f, FLOOR_CAPS, async () => { await f.buy(INITIAL); });
  assert.equal(f.fillRequests.length, 1);
  assert.equal("keep_remaining" in f.fillRequests[0], false);
});

test("an older market program: the floor is still asked for, and its absence is logged once", async () => {
  const warnings = [], originalWarn = log.warn;
  log.warn = message => { warnings.push(String(message)); };
  try {
    for (let round = 0; round < 2; round++) {
      const f = fixture({ fill: committed });
      await withDaemon(f, ["idempotent-fill-v1"], async () => { await f.buy(3); });
      assert.equal(f.fillRequests[0].keep_remaining, KEEP, "harmless to an old daemon; it ignores the field");
    }
  } finally { log.warn = originalWarn; }
  assert.equal(warnings.filter(line => line.includes("seed-reserve-floor-v1")).length, 1);
});
