"use strict";
// MARKET DEBIT B (1.0.3): while an order is placed or its price is changed, an unclear wallet answer, a silent
// market or a stopped server is settled exactly once: the order paid once, or no order and everything back once.
// The wallet process is a stand-in transport (as in marketUnclearWallet). A stopped server is a step that never
// answers: no handler runs after it, and the start-up pass works from what is on record.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const database = require(path.join(__dirname, "../src/gameStore"));
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const items = require(path.join(__dirname, "../src/services/inventory/itemStore"));
const characters = require(path.join(__dirname, "../src/services/character/characterState"));
const wallets = require(path.join(__dirname, "../src/services/account/walletState"));
const authority = require(path.join(__dirname, "../src/services/account/walletCommandAuthority"));
const corpWallets = require(path.join(__dirname, "../src/services/corporation/corpWalletState"));
const corpFixtures = require(path.join(__dirname, "../src/services/corporation/coreFixtureSeeder"));
const structures = require(path.join(__dirname, "../src/services/structure/structureState"));
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const worldData = require(path.join(__dirname, "../src/space/worldData"));
const log = require(path.join(__dirname, "../src/utils/logger"));

const STATION = 60003760, REGION = 10000002, SYSTEM = 30000142, TYPE = 34, QTY = 10, PRICE = 1000, START = 1_000_000;
const PLEX = 44992;
// The station's own row of the reference data (stations), the fields the market reads.
const STATION_ROW = Object.freeze({ stationID: STATION, stationName: "Jita IV - Moon 4 - Caldari Navy Assembly Plant",
  stationTypeID: 52678, operationID: 14, corporationID: 1000035, solarSystemID: SYSTEM, solarSystemName: "Jita",
  constellationID: 20000020, constellationName: "Kimotoro", regionID: REGION, regionName: "The Forge", security: 0.945913 });
let seq = 0, nextOrder = 990000;

function newCharacter(balance = START) {
  const id = 90091000 + (++seq);
  assert.equal(characters.writeCharacterRecord(id, { characterID: id, name: `Placer ${seq}`, balance,
    corporationID: 1000001, stationID: STATION, solarSystemID: SYSTEM }).success, true);
  return id;
}
const balanceOf = id => wallets.getCharacterWallet(id).balance;
const sessionOf = id => ({ charid: id, characterID: id, corpid: 1000001, stationid: STATION, stationID: STATION,
  solarsystemid: SYSTEM, solarsystemid2: SYSTEM, constellationid: 20000020, regionid: REGION, sendNotification() {} });
const never = () => new Promise(() => {});
const settle = () => new Promise(resolve => setImmediate(resolve));

// fault: { key: end of the idempotency key, applied: did the command run, kill: no answer ever, refuse: clear "no" }
function walletProcess(t) {
  const faults = [], seen = [], hooks = { before: null };
  const transport = {
    async execute(commandType, payload) {
      if (commandType === "owner.seed") return { success: true };
      const key = String(payload?.options?.idempotencyKey || "");
      seen.push(key);
      hooks.before?.(key);
      const at = faults.findIndex(fault => key.endsWith(fault.key));
      const fault = at >= 0 ? faults.splice(at, 1)[0] : null;
      if (fault?.refuse) return { success: false, errorMsg: "INSUFFICIENT_FUNDS" };
      let result;
      if (!fault || fault.applied) {
        authority._resetWalletAuthorityExecutionModeForTests();
        try {
          result = authority.executeWalletCommand(commandType, payload);
        } finally {
          authority.enableWalletAuthorityProcess({ transport, start: false });
        }
      }
      if (fault?.kill) return never();
      if (fault) throw Object.assign(new Error("no answer"), { code: "AUTHORITY_REQUEST_TIMEOUT" });
      return result;
    },
  };
  authority.enableWalletAuthorityProcess({ transport, start: false });
  t.after(() => authority._resetWalletAuthorityExecutionModeForTests());
  return { faults, seen, transport, hooks };
}

