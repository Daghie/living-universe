"use strict";
// MARKET DEBIT A (1.0.3): when the wallet's answer to a payment in a matched deal is not clear, the deal is finished or
// refunded exactly once. Only a CLEAR refusal undoes; "not known" goes forward with the SAME key through the recovery job.
// The wallet process is a stand-in transport: it runs the real wallet command (balance + receipt), then may lose the answer.
// A crash is the state it leaves on disk (no undo ran, no job was queued), so the crash rows start from that record.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const gameStore = require(path.join(__dirname, "../src/gameStore"));
const custody = require(path.join(__dirname, "../src/services/inventory/marketItemCustody"));
const characters = require(path.join(__dirname, "../src/services/character/characterState"));
const wallets = require(path.join(__dirname, "../src/services/account/walletState"));
const authority = require(path.join(__dirname, "../src/services/account/walletCommandAuthority"));
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const log = require(path.join(__dirname, "../src/utils/logger"));
const util = require("node:util");
const corpWallets = require(path.join(__dirname, "../src/services/corporation/corpWalletState"));
const corpFixtures = require(path.join(__dirname, "../src/services/corporation/coreFixtureSeeder"));
const runtime = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const { resolveItemByTypeID } = require(path.join(__dirname, "../src/services/inventory/itemTypeRegistry"));

const STATION = 60003760, TYPE = 34, QTY = 5, PRICE = 10, COST = QTY * PRICE, START = 1_000_000;
let seq = 0;
// The item text of every payment, as the market writes it (getMarketTypeLabel) for a player's request and for its job alike.
// The wallet knows a payment again by its key AND its text: another text under the same key is refused, not answered again.
const named = resolveItemByTypeID(TYPE);
const LABEL = named && named.name ? `${named.name} (${TYPE})` : `type ${TYPE}`;

function newCharacter(balance = START) {
  const id = 90081000 + (++seq);
  assert.equal(characters.writeCharacterRecord(id, { characterID: id, name: `Trader ${seq}`, balance,
    corporationID: 1000001, stationID: STATION, solarSystemID: 30000142 }).success, true);
  return id;
}
const balanceOf = id => wallets.getCharacterWallet(id).balance;
const failure = code => Object.assign(new Error(code), { code });

// fault: { key: end of the idempotency key, applied: did the command run, code }
function walletProcess(t) {
  const faults = [];
  const transport = {
    async execute(commandType, payload) {
      if (commandType === "owner.seed") return { success: true };
      const key = String(payload?.options?.idempotencyKey || "");
      const at = faults.findIndex(fault => key.endsWith(fault.key));
      const fault = at >= 0 ? faults.splice(at, 1)[0] : null;
      if (fault && !fault.applied) throw failure(fault.code);
      let result;
      authority._resetWalletAuthorityExecutionModeForTests();
      try {
        result = authority.executeWalletCommand(commandType, payload);
      } finally {
        authority.enableWalletAuthorityProcess({ transport, start: false });
      }
      if (fault) throw failure(fault.code);
      return result;
    },
  };
  authority.enableWalletAuthorityProcess({ transport, start: false });
  t.after(() => authority._resetWalletAuthorityExecutionModeForTests());
  return { faults };
}

function harness(t) {
  const calls = { fills: [], grants: 0, moves: [], jobs: [] };
  // gone: the fill answers with nothing filled. other: answers for the calls of a real market handler.
  const daemon = { refuse: false, gone: false, other: {} };
  t.mock.method(marketDaemonClient, "call", async (method, request) => {
    if (daemon.other[method]) return daemon.other[method](request);
    if (method !== "FillOrder") throw new Error(`unexpected market call ${method}`);
    calls.fills.push(request.idempotency_key);
    if (daemon.refuse) {
      throw Object.assign(new Error("order gone"), { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false });
    }
    if (daemon.gone) return { filled_quantity: 0, vol_remaining: QTY, state: "cancelled", price: PRICE };
    return { filled_quantity: QTY, vol_remaining: 0, state: "filled", price: PRICE };
  });
  t.mock.method(custody, "grantSeedItem", () => { calls.grants += 1; return { success: true, data: { changes: [] } }; });
  t.mock.method(custody, "transferItem", request => {
    calls.moves.push(request.idempotencyKey);
    return { success: true, data: { item: { ...request.item, ownerID: request.ownerID }, changes: [] } };
  });
  for (const level of ["warn", "error", "info"]) t.mock.method(log, level, () => {});
  const scheduler = { schedule: async job => { calls.jobs.push(job); }, cancel: async () => {} };
  proxy.bindDurableScheduler(scheduler);
  t.after(() => { proxy.unbindDurableScheduler(scheduler); proxy.__testHooks.stopMarketExpiryPollerForTests(); });
  return { calls, daemon, scheduler };
}

