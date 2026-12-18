"use strict";

// b29 perf L9: the dated runtime-performance history is one line a minute (not every 10 s capture), files older than
// 7 days are deleted, and a test environment can keep the 10 s history. latest.json still moves every capture.

const fs = require("fs");
const os = require("os");
const path = require("path");

const telemetryDir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-l9-telemetry-"));
// A run driver may export 10 s history for the whole job; these cases pin the defaults (and set the env themselves).
delete process.env.EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS;
delete process.env.EVEJS_RUNTIME_PERFORMANCE_KEEP_DAYS;
// Must precede every product import.
require("./helpers/testEnv")({ runtimePerformanceDir: telemetryDir });

const test = require("node:test");
const assert = require("node:assert/strict");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const telemetry = require(path.join(repoRoot, "server/src/space/runtimePerformanceTelemetry"));
const T = telemetry._testing;
const DAY = 86_400_000;

test.after(() => {
  gameStore._closeSqliteForTests();
  fs.rmSync(telemetryDir, { recursive: true, force: true });
});

test("policy: default one history line a minute and 7 days; env values are clamped and bad ones fall back", () => {
  assert.deepEqual(T.resolveHistoryPolicy({}), { intervalMs: 60_000, keepDays: 7 });
  assert.deepEqual(T.resolveHistoryPolicy({ EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS: "10000", EVEJS_RUNTIME_PERFORMANCE_KEEP_DAYS: "0" }),
    { intervalMs: 10_000, keepDays: 0 });
  assert.equal(T.resolveHistoryPolicy({ EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS: "5000" }).intervalMs, 60_000, "below a capture: default");
  assert.equal(T.resolveHistoryPolicy({ EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS: "x" }).intervalMs, 60_000);
  assert.equal(T.resolveHistoryPolicy({ EVEJS_RUNTIME_PERFORMANCE_HISTORY_MS: "999999999" }).intervalMs, 60_000, "above an hour: default");
  assert.equal(T.resolveHistoryPolicy({ EVEJS_RUNTIME_PERFORMANCE_KEEP_DAYS: "-1" }).keepDays, 7);
  assert.equal(T.resolveHistoryPolicy({ EVEJS_RUNTIME_PERFORMANCE_KEEP_DAYS: "2.5" }).keepDays, 7);
  assert.equal(T.resolveHistoryPolicy({ EVEJS_RUNTIME_PERFORMANCE_KEEP_DAYS: "3" }).keepDays, 3);
  assert.deepEqual(T.HISTORY_POLICY, T.resolveHistoryPolicy(process.env), "the loaded policy is the env's");
});

test("cadence: the first capture writes, then one line per interval; a clock that moved back writes at once", () => {
  T.resetHistory();
  const t0 = 1_800_000_000_000;
  const turns = [];
  for (let step = 0; step <= 12; step += 1) turns.push(T.takeHistoryTurn(t0 + step * 10_000, 60_000));
  assert.deepEqual(turns, [true, false, false, false, false, false, true, false, false, false, false, false, true]);
  assert.equal(T.takeHistoryTurn(t0 - 5_000, 60_000), true, "time went backwards: do not wait for the old time");
  T.resetHistory();
  assert.deepEqual([0, 10_000, 20_000].map(at => T.takeHistoryTurn(t0 + at, 10_000)), [true, true, true], "10 s: every capture");
});

