"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFixtureSaveRetry } = require("./helpers/retryBusyFixtureSave");
const failure = flags => ({ success: false, errorMsg: "FLUSH_ERROR", ...flags });

function fixture(t, results, options = {}) {
  let calls = 0, waits = 0;
  const database = {
    flushTableSync: () => results[Math.min(calls++, results.length - 1)],
    waitForTableFlush: async table => { assert.equal(table, "stock"); waits += 1; },
  };
  const retry = createFixtureSaveRetry(t, { database, ...options });
  const stockFence = () => {
    const result = database.flushTableSync("stock");
    if (!result.success) throw new Error(result.errorMsg); // production stock keeps only the code
    return result;
  };
  return { retry, stockFence, database, calls: () => calls, waits: () => waits };
}

for (const flags of [{ busy: true }, { timedOut: true }]) {
  test(`fixture retries a stock fence only after its ${Object.keys(flags)[0]} save is acknowledged`, async t => {
    const saved = { success: true };
    const f = fixture(t, [failure(flags), saved]);
    assert.equal(await f.retry(f.stockFence), saved);
    assert.equal(f.calls(), 2);
    assert.equal(f.waits(), 1);
  });
}

test("fixture retries flushAllSync rows while allowing the event loop to acknowledge them", async t => {
  const f = fixture(t, []);
  let acknowledged = false, calls = 0;
  f.database.waitForTableFlush = () => new Promise(resolve => setImmediate(() => { acknowledged = true; resolve(); }));
  const saved = { success: true, results: [] };
  const result = await f.retry(() => {
    calls += 1;
    if (acknowledged) return saved;
    return { success: false, results: [{ table: "stock", ...failure({ busy: true, timedOut: true }) }] };
  });
  assert.equal(result, saved);
  assert.equal(calls, 2);
});

test("fixture propagates a real stock write error on the first attempt", async t => {
  const f = fixture(t, [failure({ busy: false })]);
  await assert.rejects(f.retry(f.stockFence), /^Error: FLUSH_ERROR$/);
  assert.equal(f.calls(), 1);
  assert.equal(f.waits(), 0);
});

test("fixture rejects a flushAllSync result containing a real failure beside a busy row", async t => {
  const f = fixture(t, []);
  await assert.rejects(f.retry(() => ({ success: false, results: [
    { table: "stock", ...failure({ busy: true }) },
    { table: "broken", ...failure({ busy: false }) },
  ] })), /fixture save failed/);
  assert.equal(f.waits(), 0);
});

test("fixture does not retry an uncorrelated FLUSH_ERROR exception", async t => {
  const f = fixture(t, []);
  const error = new Error("FLUSH_ERROR");
  await assert.rejects(f.retry(() => { throw error; }), caught => caught === error);
  assert.equal(f.waits(), 0);
});

test("fixture fails at its bound when the worker never acknowledges the pending save", async t => {
  const f = fixture(t, [failure({ busy: true, timedOut: true })], { timeoutMs: 25 });
  f.database.waitForTableFlush = () => new Promise(() => {});
  await assert.rejects(f.retry(f.stockFence), /fixture save stayed busy past 25 ms/);
  assert.equal(f.calls(), 1, "the pending checkpoint was never replayed before acknowledgment");
});

test("fixture caps a repeatedly busy save at three attempts even when acknowledgments resolve", async t => {
  const f = fixture(t, [failure({ busy: true })]);
  await assert.rejects(f.retry(f.stockFence), /fixture save stayed busy after 3 attempts/);
  assert.equal(f.calls(), 3);
  assert.equal(f.waits(), 2);
});

test("fixture clears only after the failed batch is acknowledged and fences the clear before replay", async t => {
  const order = [];
  let calls = 0;
  const database = {
    flushTableSync: () => ++calls === 1 ? failure({ busy: true }) : { success: true },
    waitForTableFlush: async table => { order.push(`ack:${table}`); },
  };
  const retry = createFixtureSaveRetry(t, { database, resetTables: ["cleared"], resetFixture: () => order.push("clear") });
  await retry(() => {
    order.push("body");
    const result = database.flushTableSync("stock");
    if (!result.success) throw new Error(result.errorMsg);
  });
  assert.deepEqual(order, ["body", "ack:stock", "clear", "ack:cleared", "body"]);
});

test("fixture turns only flagged flushAllSync failures into a wait before the original success assert", async t => {
  let calls = 0;
  const database = {
    flushTableSync: () => ({ success: true }),
    flushAllSync: () => ++calls === 1
      ? { success: false, results: [{ table: "stock", ...failure({ timedOut: true }) }] }
      : { success: true, results: [] },
    waitForTableFlush: async () => {},
  };
  const retry = createFixtureSaveRetry(t, { database });
  await retry(() => assert.equal(database.flushAllSync().success, true));
  assert.equal(calls, 2);
});

test("a late acknowledgment after the wait deadline cannot clear a later fixture", async t => {
  let acknowledge, clears = 0;
  const database = {
    flushTableSync: () => failure({ busy: true }),
    waitForTableFlush: () => new Promise(resolve => { acknowledge = resolve; }),
  };
  const retry = createFixtureSaveRetry(t, {
    database, timeoutMs: 25, resetFixture: () => { clears += 1; },
  });
  await assert.rejects(retry(() => {
    const result = database.flushTableSync("stock");
    throw new Error(result.errorMsg);
  }), /fixture save stayed busy past 25 ms/);
  acknowledge();
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(clears, 0);
});