const silent = () => Object.assign(new Error("market daemon RPC request timed out"),
  { marketDaemonOutcomeUnknown: true, marketDaemonRequestSent: true });

const locked = () => Object.assign(new Error("database is locked"),
  { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false, marketDaemonRequestSent: true });

// A market with the daemon's placement receipts. place / modify: { done: did it happen, kill: never answers }.
function harness(t) {
  const orders = new Map(), receipts = new Map(), jobs = [], faults = { place: null, modify: null };
  const after = { place: null, cancel: null, modify: null };
  const take = (name) => { const fault = faults[name]; faults[name] = null; return fault; };
  const row = order => ({ order_id: order.order_id, type_id: order.type_id, price: order.price, bid: order.bid,
    vol_entered: order.quantity, vol_remaining: order.quantity, station_id: order.station_id, range_value: -1,
    region_id: REGION, solar_system_id: SYSTEM });
  const view = order => ({ order_id: order.order_id, owner_id: order.owner_id, is_corp: order.is_corp,
    state: order.state, row: row(order) });
  const find = id => orders.get(String(id)) ||
    (() => { throw Object.assign(new Error(`order ${id} not found`), { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false }); })();
  t.mock.method(marketDaemonClient, "call", async (method, request) => {
    if (method === "SweepExpiredOrders") return { expired_count: 0 };
    if (method === "GetOrderEvents") return [];
    if (method === "GetOrders") return { sells: [], buys: [] };
    if (method === "GetCharOrders") return [...orders.values()].filter(o => o.owner_id === request.owner_id).map(view);
    if (method === "GetCorporationOrders") return [];
    if (method === "GetOrder") return view(find(request.order_id));
    if (method === "PlaceOrder") {
      const fault = take("place");
      if (!fault || fault.done) {
        if (!receipts.has(request.idempotency_key)) {
          const orderID = String(nextOrder++);
          orders.set(orderID, { ...request, order_id: orderID, state: "open" });
          receipts.set(request.idempotency_key, orderID);
        }
      }
      if (fault?.kill) return never();
      if (fault) throw fault.locked ? locked() : silent();
      const hook = after.place; after.place = null; hook?.();
      return { order_id: receipts.get(request.idempotency_key) };
    }
    if (method === "CancelOrder") {
      const order = find(request.order_id);
      const hook = after.cancel; after.cancel = null; await hook?.(view(order));
      order.state = "cancelled";
      return { order_id: order.order_id, state: order.state };
    }
    if (method === "ModifyOrder") {
      const fault = take("modify");
      const order = find(request.order_id);
      if ((!fault || fault.done) && order.state === "open") order.price = request.new_price;
      if (fault?.kill) return never();
      if (fault) throw fault.locked ? locked() : silent();
      const hook = after.modify; after.modify = null; hook?.();
      return { order_id: order.order_id, state: order.state, vol_remaining: order.quantity };
    }
    throw new Error(`unexpected market call ${method}`);
  });
  for (const level of ["warn", "error", "info"]) t.mock.method(log, level, () => {});
  const scheduler = { schedule: async job => { jobs.push(job); }, cancel: async () => {}, list: async () => [] };
  proxy.bindDurableScheduler(scheduler);
  t.after(() => { proxy.unbindDurableScheduler(scheduler); proxy.__testHooks.stopMarketExpiryPollerForTests(); });
  const open = () => [...orders.values()].filter(order => order.state === "open");
  return { orders, open, jobs, faults, after, service: new proxy() };
}

const placements = () => escrow.listEscrowRecords().filter(r => r.pendingFill?.orderSource === "placement");
async function runJobs(h) {
  for (const job of h.jobs.splice(0)) {
    if (job.payload?.direction === "placement") await proxy.handleDurableMarketFillRecovery({ attempt: 1, payload: job.payload });
  }
}
async function restart(h) {
  h.jobs.length = 0;
  await proxy.reconcileDurableMarketOrders();
  await runJobs(h);
}
const buy = (h, id) => h.service.Handle_PlaceBuyOrder([STATION, TYPE, PRICE, QTY, -1, 1, 90, false, null], sessionOf(id));

