"use strict";

// N1 (30 s whole-server freeze, 15 Dec 2026): the log could not name the function that held the game
// thread, because a run is only recorded AFTER it returns -- a run that never returns leaves nothing.
// The stall watchdog is a worker thread that watches a heartbeat the game thread beats and a marker the
// ledger sets around every wrapped timer, phase and pulse stage; it names the marker while the loop is
// still blocked. Rows W1-W7 (diag DIAG-play2-perf-20261215 R1/R2).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { performance } = require("perf_hooks");

const utils = path.join(__dirname, "..", "src", "utils");
const watchdog = require(path.join(utils, "mainThreadWatchdog"));
const ledger = require(path.join(utils, "mainThreadBlockLedger"));
const { createWorkBudget } = require(path.join(__dirname, "..", "src", "space", "npc", "ambientTraffic", "livingEconomyWorkBudget"));

function spin(ms) {
  const until = performance.now() + ms;
  while (performance.now() < until) { /* hold the thread */ }
}

// Starts a watchdog and resolves the next report the main thread receives after the block ends.
function watch(options = {}) {
  const reports = [];
  const waiters = [];
  const handle = watchdog.start({
    thresholdMs: 800, pollMs: 50, heartbeatMs: 50, echo: false,
    onReport: (report) => { reports.push(report); waiters.splice(0).forEach((resolve) => resolve(report)); },
    ...options,
  });
  const next = (timeoutMs = 4000) => new Promise((resolve, reject) => {
    if (reports.length) return resolve(reports.shift());
    const timer = setTimeout(() => reject(new Error("no watchdog report")), timeoutMs);
    waiters.push((report) => { clearTimeout(timer); resolve(reports.shift()); });
  });
  return { handle, reports, next };
}

test("W1: a 2.5 s spin inside a wrapped timer is named by the watchdog while it is still spinning", async (t) => {
  const w = watch();
  t.after(() => w.handle.stop());
  await new Promise((resolve) => setTimeout(resolve, 150)); // heartbeat running
  const timer = ledger.wrapTimer("w1.corpSpin", () => spin(2500));
  timer();
  const report = await w.next();
  assert.equal(report.firstLabel, "w1.corpSpin");
  assert.ok(report.firstBlockedMs >= 800 && report.firstBlockedMs < 2200,
    `named while still blocked (${report.firstBlockedMs} ms, spin 2500)`);
  assert.ok(report.blockedMs >= 2300, `episode length ${report.blockedMs}`);
  assert.equal(report.top[0].label, "w1.corpSpin");
});

test("W2: a spin outside any wrapped function is reported as unwrapped, not given a wrong name", async (t) => {
  const w = watch();
  t.after(() => w.handle.stop());
  await new Promise((resolve) => setTimeout(resolve, 150));
  ledger.wrapTimer("w2.finished", () => {})(); // a finished wrapped run must leave no marker behind
  spin(1500);
  const report = await w.next();
  assert.equal(report.firstLabel, watchdog.UNWRAPPED);
});

test("W3: a Monitor route (measurePhase) and the timer it runs under name the innermost label", async (t) => {
  const w = watch();
  t.after(() => w.handle.stop());
  await new Promise((resolve) => setTimeout(resolve, 150));
  ledger.wrapTimer("w3.outer", () => ledger.measurePhase("luMonitor.route", "/w3", () => spin(1500)))();
  const report = await w.next();
  assert.equal(report.firstLabel, "luMonitor.route:/w3");
});

test("W4: a pulse stage that holds the thread is named as the pulse context", async (t) => {
  const w = watch();
  t.after(() => w.handle.stop());
  await new Promise((resolve) => setTimeout(resolve, 150));
  const budget = createWorkBudget({ budgetMs: 4 });
  const done = budget.runStage("w4StageX", async () => { spin(1500); });
  const report = await w.next();
  await done;
  assert.equal(report.firstLabel, "economyPulse:w4StageX");
});

