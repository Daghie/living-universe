"use strict";

// b23 L6, the pure half: the bounded retry and the next-boot marker, driven with
// a fake clock and a scratch directory. No game store is opened.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const shutdownCommit = require("../src/gameStore/shutdownCommit");

function fakeClock() {
  let now = 1_000_000;
  const sleeps = [];
  return {
    now: () => now,
    sleep: (ms) => { sleeps.push(ms); now += ms; },
    advance: (ms) => { now += ms; },
    sleeps,
  };
}

test("a failed table is retried with back-off until it commits; committed tables are not touched", () => {
  const clock = fakeClock();
  const results = [
    { table: "fine", success: true },
    { table: "npcRuntimeState", success: false, errorMsg: "FLUSH_ERROR", busy: true },
  ];
  const attempts = [];
  const progress = [];
  const outcome = shutdownCommit.retryFailedTables({
    results,
    budgetMs: 45_000,
    now: clock.now,
    sleep: clock.sleep,
    onProgress: (line) => progress.push(line),
    attempt: (table) => {
      attempts.push(table);
      return attempts.length < 3
        ? { success: false, errorMsg: "FLUSH_ERROR", busy: true }
        : { success: true, flushed: true };
    },
  });
  assert.deepEqual(attempts, ["npcRuntimeState", "npcRuntimeState", "npcRuntimeState"]);
  assert.deepEqual(clock.sleeps, [250, 500, 1000], "back-off grows between rounds");
  assert.deepEqual(outcome.recovered, ["npcRuntimeState"]);
  assert.deepEqual(outcome.remaining, []);
  assert.equal(results[1].success, true);
  assert.equal(results[1].attempts, 4);
  assert.equal(progress.length, 3, "one progress line a round");
  assert.deepEqual(progress[0].tables, ["npcRuntimeState"]);
});

test("a permanently failing table stops at the budget and stays named", () => {
  const clock = fakeClock();
  const results = [{ table: "npcRuntimeState", success: false, errorMsg: "FLUSH_ERROR", busy: true }];
  let attempts = 0;
  const outcome = shutdownCommit.retryFailedTables({
    results,
    budgetMs: 30_000,
    now: clock.now,
    sleep: clock.sleep,
    attempt: () => {
      attempts += 1;
      clock.advance(5000); // each attempt blocks for the worker's own wait deadline
      return { success: false, errorMsg: "FLUSH_ERROR", busy: true, timedOut: true };
    },
  });
  assert.deepEqual(outcome.remaining, ["npcRuntimeState"]);
  assert.ok(attempts >= 2 && attempts <= 6, `bounded attempts (${attempts})`);
  assert.ok(outcome.waitedMs <= 30_000 + 5000, `budget plus at most one attempt (${outcome.waitedMs} ms)`);
  assert.match(shutdownCommit.describeTables(results).text, /^committed: none; NOT committed: npcRuntimeState \(FLUSH_ERROR\)$/);
});

// Against a database-wide lock every table fails the same way and every attempt
// blocks for its full wait, so one round over several tables must not run on
// long after the budget is spent.
test("the budget also ends a round part-way: tables after the deadline are not attempted", () => {
  const clock = fakeClock();
  const results = ["a", "b", "c", "d"].map((table) => ({ table, success: false, errorMsg: "FLUSH_ERROR", busy: true }));
  const attempts = [];
  const outcome = shutdownCommit.retryFailedTables({
    results, budgetMs: 8000, now: clock.now, sleep: clock.sleep,
    attempt: (table) => {
      attempts.push(table);
      clock.advance(10_000); // 5 s owner-row check + 5 s save wait against a held lock
      return { success: false, errorMsg: "FLUSH_ERROR", busy: true, timedOut: true };
    },
  });
  assert.deepEqual(attempts, ["a"], "one attempt crosses the deadline; the other tables keep their failure");
  assert.deepEqual(outcome.remaining, ["a", "b", "c", "d"]);
  assert.ok(outcome.waitedMs <= 8000 + 10_000, `budget plus at most one attempt (${outcome.waitedMs} ms)`);
});

test("quarantined, held and rejected tables are not retried; a zero budget retries nothing", () => {
  const clock = fakeClock();
  const results = [
    { table: "suspended", success: false, errorMsg: "FLUSH_SUSPENDED", reason: "AUDIT_PENDING" },
    { table: "held", success: false, errorMsg: "TABLE_FLUSH_HELD" },
    { table: "rejected", success: false, errorMsg: "FLUSH_PREREQUISITE_FAILED" },
    { table: "fenced", success: false, errorMsg: "PERSISTENCE_OWNER_SUPERSEDED" },
  ];
  let attempts = 0;
  const outcome = shutdownCommit.retryFailedTables({
    results, budgetMs: 45_000, now: clock.now, sleep: clock.sleep, attempt: () => { attempts += 1; },
  });
  assert.equal(attempts, 0);
  assert.equal(clock.sleeps.length, 0, "nothing to wait for");
  assert.equal(outcome.remaining.length, 4);
  assert.match(shutdownCommit.describeTables(results).text, /suspended \(FLUSH_SUSPENDED: AUDIT_PENDING\)/);

  const busy = [{ table: "t", success: false, errorMsg: "FLUSH_ERROR", busy: true }];
  shutdownCommit.retryFailedTables({ results: busy, budgetMs: 0, now: clock.now, sleep: clock.sleep, attempt: () => { attempts += 1; } });
  assert.equal(attempts, 0, "EVEJS_SHUTDOWN_FLUSH_RETRY_MS=0 switches the retry off");
});

