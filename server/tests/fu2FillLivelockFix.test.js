"use strict";
// W79 (followup2) fill-recovery livelock FIX. R39: the exchange's faction source checkpoint
// (livingEconomyRuntime.js:5973-5975) fingerprints the trade row AND, when the trade carries a
// collection job, the hauler's job row. The station collection stage rewrites the job's per-pass
// clocks on every reconcile pass (livingStationCollection noteProgress: progressAtMs,
// lastSeenAtMs), so a fill-recovery retry that changed no saga state read as changed and re-forced
// a fenced write every attempt - the FLUSH_PENDING retry loop never took the owed-ack/refence path.
//
// The fix gives the exchange checkpoint a projection of the jobs/<collection.jobID> record used in
// THAT call: exactly progressAtMs and lastSeenAtMs are stripped from the fingerprint read. The row
// itself (and the batch the economy persists) keeps them, and nothing is stripped from
// stationTrades. Only the exchange checkpoint projects; readFactionSourceRecord is unchanged for
// every other caller (the collection stage still fingerprints the whole job row).
//
// These rows drive the REAL runtime's own getStationExchange() (the actual checkpoint wiring) and
// the REAL recovery path: handleDurableMarketFillRecovery -> persistSeedMarketFillSaga ->
// savePurchaseSaga -> the REAL faction source checkpoint (livingFactionCheckpoint) -> the runtime's
// own persistState fence over a held worker lane. Only the worker/store is a fixture.
// go1q84: the saga's one economy fence is the factionCompleted mirror (after the fill and its
// journal steps); the escrow journal is written before the fill and is the crash-recovery source.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const economyState = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const factionCheckpoint = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingFactionCheckpoint"));
const runtimeModule = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const { createStationCollection } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingStationCollection"));
const livingCorporationStock = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingCorporationStock"));

// A worker lane whose writes are durable only once the test acks the batch that carries them: a
// re-fence of the same table while a batch is in flight answers FLUSH_PENDING (the field's
// 250 ms fence). `hold` turns the held worker on after the trade row has been created with a
// healthy store; `release` lets later batches through. `crashAt` injects the repo's
// CRASH_AFTER_COMMIT fault at the nth flush (the store committed the batch, the caller never
// saw the ack).
function heldWorkerLane() {
  let nextEpoch = 0;
  let inFlight = null;
  let held = false;
  let released = false;
  let flushes = 0;
  let crashAtFlush = 0;
  const acked = new Set();
  const writes = [];
  const store = {
    ...economyState,
    writeState(stateArg, batch) {
      writes.push({
        jobs: stateArg?.jobs && JSON.parse(JSON.stringify(stateArg.jobs)),
        stationTrades: stateArg?.stationTrades && JSON.parse(JSON.stringify(stateArg.stationTrades)),
        batch: JSON.parse(JSON.stringify(batch || {})),
      });
      return { success: true };
    },
    flushDurably() {
      if (!held) return { success: true };
      flushes += 1;
      if (crashAtFlush && flushes === crashAtFlush) throw new Error("CRASH_AFTER_COMMIT");
      if (released) return { success: true };
      if (!inFlight) inFlight = ++nextEpoch;
      return acked.has(inFlight)
        ? { success: true }
        : { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" };
    },
    stageDurably() {
      return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", table: "npcRuntimeState", epoch: nextEpoch };
    },
    isStagedDurable(receipt) { return Boolean(receipt && receipt.epoch) && acked.has(receipt.epoch); },
    isStagingEnabled() { return true; },
  };
  return {
    store,
    writes,
    hold() { held = true; },
    ack() { if (inFlight) { acked.add(inFlight); inFlight = null; return true; } return false; },
    release() { released = true; if (inFlight) { acked.add(inFlight); inFlight = null; } },
    crashAt(flush) { crashAtFlush = flush; },
    flushes: () => flushes,
    writeCount: () => writes.length,
  };
}

const JOB_ID = "station-collection:w79";
const SELLER_STATION = 10, HOME_STATION = 11, PARKED_ELSEWHERE = 999;

function buildHarness(t) {
  const lane = heldWorkerLane();
  // The stall/access ledger is not the subject: the real exchange only needs its station access
  // port (nothing else in a collection buy touches the pool). Everything else is the real code.
  livingCorporationStock._testing.setDefaultCorporationStockLedgerForTest({
    factionAccess: { authorize: () => true },
    factionResources: {},
  });
  t.after(() => livingCorporationStock._testing.resetDefaultCorporationStockLedgerForTest());
  const lines = { info: [], warn: [], error: [] };
  const log = {
    info: line => lines.info.push(String(line)),
    warn: line => lines.warn.push(String(line)),
    error: line => lines.error.push(String(line)),
  };
  const runtime = runtimeModule.createLivingEconomyRuntime({
    stateStore: lane.store, log, isShutdownInProgress: () => false, owedFenceGiveUpMs: 60_000,
  });
  const state = economyState.buildDefaultState();
  state.createdAtMs = 1;
  state.stationTrades = {};
  state.jobs = {};
  // The exchange asks livingFactionAccounts.accountFor(runtimeState.procurement, corporationID);
  // a corporation row with no fundingFactionID is its own account.
  state.procurement = state.procurement || {};
  state.procurement.corporations = { "1": { corporationID: 1, factionID: 1, cashISK: 1000, escrowISK: 0 } };
  state.procurement.factions = {};
  runtime._testing.setRuntimeStateForTest(state, 1000);
  // The REAL station exchange of THIS runtime: its checkpoint is livingEconomyRuntime.js:5973-5975.
  const exchange = runtime.getStationExchange();
  t.mock.method(runtimeModule.getDefaultLivingEconomyRuntime(), "getStationExchange", () => exchange);
  return { runtime, lane, lines, state, exchange };
}

// A REAL exchange trade with a collection job: exchange.buy() creates the row (kind buy, status
// purchasing) and links the job by stationTradeID; the row is left awaiting the market fill
// because the collection has not reached the seller yet.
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
  // The hauler has arrived at the seller and the fill is being resolved: the exchange owns the
  // purchase, and the per-pass collection bookkeeping (progressAtMs/lastSeenAtMs) is present.
  job.status = "delivery_pending";
  job.progressKey = `delivery_pending|purchasing|0|docked|2|0|route-out|${PARKED_ELSEWHERE}`;
  job.progressAtMs = nowMs;
  job.lastSeenAtMs = nowMs;
  return { row, job };
}

