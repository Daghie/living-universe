"use strict";

// #617 option A, step 1: the detector that proves the pulse's mutations are all named.
// RED first: a stage that changes a persisted row without markEconomyDirty must be reported.
require("./helpers/testEnv")();
// Planted violations must never reach the census file (EVEJS_ECONOMY_DELTA_DETECTOR_OUT): a real finding stays distinguishable.
delete process.env.EVEJS_ECONOMY_DELTA_DETECTOR_OUT;
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const stateStore = require(path.join(AMBIENT, "./livingEconomyState"));
const { createLivingEconomyRuntime } = require(path.join(AMBIENT, "./livingEconomyRuntime"));

const NOW = 1_800_000_000_000;

function build() {
  const runtime = createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false },
    log: { warn() {}, error() {}, info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async () => [] },
    deltaDetector: true,
    deltaPulse: true,
  });
  const state = stateStore.buildDefaultState();
  state.jobs = { j1: { jobID: "j1", n: 1 }, j2: { jobID: "j2", n: 1 } };
  runtime._testing.setRuntimeStateForTest(state, NOW);
  return { runtime, state, detector: runtime._testing.getDeltaDetector() };
}

test("detector is on only when asked, and starts clean", () => {
  const { detector } = build();
  assert.ok(detector, "deltaDetector option builds one");
  assert.deepEqual(detector.check("baseline", null), []);
});

test("an unmarked row mutation is reported with its stage, collection and id", () => {
  const { runtime, state, detector } = build();
  detector.check("baseline", state);
  state.jobs.j1.n = 2; // no markEconomyDirty
  const found = detector.check("stageX", state);
  assert.deepEqual(found, [{ stage: "stageX", kind: "row", collection: "jobs", id: "j1" }]);
  assert.equal(detector.summary().violations, 1);
  assert.ok(runtime);
});

test("a marked row mutation is clean; only the unmarked sibling is reported", () => {
  const { runtime, state, detector } = build();
  detector.check("baseline", state);
  state.jobs.j1.n = 2; runtime._testing.markEconomyDirtyForTest("jobs", "j1");
  state.jobs.j2.n = 9;
  assert.deepEqual(detector.check("stageY", state).map(v => v.id), ["j2"]);
});

test("an unmarked add and an unmarked delete are both reported", () => {
  const { state, detector } = build();
  detector.check("baseline", state);
  state.jobs.j3 = { jobID: "j3" };
  delete state.jobs.j2;
  const kinds = detector.check("stageZ", state).map(v => `${v.kind}:${v.id}`).sort();
  assert.deepEqual(kinds, ["removed-row:j2", "row:j3"]);
});

test("a meta key or a flat group changed without its mark is reported; with the mark it is clean", () => {
  const { runtime, state, detector } = build();
  detector.check("baseline", state);
  state.someCounterKey = 5; // lands in meta by the deletion rule
  state.telemetry = { ...(state.telemetry || {}), nextSequence: 777 };
  const found = detector.check("s1", state).map(v => `${v.kind}:${v.id}`).sort();
  assert.deepEqual(found, ["group:telemetry", "meta:someCounterKey"]);
  state.someCounterKey = 6;
  runtime._testing.markEconomyMetaDirtyForTest();
  assert.deepEqual(detector.check("s2", state), []);
});

test("the blanket full-rewrite mark covers the whole window (boot / workplace paths stay valid)", () => {
  const { runtime, state, detector } = build();
  detector.check("baseline", state);
  state.jobs.j1.n = 5;
  runtime._testing.markEconomyFullRewriteForTest();
  assert.deepEqual(detector.check("s", state), []);
  state.jobs.j1.n = 6; // the window closed: this one is unmarked again
  assert.equal(detector.check("s", state).length, 1);
});

test("in delta-pulse mode the pulse end no longer restates every row", async () => {
  const { runtime, state } = build();
  runtime._testing.getPulseRegistry().run = async () => [];
  runtime._testing.clearDirtyForTest();
  runtime._testing.buildPulsePort().recordPulseSuccess({}, NOW + 1);
  assert.equal(runtime._testing.getDirtyShape().fullRewrite, false);
  assert.ok(state);
});