test("only a storage failure is retried: busy, timed out or pending; a deterministic FLUSH_ERROR is not", () => {
  const clock = fakeClock();
  const results = [
    { table: "locked", success: false, errorMsg: "FLUSH_ERROR", busy: true },
    { table: "slow", success: false, errorMsg: "FLUSH_ERROR", busy: false, timedOut: true },
    { table: "queued", success: false, errorMsg: "FLUSH_PENDING" },
    { table: "broken", success: false, errorMsg: "FLUSH_ERROR", busy: false },
    { table: "thrown", success: false, errorMsg: "FLUSH_ERROR", message: "Cannot read properties of undefined" },
  ];
  const attempts = [];
  const outcome = shutdownCommit.retryFailedTables({
    results, budgetMs: 8000, now: clock.now, sleep: clock.sleep,
    attempt: (table) => { attempts.push(table); return { success: true, flushed: true }; },
  });
  assert.deepEqual(attempts, ["locked", "slow", "queued"], "a failure that will fail the same way is not waited on");
  assert.deepEqual(outcome.remaining, ["broken", "thrown"]);

  const deterministic = [{ table: "broken", success: false, errorMsg: "FLUSH_ERROR", busy: false }];
  shutdownCommit.retryFailedTables({
    results: deterministic, budgetMs: 8000, now: clock.now, sleep: clock.sleep, attempt: () => assert.fail("retried"),
  });
  assert.equal(clock.sleeps.length, 1, "no wait at all when only deterministic failures remain");
});

test("the retry budget reads EVEJS_SHUTDOWN_FLUSH_RETRY_MS and falls back to 8 s", () => {
  assert.equal(shutdownCommit.retryBudgetFromEnv({}), 8000);
  assert.equal(shutdownCommit.retryBudgetFromEnv({ EVEJS_SHUTDOWN_FLUSH_RETRY_MS: "0" }), 0);
  assert.equal(shutdownCommit.retryBudgetFromEnv({ EVEJS_SHUTDOWN_FLUSH_RETRY_MS: "60000" }), 60_000);
  assert.equal(shutdownCommit.retryBudgetFromEnv({ EVEJS_SHUTDOWN_FLUSH_RETRY_MS: "soon" }), 8000);
});

test("the default retry budget plus the worker drain fits inside the launcher's 30 s stop grace", () => {
  // The Linux launcher sends SIGTERM, waits 30 s, then kills the process tree.
  // The worker drain at close is bounded at 20 s (persistenceWorker.js
  // DRAIN_TIMEOUT_MS). A blocked attempt can still overrun, which is why the stop
  // writes its marker before it starts retrying (b23ShutdownFailedSavesRetry).
  const LAUNCHER_GRACE_MS = 30_000;
  const DRAIN_MS = 20_000;
  assert.ok(shutdownCommit.DEFAULT_RETRY_BUDGET_MS + DRAIN_MS < LAUNCHER_GRACE_MS,
    `default budget ${shutdownCommit.DEFAULT_RETRY_BUDGET_MS} ms + ${DRAIN_MS} ms drain >= ${LAUNCHER_GRACE_MS} ms`);
});

test("the marker is reported once and kept aside; no marker means no line", t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-shutdown-commit-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  assert.equal(shutdownCommit.consumeMarker(dir, "world"), null);

  shutdownCommit.writeMarker(dir, "world", {
    reason: "SIGINT",
    tables: [{ table: "npcRuntimeState", reason: "FLUSH_ERROR" }],
  });
  assert.equal(shutdownCommit.consumeMarker(dir, "wallet"), null, "each role reads only its own marker");
  const record = shutdownCommit.consumeMarker(dir, "world");
  assert.match(shutdownCommit.formatBootLine(record),
    /^previous stop at \S+ was NOT clean: 1 table\(s\) were NOT committed: npcRuntimeState \(FLUSH_ERROR\)\./);
  assert.equal(shutdownCommit.consumeMarker(dir, "world"), null, "reported once");
  assert.deepEqual(fs.readdirSync(dir), ["unclean-shutdown.world.reported.json"]);

  shutdownCommit.writeMarker(dir, "world", {
    reason: "SIGTERM", phase: "retrying", tables: [{ table: "npcRuntimeState", reason: "FLUSH_ERROR" }],
  });
  assert.match(shutdownCommit.formatBootLine(shutdownCommit.consumeMarker(dir, "world")),
    /NOT clean \(it ended while its failed saves were still being retried\): 1 table\(s\) were NOT committed: .*not confirmed committed/,
    "a stop killed mid-retry says so, and does not claim the rows are certainly lost");

  fs.writeFileSync(shutdownCommit.markerPath(dir, "world"), "{ torn");
  assert.match(shutdownCommit.formatBootLine(shutdownCommit.consumeMarker(dir, "world")), /could not be read/);
});
