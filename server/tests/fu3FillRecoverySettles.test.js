"use strict";
// go1q22 / W111 (followup3, 2 Dec 2026): a stuck market fill recovery never settles.
//
// Field evidence (rehearsal #5 of followup2b ae80606c9, log lines 04:10:49-05:11:15): three
// 'market:buyer-consumes-seed-sell' recoveries answered 'Fill recovery failed ... Error:
// FLUSH_PENDING' every ~2 s for a whole hour (ops :683/:684 from the owner store, :685 new). The
// stack always sits in persistSeedMarketFillSaga -> savePurchaseSaga -> the faction source
// checkpoint -> fenceEconomyState's FORCE throw (livingEconomyRuntime.js:1680).
//
// ROOT CAUSE (this row reproduces it on the REAL recovery path): getEscrowRecord() returns a CLONE,
// so every retry starts from the last DURABLE saga state. The faction trade row, however, holds the
// LIVE per-attempt saga object (savePurchaseSaga stores `saga` itself), and persistSeedMarketFillSaga
// stamps saga.updatedAt after the checkpoint read. A retry therefore rewrites the trade row BACK to
// the durable state (the speculative step of the failed attempt is lost) and stamps a new clock:
// the source-record fingerprint changes on every attempt, so the checkpoint can never report
// "unchanged", never takes the owed-ack (refence) path, and every retry must win a fresh fenced
// write. The economy fence waits at most getSyncWaitMs() (250 ms, persistenceSyncBudget) while the
// field's npcRuntimeState batches run p50 309 ms (rehearsal txn-stats) - the fence loses, the op
// never settles, and the daemon fill is replayed every 2 s.
//
// The fix (port/261126.2-fu3-fillfix) makes the saga's durable state advance before the faction
// mirror is checkpointed (escrow first: the durable intent survives a pending faction fence) and
// stores a DETACHED copy without the volatile updatedAt in the trade row (the W71 shape, never
// merged into any build). A retry at an unchanged durable state then reads "unchanged" and settles
// on the owed batch's ack instead of re-writing.
//
// Lane model: the real store's 250 ms fence loses against a 300 ms worker (p50 309 ms measured), so
// a fence call answers pending while a earlier batch is still in flight; a retry starts with the
// worker idle (the batch committed), and the owed/staged path (no 250 ms budget) settles on that
// commit. Only the worker/store is a fixture; the exchange, the checkpoint and persistSeedMarketFillSaga
// are the product code.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const economyState = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const livingCorporationStock = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingCorporationStock"));

const JOB_ID = "station-collection:fill-settle";
const SELLER_STATION = 10, HOME_STATION = 11;

// The worker lane. writeState marks the table dirty; a fence posts the dirty rows as one batch and
// answers only when that batch's ack can arrive inside its 250 ms budget. One attempt meets an idle
// worker (the previous batch committed while the recovery waited between retries), a second fence
// in the same attempt meets the batch it just posted (300 ms > 250 ms -> FLUSH_PENDING).
function workerLane() {
  // go1q84: a faction fill recovery's only economy fence is the factionCompleted mirror (after the
  // fill and its journal steps). The lane starts with the previous batch still in flight (idle =
  // false), so the first attempt's mirror fence answers pending - the field's 250 ms fence - and a
  // named hold() puts it back there for a later attempt.
  let mark = 0, epoch = 0, inFlight = null, dirty = false, idle = true;
  let writes = 0, fences = 0, refences = 0;
  const store = {
    ...economyState,
    writeState() { writes += 1; dirty = true; return { success: true }; },
    flushDurably() {
      fences += 1;
      if (dirty) { mark += 1; inFlight = mark; dirty = false; }
      if (inFlight && idle) { epoch = Math.max(epoch, inFlight); inFlight = null; }
      idle = false;
      return inFlight
        ? { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" }
        : { success: true };
    },
    stageDurably() {
      refences += 1;
      const receiptEpoch = Math.max(mark, epoch);
      if (dirty) { mark += 1; inFlight = mark; dirty = false; }
      if (!inFlight) return { success: true, durable: true };
      return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING",
        table: "npcRuntimeState", epoch: receiptEpoch };
    },
    isStagedDurable(staged) {
      if (!staged || staged.pending !== true) return Boolean(staged && staged.success === true);
      return epoch > staged.epoch;
    },
    isStagingEnabled() { return true; },
  };
  return {
    store,
    writes: () => writes,
    fences: () => fences,
    refences: () => refences,
    // Between two recovery attempts: the worker commits its batch and the next attempt is idle.
    settleAttempt() { if (inFlight) { epoch = Math.max(epoch, inFlight); inFlight = null; } idle = true; },
    // A later attempt meets a lane whose previous batch is still in flight again.
    hold() { idle = false; },
    state: () => ({ mark, epoch, inFlight, dirty }),
  };
}