test("W5: no report for a block under the threshold, nor for a stage that only awaits", async (t) => {
  const w = watch();
  t.after(() => w.handle.stop());
  await new Promise((resolve) => setTimeout(resolve, 150));
  ledger.wrapTimer("w5.short", () => spin(300))();
  const budget = createWorkBudget({ budgetMs: 4 });
  await budget.runStage("w5Awaiting", () => new Promise((resolve) => setTimeout(resolve, 1500)));
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.deepEqual(w.reports, []);
});

test("W6: a wrapped function that throws still clears its marker", async (t) => {
  const w = watch();
  t.after(() => w.handle.stop());
  await new Promise((resolve) => setTimeout(resolve, 150));
  assert.throws(() => ledger.wrapTimer("w6.throws", () => { throw new Error("boom"); })(), /boom/);
  spin(1200);
  const report = await w.next();
  assert.equal(report.firstLabel, watchdog.UNWRAPPED);
});

test("W7: the marker costs under 2 us per wrapped run (overhead figure printed)", (t) => {
  const fn = () => {};
  const plain = fn;
  const wrapped = ledger.wrapTimer("w7.overhead", fn);
  const N = 400000;
  for (let i = 0; i < 20000; i++) { plain(); wrapped(); }
  let start = performance.now();
  for (let i = 0; i < N; i++) plain();
  const plainMs = performance.now() - start;
  start = performance.now();
  for (let i = 0; i < N; i++) wrapped();
  const wrappedMs = performance.now() - start;
  const perCallNs = Math.max(0, wrappedMs - plainMs) / N * 1e6;
  t.diagnostic(`wrapped run overhead ${perCallNs.toFixed(0)} ns per call (plain ${(plainMs / N * 1e6).toFixed(0)} ns)`);
  assert.ok(perCallNs < 2000, `${perCallNs} ns per wrapped run`);
});

test("W8: a synchronous spin inside the async planner refreshAll is named by the watchdog (N1 r2)", async (t) => {
  const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
  const w = watch();
  t.after(() => w.handle.stop());
  await new Promise((resolve) => setTimeout(resolve, 150));
  let spun = false;
  const planning = createPlanning({
    // The first synchronous slice of a plan step reads the goals: a big corp's read holds the thread here.
    listGoals: () => { if (!spun) { spun = true; spin(1500); } return []; },
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: 1, note: null }) },
    staticData: { getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null, getBlueprintForProduct: () => null },
    readMembers: () => [],
    getCorporationRecord: (id) => ({ corporationID: id, corporationName: "W8", ceoID: 1, stationID: 1 }),
    listCorporationIDs: () => [98000001],
    pace: async () => true,
    now: () => 1_000_000, refreshMs: 60_000,
  });
  await planning.refreshAll();
  assert.equal(spun, true, "the spin ran inside refreshAll");
  const report = await w.next();
  assert.match(report.firstLabel, /^playerCorp\.refreshAll:/);
});

test("W9: the planetary industry part of a corp plan is named step:pi, not just step", async (t) => {
  const { createPlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
  const w = watch();
  t.after(() => w.handle.stop());
  await new Promise((resolve) => setTimeout(resolve, 150));
  const planning = createPlanning({
    pi: { begin: () => ({ canMake: () => false, finish: () => { spin(1500); return { weeks: 2, targets: [], pilots: [], planets: [] }; } }) },
    listGoals: () => [],
    corpStock: { read: () => ({ items: {}, blueprints: [], stationID: 1, note: null }) },
    staticData: { getType: () => null, isMineral: () => false, isInventedBlueprint: () => false, outOfScopeReason: () => null, getBlueprintForProduct: () => null },
    readMembers: () => [],
    getCorporationRecord: (id) => ({ corporationID: id, corporationName: "W9", ceoID: 1, stationID: 1 }),
    listCorporationIDs: () => [98000001],
    pace: async () => true,
    now: () => 1_000_000, refreshMs: 60_000,
  });
  await planning.refreshAll();
  const report = await w.next();
  assert.equal(report.firstLabel, "playerCorp.refreshAll:step:pi");
});