function base(direction, extra) {
  const n = ++seq;
  return { schemaVersion: 1, direction, status: "forward", operationKey: `debit-a-${n}`, sagaID: `debit-a-${n}`,
    orderID: `97${n}`, destinationStationID: STATION, typeID: TYPE, availableQuantity: QTY, orderPrice: PRICE,
    stationMarketOwnerID: STATION, achievementContributionsRecorded: true, daemonAttempted: false, fillResponse: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra };
}

function put(record) {
  assert.equal(escrow.putEscrowRecordDurable(record).success, true);
  return record;
}

function seedSell(extra = {}, buyerBalance = START) {
  const buyer = newCharacter(buyerBalance);
  const saga = base("buyer-consumes-seed-sell", { orderSource: "station", chargeBuyerWallet: true, buyerCharacterID: buyer,
    buyerWalletID: buyer, tradedQuantity: QTY, grossCost: COST, buyerDebited: false, ...extra });
  saga.anchorOrderID = `96${saga.orderID}`;
  const record = put({ orderId: saga.anchorOrderID, escrowType: "seed-fill", pendingFill: saga });
  return { buyer, saga, record, anchor: saga.anchorOrderID,
    run: () => proxy.__testHooks.executeSeedSellFillSaga(record, saga, LABEL) };
}

const leg = (saga, sellerID) => ({ sourceItem: { itemID: 7000 + seq, typeID: TYPE, ownerID: sellerID, locationID: STATION,
  flagID: 4, stacksize: QTY, singleton: 0 }, quantity: QTY, forwardKey: `${saga.operationKey}:inventory:0`,
compensationKey: `${saga.operationKey}:inventory-compensate:0`, destinationItem: null, changes: [], compensated: false });

function playerFill(direction, extra = {}) {
  const buyer = newCharacter(), seller = newCharacter();
  const sell = direction === "buyer-consumes-player-sell";
  const saga = base(direction, { attempt: 1, buyerCharacterID: buyer, buyerWalletID: buyer, sellerCharacterID: seller,
    sellerWalletID: seller, salesTax: 0, sellerCredited: false, taxDebited: false, priceImprovementRefund: 0,
    ...(sell ? { tradedQuantity: QTY, grossCost: COST, chargeBuyerWallet: true, buyerDebited: false, priceImprovementRefunded: false }
      : { fillableQuantity: QTY, grossAmount: COST }), ...extra });
  saga.itemLegs = [leg(saga, seller)];
  const anchor = saga.orderID;
  const record = put({ orderId: anchor, escrowType: sell ? "sell" : "buy", ownerId: sell ? seller : buyer,
    walletOwnerId: sell ? seller : buyer, isCorp: false, accountKey: 1000, pendingFill: saga });
  const execute = sell ? proxy.__testHooks.executePlayerSellFillSaga : proxy.__testHooks.executePlayerBuyFillSaga;
  return { buyer, seller, saga, record, anchor, run: () => execute(record, saga, LABEL) };
}

const recover = f => proxy.handleDurableMarketFillRecovery({ attempt: 1,
  payload: { anchorOrderID: f.anchor, operationKey: f.saga.operationKey } });
const open = f => escrow.getEscrowRecord(f.anchor)?.pendingFill || null;
const unclear = error => error.pending === true;
const debitKey = "wallet:buyer-debit", creditKey = "wallet:seller-credit";

