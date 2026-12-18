"use strict";
// Owner order 07 Nov 2026 13:16 (b21 option A): the b21 install resets the LU market to its
// starting seed. A player order or faction bid that vanishes with the old market must never
// keep ISK or items locked: buy escrow is refunded once, sell escrow comes back once, faction
// escrow returns to the faction once, and a restart pays nothing twice. The fresh seed has no
// orders, so the new daemon hands out order ids from 1 again: an id that now names somebody
// else's order is the old order gone, not the old order alive.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { marketDaemonClient } = require("../src/services/market/marketDaemonClient");
const proxy = require("../src/services/market/marketProxyService");
const escrow = require("../src/services/market/marketEscrowState");
const items = require("../src/services/inventory/itemStore");
const characters = require("../src/services/character/characterState");
const wallets = require("../src/services/account/walletState");
const marketRuntime = require("../src/services/market/marketRuntimeState");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const { createProcurementJournal } = require("../src/space/npc/ambientTraffic/livingProcurementJournal");

const STATION = 60003760, OTHER_STATION = 60008494, TYPE = 34, OTHER_TYPE = 35;
const DAY = 86_400_000;
let OWNER = 90000500; // one owner per test: the throwaway store outlives each test

function daemonRejection(message) {
  return Object.assign(new Error(message), { code: "MARKET_DAEMON_RPC_REJECTED" });
}

function liveOrder(orderID, ownerID, { bid, stationID = STATION, typeID = TYPE, state = "open", issuedAt, quantity = 10 }) {
  return { order_id: orderID, owner_id: ownerID, is_corp: false, source: "player", state,
    row: { order_id: orderID, station_id: stationID, type_id: typeID, price: 20, vol_remaining: quantity,
      min_volume: 1, bid, issued_at: issuedAt, duration_days: 90 } };
}

// A player with one buy order (200 ISK in escrow) and one sell order (10 units in escrow),
// both with full expiry data: exactly the records the old startup check skipped.
function setupPlayer({ buyID, sellID, daemon, events = () => [] }) {
  OWNER += 1;
  const issuedAt = new Date(Date.now() - DAY).toISOString();
  assert.equal(characters.writeCharacterRecord(OWNER, { characterID: OWNER, name: "Reset Trader", balance: 1000,
    corporationID: 1000001, stationID: STATION, solarSystemID: 30000142 }).success, true);
  if (buyID) {
    assert.equal(escrow.putEscrowRecordDurable({ orderId: buyID, ownerId: OWNER, isCorp: false, walletOwnerId: OWNER,
      escrowType: "buy", stationId: STATION, typeId: TYPE, price: 20, remainingQuantity: 10, escrowAmount: 200,
      issuedAt, durationDays: 90 }).success, true);
  }
  if (sellID) {
    const escrowLocationID = proxy.__testHooks.MARKET_ESCROW_LOCATION_BASE + Number(sellID);
    assert.equal(escrow.putEscrowRecordDurable({ orderId: sellID, ownerId: OWNER, sourceOwnerId: OWNER,
      isCorp: false, walletOwnerId: OWNER, escrowType: "sell", escrowState: proxy.__testHooks.MARKET_ESCROW_STATE_ACTIVE,
      typeId: TYPE, stationId: STATION, escrowLocationID, remainingQuantity: 10, issuedAt, durationDays: 90 }).success, true);
    assert.equal(items.grantItemToCharacterLocation(OWNER, escrowLocationID, items.ITEM_FLAGS.HANGAR, TYPE, 10).success, true);
  }
  const jobs = new Map(), calls = [];
  const scheduler = { schedule: async job => { jobs.set(job.jobID, job); }, cancel: async id => { jobs.delete(id); },
    list: async () => [...jobs.values()] };
  proxy.bindDurableScheduler(scheduler);
  const original = marketDaemonClient.call;
  marketDaemonClient.call = async (method, request) => {
    calls.push([method, request]);
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "GetOrderEvents") return events(request);
    if (method === "GetOrder") return daemon(request.order_id, issuedAt);
    throw Error(`unexpected ${method}`);
  };
  return { owner: OWNER, jobs, calls, issuedAt,
    done() { marketDaemonClient.call = original; proxy.unbindDurableScheduler(scheduler);
      proxy.__testHooks.stopMarketExpiryPollerForTests(); } };
}
const balance = owner => wallets.getCharacterWallet(owner).balance;
const units = (owner, locationID) => items.listContainerItems(owner, locationID, items.ITEM_FLAGS.HANGAR)
  .filter(item => item.typeID === TYPE).reduce((sum, item) => sum + item.stacksize, 0);
