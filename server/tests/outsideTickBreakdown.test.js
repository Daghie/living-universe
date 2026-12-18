"use strict";

// b23 D1.0: the 10 s runtime-performance window names what held the game thread
// between ticks: the three biggest blockers (outsideTick.top3), save phases per
// table (diff, journal INSERT, COMMIT, wait-for-worker), how many rows each
// flush re-serialised, and which code site asked for a synchronous flush.
// Measurement only: no save behaviour changes.

const fs = require("fs");
const os = require("os");
const path = require("path");

const telemetryDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-d1-telemetry-"));
// Must precede every product import.
require("./helpers/testEnv")({ runtimePerformanceDir: telemetryDir });

const test = require("node:test");
const assert = require("node:assert/strict");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const ledger = require(path.join(repoRoot, "server/src/utils/mainThreadBlockLedger"));
const telemetry = require(path.join(repoRoot, "server/src/space/runtimePerformanceTelemetry"));

const TABLE = "mail";

test.after(() => {
  gameStore._closeSqliteForTests();
  fs.rmSync(telemetryDir, { recursive: true, force: true });
});

test("the telemetry window ranks the three biggest blockers and then resets", () => {
  ledger._testing.reset();
  ledger.takeTelemetryWindow();
  ledger._testing.record("gameStore.flushTimer", "miningRuntimeState", 0, 250);
  ledger._testing.record("gameStore.flushTimer", "miningRuntimeState", 0, 40);
  ledger._testing.record("gameStore.flushTableSync", "npcRuntimeState", 0, 120);
  ledger._testing.record("persistence.leaseRenew", null, 0, 5);
  ledger._testing.record("gameStore.flushTimer", "mail", 0, 1);
  ledger.recordPhase("diff", "miningRuntimeState", 0, 230);
  ledger.recordFlushRows("miningRuntimeState", 180, 2_000_000, false);
  ledger.recordFlushRows("miningRuntimeState", 1, 12_000, true);

  const window = ledger.takeTelemetryWindow();
  assert.deepEqual(window.top3.map(row => row.label), [
    "gameStore.flushTimer:miningRuntimeState",
    "gameStore.flushTableSync:npcRuntimeState",
    "persistence.leaseRenew",
  ]);
  assert.equal(window.top3[0].calls, 2);
  assert.equal(window.top3[0].totalMs, 290);
  assert.equal(window.top3[0].maximumMs, 250);
  assert.equal(window.phases.find(row => row.label === "diff:miningRuntimeState").totalMs, 230);
  const rows = window.rows.find(row => row.table === "miningRuntimeState");
  assert.equal(rows.flushes, 2);
  assert.equal(rows.fullFlushes, 1);
  assert.equal(rows.serializedRows, 181);
  assert.equal(rows.maximumSerializedRows, 180);
  assert.equal(rows.maximumSerializedBytes, 2_000_000);

  const next = ledger.takeTelemetryWindow();
  assert.deepEqual(next.top3, []);
  assert.deepEqual(next.rows, []);
});

test("a flush reports the rows it re-serialised and its diff phase", () => {
  gameStore.ensureTable(TABLE);
  gameStore.flushTableSync(TABLE);
  ledger._testing.reset();
  ledger.takeTelemetryWindow();
  assert.equal(gameStore.write(TABLE, "/mailboxes/71", { unread: 3 }).success, true);
  gameStore.flushTableAsync(TABLE);
  const window = ledger.takeTelemetryWindow();
  const rows = window.rows.find(row => row.table === TABLE);
  assert.ok(rows, "the flush recorded its rows");
  assert.equal(rows.flushes, 1);
  assert.ok(rows.serializedRows >= 1);
  assert.ok(rows.serializedBytes > 0);
  assert.ok(window.phases.some(row => row.label === `diff:${TABLE}`));
});

test("a slow synchronous flush names the code site that asked for it", t => {
  gameStore.ensureTable(TABLE);
  ledger._testing.reset();
  ledger.takeTelemetryWindow();
  // Every call counts as slow here, so the site is read regardless of disk speed.
  ledger._testing.setCallerSiteMinMs(0);
  t.after(() => ledger._testing.setCallerSiteMinMs());
  assert.equal(gameStore.write(TABLE, "/mailboxes/72", { unread: 4 }).success, true);
  gameStore.flushTableSync(TABLE);
  const window = ledger.takeTelemetryWindow();
  const caller = window.syncCallers.find(row => row.table === TABLE);
  assert.ok(caller, "the sync caller was recorded");
  assert.match(caller.site, /^outsideTickBreakdown\.test\.js:\d+$/);
  assert.equal(caller.calls, 1);
});

