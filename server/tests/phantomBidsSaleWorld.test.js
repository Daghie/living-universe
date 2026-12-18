"use strict";
require("./helpers/testEnv")();

// Phantom bids: a real sale through the market proxy's seed-buy saga (stock code, real wallets and
// inventory in the throwaway store), against a stateful daemon double and the real phantom ledger.
// Plan section 0.10 item 4 (JS half; the real Rust daemon runs in the end batch).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { DAY, makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("./helpers/phantomBidsFixture");

const src = path.join(__dirname, "../src");
const base = path.join(src, "_secondary/phantomBids");
const { normalizePolicy } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));
const saleHook = require(path.join(base, "saleHook"));
const { marketDaemonClient } = require(path.join(src, "services/market/marketDaemonClient"));
const proxy = require(path.join(src, "services/market/marketProxyService"));
const items = require(path.join(src, "services/inventory/itemStore"));
const characters = require(path.join(src, "services/character/characterState"));
const wallets = require(path.join(src, "services/account/walletState"));
const { computeSalesTaxAmount, getMarketContext } = require(path.join(src, "services/market/marketRules"));

const STATION = 60000004;
const TYPE = 34;
const silent = { info() {}, warn() {}, err() {}, debug() {} };
let nextCharacter = 90100001;

function seller(quantity) {
  const characterID = nextCharacter++;
  assert.equal(characters.writeCharacterRecord(characterID, { characterID, name: `Seller ${characterID}`, balance: 0,
    corporationID: 1000001, stationID: STATION, solarSystemID: 30002780 }).success, true);
  const grant = items.grantItemToOwnerLocation(characterID, STATION, items.ITEM_FLAGS.HANGAR,
    { typeID: TYPE, name: "Tritanium", categoryID: 4, groupID: 18, volume: 0.01 }, quantity);
  assert.equal(grant.success, true);
  const itemID = grant.data.items[0].itemID;
  return { characterID, itemID };
}

function held(characterID) {
  return items.listContainerItems(characterID, STATION, items.ITEM_FLAGS.HANGAR)
    .filter((item) => item.typeID === TYPE).reduce((sum, item) => sum + item.stacksize, 0);
}

// Daemon double: one phantom bid row, FillOrder decrements it, everything else is refused.
function bidDaemon({ price = 10, quantity = 1000 } = {}) {
  const row = { order_id: "P1", price, quantity };
  const fills = [];
  const seen = new Set();
  return {
    row, fills,
    async call(method, request) {
      if (method === "GetOrders") {
        return { buys: row.quantity > 0 ? [{ order_id: row.order_id, source: "seed", seed_source: "phantom", price: row.price,
          vol_remaining: row.quantity, min_volume: 1, station_id: STATION, range: -1 }] : [], sells: [] };
      }
      if (method === "FillOrder") {
        if (!seen.has(request.idempotency_key)) {
          seen.add(request.idempotency_key);
          const filled = Math.min(request.fill_quantity, row.quantity);
          row.quantity -= filled;
          fills.push({ ...request, filled });
        }
        return { filled_quantity: request.fill_quantity, vol_remaining: row.quantity, price: row.price, state: row.quantity ? "open" : "filled" };
      }
      if (method === "RecordTrade") return {};
      throw new Error(`unexpected daemon method ${method}`);
    },
  };
}

function phantomService(policyOverrides = {}) {
  const policy = normalizePolicy({ enabled: true, playerDailyCapIsk: 500, worldDailyCapIsk: 1e9, ...policyOverrides });
  const repo = makeMemoryRepo();
  const state = createPhantomState({ repo });
  state.saveStation({ stationID: STATION, class: "high", budgetIsk: 100_000, spentIsk: 0, cycleNo: 1, applied: true, nextRollAtMs: 1e15, haltedLanes: {} });
  const ledger = createBudgetLedger({ policy, state });
  const schedulerDaemon = makeDaemon();
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon: schedulerDaemon, log: silent,
    universe: createUniverse(makeUniverse()), stations: makeStations(1), hubStationIDs: new Set(), localRangeIDsFor: () => new Set() });
  return { policy, state, ledger, scheduler, schedulerDaemon };
}

async function sell({ characterID, itemID }, quantity, nowMs = Date.now()) {
  return proxy.__testHooks.matchBuyOrdersForSeller({ session: null, sellerCharacterID: characterID, regionID: 10000033,
    stationID: STATION, solarSystemID: 30002780, typeID: TYPE, minimumPrice: 1, requestedQuantity: quantity, sourceItemID: itemID, nowMs });
}