test("prune: history files older than keepDays go; newer files, other names and keepDays 0 stay", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-l9-prune-"));
  try {
    const now = new Date(2026, 10, 19, 12, 0, 0).getTime();
    const dayName = ago => `runtime-performance-${T.getLocalDayKey(now - ago * DAY)}.jsonl`;
    const names = [0, 1, 6, 7, 8, 30].map(dayName);
    const others = ["latest.json", "notes.jsonl", "runtime-performance-2020-01-01.json", "runtime-performance-bogus.jsonl", "x-runtime-performance-2020-01-01.jsonl"];
    for (const name of [...names, ...others]) fs.writeFileSync(path.join(dir, name), "x");
    assert.deepEqual(await T.pruneHistory(dir, 0, now), [], "keepDays 0 keeps everything");
    const removed = await T.pruneHistory(dir, 7, now);
    assert.deepEqual(removed.sort(), [dayName(8), dayName(30)].sort(), "older than seven days ago");
    const left = fs.readdirSync(dir).sort();
    assert.deepEqual(left, [...names.slice(0, 4), ...others].sort(), "today..7 days ago and every non-history name stay");
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a real capture: latest.json moves every capture, the dated history gets one line a minute", async () => {
  T.resetHistory();
  const runtime = { scenes: new Map(), _recentTickSummaries: [] };
  const t0 = Date.now() + 10 * DAY; // beyond every earlier capture in this process
  const dayFile = at => path.join(telemetryDir, `runtime-performance-${T.getLocalDayKey(at)}.jsonl`);
  const settle = () => new Promise(resolve => setTimeout(resolve, 120));
  const lines = at => (fs.existsSync(dayFile(at)) ? fs.readFileSync(dayFile(at), "utf8").split("\n").filter(Boolean).length : 0);
  const stamps = [];
  for (let step = 0; step < 7; step += 1) {
    const snapshot = telemetry.maybeCapture(runtime, t0 + step * 10_000);
    assert.ok(snapshot, `capture ${step}`);
    await settle();
    stamps.push(JSON.parse(fs.readFileSync(telemetry.LATEST_PATH, "utf8")).capturedAtMs);
  }
  assert.deepEqual(stamps, [0, 1, 2, 3, 4, 5, 6].map(step => t0 + step * 10_000), "latest.json is rewritten at every capture");
  // Seven captures over 60 s: the first and the one a minute later (a midnight in the span could split the lines over two files).
  const total = lines(t0) + (T.getLocalDayKey(t0) === T.getLocalDayKey(t0 + 60_000) ? 0 : lines(t0 + 60_000));
  assert.equal(total, 2, "one history line for the first capture and one 60 s later, not seven");
});

test("a notable window is written at once: a slow tick, a long gap between ticks or a long blocker", async () => {
  T.resetHistory();
  assert.equal(T.isNotableWindow({ runtimeTick: { workMs: { maximum: 120 }, intervalMs: { maximum: 140 }, outsideTickMs: { maximum: 30 } } }), false);
  assert.equal(T.isNotableWindow({ runtimeTick: { workMs: { maximum: 800 } } }), true);
  assert.equal(T.isNotableWindow({ runtimeTick: { intervalMs: { maximum: 1200 } } }), true);
  assert.equal(T.isNotableWindow({ runtimeTick: { outsideTickMs: { maximum: 500 } } }), true);
  assert.equal(T.isNotableWindow({ runtimeTick: { outsideTick: { top3: [{ maximumMs: 650 }] } } }), true);
  assert.equal(T.isNotableWindow({ runtimeTick: { outsideTick: { top3: [] } } }), false);
  assert.equal(T.isNotableWindow({}), false);
  assert.equal(T.isNotableWindow(null), false);
  const t0 = 1_800_000_000_000;
  assert.equal(T.takeHistoryTurn(t0, 60_000), true);
  assert.equal(T.takeHistoryTurn(t0 + 10_000, 60_000), false);
  assert.equal(T.takeHistoryTurn(t0 + 20_000, 60_000, true), true, "a notable window writes inside the interval");
  assert.equal(T.takeHistoryTurn(t0 + 70_000, 60_000), false, "and the interval restarts from it");
  assert.equal(T.takeHistoryTurn(t0 + 80_000, 60_000), true);
});

test("a real capture with one slow-tick window: the history holds the first capture and the slow one, not the sixty-second one", async () => {
  T.resetHistory();
  const noon = new Date(Date.now() + 20 * DAY); noon.setHours(12, 0, 0, 0); // never inside the minute before local midnight
  const t0 = noon.getTime();
  const file = path.join(telemetryDir, `runtime-performance-${T.getLocalDayKey(t0)}.jsonl`);
  const settle = () => new Promise(resolve => setTimeout(resolve, 120));
  for (let step = 0; step < 7; step += 1) {
    const runtime = { scenes: new Map(), _recentTickSummaries: step === 2
      ? [{ actualIntervalMs: 100, tickDurationMs: 900, outsideTickMs: 5, targetTickIntervalMs: 100 }] : [] };
    assert.ok(telemetry.maybeCapture(runtime, t0 + step * 10_000), `capture ${step}`);
    await settle();
  }
  const stamps = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line).capturedAtMs);
  assert.deepEqual(stamps, [t0, t0 + 20_000], "first capture + the notable window; the next regular line is 60 s after the notable one");
});
