"use strict";

// #617 option A, steps 4-5: the safety net behind the delta pulse (1-in-N full restate, restate at
// shutdown) and the statePersist measurement (rows compared and ms, delta vs full, same fixture).
require("./helpers/testEnv")();
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const stateStore = require(path.join(AMBIENT, "./livingEconomyState"));
const { createLivingEconomyRuntime } = require(path.join(AMBIENT, "./livingEconomyRuntime"));

const NOW = 1_800_000_000_000;
const ROWS = 3000;

function build(extra = {}, rows = 0) {
  const runtime = createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false },
    log: { warn() {}, error() {}, info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async () => [] },
    ...extra,
  });
  const state = stateStore.buildDefaultState();
  for (let i = 0; i < rows; i++) state.jobs[`j${i}`] = { jobID: `j${i}`, status: "open", n: i };
  runtime._testing.setRuntimeStateForTest(state, NOW);
  return { runtime, state, t: runtime._testing };
}

const pulseEnd = (t, i) => t.buildPulsePort().recordPulseSuccess(null, NOW + i);

test("blanket mode (deltaPulse off): every pulse end restates every row, counted as pulse-blanket", () => {
  const { t } = build({ deltaPulse: false });
  for (let i = 1; i <= 3; i++) {
    t.clearDirtyForTest();
    pulseEnd(t, i);
    assert.equal(t.getDirtyShape().fullRewrite, true, `pulse ${i}`);
  }
  assert.equal(t.getPulseTimingForTest().statePersistFullRewriteReasons["pulse-blanket"], 3);
});

test("delta mode: only every Nth pulse restates, counted as pulse-periodic", () => {
  const { t } = build({ deltaPulse: true, fullRestateEveryPulses: 3 });
  const shape = [];
  for (let i = 1; i <= 7; i++) {
    t.clearDirtyForTest();
    pulseEnd(t, i);
    shape.push(t.getDirtyShape().fullRewrite);
  }
  assert.deepEqual(shape, [false, false, true, false, false, true, false]);
  const reasons = t.getPulseTimingForTest().statePersistFullRewriteReasons;
  assert.equal(reasons["pulse-periodic"], 2);
  assert.equal(reasons["pulse-blanket"], 0);
});

test("delta mode: the shutdown checkpoint restates every row", async () => {
  const { runtime, t } = build({ deltaPulse: true, fullRestateEveryPulses: 1000 }, 20);
  t.clearDirtyForTest();
  const result = await runtime.shutdown();
  assert.equal(result.checkpointed, true);
  assert.equal(t.getPulseTimingForTest().statePersistFullRewriteReasons.shutdown, 1);
  assert.equal(t.getLastStateWrite().fullRewrite, true);
});

test("statePersist measurement: a delta write compares only the named row, a full restate compares them all", t0 => {
  const { t } = build({ deltaPulse: true }, ROWS);
  // prime: everything written once
  t.markEconomyFullRewriteForTest();
  assert.equal(t.persistStateForTest(NOW + 1), true);

  t.getRuntimeState().jobs.j7.n = -1;
  t.markEconomyDirtyForTest("jobs", "j7");
  const d0 = process.hrtime.bigint();
  assert.equal(t.persistStateForTest(NOW + 2), true);
  const deltaMs = Number(process.hrtime.bigint() - d0) / 1e6;
  const delta = t.getLastStateWrite();

  t.getRuntimeState().jobs.j8.n = -1;
  t.markEconomyFullRewriteForTest();
  const f0 = process.hrtime.bigint();
  assert.equal(t.persistStateForTest(NOW + 3), true);
  const fullMs = Number(process.hrtime.bigint() - f0) / 1e6;
  const full = t.getLastStateWrite();

  t0.diagnostic(`statePersist ${ROWS} rows: delta ${deltaMs.toFixed(1)} ms (writes ${delta.totalWrites}, unchanged compared ${delta.unchangedRows}); full ${fullMs.toFixed(1)} ms (writes ${full.totalWrites}, unchanged compared ${full.unchangedRows})`);
  assert.equal(delta.fullRewrite, false);
  assert.equal(full.fullRewrite, true);
  assert.ok(delta.unchangedRows < 50, `delta compared ${delta.unchangedRows} unchanged rows`);
  assert.ok(full.unchangedRows >= ROWS - 5, `full compared ${full.unchangedRows} unchanged rows`);
});