test("a real sale into a phantom bid: wallet = price x quantity - tax, item destroyed, row down, counters up; the personal cap stops one character only", async () => {
  const svc = phantomService();
  const daemon = bidDaemon({ price: 10, quantity: 1000 });
  const original = marketDaemonClient.call;
  marketDaemonClient.call = (method, request) => daemon.call(method, request);
  saleHook.setActive({ ledger: svc.ledger, scheduler: svc.scheduler, policy: svc.policy });
  try {
    const first = seller(100);
    const result = await sell(first, 30);
    assert.equal(result.soldQuantity, 30);
    assert.equal(daemon.row.quantity, 970, "the row went down by what was sold");
    const tax = computeSalesTaxAmount(getMarketContext({ characterID: first.characterID, stationID: STATION }), 300);
    assert.equal(wallets.getCharacterWallet(first.characterID).balance, Math.round((300 - tax) * 100) / 100, "paid by the system: 30 x 10 minus sales tax");
    assert.equal(held(first.characterID), 70, "the sold items are gone, the rest stay");
    const daily = svc.state.getDaily();
    assert.equal(daily.worldPaid, 300);
    assert.equal(daily.playerPaid[first.characterID], 300);
    assert.equal(daily.units, 30);
    assert.equal(svc.state.getStation(STATION).spentIsk, 300);

    // 500 ISK personal cap: 20 more units fit, the rest of the order is refused.
    const second = await sell(first, 70);
    assert.equal(second.soldQuantity, 20, "cut to the remaining personal cap");
    assert.equal(second.remainingQuantity, 50);
    assert.equal(held(first.characterID), 50);
    const third = await sell(first, 50);
    assert.equal(third.soldQuantity, 0, "no phantom buyers for this character until UTC midnight");
    assert.equal(held(first.characterID), 50, "nothing consumed on a refused bid");
    assert.equal(svc.state.getDaily().refused.player_cap >= 2, true);

    const other = seller(100);
    assert.equal((await sell(other, 40)).soldQuantity, 40, "another character is not blocked");
    assert.equal(svc.state.getDaily().worldPaid, 500 + 400);
    assert.equal(daemon.fills.length, 3, "one daemon fill per sale, none for refused bids");
  } finally {
    saleHook.setActive(null);
    marketDaemonClient.call = original;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
});

test("the world ceiling stops the sale mid-order, and the scheduler then holds every phantom row", async () => {
  const svc = phantomService({ playerDailyCapIsk: 1e9, worldDailyCapIsk: 250 });
  const daemon = bidDaemon({ price: 10, quantity: 1000 });
  const original = marketDaemonClient.call;
  marketDaemonClient.call = (method, request) => daemon.call(method, request);
  saleHook.setActive({ ledger: svc.ledger, scheduler: svc.scheduler, policy: svc.policy });
  try {
    const who = seller(100);
    const result = await sell(who, 60);
    assert.equal(result.soldQuantity, 25, "250 ISK world ceiling / 10");
    assert.equal(svc.state.getDaily().worldPaid, 250);
    assert.equal(held(who.characterID), 75);
    assert.equal(daemon.row.quantity, 975);
    // The sale hook is the real money guard: the ceiling refuses BEFORE the scheduler has sent any Hold to the daemon.
    assert.equal(svc.schedulerDaemon.callsOf("HoldSeedBuyOrders").length, 0, "no daemon hold yet");
    const again = await sell(who, 10);
    assert.equal(again.soldQuantity, 0, "refused by the hook alone, independent of the daemon hold");
    assert.equal(svc.state.getDaily().worldPaid, 250, "the ceiling holds");
    const balance = wallets.getCharacterWallet(who.characterID).balance;
    assert.ok(balance > 0 && balance < 250);
    await svc.scheduler.initialize(Date.now());
    await svc.scheduler.tick(Date.now());
    const holds = svc.schedulerDaemon.callsOf("HoldSeedBuyOrders");
    assert.equal(holds.length, 1, "the sale that reached the ceiling queued one hold of all phantom rows");
    assert.equal(holds[0].params.hold, true);
    assert.equal(svc.state.getMeta().worldHalted, true);
  } finally {
    saleHook.setActive(null);
    marketDaemonClient.call = original;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
});