// Runs a request that may never answer; returns once it has stopped or ended.
async function until(promise) {
  let done = false;
  const watched = promise.then(() => { done = true; }, () => { done = true; });
  for (let i = 0; i < 200 && !done; i += 1) await settle();
  return { done, watched };
}

// Saves of the escrow table: what is on record is what the last save that worked held. `fail` saves fail first.
function watchSaves(t) {
  const saves = { fail: 0, onRecord: new Map() };
  const original = database.flushTableSync;
  t.mock.method(database, "flushTableSync", function watched(table, ...rest) {
    if (table === escrow.TABLE && saves.fail > 0) { saves.fail -= 1; return { success: false, errorMsg: "TEST_SAVE_FAILED" }; }
    const result = original.call(this, table, ...rest);
    if (table === escrow.TABLE && result.success) {
      saves.onRecord = new Map(placements().map(r => [r.orderId, r.pendingFill.status]));
    }
    return result;
  });
  return saves;
}

// Whether the one placement record was on record when the first wallet command was sent.
function savedAtFirstPayment(w, saves) {
  let saved = null;
  w.hooks.before = () => {
    saved ??= placements().length === 1 && saves.onRecord.has(placements()[0].orderId);
  };
  return () => saved;
}

function nothingLeft(h, id) {
  assert.equal(balanceOf(id), START, "every payment back once");
  assert.deepEqual(h.open(), [], "no order");
  assert.deepEqual(placements(), [], "nothing left open");
}

test("MB1 buy order: the first payment taken, its answer lost: paid back once", async t => {
  const h = harness(t), w = walletProcess(t), id = newCharacter();
  w.faults.push({ key: "", applied: true }); // the first wallet command of the placement
  await assert.rejects(buy(h, id));
  await runJobs(h);
  nothingLeft(h, id);
});

// (A test's throwaway store has no station table, so in these rows the place is charged like a structure: reserve, broker
// fee and SCC surcharge. MB6 gives the station its row: no surcharge there. MB14 has its surcharge unanswered.)
for (const key of ["wallet:escrow", "wallet:broker-fee"]) {
  for (const applied of [true, false]) {
    test(`MB2 buy order: unclear answer at ${key}, ${applied ? "taken" : "not taken"}`, async t => {
      const h = harness(t), w = walletProcess(t), id = newCharacter();
      w.faults.push({ key, applied });
      await assert.rejects(buy(h, id));
      assert.equal(placements().length, 1, "on record");
      await runJobs(h);
      nothingLeft(h, id);
    });
  }
}

for (const key of ["wallet:broker-fee"]) {
  test(`MB3 buy order: ${key} clearly refused after earlier payments`, async t => {
    const h = harness(t), w = walletProcess(t), id = newCharacter();
    w.faults.push({ key, refuse: true });
    await assert.rejects(buy(h, id));
    assert.equal(h.jobs.filter(job => job.payload?.direction === "placement").length, 0, "undone at once");
    nothingLeft(h, id);
  });
}

for (const [name, wallet, place] of [
  ["before the first payment", { key: "wallet:escrow", applied: false, kill: true }],
  ["after the first payment", { key: "wallet:escrow", applied: true, kill: true }],
  ["after the second payment", { key: "wallet:broker-fee", applied: true, kill: true }],
  ["market asked, no order yet", null, { done: false, kill: true }],
  ["market made the order", null, { done: true, kill: true }],
]) {
  test(`MB4 buy order: stopped ${name}, then restarted`, async t => {
    const h = harness(t), w = walletProcess(t), id = newCharacter();
    const saved = savedAtFirstPayment(w, watchSaves(t));
    if (wallet) w.faults.push(wallet);
    if (place) h.faults.place = place;
    assert.equal((await until(buy(h, id))).done, false, "stopped");
    assert.equal(saved(), true, "saved before the first payment");
    assert.equal(placements().length, 1, "on record");
    await restart(h);
    nothingLeft(h, id);
  });
}