// The collection stage's own checkpoint wiring, on the same runtime state and fence (the diag
// shape): its own reads/persist are the runtime's own. Only needed to run the REAL reconcile pass
// between two fill-recovery attempts.
function buildStationCollection(f) {
  const deps = {
    markRecord: f.runtime._testing.markEconomyDirtyForTest,
    markMeta: f.runtime._testing.markEconomyMetaDirtyForTest,
    markClocks: () => {},
    persist: (_nowMs, options) => f.runtime._testing.persistStateForTest(options),
    epoch: f.state.createdAtMs,
    readRecord: (collection, id) => (collection === "procurementOrders"
      ? f.state.procurement?.orders : f.state[collection])?.[id],
    warn: () => {},
  };
  return createStationCollection({
    state: f.state, world: {}, routePlanner: {}, ledger: {},
    getDockedStationID: flight => flight.stationID,
    getFlightLogisticsProfile: () => ({ capacityM3: 120 }),
    assignRoute: () => false, markFlight: () => {},
    checkpoint: (jobID, tradeID) => factionCheckpoint.checkpoint(deps, { sourceRecords: [
      { collection: "jobs", id: jobID }, ...(tradeID ? [{ collection: "stationTrades", id: tradeID }] : [])] }),
    completeJob: () => {}, exchange: () => f.exchange, reportFailure: () => {},
  });
}