const refunds = (calls, orderID) => calls.filter(([method, request]) => method === "GetOrder" && request.order_id === orderID).length;

test("FIX 1 (a)(b)(c): a reset market's buy and sell orders settle at startup, once, across two restarts", async () => {
  const f = setupPlayer({ buyID: "7101", sellID: "7102", daemon: id => { throw daemonRejection(`order ${id} not found`); } });
  try {
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1200, "(a) buy escrow ISK refunded");
    assert.equal(units(f.owner, STATION), 10, "(b) sell escrow items back in the hangar");
    assert.equal(escrow.getEscrowRecord("7101"), null);
    assert.equal(escrow.getEscrowRecord("7102"), null);
    assert.equal(f.jobs.size, 0, "no expiry job left behind for a vanished order");
    for (let restart = 0; restart < 2; restart += 1) await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1200, "(c) no second refund after two restarts");
    assert.equal(units(f.owner, STATION), 10, "(c) no second return after two restarts");
    assert.equal(refunds(f.calls, "7101"), 1, "a settled order is not asked about again");
  } finally { f.done(); }
});

test("FIX 1: an order id the reset daemon reissued to someone else's order is the old order gone", async () => {
  const f = setupPlayer({ buyID: "7111", sellID: "7112", daemon: (id, issuedAt) =>
    liveOrder(id, 90999999, { bid: id === "7112", stationID: OTHER_STATION, typeID: OTHER_TYPE, issuedAt }) });
  try {
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1200);
    assert.equal(units(f.owner, STATION), 10);
    assert.equal(escrow.getEscrowRecord("7111"), null);
    assert.equal(escrow.getEscrowRecord("7112"), null);
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1200);
    assert.equal(units(f.owner, STATION), 10);
  } finally { f.done(); }
});

test("FIX 1: an expiry job whose order vanished refunds once instead of failing forever", async () => {
  let offline = true;
  const f = setupPlayer({ buyID: "7121", sellID: "7122", daemon: id => {
    if (offline) throw Object.assign(new Error("connect ECONNREFUSED"), { code: "MARKET_DAEMON_UNAVAILABLE" });
    throw daemonRejection(`order ${id} not found`);
  } });
  try {
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1000, "an outage refunds nothing");
    assert.equal(units(f.owner, STATION), 0);
    const buyJob = f.jobs.get(proxy.__testHooks.buildDurableMarketExpiryJobID("7121"));
    const sellJob = f.jobs.get(proxy.__testHooks.buildDurableMarketExpiryJobID("7122"));
    assert.ok(buyJob && sellJob, "an outage at boot still schedules expiry from the record");
    offline = false;
    const realNow = Date.now;
    Date.now = () => buyJob.dueAtMs + 1;
    try {
      await proxy.handleDurableMarketOrderExpiry(buyJob);
      await proxy.handleDurableMarketOrderExpiry(sellJob);
      await proxy.handleDurableMarketOrderExpiry(buyJob);
    } finally { Date.now = realNow; }
    assert.equal(balance(f.owner), 1200, "(a) refunded exactly once");
    assert.equal(units(f.owner, STATION), 10, "(b) returned exactly once");
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1200);
    assert.equal(units(f.owner, STATION), 10);
  } finally { f.done(); }
});

test("FIX 1 (e) control: a live order keeps its escrow and its expiry job", async () => {
  const f = setupPlayer({ buyID: "7131", sellID: "7132", daemon: (id, issuedAt) =>
    liveOrder(id, OWNER, { bid: id === "7131", issuedAt }) });
  try {
    await proxy.reconcileDurableMarketOrders();
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1000);
    assert.equal(units(f.owner, STATION), 0);
    assert.equal(escrow.getEscrowRecord("7131").escrowAmount, 200);
    assert.equal(escrow.getEscrowRecord("7132").remainingQuantity, 10);
    const escrowLocationID = proxy.__testHooks.MARKET_ESCROW_LOCATION_BASE + 7132;
    assert.equal(units(f.owner, escrowLocationID), 10);
    assert.ok(f.jobs.has(proxy.__testHooks.buildDurableMarketExpiryJobID("7131")));
    assert.ok(f.jobs.has(proxy.__testHooks.buildDurableMarketExpiryJobID("7132")));
  } finally { f.done(); }
});