for (const done of [true, false]) {
  test(`MB5 buy order: the market does not answer, ${done ? "with" : "without"} the order`, async t => {
    const h = harness(t); walletProcess(t);
    const id = newCharacter();
    h.faults.place = { done };
    await assert.rejects(buy(h, id));
    assert.notEqual(balanceOf(id), START, "kept until the market has answered");
    // A list opened meanwhile writes no record for the order.
    await h.service.Handle_GetCharOrders([], sessionOf(id));
    for (const order of h.open()) {
      assert.equal(escrow.getEscrowRecord(order.order_id), null);
      await assert.rejects(h.service.Handle_ModifyCharOrder([order.order_id, PRICE + 100], sessionOf(id)));
    }
    await runJobs(h);
    nothingLeft(h, id);
  });
}

test("MB6 buy order, healthy: one order, its record, paid once, nothing else on record", async t => {
  const h = harness(t), w = walletProcess(t), id = newCharacter();
  const stationByID = worldData.getStationByID;
  t.mock.method(worldData, "getStationByID", stationID => (Number(stationID) === STATION ? STATION_ROW : stationByID(stationID)));
  await buy(h, id);
  assert.equal(h.open().length, 1);
  assert.equal(escrow.getEscrowRecord(h.open()[0].order_id).escrowAmount, PRICE * QTY);
  assert.deepEqual(placements(), []);
  assert.ok(balanceOf(id) < START - PRICE * QTY, "reserve and fees");
  assert.deepEqual(w.seen.filter(key => key.startsWith("market:placement:") && !key.endsWith("-owner"))
    .map(key => key.split(":wallet:")[1]), ["escrow", "broker-fee"], "reserve and broker fee, no surcharge at a station");
});

function seller(t) {
  const h = harness(t), w = walletProcess(t), id = newCharacter();
  assert.equal(items.grantItemToCharacterLocation(id, STATION, items.ITEM_FLAGS.HANGAR, PLEX, 1).success, true);
  const stack = items.listContainerItems(id, STATION, items.ITEM_FLAGS.HANGAR).find(item => item.typeID === PLEX);
  const entry = { type: "dict", entries: Object.entries({ itemID: stack.itemID, typeID: PLEX, stationID: STATION,
    price: 100_000, quantity: 1 }) };
  const hangar = () => items.listContainerItems(id, STATION, items.ITEM_FLAGS.HANGAR)
    .filter(item => item.typeID === PLEX).reduce((sum, item) => sum + item.stacksize, 0);
  return { h, w, id, hangar, sell: () => h.service.Handle_PlacePlexSellOrder([entry, false, 90, null], sessionOf(id)) };
}

for (const key of ["wallet:broker-fee"]) {
  for (const applied of [true, false]) {
    test(`MB7 sell order: unclear answer at ${key}, ${applied ? "taken" : "not taken"}`, async t => {
      const s = seller(t);
      s.w.faults.push({ key, applied });
      await assert.rejects(s.sell());
      await runJobs(s.h);
      nothingLeft(s.h, s.id);
      assert.equal(s.hangar(), 1);
    });
  }
}

for (const [name, place] of [["silent, with the order", { done: true }], ["silent, without", { done: false }],
  ["stopped after the order", { done: true, kill: true }]]) {
  test(`MB8 sell order: the market ${name}`, async t => {
    const s = seller(t);
    const saved = savedAtFirstPayment(s.w, watchSaves(t));
    s.h.faults.place = place;
    const request = await until(s.sell());
    assert.equal(saved(), true, "saved before the first payment");
    if (place.kill) await restart(s.h);
    else { assert.equal(request.done, true); await runJobs(s.h); }
    nothingLeft(s.h, s.id);
    assert.equal(s.hangar(), 1);
  });
}