test("a cheap synchronous flush is counted as fast, with no stack read", t => {
  gameStore.ensureTable(TABLE);
  gameStore.flushTableSync(TABLE);
  ledger._testing.reset();
  ledger.takeTelemetryWindow();
  ledger._testing.setCallerSiteMinMs(Infinity);
  t.after(() => ledger._testing.setCallerSiteMinMs());
  const capture = t.mock.method(Error, "captureStackTrace");
  gameStore.flushTableSync(TABLE);
  const caller = ledger.takeTelemetryWindow().syncCallers.find(row => row.table === TABLE);
  assert.equal(caller.site, "fast");
  assert.equal(capture.mock.callCount(), 0);
});

test("R1: a forced mining flush shows diff:miningRuntimeState in top3Phases", () => {
  const MINING = "miningRuntimeState";
  const fixture = require("./helpers/miningRowFixture");
  ledger._testing.reset();
  ledger.takeTelemetryWindow();
  // A whole-system write: the 2,000-rock system is re-serialised on the game thread.
  assert.equal(gameStore.write(MINING, "/systems/30004001", fixture.system(30004001, 4, 500, 2)).success, true);
  assert.equal(gameStore.flushTableSync(MINING).success, true);
  const window = ledger.takeTelemetryWindow();
  assert.ok(window.top3Phases.some(row => row.label === `diff:${MINING}`),
    JSON.stringify(window.top3Phases.map(row => row.label)));
  assert.equal(window.top3[0].label, `gameStore.flushTableSync:${MINING}`);
  assert.ok(window.rows.find(row => row.table === MINING).serializedRows > 60);
});

test("a telemetry capture carries runtimeTick.outsideTick with top3", () => {
  ledger._testing.reset();
  ledger.takeTelemetryWindow();
  ledger._testing.record("gameStore.flushTimer", "miningRuntimeState", 0, 300);
  const runtime = { scenes: new Map(), _recentTickSummaries: [] };
  const snapshot = telemetry.maybeCapture(runtime, Date.now() + 3_600_000);
  assert.ok(snapshot, "a capture was taken");
  const breakdown = snapshot.runtimeTick.outsideTick;
  assert.ok(breakdown, "runtimeTick.outsideTick is present");
  assert.equal(breakdown.top3[0].label, "gameStore.flushTimer:miningRuntimeState");
  assert.equal(breakdown.top3[0].maximumMs, 300);
  // The capture's own reads (LU Monitor status) belong to the next window.
  assert.ok(
    !ledger.takeTelemetryWindow().blockers.some(row => row.label === "gameStore.flushTimer:miningRuntimeState"),
    "the capture consumed the window",
  );
});

test("b24: a telemetry capture carries the save-queue readout", () => {
  const runtime = { scenes: new Map(), _recentTickSummaries: [] };
  const snapshot = telemetry.maybeCapture(runtime, Date.now() + 7_200_000);
  assert.ok(snapshot, "a capture was taken");
  const queue = snapshot.runtimeTick.outsideTick.saveQueue;
  assert.ok(queue, "runtimeTick.outsideTick.saveQueue is present");
  for (const key of ["depth", "bytes", "oldestAgeMs", "peakDepth", "acks", "ackMsMax", "commits", "commitMsMax"]) {
    assert.equal(typeof queue[key], "number", key);
  }
});

test("b24: a slow sync flush also names the frames above a shared wrapper site", t => {
  gameStore.ensureTable(TABLE);
  ledger._testing.reset();
  ledger.takeTelemetryWindow();
  ledger._testing.setCallerSiteMinMs(0);
  t.after(() => ledger._testing.setCallerSiteMinMs());
  // One wrapper reached from two checkpoints: the site is the same, the paths are two rows.
  const wrapper = () => gameStore.flushTableSync(TABLE);
  function checkpointA() { gameStore.write(TABLE, "/mailboxes/81", { unread: 1 }); wrapper(); }
  function checkpointB() { gameStore.write(TABLE, "/mailboxes/82", { unread: 2 }); wrapper(); }
  checkpointA();
  checkpointB();
  const rows = ledger.takeTelemetryWindow().syncCallers.filter(row => row.table === TABLE);
  assert.equal(rows.length, 2, "one row per path");
  assert.equal(new Set(rows.map(row => row.site)).size, 1, "the same wrapper site");
  for (const row of rows) assert.match(row.via, /^outsideTickBreakdown\.test\.js:\d+( < [^<]+)*$/);
  assert.notEqual(rows[0].via, rows[1].via, "the via frames tell the checkpoints apart");
});
