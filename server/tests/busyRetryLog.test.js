"use strict";
// B8 (R26): the loud lines. A BUSY retry and a >= 1000 ms commit must always be said out loud, with table/role/ms, and a fast
// commit must say nothing.
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { COMMIT_STALL_MS, DIRECT_BUSY_RETRY_BUDGET_MS, describeBusyRetry, describeCommitStall } = require("../src/gameStore/busyRetryLog");

test("THU#1: the retry budget default is 60 s (was 2 x the 5 s busy_timeout = 10 s), a clamped setting", () => {
  assert.equal(DIRECT_BUSY_RETRY_BUDGET_MS, 60000);
  const { getDirectBusyRetryBudgetMs: get, schema } = require("../src/gameStore/busyRetryLog");
  assert.equal(get({}, () => undefined), 60000, "no setting, no env: default");
  assert.equal(get({}, () => 30000), 30000);
  assert.equal(get({}, () => 120000), 60000, "above the 60 s ceiling (fence watchdog / lease refresh) clamps down");
  assert.equal(get({}, () => 5), 10000, "below the floor clamps up");
  assert.equal(get({}, () => 9e9), 60000, "above the ceiling clamps down");
  assert.equal(schema[0].maxValue, 60000);
  assert.equal(get({ EVEJS_PERSISTENCE_DIRECT_BUSY_RETRY_BUDGET_MS: "30000" }, () => { throw new Error("no config"); }), 30000, "env fallback");
  assert.equal(schema[0].key, "persistenceDirectBusyRetryBudgetMs");
  assert.equal(schema[0].defaultValue, 60000);
});

test("commit stall: silent below 1000 ms, names table/role/pid/ms at and above", () => {
  assert.equal(describeCommitStall({ table: "miningRuntimeState", seq: 7, applyMs: COMMIT_STALL_MS - 1 }), null);
  const line = describeCommitStall({ table: "miningRuntimeState", seq: 7, applyMs: COMMIT_STALL_MS });
  assert.match(line, /commit stall >= 1000 ms/);
  assert.match(line, /table=miningRuntimeState/);
  assert.match(line, /role=\w+/);
  assert.match(line, /applyMs=1000/);
  assert.match(line, /diagnostics/);
});

test("busy retry line: count, wait, budget, holder pointer", () => {
  const line = describeBusyRetry({ table: "characters", seq: 3, retries: 2, waitedMs: 5300, budgetMs: 10000, applyMs: 5320 });
  assert.match(line, /needed 2 SQLITE_BUSY retries/);
  assert.match(line, /waited 5300 ms of a 10000 ms budget/);
  assert.match(line, /holder: see/);
  assert.match(describeBusyRetry({ table: "t", seq: 1, retries: 1, waitedMs: 1, budgetMs: 10000, applyMs: 2 }), /1 SQLITE_BUSY retry;/);
});

test("throttle is per (kind, table): another table's stall line is never dropped, and dropped lines are counted", () => {
  let t = 0;
  const throttle = require("../src/gameStore/busyRetryLog").createLineThrottle({ windowMs: 1000, now: () => t });
  assert.equal(throttle("stall", "miningRuntimeState", "A"), "A");
  assert.equal(throttle("stall", "npcRuntimeState", "B"), "B", "a different table is not throttled by the first");
  assert.equal(throttle("retry", "miningRuntimeState", "C"), "C", "a different kind is not throttled either");
  t = 400; assert.equal(throttle("stall", "miningRuntimeState", "A2"), null);
  t = 800; assert.equal(throttle("stall", "miningRuntimeState", "A3"), null);
  t = 1500;
  const next = throttle("stall", "miningRuntimeState", "A4");
  assert.match(next, /^A4 \[2 similar line\(s\) for this table suppressed\]$/);
  t = 1600; assert.equal(throttle("stall", "miningRuntimeState", "A5"), null);
});