test("MB15 sell order, healthy: the goods in escrow, its record, nothing else on record", async t => {
  const s = seller(t);
  await s.sell();
  assert.equal(s.hangar(), 0);
  assert.equal(escrow.getEscrowRecord(s.h.open()[0].order_id).escrowState, "active");
  assert.deepEqual(placements(), []);
  assert.ok(balanceOf(s.id) < START, "fees");
});

async function withOrder(t) {
  const h = harness(t), w = walletProcess(t), id = newCharacter();
  await buy(h, id);
  const orderID = h.open()[0].order_id;
  const before = balanceOf(id), raised = PRICE + 100;
  const change = () => h.service.Handle_ModifyCharOrder([orderID, raised], sessionOf(id));
  const unchanged = () => {
    assert.equal(balanceOf(id), before, "nothing paid");
    assert.equal(h.open()[0].price, PRICE);
    assert.equal(escrow.getEscrowRecord(orderID).escrowAmount, PRICE * QTY);
    assert.deepEqual(placements(), []);
  };
  const changed = () => {
    assert.ok(balanceOf(id) <= before - 100 * QTY, "raise paid");
    assert.ok(balanceOf(id) > before - 200 * QTY, "once");
    assert.equal(h.open()[0].price, raised);
    assert.equal(escrow.getEscrowRecord(orderID).escrowAmount, raised * QTY);
    assert.deepEqual(placements(), []);
  };
  return { h, w, id, orderID, change, changed, unchanged };
}

for (const key of ["wallet:change-reserve", "wallet:broker-fee"]) {
  for (const applied of [true, false]) {
    test(`MB9 price change: unclear answer at ${key}, ${applied ? "taken" : "not taken"}`, async t => {
      const c = await withOrder(t);
      c.w.faults.push({ key, applied });
      await assert.rejects(c.change());
      await assert.rejects(c.change(), undefined, "no second change while one is open");
      await runJobs(c.h);
      c.changed();
    });
  }
}

for (const key of ["wallet:broker-fee"]) {
  test(`MB10 price change: ${key} clearly refused after the reserve`, async t => {
    const c = await withOrder(t);
    c.w.faults.push({ key, refuse: true });
    await assert.rejects(c.change());
    c.unchanged();
  });
}

for (const done of [true, false]) {
  test(`MB11 price change: the market does not answer, price ${done ? "taken" : "not taken"}`, async t => {
    const c = await withOrder(t);
    c.h.faults.modify = { done };
    await assert.rejects(c.change());
    await runJobs(c.h);
    c.changed();
  });
}

for (const [name, wallet, modify] of [
  ["after the first payment", { key: "wallet:change-reserve", applied: true, kill: true }],
  ["market asked", null, { done: false, kill: true }],
  ["market took the price", null, { done: true, kill: true }],
]) {
  test(`MB12 price change: stopped ${name}, then restarted`, async t => {
    const c = await withOrder(t);
    const saved = savedAtFirstPayment(c.w, watchSaves(t));
    if (wallet) c.w.faults.push(wallet);
    if (modify) c.h.faults.modify = modify;
    assert.equal((await until(c.change())).done, false, "stopped");
    assert.equal(saved(), true, "saved before the first payment");
    await restart(c.h);
    c.changed();
  });
}

test("MB13 price change: the order is closed when the job asks: everything back", async t => {
  const c = await withOrder(t);
  const before = balanceOf(c.id);
  c.h.faults.modify = { done: false };
  await assert.rejects(c.change());
  c.h.orders.get(c.orderID).state = "expired";
  await runJobs(c.h);
  assert.equal(balanceOf(c.id), before);
  assert.deepEqual(placements(), []);
});