// FIX 2: faction procurement bids. The journal fixture is the one livingProcurementJournal.test.js
// uses, with a daemon that, like a reset one, numbers new orders from 1 and does not check who
// cancels an order.
function factionFixture() {
  const account = { factionID: 500001, cashISK: 1000, escrowISK: 0 };
  treasury.ensureLedger(account, 0);
  let state = { procurement: { corporations: { 1: account }, orders: {} }, metrics: { procurementOrdersPlaced: 0 } };
  let disk = structuredClone(state);
  const remote = new Map(), cancels = [];
  let nextID = 1;
  const call = async (method, args) => {
    if (method === "PlaceOrder") {
      const id = String(nextID++);
      remote.set(id, { order_id: id, owner_id: args.owner_id, is_corp: args.is_corp, state: "open",
        row: { order_id: id, vol_remaining: args.quantity, price: args.price, station_id: args.station_id,
          type_id: args.type_id, bid: args.bid } });
      return { order_id: id };
    }
    if (!remote.has(args.order_id)) throw daemonRejection(`order ${args.order_id} not found`);
    if (method === "CancelOrder") { cancels.push(args.order_id); remote.get(args.order_id).state = "cancelled"; }
    return structuredClone(remote.get(args.order_id));
  };
  const build = () => createProcurementJournal({ state, call, accountFor: (p, id) => p.corporations[id],
    checkpoint: () => { disk = structuredClone(state); } });
  const request = { owner_id: 1, is_corp: true, station_id: STATION, type_id: TYPE, bid: true, price: 10, quantity: 20 };
  const order = { corporationID: 1, stationID: STATION, typeID: TYPE, price: 10, remainingQuantity: 20, escrowISK: 200 };
  return { get state() { return state; }, remote, cancels, build, request, order,
    // The b21 install: the market database is replaced by the seed; the world keeps its bids.
    resetMarket() { remote.clear(); nextID = 1; },
    restart() { state = structuredClone(disk); return build(); },
    get account() { return state.procurement.corporations[1]; } };
}
const balanced = account => treasury.balance(account).balanced;

test("FIX 2 (d): a reset reissues an old bid's id to a new faction bid; the old escrow comes back once", async () => {
  const f = factionFixture();
  const old = await f.build().place(f.request, f.order);
  assert.equal(old.orderID, "1");
  f.resetMarket();
  const fresh = await f.build().place({ ...f.request, type_id: OTHER_TYPE }, { ...f.order, typeID: OTHER_TYPE, escrowISK: 300 });
  assert.equal(fresh.orderID, "1", "the reset daemon numbers from 1 again");
  assert.equal(f.account.escrowISK, 300, "only the live bid holds escrow");
  assert.equal(f.account.cashISK, 700);
  assert.equal(balanced(f.account), true);
  await f.restart().recover(10);
  await f.restart().recover(11);
  assert.deepEqual([f.account.cashISK, f.account.escrowISK], [700, 300], "nothing released twice");
  assert.equal(balanced(f.account), true);
});

test("FIX 2 (d): an old bid whose id now names a stranger's order is released, and never cancels it", async () => {
  for (const action of ["reconcile", "cancel"]) {
    const f = factionFixture(), journal = f.build();
    const old = await journal.place(f.request, f.order);
    f.resetMarket();
    // A player's new sell order on the reset market takes id 1.
    f.remote.set("1", { order_id: "1", owner_id: 90999999, is_corp: false, state: "open",
      row: { order_id: "1", vol_remaining: 20, price: 9, station_id: OTHER_STATION, type_id: OTHER_TYPE, bid: false } });
    assert.equal(await journal[action](old, 10), true);
    assert.equal(old.state, "cancelled");
    assert.equal(old.closeReason, "PROCUREMENT_MARKET_ORDER_MISSING");
    assert.deepEqual([f.account.cashISK, f.account.escrowISK], [1000, 0], `${action}: escrow back once`);
    assert.equal(balanced(f.account), true);
    assert.deepEqual(f.cancels, [], `${action}: the stranger's order is not cancelled`);
    assert.equal(f.remote.get("1").state, "open");
    await f.restart().recover(11);
    assert.deepEqual([f.account.cashISK, f.account.escrowISK], [1000, 0]);
  }
});

test("FIX 2 (e) control: a live faction bid keeps its escrow", async () => {
  const f = factionFixture(), journal = f.build();
  const live = await journal.place(f.request, f.order);
  assert.equal(await journal.reconcile(live, 10), true);
  await f.restart().recover(11);
  assert.equal(f.state.procurement.orders[1].state, "open");
  assert.deepEqual([f.account.cashISK, f.account.escrowISK], [800, 200]);
  assert.equal(balanced(f.account), true);
});