function buildHarness(t) {
  const lane = workerLane();
  livingCorporationStock._testing.setDefaultCorporationStockLedgerForTest({
    factionAccess: { authorize: () => true }, factionResources: {} });
  t.after(() => livingCorporationStock._testing.resetDefaultCorporationStockLedgerForTest());
  const lines = { info: [], warn: [], error: [] };
  const log = { info: l => lines.info.push(String(l)), warn: l => lines.warn.push(String(l)),
    error: l => lines.error.push(String(l)) };
  const runtime = runtimeModule.createLivingEconomyRuntime({
    stateStore: lane.store, log, isShutdownInProgress: () => false, owedFenceGiveUpMs: 60_000,
  });
  const state = economyState.buildDefaultState();
  state.createdAtMs = 1;
  state.stationTrades = {};
  state.jobs = {};
  state.procurement = state.procurement || {};
  state.procurement.corporations = { "1": { corporationID: 1, factionID: 1, cashISK: 1000, escrowISK: 0 } };
  state.procurement.factions = {};
  runtime._testing.setRuntimeStateForTest(state, 1000);
  const exchange = runtime.getStationExchange();
  t.mock.method(runtimeModule.getDefaultLivingEconomyRuntime(), "getStationExchange", () => exchange);
  return { runtime, lane, lines, state, exchange };
}

async function putTradeWithCollection(f, nowMs = 1000) {
  const job = {
    jobID: JOB_ID, cargoActorIDs: ["carrier"], stationCollection: true, kind: "station_collection",
    status: "reserving", corporationID: 1, factionID: 1, assignedFlightID: "hauler0",
    sourceStationID: HOME_STATION, destinationStationID: SELLER_STATION, collectionHomeStationID: HOME_STATION,
    typeID: 34, typeName: "Tritanium", quantity: 6, cargoVolume: 12, cargoCapacityM3: 120,
    routeID: "route-out",
    routeSpec: { systemIDs: [HOME_STATION, SELLER_STATION], endpointStationIDs: [HOME_STATION, SELLER_STATION], routeID: "route-out" },
    returnRouteSpec: { systemIDs: [SELLER_STATION, HOME_STATION], endpointStationIDs: [SELLER_STATION, HOME_STATION], routeID: "route-back" },
    dynamicRoute: true, createdAtMs: nowMs, lastUpdatedAtMs: nowMs, sourceReservationStatus: "not-required",
  };
  f.state.jobs[JOB_ID] = job;
  const row = await f.exchange.buy({
    corporationID: 1, stationID: SELLER_STATION, destinationStationID: HOME_STATION,
    quantity: 6, typeID: 34, price: 10, orderID: "2257728811200675878", collection: { jobID: JOB_ID },
  });
  job.status = "delivery_pending";
  job.progressKey = `delivery_pending|purchasing|0|docked|2|0|route-out|999`;
  job.progressAtMs = nowMs;
  job.lastSeenAtMs = nowMs;
  return { row, job };
}

function buildSaga({ anchor, operationKey, tradeID }) {
  return {
    schemaVersion: 1, direction: "buyer-consumes-seed-sell", status: "forward",
    sagaID: 1, operationKey, anchorOrderID: anchor,
    orderID: "2257728811200675878", orderSource: "seed", factionTradeID: tradeID,
    buyerCharacterID: 0, buyerWalletID: 0, destinationStationID: HOME_STATION,
    typeID: 34, tradedQuantity: 6, availableQuantity: 20, orderPrice: 10, grossCost: 60,
    chargeBuyerWallet: false, priceImprovementRefund: 0, buyerDebited: false,
    priceImprovementRefunded: false, daemonAttempted: false, fillResponse: null,
    crossingOrderID: null, crossingDaemonAttempted: false, crossingFillResponse: null,
    delivered: false, deliveryChanges: [],
    createdAt: "2026-12-01T20:00:00.000Z", updatedAt: "2026-12-01T20:00:00.000Z",
  };
}