test("MB14 corporation wallet: unclear payment, the division ends as it began", async t => {
  const h = harness(t), w = walletProcess(t), actor = newCharacter();
  authority._resetWalletAuthorityExecutionModeForTests();
  corpFixtures.ensureCoreFixtures();
  const corporationID = corpFixtures.PLAYER_CORPORATION_ID;
  assert.equal(corpWallets.setCorporationWalletDivisionBalance(corporationID, 1000, START).success, true);
  authority.enableWalletAuthorityProcess({ transport: w.transport, start: false });
  const balance = () => corpWallets.getCorporationWalletBalance(corporationID, 1000);
  const legs = ["escrow", "scc"].map(name => proxy.__testHooks.placementLeg(name, 500, `pay ${name}`, `return ${name}`,
    1, STATION, actor));
  const placement = proxy.__testHooks.openMarketPlacement({ characterID: actor, walletID: corporationID, isCorp: true,
    accountKey: 1000, stationID: STATION, legs });
  w.faults.push({ key: "wallet:scc", applied: true });
  await assert.rejects(proxy.__testHooks.payMarketPlacement(placement));
  assert.equal(balance(), START - 1000);
  await runJobs(h);
  assert.equal(balance(), START);
  assert.deepEqual(placements(), []);
});

// The order's own save fails after the market has the order; a cancel arrives before the undo has ended.
for (const [name, cancel] of [
  ["a cancel request", (h, id) => view => h.service.Handle_CancelCharOrder([view.order_id], sessionOf(id))],
  ["a cancelled event", () => view => proxy.__testHooks.applyTerminalOrderEvent({ event_type: "cancelled",
    order: { ...view, state: "cancelled" } })],
]) {
  test(`MB16 buy order: own record not saved, ${name} meanwhile: settled exactly once`, async t => {
    const h = harness(t); walletProcess(t);
    const id = newCharacter(), saves = watchSaves(t);
    h.after.place = () => { saves.fail = 1; h.after.cancel = cancel(h, id); };
    await assert.rejects(buy(h, id));
    await runJobs(h);
    nothingLeft(h, id);
  });
}

test("MB17 buy order: neither save works, cancelled while the job waits: settled exactly once", async t => {
  const h = harness(t); walletProcess(t);
  const id = newCharacter(), saves = watchSaves(t);
  h.after.place = () => { saves.fail = 2; };
  await assert.rejects(buy(h, id));
  await h.service.Handle_CancelCharOrder([h.open()[0].order_id], sessionOf(id));
  await runJobs(h);
  nothingLeft(h, id);
});

test("MB18 price change: the undo is not saved at first: on record before the job gives anything back", async t => {
  const c = await withOrder(t), saves = watchSaves(t);
  c.w.faults.push({ key: "wallet:broker-fee", refuse: true });
  c.w.hooks.before = key => { if (key.endsWith("wallet:broker-fee")) saves.fail = 2; };
  await assert.rejects(c.change());
  let status = null;
  c.w.hooks.before = () => { status ??= [...saves.onRecord.values()][0]; };
  await runJobs(c.h);
  assert.equal(status, "compensating");
  c.unchanged();
});

// Runs the waiting job once, expecting it to stay open, then runs it again.
async function runJobsTwice(h) {
  const jobs = [...h.jobs];
  await assert.rejects(runJobs(h));
  h.jobs.push(...jobs);
  await runJobs(h);
}

test("MB19 buy order: placed, answered 'database is locked': settled exactly once", async t => {
  const h = harness(t); walletProcess(t);
  const id = newCharacter();
  h.faults.place = { done: true, locked: true };
  await assert.rejects(buy(h, id));
  await runJobs(h);
  nothingLeft(h, id);
});

test("MB20 sell order: placed, answered 'database is locked': settled exactly once", async t => {
  const s = seller(t);
  s.h.faults.place = { done: true, locked: true };
  await assert.rejects(s.sell());
  await runJobs(s.h);
  nothingLeft(s.h, s.id);
  assert.equal(s.hangar(), 1);
});

