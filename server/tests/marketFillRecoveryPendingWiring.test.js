"use strict";
// Port 261126.2 (r92 fill2, R32 owed wiring row): the REAL chain. A queued market fill recovery whose economy fence is pending
// (the exchange's savePurchaseSaga throws the pending error the real checkpoint throws) must reach the scheduler as a pending outcome:
// the handler rethrows an error with pending === true, and the scheduler books the retry with pendingRetry + the fixed delay (<= 5 s).
// A real (non-pending) error of the same job gets neither. RED if the pending flag or the scheduler rule is lost anywhere on the way.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const runtime = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const log = require(path.join(__dirname, "../src/utils/logger"));
const { pendingError } = require(path.join(__dirname, "../src/_secondary/persistencePending"));

let seq = 0;
async function run(t, { pending }) {
  seq++;
  const operationKey = `market-fill-pending-wiring-${seq}`, anchor = `9400${seq}`;
  const saga = { schemaVersion: 1, direction: "buyer-consumes-seed-sell", status: "forward", operationKey, sagaID: `pw-${seq}`,
    anchorOrderID: anchor, orderID: "7", orderSource: "living_economy", factionTradeID: "T1", chargeBuyerWallet: false,
    buyerCharacterID: 0, destinationStationID: 10, typeID: 34, tradedQuantity: 6, availableQuantity: 20, orderPrice: 10, grossCost: 60,
    achievementContributionsRecorded: true, daemonAttempted: false, fillResponse: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  t.mock.method(runtime.getDefaultLivingEconomyRuntime(), "getStationExchange", () => ({
    savePurchaseSaga() { if (pending) throw pendingError({ timedOut: true }, "DURABLE_FLUSH_PENDING"); throw new Error("economy write exploded"); },
  }));
  const original = marketDaemonClient.call, origWarn = log.warn, origError = log.error, origInfo = log.info;
  // go1q84: the only row fence in a faction seed fill is factionCompleted, which comes AFTER the
  // daemon fill; the fill itself is guarded by the escrow journal (written first).
  marketDaemonClient.call = async method => {
    if (method === "FillOrder") return { filled_quantity: 6, vol_remaining: 14, state: "filled", price: 10 };
    throw new Error(`unexpected market call ${method}`);
  };
  log.warn = () => {}; log.error = () => {}; log.info = () => {};
  const calls = [];
  let onEvent = null;
  const scheduler = createDurableScheduler({
    retryBaseMs: 100, logger: { info() {}, warn() {}, error() {} },
    orderedProcessClientFactory(clientOptions) {
      onEvent = clientOptions.onEvent;
      return { start: async () => ({ ok: true }), call: async (command, payload) => { calls.push({ command, payload }); return { state: "scheduled" }; },
        getStats: () => ({ processExits: 0 }), shutdown: async () => ({ ok: true }) };
    },
  });
  try {
    await scheduler.start();
    scheduler.register(proxy.DURABLE_FILL_RECOVERY_JOB_TYPE, proxy.handleDurableMarketFillRecovery);
    const before = Date.now();
    onEvent({ topic: "scheduler.due", payload: { jobID: `job-${seq}`, type: proxy.DURABLE_FILL_RECOVERY_JOB_TYPE, leaseToken: "t", attempt: 3, dueAtMs: 0,
      payload: { anchorOrderID: anchor, operationKey } } });
    const deadline = Date.now() + 5000;
    while (!calls.some(call => call.command === "retry") && Date.now() < deadline) await delay(5);
    const retry = calls.find(call => call.command === "retry");
    assert.ok(retry, "the failed recovery attempt was rescheduled with a retry");
    return { retry: retry.payload, delayMs: retry.payload.dueAtMs - before, acked: calls.some(call => call.command === "ack") };
  } finally {
    await scheduler.shutdown();
    marketDaemonClient.call = original; log.warn = origWarn; log.error = origError; log.info = origInfo;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
}

test("W-1 pending economy fence in a real recovery -> the scheduler books pendingRetry on the fixed delay (<= 5 s), not the doubling", async t => {
  const r = await run(t, { pending: true });
  assert.equal(r.acked, false);
  assert.equal(r.retry.pendingRetry, true, "the retry carries pendingRetry (the pending flag survived the whole chain)");
  assert.ok(r.delayMs >= 1900 && r.delayMs <= 5000, `fixed delay, got ${r.delayMs} ms (doubling at attempt 3 would be 400 ms)`);
});

test("W-2 a real (non-pending) error of the same recovery keeps the doubling backoff and gets no pendingRetry", async t => {
  const r = await run(t, { pending: false });
  assert.equal(r.retry.pendingRetry, undefined, "no pendingRetry for a real error");
  assert.ok(r.delayMs >= 350 && r.delayMs < 1500, `doubling at attempt 3 = 400 ms, got ${r.delayMs} ms`);
});
