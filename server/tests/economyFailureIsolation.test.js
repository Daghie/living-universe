"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { recordFailure, snapshotFailures, failItem, settleBatch, MAX_COUNT, WARNING_INTERVAL_MS } = require("../src/_secondary/economyFailureIsolation");

test("every stage preserves lifetime history and reports bounded failures since the actual boot without world reads", () => {
  const state = { stageFailures: {
    miningSettlement: { failures: 604, lastFailure: { itemID: "old-deposit", error: "old error", atMs: 1000 } },
    oreReprocessing: { failures: 8, bootAtMs: 1, failuresSinceBoot: 8,
      lastFailure: { itemID: "old-run", error: "old error", atMs: 2000 } },
  }, get jobs() { throw Error("diagnostics scanned jobs"); },
    get miningDeposits() { throw Error("diagnostics scanned deposits"); } };
  const before = structuredClone(state.stageFailures);
  const projected = snapshotFailures(state, 3000);
  assert.deepEqual(Object.values(projected).map(row => row.failuresSinceBoot), [0, 0]);
  assert.equal(projected.miningSettlement.failures, 604);
  assert.deepEqual(state.stageFailures, before, "status polling never resets stored history");
  projected.miningSettlement.lastFailure.error = "edited returned copy";
  assert.equal(state.stageFailures.miningSettlement.lastFailure.error, "old error");
  recordFailure(state, "oreReprocessing", "new-run", Error("new failure"), 4000, () => {}, 3000);
  assert.equal(state.stageFailures.oreReprocessing.failures, 9);
  assert.equal(snapshotFailures(state, 3000).oreReprocessing.failuresSinceBoot, 1);
  const restored = JSON.parse(JSON.stringify({ stageFailures: state.stageFailures }));
  assert.equal(snapshotFailures(restored, 5000).oreReprocessing.failuresSinceBoot, 0);
  recordFailure(restored, "oreReprocessing", "retry", Error("failure after restart"), 6000, () => {}, 5000);
  assert.equal(restored.stageFailures.oreReprocessing.failures, 10);
  assert.equal(restored.stageFailures.oreReprocessing.failuresSinceBoot, 1);
  restored.stageFailures.oreReprocessing.failuresSinceBoot = MAX_COUNT;
  recordFailure(restored, "oreReprocessing", "retry", Error("failure"), 6001, () => {}, 5000);
  assert.equal(snapshotFailures(restored, 5000).oreReprocessing.failuresSinceBoot, MAX_COUNT);
});

test("warnings identify a stage and item, remain bounded, and survive restart", () => {
  let state = {}, warnings = [];
  const warn = message => warnings.push(message);
  for (let i = 0; i < 1000; i++) recordFailure(state, "miningSettlement", { depositID: `D-${i}` }, Error("credit failed"), 1000 + i, warn);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /WARNING: STALLED stage=miningSettlement item=D-0: credit failed/);
  assert.equal(state.stageFailures.miningSettlement.failures, 1000);
  assert.equal(state.stageFailures.miningSettlement.lastFailure.itemID, "D-999");
  state = JSON.parse(JSON.stringify(state));
  recordFailure(state, "miningSettlement", "retry", Error("credit failed"), 1000 + WARNING_INTERVAL_MS, warn);
  assert.equal(warnings.length, 2);
  assert.match(warnings[1], /999 warnings suppressed/);
  state.stageFailures.miningSettlement.failures = MAX_COUNT;
  recordFailure(state, "miningSettlement", "retry", Error("credit failed"), 1001 + WARNING_INTERVAL_MS, warn);
  assert.equal(state.stageFailures.miningSettlement.failures, MAX_COUNT);
  for (let i = 0; i < 100; i++) recordFailure(state, `stage-${i}`, "item", Error("failed"), 1, warn);
  assert.equal(Object.keys(state.stageFailures).length, 64);
  assert.doesNotThrow(() => recordFailure(state, "miningSettlement", "item", Error("failed"), 1, () => { throw Error("logger failed"); }));
});

test("an ambiguous batch replays exact receipts, isolates its bad item, and conserves stock and ISK", async () => {
  const entries = [{ token: "a", units: 3 }, { token: "bad", units: 7 }, { token: "b", units: 5 }];
  const receipts = new Set(), warnings = [], state = {};
  let stock = 8, isk = 0, first = true;
  const submit = async rows => {
    const results = [];
    for (const row of rows) {
      if (row.token === "bad") throw Error("bad receipt");
      if (!receipts.has(row.token)) { receipts.add(row.token); stock -= row.units; isk += row.units * 2; }
      results.push({ success: true });
      if (first) { first = false; throw Error("reply lost after commit"); }
    }
    return results;
  };
  const failed = (row, error) => recordFailure(state, "freightSettlement", row, error, 1, m => warnings.push(m));
  const results = await settleBatch(entries, submit, failed);
  assert.deepEqual(results.map(r => r.success), [true, false, true]);
  assert.equal(stock, 0); assert.equal(isk, 16);
  assert.equal(state.stageFailures.freightSettlement.failures, 1);
  assert.equal(state.stageFailures.freightSettlement.lastFailure.itemID, "bad");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /item=bad: bad receipt/);
  await settleBatch(entries, submit, failed);
  assert.equal(stock, 0); assert.equal(isk, 16); assert.equal(receipts.size, 2);
});

test("a frozen item is isolated, not turned into a TypeError, and the failure is still reported", () => {
  const state = {}, warnings = [];
  const frozen = Object.freeze({ stationID: 60000001, station: Object.freeze({}), typeID: 34 });
  const reported = [];
  assert.doesNotThrow(() => failItem(state, "oreReprocessing", frozen, Error("credit failed"), 1, (...row) => reported.push(row)));
  assert.equal(reported.length, 1);
  assert.equal(frozen.lastError, undefined);
  assert.doesNotThrow(() => failItem(state, "oreReprocessing", frozen, Error("credit failed"), 1));
  assert.equal(state.stageFailures.oreReprocessing.failures, 1);
  assert.match(state.stageFailures.oreReprocessing.lastFailure.error, /credit failed/);
  const open = {};
  failItem(state, "oreReprocessing", open, Error("again"), 2, () => {});
  assert.equal(open.lastError, "again", "an ordinary item still records its last error");
  void warnings;
});

test("a throwing failure handler does not replay the batch that committed", async () => {
  const entries = [{ token: "a" }, { token: "b" }, { token: "c" }];
  const submits = [];
  const submit = async rows => { submits.push(rows.map(row => row.token)); return rows.map(row => ({ success: row.token !== "b", error: Error("b rejected") })); };
  const handled = [];
  const results = await settleBatch(entries, submit, (entry, error) => { handled.push(entry.token); throw Error(`handler broke on ${error.message}`); });
  assert.deepEqual(submits, [["a", "b", "c"]], "the batch is submitted once; replay is only for a failed submission");
  assert.deepEqual(handled, ["b"]);
  assert.deepEqual(results.map(row => row.success), [true, false, true]);
  const replayed = [];
  await settleBatch(entries, async rows => {
    replayed.push(rows.length);
    if (rows.length > 1) throw Error("ambiguous");
    return [{ success: false, error: Error("rejected") }];
  }, () => { throw Error("handler broke"); });
  assert.deepEqual(replayed, [3, 1, 1, 1], "a failed submission still replays one entry at a time");
});