test("MB21 price change: taken, answered 'database is locked': settled exactly once", async t => {
  const c = await withOrder(t);
  c.h.faults.modify = { done: true, locked: true };
  await assert.rejects(c.change());
  await runJobs(c.h);
  c.changed();
});

test("MB22 buy order: the job is answered 'database is locked': it asks again", async t => {
  const h = harness(t); walletProcess(t);
  const id = newCharacter();
  h.faults.place = { done: true };
  await assert.rejects(buy(h, id));
  h.faults.place = { done: false, locked: true };
  await runJobsTwice(h);
  nothingLeft(h, id);
});

test("MB23 price change: the job is answered 'database is locked': it asks again", async t => {
  const c = await withOrder(t);
  c.h.faults.modify = { done: false };
  await assert.rejects(c.change());
  c.h.faults.modify = { done: true, locked: true };
  await runJobsTwice(c.h);
  c.changed();
});

// The station answers as a structure from the moment the market has the order, so only the owner's share
// (paid after it) goes there; the answer to that payment is lost.
function ownerShare(t, w) {
  authority._resetWalletAuthorityExecutionModeForTests();
  corpFixtures.ensureCoreFixtures();
  authority.enableWalletAuthorityProcess({ transport: w.transport, start: false });
  let structure = null;
  const original = structures.getStructureByID;
  t.mock.method(structures, "getStructureByID", function (id, ...rest) {
    return structure && Number(id) === STATION ? structure : original.call(this, id, ...rest);
  });
  w.faults.push({ key: "wallet:broker-fee-owner", applied: true });
  return () => { structure = { structureID: STATION, ownerCorpID: corpFixtures.PLAYER_CORPORATION_ID, solarSystemID: SYSTEM }; };
}
const shareAsked = w => assert.equal(w.seen.filter(key => key.endsWith("wallet:broker-fee-owner")).length, 1, "share sent");

test("MB24 buy order: the owner's share not confirmed: the order stays", async t => {
  const h = harness(t), w = walletProcess(t), id = newCharacter();
  h.after.place = ownerShare(t, w);
  await buy(h, id);
  shareAsked(w);
  assert.equal(h.open().length, 1);
  assert.equal(escrow.getEscrowRecord(h.open()[0].order_id).escrowAmount, PRICE * QTY);
  assert.deepEqual(placements(), []);
});

test("MB25 sell order: the owner's share not confirmed: the order stays", async t => {
  const s = seller(t);
  s.h.after.place = ownerShare(t, s.w);
  await s.sell();
  shareAsked(s.w);
  assert.equal(s.h.open().length, 1);
  assert.equal(s.hangar(), 0);
  assert.deepEqual(placements(), []);
});

test("MB26 price change: the owner's share not confirmed: the change ends as usual", async t => {
  const c = await withOrder(t);
  c.h.after.modify = ownerShare(t, c.w);
  await c.change();
  shareAsked(c.w);
  c.changed();
});

test("MB27 sell list of one line: on record before the first payment; stopped after it, then restarted", async t => {
  const s = seller(t), saves = watchSaves(t);
  const stack = items.listContainerItems(s.id, STATION, items.ITEM_FLAGS.HANGAR).find(item => item.typeID === PLEX);
  const entry = { type: "dict", entries: Object.entries({ itemID: stack.itemID, typeID: PLEX, stationID: STATION,
    price: 100_000, quantity: 1 }) };
  const saved = savedAtFirstPayment(s.w, saves);
  s.w.faults.push({ key: "wallet:broker-fee", applied: true, kill: true });
  const request = s.h.service.Handle_PlaceMultiSellOrder([{ type: "list", items: [entry] }, false, 90, null], sessionOf(s.id));
  assert.equal((await until(request)).done, false, "stopped");
  assert.equal(saved(), true, "saved before the first payment");
  await restart(s.h);
  nothingLeft(s.h, s.id);
  assert.equal(s.hangar(), 1);
});
