"use strict";
// Port 261108.1, Market G2 required row R1. Stock split the seller loop's player-bid block into
// "fetch the order, treat an NPC-corporation owner as NPC demand" and "read the buyer's escrow".
// LU keys the same path on npcCounterpartyOrder (seed + living-economy bids). Three counterparties:
//   (a) a living-economy bid takes LU's procurement path: never fetched as a player order, no escrow;
//   (b) a bid owned by an NPC corporation (the AIR tutorial's ore buyer) takes the seed path:
//       no escrow, and no phantom-bid reservation (it is not a system-funded seed row);
//   (c) a player bid reads its escrow (with none, the bid is skipped, nothing sold).
// Mutant: drop `npcCounterpartyOrder = isSeedBuyOrder` -> (b) skips (escrow) instead of selling;
// fetch living-economy bids as player orders -> (a) RED.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const custody = require(path.join(__dirname, "../src/services/inventory/marketItemCustody"));
const runtime = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const store = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const items = require(path.join(__dirname, "../src/services/inventory/itemStore"));
const characters = require(path.join(__dirname, "../src/services/character/characterState"));
const saleHook = require(path.join(__dirname, "../src/_secondary/phantomBids/saleHook"));

const STATION = 60000004;
const NPC_CORP = 1000125;
let SELLER = 140000300;

async function sell(bid) {
  SELLER += 1;
  const state = store.buildDefaultState();
  state.procurement.corporations[1] = { cashISK: 800, escrowISK: 200, spentISK: 0, unitsBought: 0 };
  if (bid.source === "living_economy") {
    state.procurement.orders[bid.id] = { orderID: bid.id, corporationID: 1, stationID: STATION, typeID: 34,
      state: "open", price: 10, remainingQuantity: 20, escrowISK: 200 };
  }
  runtime._testing.setRuntimeStateForTest(state);
  assert.equal(characters.writeCharacterRecord(SELLER, { characterID: SELLER, name: "Seller", balance: 100,
    corporationID: 1000001, stationID: STATION, solarSystemID: 30002780 }).success, true);
  const granted = items.grantItemToCharacterLocation(SELLER, STATION, items.ITEM_FLAGS.HANGAR, 34, 5);
  assert.equal(granted.success, true);
  const sourceItemID = granted.data.items[0].itemID;
  const original = marketDaemonClient.call, orig = { ...custody }, beginOrig = saleHook.beginSale;
  const calls = [], phantom = [];
  saleHook.beginSale = (args) => { phantom.push(args.buyOrder && args.buyOrder.order_id);
    return beginOrig(args); };
  marketDaemonClient.call = async (method, args) => {
    calls.push(method);
    if (method === "GetOrders") {
      return { sells: [], buys: [{ order_id: bid.id, source: bid.source, price: 10, vol_remaining: 20,
        min_volume: 1, station_id: STATION, range: -1 }] };
    }
    if (method === "GetOrder") {
      return { order_id: bid.id, owner_id: bid.ownerID || 0, is_corp: false, source: bid.source,
        row: { vol_remaining: 15, price: 10 }, state: "open" };
    }
    if (method === "FillOrder") return { filled_quantity: 5, vol_remaining: 15, state: "open", price: 10 };
    if (method === "AdjustSeedStock" || method === "RecordTrade") return { applied: true, station_id: STATION, type_id: 34, quantity: 5, price: 10 };
    throw new Error(`unexpected daemon call ${method} ${JSON.stringify(args)}`);
  };
  const stub = (name) => { custody[name] = (cmd) => name === "reserveSeedItem"
    ? { success: true, data: { item: { ...cmd.item, locationID: 66000001 } }, changes: [] } : { success: true }; };
  ["reserveSeedItem", "consumeSeedItem", "releaseSeedItem"].forEach(stub);
  try {
    const result = await proxy.__testHooks.matchBuyOrdersForSeller({
      session: { sendNotification() {} }, sellerCharacterID: SELLER, regionID: 10000033, stationID: STATION,
      solarSystemID: 30002780, typeID: 34, minimumPrice: 1, requestedQuantity: 5, sourceItemID });
    return { result, calls, phantom };
  } finally {
    marketDaemonClient.call = original; Object.assign(custody, orig); saleHook.beginSale = beginOrig;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
}

test("(a) a living-economy bid fills through procurement, is never fetched as a player order", async () => {
  const r = await sell({ id: "3701", source: "living_economy" });
  assert.equal(r.result.soldQuantity, 5);
  assert.ok(r.calls.includes("FillOrder"));
  assert.equal(r.calls.includes("GetOrder"), false, "no player-order fetch, no escrow branch");
  assert.deepEqual(r.phantom, [], "not a phantom seed bid");
});

test("(b) an NPC-corporation bid takes the seed path: no escrow, no phantom reservation", async () => {
  const r = await sell({ id: "3702", source: "player", ownerID: NPC_CORP });
  assert.equal(r.calls[1], "GetOrder", "the owner is read to recognise NPC demand");
  assert.equal(r.result.soldQuantity, 5, "sold through the seed saga rather than skipped for missing escrow");
  assert.ok(r.calls.includes("FillOrder"));
  assert.deepEqual(r.phantom, [], "never charged to the phantom-bid caps");
});

test("(c) a player bid reads its escrow: with none recorded the bid is skipped and nothing moves", async () => {
  const r = await sell({ id: "3703", source: "player", ownerID: 140000999 });
  assert.equal(r.result.soldQuantity, 0);
  assert.deepEqual(r.calls, ["GetOrders", "GetOrder"], "no fill without the buyer's escrow");
  assert.deepEqual(r.phantom, []);
});
