"use strict";
// b23 L5: a player multi-sell of N stacks took 4-10 s because every line paid the
// single-sell cost: a GetCharOrders round trip, a synchronous items-table save for
// the escrow move and a second synchronous escrow save for the `active` promotion.
// The batch saves the moves once and promotes once; these tests count those saves
// and check the result is the one N single-line sells give, partial failure included.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const database = require("../src/gameStore");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const MarketProxyService = require("../src/services/market/marketProxyService");
const escrow = require("../src/services/market/marketEscrowState");
const items = require("../src/services/inventory/itemStore");
const characters = require("../src/services/character/characterState");
const wallets = require("../src/services/account/walletState");

const STATION = 60003760, REGION = 10000002, SYSTEM = 30000142, CONSTELLATION = 20000020;
const TYPES = [34, 35, 36, 37];
const PRICE = 1000;
let OWNER = 90000700;
let NEXT_ORDER = 880000;

function setup() {
  OWNER += 1;
  assert.equal(characters.writeCharacterRecord(OWNER, { characterID: OWNER, name: "Multi Seller",
    balance: 1_000_000, corporationID: 1000001, stationID: STATION, solarSystemID: SYSTEM }).success, true);
  const stacks = TYPES.map((typeID) => {
    const grant = items.grantItemToCharacterLocation(OWNER, STATION, items.ITEM_FLAGS.HANGAR, typeID, 10);
    assert.equal(grant.success, true);
    return items.listContainerItems(OWNER, STATION, items.ITEM_FLAGS.HANGAR).find((item) => item.typeID === typeID);
  });
  const placed = [];
  const calls = [];
  const jobs = new Map();
  const scheduler = { schedule: async (job) => { jobs.set(job.jobID, job); }, cancel: async (id) => { jobs.delete(id); },
    list: async () => [...jobs.values()] };
  MarketProxyService.bindDurableScheduler(scheduler);
  const originalCall = marketDaemonClient.call;
  marketDaemonClient.call = async (method, request) => {
    calls.push(method);
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "GetOrderEvents") return [];
    if (method === "GetCharOrders") return placed.map((order) => ({ ...order }));
    if (method === "GetOrders") return { sells: [], buys: [] };
    if (method === "PlaceOrder") {
      const orderID = String(NEXT_ORDER++);
      placed.push({ order_id: orderID, owner_id: request.owner_id, is_corp: false, state: "open",
        row: { order_id: orderID, type_id: request.type_id, price: request.price, vol_remaining: request.quantity,
          station_id: request.station_id, bid: false } });
      return { order_id: orderID };
    }
    throw Error(`unexpected ${method}`);
  };
  const flushes = { items: 0, escrow: 0, order: [] };
  const originalFlush = database.flushTableSync;
  database.flushTableSync = function countedFlush(table, ...rest) {
    if (table === "items") { flushes.items += 1; flushes.order.push("items"); }
    if (table === escrow.TABLE) {
      flushes.escrow += 1; flushes.order.push("escrow");
      if (flushes.failEscrowAt && flushes.escrow === flushes.failEscrowAt) return { success: false, errorMsg: "TEST_ESCROW_FLUSH_FAILED" };
    }
    return originalFlush.call(this, table, ...rest);
  };
  const session = { charid: OWNER, characterID: OWNER, regionid: REGION, solarsystemid2: SYSTEM,
    solarsystemid: SYSTEM, constellationid: CONSTELLATION, stationid: STATION, stationID: STATION,
    corpid: 1000001, sendNotification() {} };
  const service = new MarketProxyService();
  const entry = (stack, overrides = {}) => ({ type: "dict", entries: Object.entries({ itemID: stack.itemID,
    typeID: stack.typeID, stationID: STATION, price: PRICE, quantity: 10, ...overrides }) });
  return {
    owner: OWNER, stacks, placed, calls, flushes, jobs, entry,
    sell: (entries) => service.Handle_PlaceMultiSellOrder([{ type: "list", items: entries }, false, 90, null], session),
    done() {
      database.flushTableSync = originalFlush;
      marketDaemonClient.call = originalCall;
      MarketProxyService.unbindDurableScheduler(scheduler);
      MarketProxyService.__testHooks.stopMarketExpiryPollerForTests();
    },
  };
}

// The character record comes with its ship in the hangar; count only the goods.
const unitsAt = (owner, locationID) => items.listContainerItems(owner, locationID, items.ITEM_FLAGS.HANGAR)
  .filter((item) => TYPES.includes(item.typeID)).reduce((sum, item) => sum + item.stacksize, 0);

function snapshot(f) {
  const base = MarketProxyService.__testHooks.MARKET_ESCROW_LOCATION_BASE;
  return {
    hangarUnits: unitsAt(f.owner, STATION),
    orders: f.placed.map((order) => [order.row.type_id, order.row.vol_remaining]),
    escrowUnits: f.placed.map((order) => unitsAt(f.owner, base + Number(order.order_id))),
    escrowStates: f.placed.map((order) => {
      const record = escrow.getEscrowRecord(order.order_id);
      return record && record.escrowState;
    }),
    expiryJobs: f.placed.filter((order) => f.jobs.has(
      MarketProxyService.__testHooks.buildDurableMarketExpiryJobID(order.order_id))).length,
    balance: wallets.getCharacterWallet(f.owner).balance,
  };
}