// The live flight the reconcile pass watches. The connection to the job is freightJobID; the
// hauler sits parked elsewhere so the pass only journals progress.
function livingForCollection() {
  return {
    actors: { carrier: { role: "hauler" } },
    flights: { hauler0: { flightID: "hauler0", family: "hauler", actorIDs: ["carrier"], phase: "docked",
      freightJobID: JOB_ID, currentSystemID: 2, currentNodeIndex: 0, routeID: "route-out", stationID: PARKED_ELSEWHERE } },
  };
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

function installDaemon(t, onFill = fillResponse) {
  const original = marketDaemonClient.call;
  const fillCalls = [];
  const effects = new Map();
  marketDaemonClient.call = async (method, params) => {
    if (method !== "FillOrder") throw new Error(`Unexpected market call ${method}`);
    fillCalls.push(params.idempotency_key);
    if (!effects.has(params.idempotency_key)) effects.set(params.idempotency_key, onFill(params));
    return effects.get(params.idempotency_key);
  };
  const logger = require(path.join(__dirname, "../src/utils/logger"));
  const originalError = logger.error;
  logger.error = () => {};
  t.after(() => {
    marketDaemonClient.call = original;
    logger.error = originalError;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  });
  return { fillCalls, effects };
}

test("W79-R1 a reconcile pass between two fill-recovery attempts must leave the checkpoint unchanged (refence), and the op settles on the owed ack", async t => {
  const f = buildHarness(t);
  const anchor = "seed-fill-w79-r1", operationKey = "market:buyer-consumes-seed-sell:w79:r1";
  const { row, job } = await putTradeWithCollection(f);
  assert.equal(row.kind, "buy", "the exchange created the trade row");
  assert.equal(row.status, "purchasing", "the trade is awaiting its fill");
  assert.equal(job.stationTradeID, row.tradeID, "the collection job points back at the trade");
  const saga = buildSaga({ anchor, operationKey, tradeID: row.tradeID });
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const daemon = installDaemon(t);
  const collection = buildStationCollection(f);
  const living = livingForCollection();
  f.lane.hold(); // from here the worker lane holds batches (the field's FLUSH_PENDING)
  const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };

  // Attempt 1: the saga steps run (the escrow journal is durable before the daemon fill), and the
  // factionCompleted mirror's fence is held by the worker.
  await assert.rejects(proxy.handleDurableMarketFillRecovery(job_), error => error.pending === true);
  assert.equal(daemon.fillCalls.length, 1, "the daemon fill ran once, after its journal steps");
  assert.equal(daemon.effects.size, 1, "the fill is one effect");
  assert.equal(escrow.getEscrowRecord(anchor)?.pendingFill?.fillResponse?.state, "filled",
    "the fill receipt is durable in the journal before the mirror fence");

  // R5: the trade row's bytes are the stationTrades fingerprint input; the live row is captured
  // right before the pass and compared right after it.
  const tradeRowBefore = JSON.parse(JSON.stringify(f.state.stationTrades[row.tradeID]));

  // One REAL logistics pass between the attempts: the collection stage reconciles every pulse
  // while the recovery retries, and it rewrites the job's per-pass clocks (noteProgress).
  collection.reconcile(living, 2000);
  assert.equal(job.lastSeenAtMs, 2000, "the logistics pass ran and watched the job");
  assert.equal(job.status, "delivery_pending", "the pass did not end the collection");
  assert.equal(f.state.stationTrades[row.tradeID].status, "purchasing", "the pass did not change the trade");
  const tradeRowAfter = JSON.parse(JSON.stringify(f.state.stationTrades[row.tradeID]));
  assert.deepEqual(tradeRowAfter, tradeRowBefore, "the stationTrades row is unchanged by the reconcile pass (R5)");

  // Attempt 2: no saga state changed, so the checkpoint must read as unchanged: a refence that
  // polls the owed batch, NOT a new forced economy write (the livelock).
  const writesBefore = f.lane.writeCount();
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 1 }), error => error.pending === true);
  assert.equal(f.lane.writeCount(), writesBefore,
    "attempt 2 wrote no new batch: an unchanged retry refences the owed batch (R39); " +
    `written jobs=${JSON.stringify(f.lane.writes.at(-1)?.jobs?.[JOB_ID]?.quantity)}`);
  assert.equal(daemon.effects.size, 1, "the replayed fill is the same one effect");

  // The owed batch acks: the retry takes the refence path and the op settles. The daemon fill
  // runs once (by its stable identity) across every replay.
  f.lane.ack();
  f.lane.release();
  const settled = await proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 2 });
  assert.deepEqual(settled, { operationKey, state: "settled" });
  assert.equal(daemon.effects.size, 1, "the fill effect is one");
  assert.ok(daemon.fillCalls.every(key => key === `${operationKey}:daemon-fill`),
    `every replay names one fill identity (${daemon.fillCalls.join(",")})`);
  assert.equal(escrow.getEscrowRecord(anchor), null, "the saga closed once");
  assert.equal(f.state.stationTrades[row.tradeID].marketSaga.factionCompleted, true, "the faction side completed");
  // The projection is only the checkpoint's read: the batch carries the job row itself (both
  // clocks present), never the stripped projection; the reconcile pass's live clock (2000) did not
  // force a rewrite of its own (attempt 2 wrote no new batch, above).
  const lastWrite = f.lane.writes.at(-1);
  assert.ok(Object.hasOwn(lastWrite.jobs[JOB_ID], "progressAtMs") && Object.hasOwn(lastWrite.jobs[JOB_ID], "lastSeenAtMs"),
    "the persisted batch keeps both job clocks (the projection only feeds the fingerprint)");
  assert.equal(lastWrite.jobs[JOB_ID].progressAtMs, 1000, "the batch holds the job row's own value, not the stripped view");
  assert.equal(job.progressAtMs, 2000, "the reconcile pass moved the live clock");
});

