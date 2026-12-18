"use strict";
// Port 261126.2 (r92 fill2, coord 5911dbb1 / R32) + go1q84: a pending recovery retries every ~2 s; its log lines are rate limited
// per operation (first 5, then at most 1/min, the held-back count printed on the next allowed line). Real errors are never suppressed.
// go1q84: the market handler's 'Fill recovery failed' is WARN for a pending (save-queue) outcome and ERROR only for a real failure,
// so an ERROR count in a boot log names real failures only. Two sites: the market handler's line and the scheduler's WARN 'failed attempt=N'.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createDurableScheduler } = require("../src/services/scheduler/durableScheduler");
const { createLogRateLimit } = require("../src/utils/logRateLimit");
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const runtime = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const log = require(path.join(__dirname, "../src/utils/logger"));
const { pendingError } = require(path.join(__dirname, "../src/_secondary/persistencePending"));

test("L-0 the limiter: first 5 pass, then 1 per minute per key, held-back count on the next allowed line, keys independent", () => {
  let clock = 1_000;
  const limit = createLogRateLimit({ now: () => clock });
  const allowed = key => Array.from({ length: 8 }, () => limit.check(key).allow);
  assert.deepEqual(allowed("a"), [true, true, true, true, true, false, false, false]);
  assert.deepEqual(limit.check("b"), { allow: true, suppressed: 0 }, "another key starts its own budget");
  clock += 59_000;
  assert.equal(limit.check("a").allow, false, "still inside the minute");
  clock += 2_000;
  assert.deepEqual(limit.check("a"), { allow: true, suppressed: 4 }, "next allowed line carries the held-back count");
});

let seq = 0;
async function recoveryLines(t, { pending, attempts, clockStep }) {
  seq++;
  const operationKey = `market-fill-log-limit-${seq}`, anchor = `9500${seq}`;
  const saga = { schemaVersion: 1, direction: "buyer-consumes-seed-sell", status: "forward", operationKey, sagaID: `ll-${seq}`,
    anchorOrderID: anchor, orderID: "7", orderSource: "living_economy", factionTradeID: "T1", chargeBuyerWallet: false,
    buyerCharacterID: 0, destinationStationID: 10, typeID: 34, tradedQuantity: 6, availableQuantity: 20, orderPrice: 10, grossCost: 60,
    achievementContributionsRecorded: true, daemonAttempted: false, fillResponse: null,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  // go1q84: the factionCompleted mirror is the saga's last fence, after the daemon fill; the stub
  // answers pending (the field's queue) or a real error there.
  t.mock.method(runtime.getDefaultLivingEconomyRuntime(), "getStationExchange", () => ({
    savePurchaseSaga() { throw pending ? pendingError({ timedOut: true }, "DURABLE_FLUSH_PENDING") : new Error("economy write exploded"); },
  }));
  const original = marketDaemonClient.call, origWarn = log.warn, origError = log.error, origInfo = log.info;
  marketDaemonClient.call = async method => {
    if (method === "FillOrder") return { filled_quantity: 6, vol_remaining: 14, state: "filled", price: 10 };
    throw new Error(`unexpected market call ${method}`);
  };
  const errors = [], warns = [];
  log.error = (...a) => { errors.push(a.join(" ")); };
  log.warn = (...a) => { warns.push(a.join(" ")); };
  log.info = () => {};
  const limiter = proxy.__testHooks.fillRecoveryPendingLogLimit;
  let clock = 5_000_000;
  limiter.setClock(() => clock);
  try {
    for (let n = 0; n < attempts; n++) {
      await assert.rejects(proxy.handleDurableMarketFillRecovery({ payload: { anchorOrderID: anchor, operationKey }, attempt: n }));
      if (clockStep && n === attempts - 2) clock += clockStep;
    }
  } finally {
    marketDaemonClient.call = original; log.warn = origWarn; log.error = origError; log.info = origInfo;
    limiter.setClock(Date.now); limiter.forget(operationKey);
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
  const own = line => line.includes("Fill recovery failed") && line.includes(operationKey);
  return { errors: errors.filter(own), warns: warns.filter(own) };
}

test("L-1 market handler: 8 pending attempts of one op print 5 WARN lines (no ERROR); after a minute the next line carries the held-back count", async t => {
  const first = await recoveryLines(t, { pending: true, attempts: 8 });
  assert.equal(first.warns.length, 5, `first 5 only, got ${first.warns.length}`);
  assert.equal(first.errors.length, 0, "a pending save-queue outcome is never an ERROR line");
  const more = await recoveryLines(t, { pending: true, attempts: 9, clockStep: 61_000 });
  assert.equal(more.warns.length, 6, "the 9th attempt (a minute later) prints again");
  assert.match(more.warns[5], /\[3 similar pending lines suppressed since the last one\]/);
  assert.equal(more.errors.length, 0, "still no ERROR lines");
});

test("L-2 market handler: real (non-pending) errors are never suppressed and stay ERROR", async t => {
  const lines = await recoveryLines(t, { pending: false, attempts: 8 });
  assert.equal(lines.errors.length, 8, "all 8 real-error lines print as ERROR");
  assert.equal(lines.warns.length, 0, "the WARN class is only the pending outcome");
});

async function schedulerWarns({ pending, events, clockStep }) {
  const warns = [];
  let onEvent = null, clock = 7_000_000;
  const scheduler = createDurableScheduler({
    retryBaseMs: 10, logger: { info() {}, warn: line => warns.push(line), error() {} },
    pendingWarnLimit: createLogRateLimit({ now: () => clock }),
    orderedProcessClientFactory(clientOptions) {
      onEvent = clientOptions.onEvent;
      return { start: async () => ({ ok: true }), call: async () => ({ state: "scheduled" }), getStats: () => ({ processExits: 0 }), shutdown: async () => ({ ok: true }) };
    },
  });
  try {
    await scheduler.start();
    scheduler.register("market-fill.recover", () => { throw pending ? pendingError({ timedOut: true }) : new Error("real failure"); });
    for (let n = 0; n < events; n++) {
      if (clockStep && n === events - 1) clock += clockStep;
      onEvent({ topic: "scheduler.due", payload: { jobID: "wj", type: "market-fill.recover", leaseToken: `t${n}`, attempt: 7, dueAtMs: 0 } });
      await delay(30);
    }
  } finally { await scheduler.shutdown(); }
  return warns.filter(line => line.includes("job=wj"));
}

test("L-3 scheduler WARN: 8 pending retries of one job print 5 lines; a minute later the next carries the held-back count; real errors always print", async () => {
  assert.equal((await schedulerWarns({ pending: true, events: 8 })).length, 5);
  const more = await schedulerWarns({ pending: true, events: 9, clockStep: 61_000 });
  assert.equal(more.length, 6);
  assert.match(more[5], /\[3 similar pending lines suppressed since the last one\]/);
  assert.equal((await schedulerWarns({ pending: false, events: 8 })).length, 8, "real errors are never suppressed");
});
