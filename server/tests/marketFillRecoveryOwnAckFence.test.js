"use strict";
// R38 (W36, owner 19:32): a market fill recovery's economy fence waits for ITS OWN write's durable
// ack. Before this row the retryable faction checkpoint wrote the whole dirty economy and then waited
// 250 ms for that new npcRuntimeState batch; while the npc lane ran as a chunk train (> 250 ms) every
// retry re-wrote and re-timed-out, so one ambiguous fill never settled (34 x 'Fill recovery failed ...
// FLUSH_PENDING' in the 30 Nov 1-h run).
//
// W36-1: the write behind the slow lane is written ONCE; the retries poll its staged journal receipt
// (no re-write, even while the economy keeps dirtying) and the recovery settles on the ack.
// W36-2: if the ack never comes the fence gives up at its bounded total wait with one clear line and
// the caller fails closed: one fill effect (replayed by identity), no ISK move, the saga stays
// recoverable (go1q84: the fill itself is journaled before the factionCompleted mirror fences).
// Both rows are RED on b6b86f3b5 (the retry re-writes and never settles, or settles only by rewriting).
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

// The store the runtime's persistState sees: the first fence posts a batch the "npc chunk train"
// holds for longer than the 250 ms cap (flushDurably answers FLUSH_PENDING), the staged receipt of
// that batch is acked only when the test says so, and the economy's write path is counted.
function slowLaneStore() {
  let writes = 0, flushCalls = 0, acked = false;
  const receipts = [];
  const store = {
    ...economyState,
    writeState() { writes += 1; return { success: true }; },
    flushDurably() {
      flushCalls += 1;
      return flushCalls <= 1
        ? { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" }
        : { success: true };
    },
    stageDurably() {
      const receipt = { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", table: "npcRuntimeState", epoch: receipts.length + 1 };
      receipts.push(receipt);
      return receipt;
    },
    isStagedDurable() { return acked; },
    isStagingEnabled() { return true; },
  };
  return { store, writes: () => writes, flushCalls: () => flushCalls, ack() { acked = true; }, receipts };
}

function buildRuntime(t, { giveUpMs }) {
  const lane = slowLaneStore();
  const lines = { info: [], warn: [], error: [] };
  const log = {
    info: line => lines.info.push(String(line)),
    warn: line => lines.warn.push(String(line)),
    error: line => lines.error.push(String(line)),
  };
  const runtime = runtimeModule.createLivingEconomyRuntime({
    stateStore: lane.store, log, isShutdownInProgress: () => false, owedFenceGiveUpMs: giveUpMs,
  });
  const state = economyState.buildDefaultState();
  state.createdAtMs = 1;
  state.stationTrades = {};
  runtime._testing.setRuntimeStateForTest(state, 1000);
  // The real chain: persistSeedMarketFillSaga -> savePurchaseSaga -> the faction source checkpoint
  // -> persistState -> the fence. Only the exchange's row write is replaced; the checkpoint and the
  // runtime's persistState/fence are the product code under test.
  // _testing.persistStateForTest(options) is the returned-object hook (it stamps simNow itself).
  const persist = (_nowMs, options) => runtime._testing.persistStateForTest(options);
  const deps = {
    markRecord: runtime._testing.markEconomyDirtyForTest,
    markMeta: runtime._testing.markEconomyMetaDirtyForTest,
    markClocks: () => {},
    persist,
    epoch: state.createdAtMs,
    readRecord: (collection, id) => (collection === "stationTrades" ? state.stationTrades[id] : undefined),
    warn: () => {},
  };
  t.mock.method(runtimeModule.getDefaultLivingEconomyRuntime(), "getStationExchange", () => ({
    savePurchaseSaga(tradeID, saga) {
      const row = state.stationTrades[tradeID] || (state.stationTrades[tradeID] = { tradeID, kind: "sell", status: "open" });
      // The real exchange's contract (W111): a detached copy without the volatile updatedAt, never
      // the live saga object - the row is the checkpoint's identity and must not move per persist.
      const { updatedAt, ...checkpointedSaga } = JSON.parse(JSON.stringify(saga));
      row.marketSaga = checkpointedSaga;
      factionCheckpoint.checkpoint(deps, { sourceRecords: [{ collection: "stationTrades", id: tradeID }] });
    },
  }));
  return { runtime, lane, lines };
}

function buildSaga(anchor, operationKey) {
  return {
    schemaVersion: 1, direction: "buyer-consumes-seed-sell", status: "forward",
    operationKey, sagaID: `w36-${anchor}`, anchorOrderID: anchor, orderID: "2257741889376092200",
    orderSource: "seed", factionTradeID: `trade-${anchor}`,
    chargeBuyerWallet: false, buyerCharacterID: 0, buyerWalletID: 0, destinationStationID: 10,
    typeID: 34, tradedQuantity: 6, availableQuantity: 20, orderPrice: 10, grossCost: 60,
    priceImprovementRefund: 0, buyerDebited: false, priceImprovementRefunded: false,
    daemonAttempted: false, fillResponse: null, crossingOrderID: null,
    crossingDaemonAttempted: false, crossingFillResponse: null, delivered: false, deliveryChanges: [],
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  };
}

// go1q84: the saga's only economy fence is the factionCompleted mirror, which comes AFTER the
// daemon fill; the journal (written before the fill) is the recovery source. The rows below still
// prove the fence's own-ack contract: written once, polled on the retry, settled on the ack, and
// a give-up fails closed with one line. The daemon replays by identity, so a replayed fill call
// is the same one effect.
function installDaemon(t, anchor, onFill) {
  const original = marketDaemonClient.call;
  const fills = [];
  const effects = new Map();
  let journalAtFirstFill = null;
  marketDaemonClient.call = async (method, params) => {
    if (method !== "FillOrder") throw new Error(`Unexpected market call ${method}`);
    if (!effects.has(params.idempotency_key)) {
      journalAtFirstFill = escrow.getEscrowRecord(anchor)?.pendingFill?.daemonAttempted === true;
      effects.set(params.idempotency_key, onFill());
    }
    fills.push(params.idempotency_key);
    return effects.get(params.idempotency_key);
  };
  // The expected pending failures print the handler's WARN line; the assertions own the output.
  const log = require(path.join(__dirname, "../src/utils/logger"));
  const originalError = log.error;
  log.error = () => {};
  t.after(() => {
    marketDaemonClient.call = original;
    log.error = originalError;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  });
  return { fills, effects, journalAtFirstFill: () => journalAtFirstFill };
}

test("W36-1 a fill recovery behind a slow npc lane is written once and settles on its own ack", async t => {
  const { runtime, lane } = buildRuntime(t, { giveUpMs: 60_000 });
  const anchor = "seed-fill-w36-1", operationKey = "market:buyer-consumes-seed-sell:w36:1";
  const saga = buildSaga(anchor, operationKey);
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const daemon = installDaemon(t, anchor, () => ({ filled_quantity: 6, vol_remaining: 14, state: "filled", price: 10 }));
  const job = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };

  await assert.rejects(proxy.handleDurableMarketFillRecovery(job), error => error.pending === true);
  assert.equal(lane.writes(), 1, "the first attempt writes the economy once (the factionCompleted mirror)");
  assert.equal(daemon.fills.length, 1, "the daemon fill ran once");
  assert.equal(daemon.journalAtFirstFill(), true, "the fill ran only after its journal step was durable");

  // The pulse keeps dirtying the economy while the lane is still slow: the retry must NOT re-write.
  runtime._testing.markEconomyMetaDirtyForTest();
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ ...job, attempt: 0 }), error => error.pending === true);
  assert.equal(lane.writes(), 1, "the pending retry never re-writes the dirty economy");
  assert.equal(daemon.effects.size, 1, "the replayed fill is the same one effect");

  lane.ack();
  const settled = await proxy.handleDurableMarketFillRecovery({ ...job, attempt: 1 });
  assert.deepEqual(settled, { operationKey, state: "settled" });
  assert.equal(daemon.effects.size, 1, "one fill effect across every replay");
  assert.ok(daemon.fills.every(key => key === `${operationKey}:daemon-fill`), "every replay names one fill identity");
  assert.equal(escrow.getEscrowRecord(anchor), null, "the saga closed");
});

