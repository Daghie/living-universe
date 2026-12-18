"use strict";
// #379 (b22 C1b): a sell that ends with nothing sold because a faction bid refused it tells the
// player once and logs once per order per hour. A sell that did fill sends no refusal message.
// Nothing is moved or paid by the refusal itself.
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
const wallets = require(path.join(__dirname, "../src/services/account/walletState"));
const log = require(path.join(__dirname, "../src/utils/logger"));

const STATION = 60000004;
let SELLER = 140000100, NEXT_ID = 1000;

// bids: [{ id, tracked }] in book order
async function sell(bids, { breakState = false } = {}) {
  SELLER += 1;
  const state = store.buildDefaultState();
  state.procurement.corporations[1] = { cashISK: 800, escrowISK: 200, spentISK: 0, unitsBought: 0 };
  for (const bid of bids.filter((b) => b.tracked)) {
    state.procurement.orders[bid.id] = { orderID: bid.id, corporationID: 1, stationID: STATION, typeID: 34,
      state: "open", price: 10, remainingQuantity: 20, escrowISK: 200 };
  }
  if (breakState) {
    Object.defineProperty(state.procurement, "orders", { get() { throw new Error("state exploded"); }, configurable: true });
  }
  runtime._testing.setRuntimeStateForTest(state);
  assert.equal(characters.writeCharacterRecord(SELLER, { characterID: SELLER, name: "Seller", balance: 100,
    corporationID: 1000001, stationID: STATION, solarSystemID: 30002780 }).success, true);
  const granted = items.grantItemToCharacterLocation(SELLER, STATION, items.ITEM_FLAGS.HANGAR, 34, 5);
  assert.equal(granted.success, true);
  const sourceItemID = granted.data.items[0].itemID;
  const original = marketDaemonClient.call, orig = { ...custody }, infoOrig = log.info;
  const calls = [], notices = [], lines = [], moves = [];
  log.info = (...args) => { lines.push(args.join(" ")); };
  marketDaemonClient.call = async (method) => {
    calls.push(method);
    if (method === "GetOrders") {
      return { sells: [], buys: bids.map((b) => ({ order_id: b.id, source: "living_economy", price: 10,
        vol_remaining: 20, min_volume: 1, station_id: STATION, range: -1 })) };
    }
    if (method === "FillOrder") return { filled_quantity: 5, vol_remaining: 15, state: "open", price: 10 };
    if (method === "GetOrder") return { source: "living_economy", row: { vol_remaining: 15 }, state: "open" };
    if (method === "AdjustSeedStock" || method === "RecordTrade") return { applied: true, station_id: STATION, type_id: 34, quantity: 5, price: 10 };
    throw new Error(`unexpected daemon call ${method}`);
  };
  const stub = (name) => { custody[name] = (cmd) => { moves.push(name); return name === "reserveSeedItem"
    ? { success: true, data: { item: { ...cmd.item, locationID: 66000001 } }, changes: [] } : { success: true }; }; };
  ["reserveSeedItem", "consumeSeedItem", "releaseSeedItem"].forEach(stub);
  const session = { sendNotification: (...args) => notices.push(args) };
  try {
    const result = await proxy.__testHooks.matchBuyOrdersForSeller({
      session, sellerCharacterID: SELLER, regionID: 10000033, stationID: STATION, solarSystemID: 30002780,
      typeID: 34, minimumPrice: 1, requestedQuantity: 5, sourceItemID });
    return { result, calls, notices, lines, moves, balance: wallets.getCharacterWallet(SELLER).balance };
  } finally {
    log.info = infoOrig; marketDaemonClient.call = original; Object.assign(custody, orig);
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
}
const refusalLines = (lines, id) => lines.filter((l) => l.includes("refused sell into untracked faction bid") && l.includes(`order=${id} `));

test("refused-only sell: one message, one log line, goods and wallet unchanged", async () => {
  const r = await sell([{ id: "3601", tracked: false }]);
  assert.equal(r.result.soldQuantity, 0);
  assert.deepEqual(r.calls, ["GetOrders"], "no FillOrder");
  assert.deepEqual(r.moves, [], "no item moved");
  assert.equal(r.balance, 100);
  assert.equal(r.notices.length, 1);
  assert.equal(r.notices[0][0], "OnRemoteMessage");
  assert.equal(r.notices[0][2][0], "CustomNotify");
  const lines = refusalLines(r.lines, "3601");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /reason=PROCUREMENT_ORDER_NOT_TRACKED/);
  assert.match(lines[0], new RegExp(`char=${SELLER} type=34`));
});

test("a second identical sell within the hour: message again, log not repeated", async () => {
  const first = await sell([{ id: "3602", tracked: false }]);
  const second = await sell([{ id: "3602", tracked: false }]);
  assert.equal(first.notices.length, 1);
  assert.equal(second.notices.length, 1, "the player is told every time");
  assert.equal(refusalLines(first.lines, "3602").length, 1);
  assert.equal(refusalLines(second.lines, "3602").length, 0, "log suppressed inside the hour");
});

test("two refused bids in one sell: one message", async () => {
  const r = await sell([{ id: "3603", tracked: false }, { id: "3604", tracked: false }]);
  assert.equal(r.notices.length, 1);
});

test("mixed sell: another bid fills, so no refusal message (the skip is still logged)", async () => {
  const r = await sell([{ id: "3605", tracked: false }, { id: "3606", tracked: true }]);
  assert.equal(r.result.soldQuantity, 5, "the tracked bid filled");
  assert.equal(r.notices.length, 0);
  assert.equal(refusalLines(r.lines, "3605").length, 1);
});

test("control: only a tracked bid: sells, no message, no refusal log", async () => {
  const r = await sell([{ id: "3607", tracked: true }]);
  assert.equal(r.result.soldQuantity, 5);
  assert.equal(r.notices.length, 0);
  assert.equal(r.lines.filter((l) => l.includes("refused sell")).length, 0);
});

test("validation THROWS: existing warn + skip unchanged (no refusal log, no player message, nothing moved)", async () => {
  const warnOrig = log.warn, warns = [];
  log.warn = (...args) => { warns.push(args.join(" ")); };
  try {
    const r = await sell([{ id: "3608", tracked: true }], { breakState: true });
    assert.equal(r.result.soldQuantity, 0);
    assert.deepEqual(r.calls, ["GetOrders"]);
    assert.deepEqual(r.moves, []);
    assert.equal(r.notices.length, 0);
    assert.equal(refusalLines(r.lines, "3608").length, 0);
    assert.ok(warns.some((l) => l.includes("Living-economy fill validation failed for order 3608") && l.includes("state exploded")), warns.join("|"));
  } finally { log.warn = warnOrig; }
});