const fillResponse = () => ({ filled_quantity: 6, vol_remaining: 14, state: "filled", price: 10 });

function installDaemon(t) {
  const original = marketDaemonClient.call;
  const fillCalls = [];
  const effects = new Map();
  marketDaemonClient.call = async (method, params) => {
    if (method !== "FillOrder") throw new Error(`Unexpected market call ${method}`);
    fillCalls.push(params.idempotency_key);
    if (!effects.has(params.idempotency_key)) effects.set(params.idempotency_key, fillResponse());
    return effects.get(params.idempotency_key);
  };
  const logger = require(path.join(__dirname, "../src/utils/logger"));
  const originalError = logger.error;
  logger.error = () => {};
  t.after(() => { marketDaemonClient.call = original; logger.error = originalError;
    proxy.__testHooks.stopMarketExpiryPollerForTests(); });
  return { fillCalls, effects };
}

test("W111-R1 a retry at the same durable saga state takes the owed-ack path (refence), never a new forced write", async t => {
  const f = buildHarness(t);
  const anchor = "seed-fill-w111-r1", operationKey = "market:buyer-consumes-seed-sell:w111:r1";
  const { row } = await putTradeWithCollection(f);
  const saga = buildSaga({ anchor, operationKey, tradeID: row.tradeID });
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const daemon = installDaemon(t);
  f.lane.hold();
  const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };

  // Attempt 1 meets a lane whose previous batch is still in flight at the saga's one economy
  // fence (the factionCompleted mirror, which comes after the fill and its journal steps).
  await assert.rejects(proxy.handleDurableMarketFillRecovery(job_), e => e.pending === true);
  assert.equal(daemon.fillCalls.length, 1, "the daemon fill ran once, after its journal steps");
  assert.equal(daemon.effects.size, 1, "the fill is one effect");
  const refencesAfterFirst = f.lane.refences();

  // The failed attempt's step must not be lost: the escrow (the saga's durable journal) already
  // carries the fill receipt AND factionCompleted, so the retry resumes from it.
  const afterFailure = escrow.getEscrowRecord(anchor);
  assert.ok(afterFailure && afterFailure.pendingFill, "the saga stays recoverable after the pending fence");
  assert.ok(afterFailure.pendingFill.fillResponse,
    `the failed attempt's fill receipt is already durable in the escrow (got ${JSON.stringify(afterFailure.pendingFill.fillResponse)})`);
  assert.equal(afterFailure.pendingFill.factionCompleted, true,
    "factionCompleted was journaled before the mirror's pending fence");
  // The trade row mirror is a detached copy without the volatile updatedAt (it must not carry a
  // per-attempt clock that would move the checkpoint fingerprint on every retry).
  const mirror = f.state.stationTrades[row.tradeID].marketSaga;
  assert.ok(mirror, "the trade row keeps its one completed mirror");
  assert.equal(mirror.factionCompleted, true, "the mirror is the completed state");
  assert.notEqual(mirror, afterFailure.pendingFill, "the mirror is not the live saga object");
  assert.equal(Object.hasOwn(mirror, "updatedAt"), false, "the mirror carries no volatile updatedAt");

  // The worker commits its batch while the retry waits; nothing changed since that commit.
  f.lane.settleAttempt();
  let settled = null;
  try { settled = await proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 1 }); }
  catch (error) { assert.equal(error.pending, true, `retry failed with a non-pending error: ${error && error.message}`); }
  assert.ok(f.lane.refences() > refencesAfterFirst,
    `a retry at an unchanged durable state takes the owed-ack/refence path (refences ${refencesAfterFirst}->${f.lane.refences()})`);
  assert.ok(settled || escrow.getEscrowRecord(anchor) === null,
    "the retry settled the saga on the owed ack instead of re-forcing the unchanged step");
  assert.ok(daemon.fillCalls.every(key => key === `${operationKey}:daemon-fill`),
    "every daemon replay names one fill identity");
  assert.equal(daemon.effects.size, 1, "one fill effect across every replay");
});