test("W36-2 an ack that never comes gives up cleanly: one clear line, one fill effect, no re-write", async t => {
  const { lane, lines } = buildRuntime(t, { giveUpMs: 0 });
  const anchor = "seed-fill-w36-2", operationKey = "market:buyer-consumes-seed-sell:w36:2";
  const saga = buildSaga(anchor, operationKey);
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const daemon = installDaemon(t, anchor, () => ({ filled_quantity: 6, vol_remaining: 14, state: "filled", price: 10 }));
  const job = { payload: { anchorOrderID: anchor, operationKey }, attempt: 0 };

  await assert.rejects(proxy.handleDurableMarketFillRecovery(job), error => error.pending === true);
  assert.equal(lane.writes(), 1, "the first attempt writes the economy once");

  // The receipt is never acked: the second attempt hits the bounded total wait and fails closed
  // with the plain checkpoint failure, not a pending retry.
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ ...job, attempt: 0 }),
    error => error.pending !== true && error.message === "FACTION_SOURCE_CHECKPOINT_FAILED");
  assert.equal(daemon.effects.size, 1, "the fill ran once: the journal's receipt is the only effect");
  assert.equal(lane.writes(), 1, "the give-up does not re-write either");
  assert.equal(lines.warn.filter(line => line.includes("gave up waiting")).length, 1, "one clear give-up line");
  assert.ok(escrow.getEscrowRecord(anchor), "the saga stays recoverable");
  assert.equal(escrow.getEscrowRecord(anchor).pendingFill.factionCompleted, true,
    "the completed journal state is what the non-acked fence left behind");
});