test("W79-R2 a real job change between attempts forces a batch that carries it, and it is durable only on that batch's ack", async t => {
  const f = buildHarness(t);
  const anchor = "seed-fill-w79-r2", operationKey = "market:buyer-consumes-seed-sell:w79:r2";
  const { row, job } = await putTradeWithCollection(f);
  const saga = buildSaga({ anchor, operationKey, tradeID: row.tradeID });
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const daemon = installDaemon(t);
  f.lane.hold();
  const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };

  // Attempt 1 holds the initial saga write; ack it so the next batch is its own.
  await assert.rejects(proxy.handleDurableMarketFillRecovery(job_), error => error.pending === true);
  f.lane.ack();

  // A REAL job change (a non-stripped field) between attempts: the checkpoint must not read it
  // as unchanged, and the forced batch must carry the new row, never the fingerprint projection.
  job.quantity = 7;
  job.status = "in_transit";
  const writesBefore = f.lane.writeCount();
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 1 }), error => error.pending === true);
  assert.ok(f.lane.writeCount() > writesBefore, "the changed job forced a new economy write");
  const forced = f.lane.writes.at(-1);
  assert.equal(forced.jobs[JOB_ID].quantity, 7, "the forced batch carries the changed quantity");
  assert.equal(forced.jobs[JOB_ID].status, "in_transit", "the forced batch carries the changed status");
  assert.ok(forced.batch.dirtyJobsIDs.includes(JOB_ID), "the jobs row is named dirty in the batch");
  assert.equal(daemon.effects.size, 1, "the replayed fill is the same one effect");

  // No false durable: while that batch is unacked, a retry must not report the change durable.
  const writesHeld = f.lane.writeCount();
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 2 }), error => error.pending === true);
  assert.equal(f.lane.writeCount(), writesHeld, "the unacked retry polls its own batch, it does not rewrite");
  assert.equal(daemon.effects.size, 1, "the changed row is not reported durable before its batch acks");

  // The change's batch acks: the op settles once, fill by its stable identity.
  f.lane.ack();
  f.lane.release();
  const settled = await proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 3 });
  assert.deepEqual(settled, { operationKey, state: "settled" });
  assert.equal(daemon.effects.size, 1, "the fill effect is one");
  assert.ok(daemon.fillCalls.every(key => key === `${operationKey}:daemon-fill`), "one fill identity across the replays");
  assert.equal(escrow.getEscrowRecord(anchor), null, "the saga closed once");
  assert.equal(f.state.stationTrades[row.tradeID].marketSaga.factionCompleted, true, "the faction side completed");
});