test("W111-R2 the recovery settles within a few attempts behind a 250 ms fence (the field's livelock)", async t => {
  const f = buildHarness(t);
  const anchor = "seed-fill-w111-r2", operationKey = "market:buyer-consumes-seed-sell:w111:r2";
  const { row } = await putTradeWithCollection(f);
  const saga = buildSaga({ anchor, operationKey, tradeID: row.tradeID });
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const daemon = installDaemon(t);
  f.lane.hold();
  const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };
  const funds = f.state.procurement.corporations["1"];
  const cashBefore = funds.cashISK, escrowBefore = funds.escrowISK;

  let settled = null;
  for (let attempt = 0; attempt < 12 && !settled; attempt += 1) {
    try {
      settled = await proxy.handleDurableMarketFillRecovery({ ...job_, attempt });
    } catch (error) {
      assert.equal(error.pending, true,
        `attempt ${attempt} failed with a non-pending error: ${error && error.message}`);
      f.lane.settleAttempt();
    }
  }
  assert.ok(settled, "the recovery must settle within 12 attempts behind a 250 ms fence " +
    `(lane ${JSON.stringify(f.lane.state())}, fences=${f.lane.fences()}, refences=${f.lane.refences()})`);
  assert.equal(settled.state, "settled");
  assert.equal(escrow.getEscrowRecord(anchor), null, "the saga closed once");
  assert.equal(f.state.stationTrades[row.tradeID].marketSaga.factionCompleted, true,
    "the faction side completes and stays on the trade row");
  // Exactly-once: one fill identity across every replay, no ISK move for a faction purchase.
  assert.ok(daemon.fillCalls.length >= 1, "the fill ran");
  assert.ok(daemon.fillCalls.every(key => key === `${operationKey}:daemon-fill`),
    "every replay names one fill identity");
  assert.equal(daemon.effects.size, 1, "the daemon applied one fill");
  assert.equal(funds.cashISK, cashBefore, "no buyer ISK move in a faction purchase");
  assert.equal(funds.escrowISK, escrowBefore, "the trade's own escrow reservation is unchanged here");
  assert.equal(f.state.stationTrades[row.tradeID].marketSaga.buyerDebited, false, "no buyer debit");
});

test("W111-R3 a real saga change between attempts still forces a batch that carries it", async t => {
  const f = buildHarness(t);
  const anchor = "seed-fill-w111-r3", operationKey = "market:buyer-consumes-seed-sell:w111:r3";
  const { row } = await putTradeWithCollection(f);
  const saga = buildSaga({ anchor, operationKey, tradeID: row.tradeID });
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const daemon = installDaemon(t);
  f.lane.hold();
  const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };
  await assert.rejects(proxy.handleDurableMarketFillRecovery(job_), e => e.pending === true);
  f.lane.settleAttempt();

  // A real change on a checkpointed source record (the collection job moves): the checkpoint must
  // force a write that carries the new row, not hide it behind a refence. The lane is held again so
  // the forced batch's ack is owed (the retry must not report it durable early).
  f.lane.hold();
  const writesBefore = f.lane.writes();
  f.state.jobs[JOB_ID].status = "in_transit";
  f.state.jobs[JOB_ID].lastUpdatedAtMs = 2500;
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 1 }), e => e.pending === true);
  assert.ok(f.lane.writes() > writesBefore, `the changed job forced a new economy write (writes ${writesBefore}->${f.lane.writes()})`);

  // The batch acks: the retry settles the saga on it, the journal clears, one fill identity.
  f.lane.settleAttempt();
  const settled = await proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 2 });
  assert.deepEqual(settled, { operationKey, state: "settled" });
  assert.equal(escrow.getEscrowRecord(anchor), null, "the saga closed once");
  assert.ok(daemon.fillCalls.every(key => key === `${operationKey}:daemon-fill`));
});