test("a 4-line multi-sell saves its escrow moves and promotions once, not once per line", async () => {
  const f = setup();
  try {
    assert.equal(await f.sell(f.stacks.map((stack) => f.entry(stack))), true);
    assert.equal(f.placed.length, 4);
    assert.equal(f.calls.filter((method) => method === "GetCharOrders").length, 1,
      "one open-order fetch for the whole list");
    // b35 multi-sell 16 s: the `placing` records of the whole list reach disk in ONE escrow save
    // BEFORE the one items save (the moves are saved only then), then one for all promotions.
    assert.equal(f.flushes.escrow, 2, "one placing save + one promotion save, not one per line");
    assert.equal(f.flushes.items, 1, "one items-table save for all four escrow moves");
    assert.deepEqual(f.flushes.order, ["escrow", "items", "escrow"], "records on disk before the items move");
  } finally { f.done(); }
});

test("a multi-sell ends exactly where four single-line sells end", async () => {
  const batched = setup();
  let batchedState;
  try {
    await batched.sell(batched.stacks.map((stack) => batched.entry(stack)));
    batchedState = snapshot(batched);
  } finally { batched.done(); }
  const single = setup();
  let singleState;
  try {
    for (const stack of single.stacks) await single.sell([single.entry(stack)]);
    singleState = snapshot(single);
  } finally { single.done(); }
  assert.deepEqual(batchedState, singleState);
  assert.equal(batchedState.hangarUnits, 0);
  assert.deepEqual(batchedState.escrowUnits, [10, 10, 10, 10]);
  assert.deepEqual(batchedState.escrowStates, ["active", "active", "active", "active"]);
  assert.equal(batchedState.expiryJobs, 4);
  assert.ok(batchedState.balance < 1_000_000, "broker fees were charged");
});

test("a failing line stops the list there; earlier lines stay placed, saved and active", async () => {
  const f = setup();
  try {
    const [first, second, , fourth] = f.stacks;
    await assert.rejects(f.sell([f.entry(first), f.entry(second), f.entry(fourth, { itemID: 99_999_999_999 }),
      f.entry(fourth)]));
    assert.equal(f.placed.length, 2);
    const state = snapshot(f);
    assert.deepEqual(state.escrowUnits, [10, 10]);
    assert.deepEqual(state.escrowStates, ["active", "active"]);
    assert.equal(state.expiryJobs, 2);
    assert.equal(unitsAt(f.owner, STATION), 20, "the untouched stacks stay in the hangar");
    assert.equal(f.flushes.items, 1, "the placed lines were saved before the error returned");
  } finally { f.done(); }
});

test("a list of one line saves the order before payment, then placing and active", async () => {
  const f = setup();
  try {
    assert.equal(await f.sell([f.entry(f.stacks[0])]), true);
    assert.equal(f.flushes.escrow, 3, "one save before payment, one placing save, one promotion save");
    assert.equal(f.flushes.items, 1);
    assert.deepEqual(f.flushes.order, ["escrow", "escrow", "items", "escrow"]);
  } finally { f.done(); }
});

test("the single (unbatched) sell path, PlacePlexSellOrder, still saves placing and active durably per order", async () => {
  const f = setup();
  try {
    const PLEX = 44992;
    assert.equal(items.grantItemToCharacterLocation(f.owner, STATION, items.ITEM_FLAGS.HANGAR, PLEX, 1).success, true);
    const plex = items.listContainerItems(f.owner, STATION, items.ITEM_FLAGS.HANGAR).find((item) => item.typeID === PLEX);
    const session = { charid: f.owner, characterID: f.owner, regionid: REGION, solarsystemid2: SYSTEM,
      solarsystemid: SYSTEM, constellationid: CONSTELLATION, stationid: STATION, stationID: STATION,
      corpid: 1000001, sendNotification() {} };
    const before = f.flushes.escrow;
    await new MarketProxyService().Handle_PlacePlexSellOrder([f.entry(plex, { quantity: 1 }), false, 90, null], session);
    assert.equal(f.flushes.escrow - before, 3, "one save of the order record before payment, one placing save, one active save");
  } finally { f.done(); }
});

test("the escrow save before the items save fails: the list stops, no items table save, error reaches the client", async () => {
  const f = setup();
  try {
    f.flushes.failEscrowAt = 1;
    await assert.rejects(f.sell(f.stacks.map((stack) => f.entry(stack))));
    assert.equal(f.flushes.items, 0, "no item was saved into escrow without its records on disk");
  } finally { f.done(); }
});

test("a multi-sell logs one timing line with every step", async () => {
  const f = setup();
  const lines = [];
  const logger = require("../src/utils/logger");
  const originalInfo = logger.info;
  logger.info = (message, ...rest) => { lines.push(String(message)); return originalInfo.call(logger, message, ...rest); };
  try {
    await f.sell(f.stacks.map((stack) => f.entry(stack)));
    const timing = lines.filter((line) => line.includes("[MarketProxy] multi-sell timing"));
    assert.equal(timing.length, 1);
    for (const field of ["lines=4", "placed=4", "matchMs=", "walletMs=", "daemonMs=", "escrowMs=", "flushMs=", "moveMs=", "commitMs=", "totalMs="]) {
      assert.ok(timing[0].includes(field), `timing line has ${field}: ${timing[0]}`);
    }
  } finally { logger.info = originalInfo; f.done(); }
});