// FIX 3 (separate commit): the server keeps the id of the last market event it applied. A reset
// daemon numbers events from 1 again, so the "expired" event of an order placed AFTER the reset
// sits below that cursor and never arrives. The expiry job must settle from the order itself.
test("FIX 3: an order expired on the reset market settles once even though its event never arrives", async () => {
  const f = setupPlayer({ buyID: "7141", sellID: "7142", daemon: (id, issuedAt) =>
    liveOrder(id, OWNER, { bid: id === "7141", issuedAt, state: "expired" }) });
  try {
    const realNow = Date.now;
    const jobFor = id => proxy.__testHooks.buildDurableMarketExpiryJob(escrow.getEscrowRecord(id));
    const buyJob = jobFor("7141"), sellJob = jobFor("7142");
    Date.now = () => buyJob.dueAtMs + 1;
    try {
      for (const job of [buyJob, sellJob, buyJob, sellJob]) await proxy.handleDurableMarketOrderExpiry(job);
    } finally { Date.now = realNow; }
    assert.equal(balance(f.owner), 1200, "buy escrow refunded exactly once");
    assert.equal(units(f.owner, STATION), 10, "sell escrow returned exactly once");
    assert.equal(escrow.getEscrowRecord("7141"), null);
    assert.equal(escrow.getEscrowRecord("7142"), null);
  } finally { f.done(); }
});

test("FIX 3: the late event arriving after the direct settle pays nothing twice, even if the record removal was lost", async () => {
  const stream = [];
  const f = setupPlayer({ buyID: "7151", sellID: "7152",
    events: request => stream.filter(event => BigInt(event.event_id) > BigInt(request.after_event_id)).slice(0, request.limit),
    daemon: (id, issuedAt) => liveOrder(id, OWNER, { bid: id === "7151", issuedAt, state: "expired" }) });
  try {
    const buyRecord = escrow.getEscrowRecord("7151");
    const buyJob = proxy.__testHooks.buildDurableMarketExpiryJob(buyRecord);
    const sellJob = proxy.__testHooks.buildDurableMarketExpiryJob(escrow.getEscrowRecord("7152"));
    const realNow = Date.now;
    Date.now = () => buyJob.dueAtMs + 1;
    try {
      await proxy.handleDurableMarketOrderExpiry(buyJob);
      await proxy.handleDurableMarketOrderExpiry(sellJob);
    } finally { Date.now = realNow; }
    assert.equal(balance(f.owner), 1200);
    assert.equal(units(f.owner, STATION), 10);
    // Crash case: the direct settle paid, but the buy record's removal never reached disk.
    assert.equal(escrow.putEscrowRecordDurable(buyRecord).success, true);
    // Then the reset market's expired events arrive late, after the direct settle.
    const cursor = BigInt(String(marketRuntime.getMarketRuntimeState().lastProcessedOrderEventId || "0"));
    for (const [index, id] of ["7151", "7152"].entries()) {
      stream.push({ event_id: String(cursor + 1n + BigInt(index)), event_type: "expired",
        order: liveOrder(id, f.owner, { bid: id === "7151", issuedAt: f.issuedAt, state: "expired" }) });
    }
    await proxy.reconcileDurableMarketOrders();
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1200, "the late buy event reuses the direct settle's wallet key: no second refund");
    assert.equal(units(f.owner, STATION), 10, "the late sell event returns nothing more");
    assert.equal(escrow.getEscrowRecord("7151"), null);
    assert.equal(escrow.getEscrowRecord("7152"), null);
    assert.equal(String(marketRuntime.getMarketRuntimeState().lastProcessedOrderEventId), String(cursor + 2n), "both late events were applied");
  } finally { f.done(); }
});