test("W79-R3 a crash with the completed mirror pending and after its ack settles the fill exactly once", async t => {
  // A: the process dies with the factionCompleted journal durable and the trade-row mirror's
  // batch still unacked (go1q84: the saga's one economy fence is that mirror).
  await t.test("R3a crash with the completed mirror's ack still owed", async t => {
    const f = buildHarness(t);
    const anchor = "seed-fill-w79-r3a", operationKey = "market:buyer-consumes-seed-sell:w79:r3a";
    const { row } = await putTradeWithCollection(f);
    const saga = buildSaga({ anchor, operationKey, tradeID: row.tradeID });
    assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
    const daemon = installDaemon(t);
    const funds = f.state.procurement.corporations["1"];
    f.lane.hold();
    const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };

    await assert.rejects(proxy.handleDurableMarketFillRecovery(job_), error => error.pending === true);
    const durable = escrow.getEscrowRecord(anchor);
    assert.ok(durable && durable.pendingFill, "the crash left the durable saga");
    // W111 order: the escrow journal is written BEFORE the faction mirror, so the receipt and the
    // completion marker are already durable when the mirror's batch is unacked. The journal records
    // intent only - the restart replays the daemon fill by identity and applies the effect once.
    assert.equal(durable.pendingFill.fillResponse?.state, "filled",
      "the fill receipt is in the durable journal (escrow first) although the mirror's batch was unacked");
    assert.equal(durable.pendingFill.factionCompleted, true,
      "factionCompleted is in the durable journal before the mirror's ack");
    assert.equal(f.state.stationTrades[row.tradeID].marketSaga.factionCompleted, true,
      "the mirror was written; only its ack was owed");

    // Restart from the durable saga (the batch acked while the process was down): the daemon
    // replays the fill by identity and the saga settles once.
    f.lane.ack();
    f.lane.release();
    const settled = await proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 1 });
    assert.deepEqual(settled, { operationKey, state: "settled" });
    assert.equal(daemon.effects.size, 1, "the fill effect was applied once across the crash");
    assert.ok(daemon.fillCalls.length >= 1, "the restart replayed the fill call");
    assert.ok(daemon.fillCalls.every(key => key === daemon.fillCalls[0]), "every replay names one fill identity");
    assert.equal(escrow.getEscrowRecord(anchor), null, "the saga closed once");
    assert.equal(f.state.stationTrades[row.tradeID].marketSaga.factionCompleted, true, "the faction side completed");
    assert.equal(f.state.stationTrades[row.tradeID].marketSaga.buyerDebited, false, "no buyer ISK move was applied");
    assert.equal(f.state.stationTrades[row.tradeID].marketSaga.delivered, false, "no item delivery was applied");
    assert.equal(funds.cashISK, 940, "the account's cash moved once, at the trade's escrow reservation");
    assert.equal(funds.escrowISK, 60, "the escrow moved once, at the trade's escrow reservation");
  });
  // B: the crash came AFTER the completed mirror's ack, before the journal was cleared: the
  // restart starts from that state (journal completed + row mirror durable) and settles once.
  await t.test("R3b crash after the completed mirror's ack", async t => {
    const f = buildHarness(t);
    const anchor = "seed-fill-w79-r3b", operationKey = "market:buyer-consumes-seed-sell:w79:r3b";
    const { row } = await putTradeWithCollection(f);
    const completed = { ...buildSaga({ anchor, operationKey, tradeID: row.tradeID }),
      daemonAttempted: true, fillResponse: fillResponse(), achievementContributionsRecorded: true,
      factionCompleted: true };
    assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: completed }).success, true);
    // The mirror's batch was acked before the crash: the exchange's own savePurchaseSaga is the
    // durable row write the restart would load.
    f.exchange.savePurchaseSaga(row.tradeID, completed);
    assert.equal(f.state.stationTrades[row.tradeID].marketSaga.factionCompleted, true);
    const daemon = installDaemon(t);
    const funds = f.state.procurement.corporations["1"];
    const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 1 };

    // Restart: the recovery replays the fill by identity and settles once.
    const settled = await proxy.handleDurableMarketFillRecovery(job_);
    assert.deepEqual(settled, { operationKey, state: "settled" });
    assert.equal(daemon.effects.size, 1, "the fill effect was applied once across the crash");
    assert.ok(daemon.fillCalls.every(key => key === daemon.fillCalls[0]), "every replay names one fill identity");
    assert.equal(escrow.getEscrowRecord(anchor), null, "the saga closed once");
    assert.equal(f.state.stationTrades[row.tradeID].marketSaga.factionCompleted, true, "the faction side completed");
    assert.equal(f.state.stationTrades[row.tradeID].marketSaga.buyerDebited, false, "no buyer ISK move was applied");
    assert.equal(f.state.stationTrades[row.tradeID].marketSaga.delivered, false, "no item delivery was applied");
    assert.equal(funds.cashISK, 940, "the account's cash moved once, at the trade's escrow reservation");
    assert.equal(funds.escrowISK, 60, "the escrow moved once, at the trade's escrow reservation");
  });
});

