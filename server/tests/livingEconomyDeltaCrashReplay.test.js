"use strict";

// #617 option A, R20 C2: a hard crash between periodic restates. The store holds what the last delta write
// wrote: the MARKED rows (and the always-compared counters) land, an UNMARKED companion stays stale. The
// "reboot" is a fresh readState of the store, which is exactly what a boot reads after a kill.
// The invariants must FAIL when a mutation is left unmarked (planted miss) and hold when it is named.
// Boot itself restates every row (livingEconomyRuntime initialize -> markEconomyFullRewrite), and a restart
// resets the 1-in-N counter to 0 (pulsesSinceFullRestate is per runtime instance) - rows below.
require("./helpers/testEnv")();
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const stateStore = require(path.join(AMBIENT, "./livingEconomyState"));
const { createLivingEconomyRuntime } = require(path.join(AMBIENT, "./livingEconomyRuntime"));

const NOW = 1_800_000_000_000;

function build(state) {
  const runtime = createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false },
    log: { warn() {}, error() {}, info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async () => [] },
    deltaPulse: true,
    fullRestateEveryPulses: 30,
  });
  runtime._testing.setRuntimeStateForTest(state, NOW);
  return runtime._testing;
}

// Invariants a torn cross-row state breaks.
//  I1 ID conservation: every job row's number is below the counter (else the next job re-mints its ID: a dupe).
//  I2 link agreement: a job that names a trade is named back by that trade.
function violations(state) {
  const found = [];
  for (const [id, row] of Object.entries(state.jobs || {})) {
    const n = Number(String(id).replace(/\D+/g, ""));
    if (Number.isFinite(n) && n >= state.nextJobNumber) found.push(`I1:${id}>=nextJobNumber(${state.nextJobNumber})`);
    if (row.tradeID && !(state.stationTrades?.[row.tradeID] && state.stationTrades[row.tradeID].jobID === id)) {
      found.push(`I2:${id}->${row.tradeID}`);
    }
  }
  return found;
}

function baseState() {
  const state = stateStore.buildDefaultState();
  state.nextJobNumber = 5;
  state.jobs = { "job-4": { jobID: "job-4", tradeID: null } };
  state.stationTrades = { t1: { tradeID: "t1", jobID: null } };
  return state;
}

function reboot() { return stateStore.readState({ strict: false }); }

// One logical mutation: mint job-5 (counter 6) and link trade t1 to it.
function mintAndLink(state) {
  state.jobs["job-5"] = { jobID: "job-5", tradeID: "t1" };
  state.nextJobNumber = 6;
  state.stationTrades.t1.jobID = "job-5";
}

test("control: the baseline store satisfies both invariants after the first full write", () => {
  const state = baseState();
  const t = build(state);
  t.markEconomyFullRewriteForTest();
  assert.equal(t.persistStateForTest(NOW + 1), true);
  assert.deepEqual(violations(reboot()), []);
});

test("every row named: a crash right after the delta write reboots consistent", () => {
  const state = baseState();
  const t = build(state);
  t.markEconomyFullRewriteForTest();
  t.persistStateForTest(NOW + 1);
  mintAndLink(state);
  t.markEconomyDirtyForTest("jobs", "job-5");
  t.markEconomyDirtyForTest("stationTrades", "t1");
  assert.equal(t.persistStateForTest(NOW + 2), true);
  assert.equal(t.getLastStateWrite().fullRewrite, false, "this was a delta write, not a restate");
  assert.deepEqual(violations(reboot()), []);
});

test("PLANTED MISS: the trade row is left unmarked, the crash reboots torn (the invariant must fail)", () => {
  const state = baseState();
  const t = build(state);
  t.markEconomyFullRewriteForTest();
  t.persistStateForTest(NOW + 1);
  mintAndLink(state);
  t.markEconomyDirtyForTest("jobs", "job-5"); // trade t1 forgotten
  t.persistStateForTest(NOW + 2);
  assert.equal(t.getLastStateWrite().fullRewrite, false);
  const found = violations(reboot());
  assert.deepEqual(found, ["I2:job-5->t1"], "marked job persisted, unmarked partner stale = torn link");
});

test("PLANTED MISS 2: the job row is left unmarked but the hot counter lands, the ID is burned/duplicable", () => {
  const state = baseState();
  const t = build(state);
  t.markEconomyFullRewriteForTest();
  t.persistStateForTest(NOW + 1);
  mintAndLink(state);
  t.markEconomyDirtyForTest("stationTrades", "t1"); // job-5 forgotten; nextJobNumber is always compared and written
  t.persistStateForTest(NOW + 2);
  const after = reboot();
  assert.equal(after.nextJobNumber, 6, "the hot counter is written by every delta");
  assert.equal(after.jobs["job-5"], undefined, "the unmarked job is lost");
  assert.equal(after.stationTrades.t1.jobID, "job-5", "its marked partner points at a job that does not exist");
});

test("a restate (the periodic one) heals the planted miss: reboot after it is consistent", () => {
  const state = baseState();
  const t = build(state);
  t.markEconomyFullRewriteForTest();
  t.persistStateForTest(NOW + 1);
  mintAndLink(state);
  t.markEconomyDirtyForTest("jobs", "job-5");
  t.persistStateForTest(NOW + 2);
  assert.equal(violations(reboot()).length, 1, "torn before the restate");
  t.markEconomyFullRewriteForTest();
  t.persistStateForTest(NOW + 3);
  assert.deepEqual(violations(reboot()), [], "consistent after the restate");
});

test("a restarted runtime counts restates from 0 (boot is a full checkpoint, the counter is per instance)", () => {
  const t1 = build(baseState());
  for (let i = 0; i < 5; i++) { t1.clearDirtyForTest(); t1.buildPulsePort().recordPulseSuccess(null, NOW + i); }
  const t2 = build(baseState());
  t2.clearDirtyForTest();
  t2.buildPulsePort().recordPulseSuccess(null, NOW + 9);
  assert.equal(t2.getDirtyShape().fullRewrite, false, "pulse 1 of a fresh instance is not the periodic restate");
  assert.equal(t2.getPulseTimingForTest().statePersistFullRewriteReasons["pulse-periodic"], 0);
});