// FIX 4 (separate commit, Market review): rewind the event cursor at its root. The daemon never
// deletes events, so when nothing exists at the saved cursor id the market was reset; every
// event-driven path (not only expiry) would otherwise skip post-reset events until the new ids
// pass the old max.
test("FIX 4: a reset with the cursor at 500 settles a post-reset expiry (event 3) once from the event stream", async () => {
  const stream = [];
  const f = setupPlayer({ buyID: "7161", daemon: (id, issuedAt) => liveOrder(id, OWNER, { bid: true, issuedAt, state: "expired" }),
    events: request => stream.filter(event => BigInt(event.event_id) > BigInt(request.after_event_id)).slice(0, request.limit) });
  try {
    stream.push({ event_id: "1", event_type: "placed", order: liveOrder("1", 90999999, { bid: false, issuedAt: f.issuedAt }) },
      { event_id: "3", event_type: "expired", order: liveOrder("7161", f.owner, { bid: true, issuedAt: f.issuedAt, state: "expired" }) });
    marketRuntime.updateMarketRuntimeState({ lastProcessedOrderEventId: "500", lastProcessedExpiryEventId: "500" });
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1200, "the expired event below the old cursor is applied");
    assert.equal(escrow.getEscrowRecord("7161"), null);
    assert.equal(f.calls.filter(([method, request]) => method === "GetOrder" && request.order_id === "7161").length, 0,
      "settled by the event stream, before any per-order check or expiry job");
    assert.equal(String(marketRuntime.getMarketRuntimeState().lastProcessedOrderEventId), "3");
    await proxy.reconcileDurableMarketOrders();
    await proxy.reconcileDurableMarketOrders();
    assert.equal(balance(f.owner), 1200, "no second refund; a live cursor is not rewound again");
    assert.equal(String(marketRuntime.getMarketRuntimeState().lastProcessedOrderEventId), "3");
  } finally { f.done(); }
});

// The Installer times the boot escrow check in the reset rehearsal from these two server-log lines.
test("boot escrow reconcile logs a START and an END line with the escrow count, releases and ms", async () => {
  const logger = require("../src/utils/logger");
  const lines = [], realInfo = logger.info;
  logger.info = message => { lines.push(String(message)); };
  const f = setupPlayer({ buyID: "7171", sellID: "7172", daemon: id => { throw daemonRejection(`order ${id} not found`); } });
  try {
    await proxy.reconcileDurableMarketOrders();
  } finally { logger.info = realInfo; f.done(); }
  const start = lines.find(line => line.startsWith("[MarketProxy] Boot escrow reconcile START"));
  const end = lines.find(line => line.startsWith("[MarketProxy] Boot escrow reconcile END"));
  assert.match(start || "", /^\[MarketProxy\] Boot escrow reconcile START escrows=\d+$/);
  assert.match(end || "", /^\[MarketProxy\] Boot escrow reconcile END escrows=\d+ released=\d+ ms=\d+$/);
  // At least this test's two vanished escrows; leftovers from other tests may add to it.
  assert.ok(Number(end.match(/released=(\d+)/)[1]) >= 2, end);
  assert.equal(start.split("escrows=")[1], end.split("escrows=")[1].split(" ")[0]);
});

// id floor (b21 reset recipe, market-seederv3 id-floor): order ids start above 10,000,000. A sell
// escrow parks items at MARKET_ESCROW_LOCATION_BASE + orderID, and the market slot ends 1e8 later,
// so orders at and above the floor must still land in the slot the stranded-item sweep scans.
test("id floor: sell escrow stacks of orders at the 10,000,000 floor stay in the market slot and the sweep sees them", async () => {
  const BASE = proxy.__testHooks.MARKET_ESCROW_LOCATION_BASE, FLOOR = 10_000_000;
  const f = setupPlayer({ daemon: (id, issuedAt) => liveOrder(id, OWNER, { bid: false, issuedAt }) });
  try {
    const ids = [FLOOR + 1, FLOOR + 89_000_000];
    for (const id of ids) {
      const location = BASE + id;
      assert.ok(location >= BASE && location < BASE + 100_000_000, `order ${id} escrow location inside the market slot`);
      // No escrow record names the stack: the sweep is the only way it can come back.
      assert.equal(items.grantItemToCharacterLocation(f.owner, location, items.ITEM_FLAGS.HANGAR, TYPE, 5).success, true);
    }
    // Control: an id past the slot (what a 1e9 floor would issue) is invisible to the sweep.
    const outside = BASE + 1_000_000_001;
    assert.equal(items.grantItemToCharacterLocation(f.owner, outside, items.ITEM_FLAGS.HANGAR, TYPE, 5).success, true);
    await proxy.__testHooks.sweepStrandedMarketEscrowItems();
    assert.equal(units(f.owner, STATION), 10, "both in-slot stacks recovered to the station hangar");
    for (const id of ids) assert.equal(units(f.owner, BASE + id), 0);
    assert.equal(units(f.owner, outside), 5, "a 1e9 id parks items where the sweep never looks");
  } finally { f.done(); }
});