test("W79-R4 the strip list is exactly {progressAtMs, lastSeenAtMs}: any other job field, and any stationTrades field, still forces a write", async t => {
  const f = buildHarness(t);
  const anchor = "seed-fill-w79-r4", operationKey = "market:buyer-consumes-seed-sell:w79:r4";
  const { row, job } = await putTradeWithCollection(f);
  const saga = buildSaga({ anchor, operationKey, tradeID: row.tradeID });
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  installDaemon(t);
  f.lane.hold();
  const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };
  await assert.rejects(proxy.handleDurableMarketFillRecovery(job_), error => error.pending === true);
  f.lane.ack();

  // A neighbour clock on the JOB row (not in the strip list) moves: it must force a write.
  job.lastUpdatedAtMs = 1500;
  let writesBefore = f.lane.writeCount();
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 1 }), error => error.pending === true);
  assert.ok(f.lane.writeCount() > writesBefore,
    "a job field outside the strip list forces a write (a widened strip list would hide it here)");
  f.lane.ack();

  // A clock-shaped field on the stationTrades row moves: nothing is stripped there, so it must force.
  f.state.stationTrades[row.tradeID].progressAtMs = 5555;
  f.state.stationTrades[row.tradeID].lastSeenAtMs = 5555;
  writesBefore = f.lane.writeCount();
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ ...job_, attempt: 2 }), error => error.pending === true);
  assert.ok(f.lane.writeCount() > writesBefore,
    "a stationTrades field forces a write (the projection must never touch stationTrades)");
  const forced = f.lane.writes.at(-1);
  assert.equal(forced.stationTrades[row.tradeID].progressAtMs, 5555, "the batch carries the stationTrades change");
  assert.ok(forced.batch.dirtyStationTradesIDs.includes(row.tradeID), "the stationTrades row is named dirty");
});

test("W79-R5 the stationTrades row fingerprint is unchanged by the reconcile pass", async t => {
  const f = buildHarness(t);
  const anchor = "seed-fill-w79-r5", operationKey = "market:buyer-consumes-seed-sell:w79:r5";
  const { row } = await putTradeWithCollection(f);
  const saga = buildSaga({ anchor, operationKey, tradeID: row.tradeID });
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  installDaemon(t);
  const collection = buildStationCollection(f);
  f.lane.hold();
  const job_ = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };

  await assert.rejects(proxy.handleDurableMarketFillRecovery(job_), error => error.pending === true);
  const before = JSON.parse(JSON.stringify(f.state.stationTrades[row.tradeID]));
  collection.reconcile(livingForCollection(), 2000);
  const after = JSON.parse(JSON.stringify(f.state.stationTrades[row.tradeID]));
  const moved = [];
  collectMoves(before, after, `stationTrades/${row.tradeID}`, moved, 8);
  assert.deepEqual(moved, [],
    `the stationTrades row (its fingerprint input) must not move during a reconcile pass; moved: ${moved.join("; ")}`);
});

// The first differing fields of two JSON values, named by path (R5 diagnostics).
function collectMoves(a, b, prefix, out, limit) {
  if (out.length >= limit || JSON.stringify(a) === JSON.stringify(b)) return;
  if (a && b && typeof a === "object" && typeof b === "object" && Array.isArray(a) === Array.isArray(b)) {
    const keys = [...new Set([...Object.keys(a), ...Object.keys(b)])];
    for (const key of keys) {
      if (JSON.stringify(a[key]) === JSON.stringify(b[key])) continue;
      collectMoves(a[key], b[key], Array.isArray(a) ? `${prefix}[${key}]` : `${prefix}.${key}`, out, limit);
      if (out.length >= limit) return;
    }
    return;
  }
  out.push(`${prefix}: ${JSON.stringify(a)} -> ${JSON.stringify(b)}`);
}