test("MD1 debit done, answer lost: record stays, one job, no refund; the job finishes it with one debit and one delivery", async t => {
  const h = harness(t), w = walletProcess(t), f = seedSell();
  w.faults.push({ key: debitKey, applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(f.run());
  assert.ok(open(f), "record still there");
  assert.equal(h.calls.jobs.length, 1, "one recovery job");
  assert.equal(balanceOf(f.buyer), START - COST, "no refund");
  assert.equal((await recover(f)).state, "settled");
  assert.equal(balanceOf(f.buyer), START - COST, "one debit");
  assert.equal(h.calls.grants, 1, "goods once");
  assert.equal(open(f), null, "record gone");
});

test("MD2 no answer and NOT debited: nothing is undone, the job pays once", async t => {
  const h = harness(t), w = walletProcess(t), f = seedSell();
  w.faults.push({ key: debitKey, applied: false, code: "AUTHORITY_REQUEST_TIMEOUT" });
  await assert.rejects(f.run(), unclear);
  assert.equal(balanceOf(f.buyer), START);
  assert.equal(h.calls.jobs.length, 1);
  await recover(f);
  assert.equal(balanceOf(f.buyer), START - COST, "paid once by the job");
  assert.equal(h.calls.grants, 1);
  assert.equal(open(f), null);
});

test("MD3 a clear refusal (not enough ISK) undoes: nothing moves, no job", async t => {
  const h = harness(t); walletProcess(t);
  const f = seedSell({}, 1);
  await assert.rejects(f.run(), error => error.walletOutcomeUnknown !== true && error.pending !== true);
  assert.equal(open(f), null, "undone");
  assert.equal(balanceOf(f.buyer), 1);
  assert.equal(h.calls.jobs.length, 0);
  assert.equal(h.calls.fills.length, 0);
  assert.equal(h.calls.grants, 0);
});

test("MD4 unclear debit, then the daemon refuses: one debit, one refund", async t => {
  const h = harness(t), w = walletProcess(t), f = seedSell();
  w.faults.push({ key: debitKey, applied: true, code: "AUTHORITY_PROCESS_EXITED" });
  await assert.rejects(f.run(), unclear);
  h.daemon.refuse = true;
  assert.equal((await recover(f)).state, "failed-and-compensated");
  assert.equal(balanceOf(f.buyer), START);
  assert.equal(open(f), null);
  assert.equal(h.calls.grants, 0);
});

for (const [n, direction] of [[1, "buyer-consumes-player-sell"], [2, "seller-fills-player-buy"]]) {
  test(`MD5 an unclear wallet answer is settled exactly once (case ${n})`, async t => {
    const h = harness(t), w = walletProcess(t), f = playerFill(direction);
    w.faults.push({ key: creditKey, applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
    await assert.rejects(f.run());
    assert.ok(open(f), "record still there");
    assert.equal(h.calls.jobs.length, 1);
    await recover(f);
    assert.equal(balanceOf(f.seller), START + COST, "settled once");
    assert.equal(balanceOf(f.buyer), direction === "buyer-consumes-player-sell" ? START - COST : START);
    assert.deepEqual(h.calls.moves, [`${f.saga.operationKey}:inventory:0`], "settled once");
    assert.equal(open(f), null);
  });
}

test("MD11 unclear price difference, then refused: taken back once with the undo", async t => {
  const h = harness(t), w = walletProcess(t), f = seedSell({ priceImprovementRefund: 7, priceImprovementRefunded: false });
  w.faults.push({ key: "wallet:price-improvement-refund", applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(f.run());
  assert.ok(open(f), "record still there");
  assert.equal(h.calls.jobs.length, 1);
  h.daemon.refuse = true;
  await recover(f);
  assert.equal(balanceOf(f.buyer), START, "debit and price difference both taken back once");
  assert.equal(open(f), null);
});

// A sale into a faction bid that the world stops tracking before the recovery job runs.
function seedBuy(t, extra = {}) {
  const bid = { tracked: true, unreadable: false, checks: 0, untrackedFrom: Infinity, settled: 0 };
  // The module's own names are getters onto this one instance: the market reads them through it.
  const world = runtime.getDefaultLivingEconomyRuntime();
  t.mock.method(world, "recheckProcurementFill", () => {
    if (bid.unreadable) throw new Error("economy state cannot be read");
    bid.checks += 1;
    return bid.tracked && bid.checks < bid.untrackedFrom ? { success: true, quantity: QTY }
      : { success: false, errorMsg: "PROCUREMENT_ORDER_NOT_TRACKED" };
  });
  // The faction's own books once the seller is paid; the bid of these rows is not in them.
  t.mock.method(world, "settleProcurementFill", async () => {
    if (!bid.tracked) throw new Error("PROCUREMENT_ORDER_NOT_TRACKED");
    bid.settled += 1;
    return { success: true };
  });
  for (const name of ["reserveSeedItem", "consumeSeedItem", "releaseSeedItem"]) {
    t.mock.method(custody, name, request => ({ success: true, data: { item: request.item, changes: [] } }));
  }
  const trader = newCharacter();
  const saga = base("seller-fills-seed-buy", { orderSource: "living_economy", sellerCharacterID: trader,
    sellerWalletID: trader, fillableQuantity: QTY, grossAmount: COST, salesTax: 0, sellerCredited: false, taxDebited: false,
    ...extra });
  saga.anchorOrderID = `96${saga.orderID}`;
  const item = { itemID: 7000 + seq, typeID: TYPE, ownerID: trader, locationID: STATION, flagID: 4 };
  const consumed = Boolean(saga.fillResponse);
  saga.itemLegs = [{ quantity: QTY, reserved: consumed, consumed, sourceItem: item, destinationItem: consumed ? item : null,
    reserveKey: `r-${saga.operationKey}`, consumeKey: `c-${saga.operationKey}`, releaseKey: `l-${saga.operationKey}` }];
  put({ orderId: saga.anchorOrderID, escrowType: "seed-fill", pendingFill: saga });
  return { trader, saga, bid, anchor: saga.anchorOrderID };
}
const filled = { daemonAttempted: true, fillResponse: { filled_quantity: QTY, vol_remaining: 0, state: "filled", price: PRICE } };
const fee = () => ({ initialOrderBrokerFee: { amount: 25, securityTaxAmount: 0, side: "sell", stationID: STATION,
  marketOwnerID: STATION, structureOwnerCorpID: 0 } });

test("MD12 unclear fee, then refused: the fee is settled with its own key and then undone", async t => {
  harness(t);
  const w = walletProcess(t), f = seedBuy(t, fee());
  Object.assign(f.saga.initialOrderBrokerFee, { characterID: f.trader, payer: { id: f.trader, isCorp: false, accountKey: 1000 } });
  put({ orderId: f.anchor, escrowType: "seed-fill", pendingFill: f.saga });
  w.faults.push({ key: "wallet:initial-broker-fee", applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await recover(f).catch(() => {});
  assert.ok(open(f), "record still there");
  f.bid.tracked = false;
  await recover(f);
  assert.equal(balanceOf(f.trader), START, "fee back once");
  assert.equal(open(f), null);
});

test("MD13 an unclear wallet answer is settled exactly once (case 3)", async t => {
  const h = harness(t), w = walletProcess(t), f = seedBuy(t, filled);
  w.faults.push({ key: creditKey, applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(recover(f));
  f.bid.tracked = false;
  await recover(f);
  assert.equal(balanceOf(f.trader), START, "paid back once");
  assert.equal(h.calls.grants, 1, "goods returned once");
  assert.equal(open(f), null);
});

test("MD14 an unclear wallet answer is settled exactly once (case 4)", async t => {
  const h = harness(t), w = walletProcess(t), f = seedBuy(t, filled);
  w.faults.push({ key: creditKey, applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(recover(f), unclear);
  assert.equal(characters.writeCharacterRecord(f.trader, { ...characters.getCharacterRecord(f.trader), balance: 1 }).success, true);
  f.bid.tracked = false;
  assert.equal((await recover(f)).state, "settled");
  assert.equal(balanceOf(f.trader), 1);
  assert.equal(h.calls.grants, 0);
  assert.equal(open(f), null);
});

// U3: without the wallet process the game saves the characters table itself; that save failing after a sure debit.
test("MD6 the characters save fails after a sure debit: not 'not paid'; the job finishes it", async t => {
  const h = harness(t), f = seedSell();
  const real = gameStore.flushTableSync;
  let failed = 0;
  t.mock.method(gameStore, "flushTableSync", function (table, options) {
    if (table === "characters" && failed === 0) { failed += 1; return { success: false, errorMsg: "FLUSH_ERROR" }; }
    return real.call(this, table, options);
  });
  await assert.rejects(f.run(), unclear);
  assert.equal(failed, 1);
  assert.ok(open(f), "record still there");
  assert.equal(balanceOf(f.buyer), START - COST, "no refund");
  await recover(f);
  assert.equal(balanceOf(f.buyer), START - COST);
  assert.equal(h.calls.grants, 1);
  assert.equal(open(f), null);
});

test("MD7 with the wallet process on, the market does not wait for the game's characters save", async t => {
  const h = harness(t); walletProcess(t);
  const f = seedSell();
  const real = gameStore.flushTableSync;
  t.mock.method(gameStore, "flushTableSync", function (table, options) {
    return table === "characters" ? { success: false, errorMsg: "FLUSH_ERROR" } : real.call(this, table, options);
  });
  await f.run();
  assert.equal(balanceOf(f.buyer), START - COST);
  assert.equal(h.calls.grants, 1);
  assert.equal(open(f), null);
});

test("MD8 the undo's refund is unclear: a job is queued and refunds exactly once (also: crash after the refund)", async t => {
  const h = harness(t), w = walletProcess(t), f = seedSell();
  h.daemon.refuse = true;
  w.faults.push({ key: "wallet:buyer-compensate", applied: true, code: "AUTHORITY_REQUEST_TIMEOUT" });
  // The daemon was asked and clearly refused, so the first run undoes at once; the undo's own answer is lost.
  await assert.rejects(f.run(), unclear);
  assert.equal(open(f).status, "compensating");
  assert.equal(h.calls.jobs.length, 1, "the half-done undo has a job");
  await recover(f);
  assert.equal(balanceOf(f.buyer), START, "one refund");
  assert.equal(open(f), null);
});

test("MD-C1 crash before the debit: the job pays once", async t => {
  const h = harness(t); walletProcess(t);
  const f = seedSell();
  await recover(f);
  assert.equal(balanceOf(f.buyer), START - COST);
  assert.equal(h.calls.grants, 1);
  assert.equal(open(f), null);
});

// "Answer received but the flag not saved" leaves the same disk and wallet as "no answer".
test("MD-C2 crash after the debit, flag not on disk: the same key is sent again, one debit", async t => {
  const h = harness(t), w = walletProcess(t), f = seedSell();
  proxy.unbindDurableScheduler(h.scheduler); // the process died before a job was queued
  w.faults.push({ key: debitKey, applied: true, code: "AUTHORITY_PROCESS_EXITED" });
  await assert.rejects(f.run(), unclear);
  assert.equal(open(f).buyerDebited, false);
  assert.equal(h.calls.jobs.length, 0);
  proxy.bindDurableScheduler(h.scheduler);
  await proxy.reconcileDurableMarketOrders().catch(() => {});
  assert.ok(h.calls.jobs.some(job => job.payload.anchorOrderID === f.anchor), "the start-up pass finds the record");
  await recover(f);
  assert.equal(balanceOf(f.buyer), START - COST);
  assert.equal(h.calls.grants, 1);
  assert.equal(open(f), null);
});

test("MD-C3 crash after the flag was saved, daemon not asked: no second debit", async t => {
  const h = harness(t); walletProcess(t);
  const f = seedSell({ buyerDebited: true }, START - COST);
  await recover(f);
  assert.equal(balanceOf(f.buyer), START - COST);
  assert.equal(h.calls.grants, 1);
  assert.equal(open(f), null);
});

test("MD-C4 crash during the undo, before the refund: one refund", async t => {
  const h = harness(t); walletProcess(t);
  const f = seedSell({ buyerDebited: true, status: "compensating" }, START - COST);
  await recover(f);
  assert.equal(balanceOf(f.buyer), START);
  assert.equal(h.calls.grants, 0);
  assert.equal(open(f), null);
});

test("MD9 an open record carries nothing new (a world can go back to 1.0.2)", async t => {
  harness(t);
  const w = walletProcess(t), f = seedSell();
  const before = Object.keys(open(f)).sort();
  w.faults.push({ key: debitKey, applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(f.run());
  assert.deepEqual(Object.keys(open(f)).filter(key => !before.includes(key)), []);
  assert.equal("walletOutcomeUnknown" in open(f), false);
});

test("MD10 a price change keeps its reserve while a matched fill waits for its payment, not while it is undone", () => {
  const waiting = playerFill("seller-fills-player-buy", { crossingOrderID: "8801" });
  assert.equal(proxy.__testHooks.hasPendingCrossingFillSaga("8801"), true, "queued before the daemon was asked");
  put({ ...waiting.record, pendingFill: { ...waiting.saga, status: "compensating" } });
  assert.equal(proxy.__testHooks.hasPendingCrossingFillSaga("8801"), false, "being undone");
});

const sessionOf = id => ({ charid: id, characterID: id, corpid: 1000001, stationid: STATION, stationID: STATION,
  solarsystemid: 30000142, solarsystemid2: 30000142, regionid: 10000002, sendNotification() {} });
const orderOf = (orderID, ownerID, row = {}) => ({ order_id: orderID, owner_id: ownerID, is_corp: false, state: "open",
  row: { order_id: orderID, station_id: STATION, solar_system_id: 30000142, region_id: 10000002, type_id: TYPE,
    price: PRICE, vol_remaining: QTY, bid: true, range_value: -1, ...row } });
const settling = error => /still being settled/.test(util.inspect(error, { depth: 12 }));
function marketHandlers(h, order) {
  const asked = [];
  Object.assign(h.daemon.other, {
    SweepExpiredOrders: () => ({ expired_count: 0 }),
    GetOrderEvents: () => [],
    GetOrder: () => order,
    CancelOrder: () => { asked.push("cancel"); return { state: "open" }; },
    ModifyOrder: () => { asked.push("modify"); return { state: "open", vol_remaining: QTY }; },
  });
  return { asked, service: new proxy() };
}

test("MD15 a waiting deal's order is not cancelled or changed; after a restart and the deal's end it is free", async t => {
  const h = harness(t), w = walletProcess(t), f = playerFill("seller-fills-player-buy");
  const m = marketHandlers(h, orderOf(f.saga.orderID, f.buyer));
  w.faults.push({ key: creditKey, applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(f.run());
  const balance = balanceOf(f.buyer);
  await assert.rejects(m.service.Handle_CancelCharOrder([f.saga.orderID], sessionOf(f.buyer)), settling);
  await assert.rejects(m.service.Handle_ModifyCharOrder([f.saga.orderID, PRICE + 2], sessionOf(f.buyer)), settling);
  assert.deepEqual(m.asked, [], "the market was not asked");
  assert.equal(balanceOf(f.buyer), balance, "no money moved");
  h.calls.jobs.length = 0;
  await proxy.reconcileDurableMarketOrders().catch(() => {});
  assert.ok(h.calls.jobs.some(job => job.payload.anchorOrderID === f.anchor), "the start-up pass finds the deal");
  await recover(f);
  assert.equal(open(f), null);
  await m.service.Handle_CancelCharOrder([f.saga.orderID], sessionOf(f.buyer));
  assert.deepEqual(m.asked, ["cancel"], "free again");
});

test("MD16 the other order of a waiting deal is not cancelled either", async t => {
  const h = harness(t);
  const f = playerFill("seller-fills-player-buy", { crossingOrderID: "98802" });
  const m = marketHandlers(h, orderOf("98802", f.seller, { bid: false }));
  await assert.rejects(m.service.Handle_CancelCharOrder(["98802"], sessionOf(f.seller)), settling);
  assert.deepEqual(m.asked, []);
  put({ ...f.record, pendingFill: null });
});

const nothingFilled = [
  [1, () => seedSell(), f => [f.buyer]],
  [2, t => {
    const f = seedBuy(t);
    return { ...f, run: () => proxy.__testHooks.executeSeedBuyFillSaga(escrow.getEscrowRecord(f.anchor), f.saga, LABEL) };
  }, f => [f.trader]],
  [3, () => playerFill("buyer-consumes-player-sell"), f => [f.buyer, f.seller]],
  [4, () => playerFill("seller-fills-player-buy"), f => [f.buyer, f.seller]],
];
for (const [name, make, parties] of nothingFilled) {
  test(`MD17 a matched deal ends exactly once (case ${name})`, async t => {
    const h = harness(t); walletProcess(t);
    const f = make(t);
    h.daemon.gone = true;
    await assert.rejects(f.run());
    for (const id of parties(f)) assert.equal(balanceOf(id), START, "as before the deal");
    assert.equal(h.calls.grants, 0);
    assert.equal(open(f), null);
  });
}

const chargeFee = f => {
  Object.assign(f.saga.initialOrderBrokerFee, { characterID: f.trader, payer: { id: f.trader, isCorp: false, accountKey: 1000 } });
  put({ orderId: f.anchor, escrowType: "seed-fill", pendingFill: f.saga });
};

test("MD18 a resumed sale with an unclear fee waits while the bid cannot be read, and settles once", async t => {
  const h = harness(t);
  const w = walletProcess(t), f = seedBuy(t, fee());
  chargeFee(f);
  w.faults.push({ key: "wallet:initial-broker-fee", applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(recover(f));
  f.bid.unreadable = true;
  await assert.rejects(recover(f));
  assert.ok(open(f), "record still there");
  assert.equal(balanceOf(f.trader), START - 25, "fee paid once");
  assert.equal(h.calls.fills.length, 0, "the market was not asked");
  f.bid.unreadable = false;
  await recover(f);
  assert.equal(balanceOf(f.trader), START - 25 + COST);
  assert.equal(f.bid.settled, 1, "the faction's side settled once");
  assert.equal(open(f), null);
});

test("MD19 a first refusal whose fee refund stops half way has a job, which refunds once", async t => {
  const h = harness(t), w = walletProcess(t), f = seedBuy(t, fee());
  chargeFee(f);
  f.bid.untrackedFrom = 2;
  w.faults.push({ key: "wallet:initial-broker-fee-refund", applied: false, code: "AUTHORITY_REQUEST_TIMEOUT" });
  await assert.rejects(proxy.__testHooks.executeSeedBuyFillSaga(escrow.getEscrowRecord(f.anchor), f.saga, LABEL));
  assert.equal(h.calls.jobs.length, 1, "the half-done refusal has a job");
  await recover(f);
  assert.equal(balanceOf(f.trader), START, "fee back once");
  assert.equal(open(f), null);
});

test("MD20 a synthetic pilot that is 'not found' is not a clear answer; an ordinary id is", async t => {
  const h = harness(t); walletProcess(t);
  const pilot = 2_120_000_007, ordinary = 90000999;
  const a = seedSell({ buyerCharacterID: pilot, buyerWalletID: pilot });
  await assert.rejects(a.run(), unclear);
  assert.ok(open(a), "record still there");
  assert.equal(h.calls.jobs.length, 1);
  put({ ...a.record, pendingFill: null });
  const b = seedSell({ buyerCharacterID: ordinary, buyerWalletID: ordinary });
  await assert.rejects(b.run(), error => error.pending !== true);
  assert.equal(open(b), null, "undone");
  assert.equal(h.calls.jobs.length, 1);
});

test("MD21 corporation wallet, debit done and answer lost: one debit, goods once", async t => {
  const h = harness(t);
  corpFixtures.ensureCoreFixtures();
  const corp = corpFixtures.PLAYER_CORPORATION_ID;
  assert.equal(corpWallets.setCorporationWalletDivisionBalance(corp, 1000, START).success, true);
  const w = walletProcess(t), f = seedSell({ buyerIsCorp: true, buyerWalletID: corp, buyerAccountKey: 1000 });
  w.faults.push({ key: debitKey, applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(f.run());
  assert.ok(open(f), "record still there");
  await recover(f);
  authority._resetWalletAuthorityExecutionModeForTests();
  assert.equal(corpWallets.getCorporationWalletBalance(corp, 1000), START - COST, "one debit");
  assert.equal(balanceOf(f.buyer), START, "the pilot's own wallet is untouched");
  assert.equal(h.calls.grants, 1);
  assert.equal(open(f), null);
});

test("MD22 sales tax taken and the answer lost: taken once, the deal finishes", async t => {
  const h = harness(t), w = walletProcess(t), f = playerFill("buyer-consumes-player-sell", { salesTax: 3 });
  w.faults.push({ key: "wallet:tax-debit", applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(f.run());
  assert.ok(open(f), "record still there");
  await recover(f);
  assert.equal(balanceOf(f.seller), START + COST - 3);
  assert.equal(balanceOf(f.buyer), START - COST);
  assert.equal(h.calls.moves.length, 1);
  assert.equal(open(f), null);
});

test("MD23 price change through the handler, deal queued then refused: the record keeps the new price and reserve", async t => {
  const h = harness(t), w = walletProcess(t);
  const buyer = newCharacter(), orderID = "98023", raised = PRICE + 2;
  put({ orderId: orderID, escrowType: "buy", ownerId: buyer, walletOwnerId: buyer, isCorp: false, accountKey: 1000,
    typeId: TYPE, stationId: STATION, price: PRICE, remainingQuantity: QTY, escrowAmount: COST });
  const m = marketHandlers(h, orderOf(orderID, buyer));
  h.daemon.other.GetOrders = () => ({ buys: [], sells: [{ order_id: "97023", source: "seed", price: PRICE,
    vol_remaining: QTY, station_id: STATION, type_id: TYPE, solar_system_id: 30000142 }] });
  w.faults.push({ key: "wallet:price-improvement-refund", applied: true, code: "WALLET_AUTHORITY_COMMIT_AMBIGUOUS" });
  await assert.rejects(m.service.Handle_ModifyCharOrder([orderID, raised], sessionOf(buyer)));
  const held = () => escrow.getEscrowRecord(orderID);
  assert.equal(held().price, raised, "new price");
  assert.equal(held().escrowAmount, raised * QTY, "new reserve");
  h.daemon.refuse = true;
  const job = h.calls.jobs.find(entry => entry.payload && entry.payload.operationKey);
  await proxy.handleDurableMarketFillRecovery({ attempt: 1, payload: job.payload });
  assert.equal(held().escrowAmount, raised * QTY, "a later cancel pays the whole reserve back");
});

// A buy order of QTY at PRICE whose price change matches a sale order at once.
function priceChange(t, orderID, newPrice) {
  const h = harness(t); walletProcess(t);
  const buyer = newCharacter();
  put({ orderId: orderID, escrowType: "buy", ownerId: buyer, walletOwnerId: buyer, isCorp: false, accountKey: 1000,
    typeId: TYPE, stationId: STATION, price: PRICE, remainingQuantity: QTY, escrowAmount: COST });
  const m = marketHandlers(h, orderOf(orderID, buyer));
  h.daemon.other.GetOrders = () => ({ buys: [], sells: [{ order_id: `1${orderID}`, source: "seed",
    price: Math.min(PRICE, newPrice), vol_remaining: QTY, station_id: STATION, type_id: TYPE, solar_system_id: 30000142 }] });
  return { h, m, buyer, held: () => escrow.getEscrowRecord(orderID),
    run: () => m.service.Handle_ModifyCharOrder([orderID, newPrice], sessionOf(buyer)) };
}

for (const [n, orderID, newPrice] of [[1, "98024", PRICE + 2], [2, "98025", PRICE - 2]]) {
  test(`MD24 a price change ends with wallet and order record in step (case ${n})`, async t => {
    const c = priceChange(t, orderID, newPrice);
    let paid = null;
    c.h.daemon.other.ModifyOrder = () => { paid = balanceOf(c.buyer); return { state: "open", vol_remaining: QTY }; };
    c.h.daemon.gone = true;
    await assert.rejects(c.run());
    assert.notEqual(paid, START);
    assert.equal(balanceOf(c.buyer), paid, "the change stays paid");
    assert.equal(c.held().price, newPrice);
    assert.equal(c.held().escrowAmount, newPrice * QTY);
    assert.equal(proxy.__testHooks.hasPendingCrossingFillSaga(orderID), false, "no deal open");
  });
}

test("MD25 a price change ends with wallet and order record in step (case 3)", async t => {
  const c = priceChange(t, "98026", PRICE + 2);
  // The market's own clear refusal. A plain error is "no clear answer" since the order record of a price change
  // (marketUnclearPlacement MB11: the job settles it), so it no longer gives everything back at once.
  c.h.daemon.other.ModifyOrder = () => {
    throw Object.assign(new Error("no new price"), { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false });
  };
  await assert.rejects(c.run());
  assert.equal(balanceOf(c.buyer), START, "all goes back");
  assert.equal(c.held().price, PRICE);
  assert.equal(c.held().escrowAmount, COST);
});

test("MD26 a refused sale is settled exactly once (case 2)", async t => {
  const h = harness(t), w = walletProcess(t), f = seedBuy(t, fee());
  chargeFee(f);
  f.bid.untrackedFrom = 3;
  w.faults.push({ key: "wallet:initial-broker-fee-refund", applied: false, code: "AUTHORITY_REQUEST_TIMEOUT" });
  await assert.rejects(proxy.__testHooks.executeSeedBuyFillSaga(escrow.getEscrowRecord(f.anchor), f.saga, LABEL));
  assert.equal(h.calls.grants, 1, "goods returned");
  w.faults.push({ key: creditKey, applied: false, code: "AUTHORITY_REQUEST_TIMEOUT" });
  await recover(f);
  assert.equal(w.faults.length, 1, "no proceeds sent");
  assert.equal(balanceOf(f.trader), START);
  assert.equal(h.calls.grants, 1);
  assert.equal(open(f), null);
});

test("MD27 a price change ends with wallet and order record in step (case 4)", async t => {
  const c = priceChange(t, "98027", PRICE + 2);
  c.h.daemon.other.ModifyOrder = () => ({ state: "cancelled", vol_remaining: QTY });
  await assert.rejects(c.run(), error => /no longer open/.test(util.inspect(error, { depth: 12 })));
  assert.equal(balanceOf(c.buyer), START, "all goes back");
  assert.equal(c.held().price, PRICE);
  assert.equal(c.held().escrowAmount, COST);
  assert.equal(c.h.calls.fills.length, 0, "nothing matched");
});

test("MD28 a price change ends with wallet and order record in step (case 5)", async t => {
  const c = priceChange(t, "98028", PRICE + 2);
  const onlyTheRaise = 2 * QTY;
  assert.equal(characters.writeCharacterRecord(c.buyer, { ...characters.getCharacterRecord(c.buyer), balance: onlyTheRaise }).success, true);
  await assert.rejects(c.run(), error => /requires/.test(util.inspect(error, { depth: 12 })));
  assert.deepEqual(c.m.asked, [], "the market was not asked");
  assert.equal(balanceOf(c.buyer), onlyTheRaise, "nothing taken");
  assert.equal(c.held().escrowAmount, COST);
});
