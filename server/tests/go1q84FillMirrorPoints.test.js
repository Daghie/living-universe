"use strict";
// go1q84 (market-fill-84, 7 Dec 2026): a faction seed purchase (executeFactionPurchase ->
// executeSeedSellFillSagaUnlocked, CHECK-fill814 line 18 item (a)) mirrors the trade row at
// EXACTLY two points: creation (before any effect) and factionCompleted (after every effect,
// before the journal is cleared). Every intermediate step lives only in the escrow journal.
//
// Why: each intermediate mirror was a 250 ms budgeted faction-source fence a saga step had to
// win before it could go on. Under load one lost fence threw FLUSH_PENDING mid-saga (:814:
// 'Fill recovery failed ... marketProxyService.js:4022'), and the whole step retried 2 s later.
// The journal (putEscrowRecordDurable, its own 5 s fence) is what makes every step recoverable:
// executeFactionPurchase and handleDurableMarketFillRecovery both read it before the row mirror.
//
// Rows:
//  M1 the two mirrors, and only those: a full faction purchase calls savePurchaseSaga twice
//     (creation, factionCompleted). RED on dev/e714ca33c, where the intermediate persists mirror.
//  M2 a pending mirror fence at factionCompleted cannot stop the fill: the pending attempt has
//     already committed the daemon fill and journaled factionCompleted, and the recovery settles
//     it exactly once. RED on dev, where the second mirror is the pre-execute persist and the
//     fill never runs before the pending fence.
//  C1..C4 one row per REMOVED journal fence point (first persist after creation, daemonAttempted,
//     fill receipt, achievements): the process dies (CRASH_AFTER_COMMIT) right after that
//     point's escrow flush, the durable journal carries the point, the trade row did not move
//     past creation, and the restart settles the saga and the trade exactly once. Each row is RED
//     if its journal step is removed (the crash then lands on the next point and the durable
//     state assertion fails). C2-C4 are also RED on dev (the row mirror advanced per step).
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createStationExchange } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingStationExchange"));
const { EMPLOYERS } = require(path.join(__dirname, "../src/services/corporation/empireEmployers"));
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const runtimePath = require.resolve(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
require(runtimePath);
let currentExchange = null;
require.cache[runtimePath].exports = { getStationExchange: () => currentExchange };
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const gameStore = require(path.join(__dirname, "../src/gameStore"));
const { pendingError } = require(path.join(__dirname, "../src/_secondary/persistencePending"));

const employer = EMPLOYERS.find(row => row.specialty === "industry");
const STATION_ID = 60003760, TYPE_ID = 34, PRICE = 10, QUANTITY = 3;

// The real exchange and the real proxy purchase path; only the daemon and the row checkpoint are
// fixtures (as marketStationTrading.test.js), so persistSeedMarketFillSaga, the escrow journal,
// the saga steps and savePurchaseSaga are the product code under test.
function buildHarness(t, { checkpoint } = {}) {
  const state = { funds: { factionID: employer.factionID, cashISK: 1000, escrowISK: 0, spentISK: 0 } };
  const mirrorCalls = [];
  const failures = [];
  const creditReceipts = new Set();
  let credited = 0;
  const exchange = createStationExchange({
    state,
    checkpoint: checkpoint || (() => {}),
    accountFor: () => state.funds,
    canUseStation: () => true,
    reportFailure: (...args) => failures.push(args),
    pool: { credit(request) {
      if (!creditReceipts.has(request.token)) {
        creditReceipts.add(request.token);
        credited += request.items[0].quantity;
      }
      return { success: true };
    } },
    market: (method, request) => marketDaemonClient.call(method, request),
    purchase: row => proxy.executeFactionPurchase(row),
  });
  currentExchange = exchange;
  const realSavePurchaseSaga = exchange.savePurchaseSaga;
  exchange.savePurchaseSaga = (tradeID, saga) => {
    mirrorCalls.push({
      tradeID,
      factionCompleted: saga.factionCompleted === true,
      daemonAttempted: saga.daemonAttempted === true,
      fillResponse: Boolean(saga.fillResponse),
      achievementContributionsRecorded: saga.achievementContributionsRecorded === true,
      status: saga.status,
    });
    return realSavePurchaseSaga(tradeID, saga);
  };
  return { state, exchange, mirrorCalls, failures, credited: () => credited };
}

function installDaemon(t, orderID) {
  const original = marketDaemonClient.call;
  const fillCalls = [];
  const effects = new Map();
  marketDaemonClient.call = async (method, request) => {
    if (method === "GetOrder") {
      return { order_id: orderID, owner_id: 0, source: "seed", state: "open",
        row: { order_id: orderID, station_id: STATION_ID, type_id: TYPE_ID,
          price: PRICE, vol_remaining: 10, bid: false } };
    }
    if (method === "FillOrder") {
      fillCalls.push(request.idempotency_key);
      if (!effects.has(request.idempotency_key)) {
        effects.set(request.idempotency_key, {
          filled_quantity: QUANTITY, vol_remaining: 10 - QUANTITY, price: PRICE, state: "open" });
      }
      return effects.get(request.idempotency_key);
    }
    throw new Error(`unexpected market call ${method}`);
  };
  t.after(() => {
    marketDaemonClient.call = original;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  });
  return { fillCalls, effects };
}

function buyInput(orderID) {
  return { corporationID: employer.corporationID, stationID: STATION_ID,
    typeID: TYPE_ID, quantity: QUANTITY, price: PRICE, orderID };
}

const ownRecords = orderID => escrow.listEscrowRecords()
  .filter(record => record.pendingFill && String(record.pendingFill.orderID) === String(orderID));

// Arms a crash AFTER the commit of the Nth flush of the marketEscrow journal table: the journal
// row is durable and the process is gone (the in-memory saga of that attempt is lost).
function armJournalCrash(t, atFlush) {
  const real = gameStore.flushTableSync;
  let marketEscrowFlushes = 0;
  gameStore.flushTableSync = function (table, options) {
    const result = real.call(this, table, options);
    if (table === "marketEscrow") {
      marketEscrowFlushes += 1;
      if (marketEscrowFlushes === atFlush) throw new Error("CRASH_AFTER_COMMIT");
    }
    return result;
  };
  t.after(() => { gameStore.flushTableSync = real; });
  return () => marketEscrowFlushes;
}

async function restartAndSettle(f, orderID, daemon, expectedFills) {
  const records = ownRecords(orderID);
  assert.equal(records.length, 1, `one durable journal record for order ${orderID}`);
  const anchor = records[0].orderId;
  const operationKey = records[0].pendingFill.operationKey;
  let settled = null;
  for (let attempt = 1; attempt <= 3 && !settled; attempt += 1) {
    try {
      settled = await proxy.handleDurableMarketFillRecovery({ payload: { anchorOrderID: anchor, operationKey }, attempt });
    } catch (error) {
      assert.equal(error.pending, true, `recovery attempt ${attempt} failed with a non-pending error: ${error && error.message}`);
    }
  }
  assert.ok(settled, "the restart settled the saga");
  assert.equal(settled.state, "settled");
  assert.equal(escrow.getEscrowRecord(anchor), null, "the journal closed once");
  // The trade row is settled by the exchange's own recovery pass, exactly once (the committed
  // fill short-circuits; pool.credit dedupes by the trade receipt token).
  await f.exchange.recover();
  const row = Object.values(f.state.stationTrades)[0];
  assert.equal(row.status, "settled", "the trade row settled");
  assert.equal(row.marketSaga.factionCompleted, true, "the faction side completed on the row");
  assert.deepEqual([f.state.funds.cashISK, f.state.funds.escrowISK, f.state.funds.spentISK], [970, 0, 30],
    "the faction paid once: cash -> escrow -> spent, no double move");
  assert.equal(f.credited(), QUANTITY, "stock credited once");
  assert.equal(daemon.effects.size, 1, "one daemon fill effect across the crash and every replay");
  assert.ok(daemon.fillCalls.length >= expectedFills, `the fill ran (${daemon.fillCalls.length} calls)`);
  assert.ok(daemon.fillCalls.every(key => key === `${operationKey}:daemon-fill`),
    "every daemon call names the one fill identity");
  return row;
}

test("G84-M1 a full faction purchase mirrors the trade row at creation and factionCompleted, and nowhere else", async t => {
  const f = buildHarness(t);
  const daemon = installDaemon(t, "8401");
  const row = await f.exchange.buy(buyInput("8401"));
  assert.equal(row.status, "settled");
  assert.equal(f.mirrorCalls.length, 2,
    `exactly two trade-row mirrors, got ${JSON.stringify(f.mirrorCalls)}`);
  assert.equal(f.mirrorCalls[0].factionCompleted, false, "mirror 1 is the creation state");
  assert.equal(f.mirrorCalls[0].daemonAttempted, false, "creation: no daemon attempt yet");
  assert.equal(f.mirrorCalls[1].factionCompleted, true, "mirror 2 is the completed state");
  assert.ok(f.mirrorCalls.every(call => call.status === "forward"), "no intermediate saga status mirrored");
  assert.deepEqual([f.state.funds.cashISK, f.state.funds.escrowISK, f.state.funds.spentISK], [970, 0, 30]);
  assert.equal(daemon.effects.size, 1);
  assert.equal(ownRecords("8401").length, 0, "the journal closed");
});

test("G84-M2 a pending factionCompleted mirror fence does not block the fill, and the recovery settles once", async t => {
  let pendingTheMirror = 0;
  let pendingNow = false;
  const f = buildHarness(t, {
    checkpoint: () => {
      if (pendingNow) throw pendingError({ timedOut: true }, "DURABLE_FLUSH_PENDING");
    },
  });
  const daemon = installDaemon(t, "8402");
  // The 2nd mirror of this purchase (factionCompleted) answers pending like the field's 250 ms fence.
  const wrapped = f.exchange.savePurchaseSaga;
  let mirrors = 0;
  f.exchange.savePurchaseSaga = (tradeID, saga) => {
    mirrors += 1;
    if (mirrors === 2) pendingNow = true;
    try { return wrapped(tradeID, saga); } finally { pendingNow = false; }
  };

  await assert.rejects(f.exchange.buy(buyInput("8402")), error => error.pending === true);
  assert.equal(mirrors, 2, "the pending answer came from the factionCompleted mirror, not an earlier one");
  assert.equal(daemon.effects.size, 1, "the daemon fill ran before (and despite) the pending mirror fence");
  const records = ownRecords("8402");
  assert.equal(records.length, 1, "the journal is still the recovery source");
  assert.equal(records[0].pendingFill.factionCompleted, true,
    "factionCompleted was journaled before the mirror fence answered pending");
  assert.equal(pendingTheMirror, 0);

  await restartAndSettle(f, "8402", daemon, 2);
});

test("G84-C1 crash after the first journal write (creation intent): the journal carries it and the restart settles once", async t => {
  const f = buildHarness(t);
  const daemon = installDaemon(t, "8411");
  const flushes = armJournalCrash(t, 2); // flush 1 = saga allocation, flush 2 = the creation journal
  await assert.rejects(f.exchange.buy(buyInput("8411")), /CRASH_AFTER_COMMIT/);
  assert.equal(flushes(), 2, "the crash hit the creation journal flush");
  assert.equal(f.mirrorCalls.length, 1, "only the creation mirror was written before the crash");
  const records = ownRecords("8411");
  assert.equal(records.length, 1, "the creation intent is durable in the journal");
  assert.notEqual(records[0].pendingFill.daemonAttempted, true, "the crash was before the daemon attempt");
  assert.equal(records[0].pendingFill.fillResponse, null);
  await restartAndSettle(f, "8411", daemon, 1);
});

test("G84-C2 crash after the daemonAttempted journal step: the unknown-outcome guard survives and the restart settles once", async t => {
  const f = buildHarness(t);
  const daemon = installDaemon(t, "8412");
  const flushes = armJournalCrash(t, 3); // flush 3 = daemonAttempted (before the FillOrder)
  await assert.rejects(f.exchange.buy(buyInput("8412")), /CRASH_AFTER_COMMIT/);
  assert.equal(flushes(), 3, "the crash hit the daemonAttempted journal flush");
  assert.equal(f.mirrorCalls.length, 1, "no intermediate mirror was written (RED on dev: 2)");
  const records = ownRecords("8412");
  assert.equal(records.length, 1);
  assert.equal(records[0].pendingFill.daemonAttempted, true, "the attempt is journaled before the daemon call");
  assert.equal(records[0].pendingFill.fillResponse, null);
  // The money guard: after an attempted fill whose receipt is unknown, compensation must be refused.
  assert.equal(proxy.__testHooks.canCompensateRejectedPrimaryFill(records[0].pendingFill, new Error("late failure")), false,
    "an attempted-but-unreceipted fill never compensates (RED if the daemonAttempted journal step is removed)");
  await restartAndSettle(f, "8412", daemon, 1);
});

test("G84-C3 crash after the fill-receipt journal step: the receipt is durable and the restart settles once", async t => {
  const f = buildHarness(t);
  const daemon = installDaemon(t, "8413");
  const flushes = armJournalCrash(t, 4); // flush 4 = the FillOrder receipt
  await assert.rejects(f.exchange.buy(buyInput("8413")), /CRASH_AFTER_COMMIT/);
  assert.equal(flushes(), 4, "the crash hit the fill-receipt journal flush");
  assert.equal(f.mirrorCalls.length, 1, "no intermediate mirror was written (RED on dev: 3)");
  const records = ownRecords("8413");
  assert.equal(records.length, 1);
  assert.equal(records[0].pendingFill.daemonAttempted, true);
  assert.equal(records[0].pendingFill.fillResponse?.filled_quantity, QUANTITY,
    "the committed fill receipt is durable in the journal (RED if this journal step is removed)");
  assert.notEqual(records[0].pendingFill.achievementContributionsRecorded, true,
    "the crash was before the achievements step");
  await restartAndSettle(f, "8413", daemon, 1);
});

test("G84-C4 crash after the achievements journal step: the receipt and the marker are durable and the restart settles once", async t => {
  const f = buildHarness(t);
  const daemon = installDaemon(t, "8414");
  const flushes = armJournalCrash(t, 5); // flush 5 = achievements
  await assert.rejects(f.exchange.buy(buyInput("8414")), /CRASH_AFTER_COMMIT/);
  assert.equal(flushes(), 5, "the crash hit the achievements journal flush");
  assert.equal(f.mirrorCalls.length, 1, "no intermediate mirror was written (RED on dev: 4)");
  const records = ownRecords("8414");
  assert.equal(records.length, 1);
  assert.equal(records[0].pendingFill.fillResponse?.filled_quantity, QUANTITY);
  assert.equal(records[0].pendingFill.achievementContributionsRecorded, true,
    "the achievement marker is durable (RED if this journal step is removed)");
  assert.notEqual(records[0].pendingFill.factionCompleted, true, "the crash was before the completion step");
  await restartAndSettle(f, "8414", daemon, 1);
});

// FINAL-84 finding 1: after the crash at the fill-receipt journal step the trade row is still the
// creation copy, so an exchange-first resume must take the saga from the durable journal (mps:6817).
// If it took the row instead, a daemon that does not accept the request (down) would look like a
// safe-to-compensate fill and the faction would be refunded for a fill the daemon already committed.
test("G84-X exchange-first resume after the fill receipt keeps the committed fill when the daemon is down", async t => {
  const f = buildHarness(t);
  const daemon = installDaemon(t, "8491");
  armJournalCrash(t, 4); // flush 4 = the fill-receipt journal step
  await assert.rejects(f.exchange.buy(buyInput("8491")), /CRASH_AFTER_COMMIT/);
  assert.equal(daemon.effects.size, 1, "the first attempt committed the daemon fill");
  const row0 = Object.values(f.state.stationTrades)[0];
  assert.equal(row0.marketSaga.fillResponse, null, "the row mirror is the creation copy (no receipt)");
  const inner = marketDaemonClient.call;
  let down = 1;
  marketDaemonClient.call = async (method, request) => {
    if (method === "FillOrder" && down > 0) {
      down -= 1;
      throw Object.assign(new Error("daemon down"), { marketDaemonRequestSent: false });
    }
    return inner(method, request);
  };
  await f.exchange.recover();
  marketDaemonClient.call = inner;
  assert.equal(down, 0, "the exchange-first replay met the down daemon");
  const row = Object.values(f.state.stationTrades)[0];
  assert.equal(row.status, "purchasing",
    `no compensation of a committed fill (status=${row.status} reason=${row.reason})`);
  assert.deepEqual([f.state.funds.cashISK, f.state.funds.escrowISK, f.state.funds.spentISK], [970, 30, 0],
    "the faction escrow stays held, no refund");
  const records = ownRecords("8491");
  assert.equal(records.length, 1, "the journal still carries the saga");
  assert.ok(records[0].pendingFill.fillResponse, "the journal still carries the fill receipt");
  await restartAndSettle(f, "8491", daemon, 2);
});

// FINAL-84 finding 2: buy()'s own row save (livingStationExchange.js:222) is the fence that makes a
// retried trade row's marketSaga durable before the journal and the daemon fill. While its write is
// still pending, the retry must not reach FillOrder (a hard crash there would re-quote a second saga
// and consume the seed fill twice).
test("G84-B buy()'s row fence gates the first FillOrder while the creation mirror is still pending", async t => {
  let pending = false, acked = false;
  const f = buildHarness(t, {
    checkpoint: () => {
      if (pending && !acked) throw pendingError({ timedOut: true }, "DURABLE_FLUSH_PENDING");
    },
  });
  const daemon = installDaemon(t, "8492");
  const wrapped = f.exchange.savePurchaseSaga;
  let mirrors = 0;
  f.exchange.savePurchaseSaga = (tradeID, saga) => {
    mirrors += 1;
    if (mirrors === 1) pending = true; // the creation mirror's write is queued
    return wrapped(tradeID, saga);
  };
  await assert.rejects(f.exchange.buy(buyInput("8492")), error => error.pending === true);
  assert.equal(daemon.fillCalls.length, 0, "no fill before the creation row is durable");
  // The exchange's own recovery pass retries the purchasing row while the creation write is unacked:
  // buy()'s row save answers pending, so the retry stops before any daemon call.
  f.exchange.savePurchaseSaga = wrapped;
  await f.exchange.recover();
  assert.equal(daemon.fillCalls.length, 0,
    "the retry does not reach the daemon fill while the row write is pending (RED if lse:222 is removed)");
  assert.equal(ownRecords("8492").length, 0, "no journal write before the row is durable either");
  // The row write acks: the retry proceeds and settles exactly once.
  acked = true;
  await f.exchange.recover();
  const row = Object.values(f.state.stationTrades)[0];
  assert.equal(row.status, "settled");
  assert.equal(daemon.effects.size, 1, "one fill effect across the retry");
  assert.deepEqual([f.state.funds.cashISK, f.state.funds.escrowISK, f.state.funds.spentISK], [970, 0, 30]);
  assert.equal(f.credited(), QUANTITY, "stock credited once");
  assert.equal(ownRecords("8492").length, 0, "the journal closed");
});
