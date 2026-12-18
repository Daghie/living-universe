"use strict";

// #617 option A: run ONE registered pulse stage over a fixture state and return what it changed
// without naming it. A stage is classified when this returns [].
//
//   const { build, runStageChecked } = require("./helpers/economyStageDetector");
//   const { runtime, state } = build(state => { state.jobs.j1 = { jobID: "j1" }; });
//   const found = await runStageChecked(runtime, "npcRestock", { portOverrides, livingState });
//   assert.deepEqual(found, []);
//
// Row template for a stage fix: a fixture where the stage mutates a row, `found` empty with the fix,
// and shown non-empty with the mark removed (the stage test must bite, owner rule 28).

const path = require("path");
const AMBIENT = path.join(__dirname, "../../src/space/npc/ambientTraffic");
const stateStore = require(path.join(AMBIENT, "./livingEconomyState"));
const { createLivingEconomyRuntime } = require(path.join(AMBIENT, "./livingEconomyRuntime"));

const NOW = 1_800_000_000_000;

function build(seed, extraOptions = {}) {
  const runtime = createLivingEconomyRuntime({
    config: { ...require("../../src/config"), livingEconomyEnabled: true, xEveEnabled: false },
    log: { warn() {}, error() {}, info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async () => [] },
    deltaDetector: true,
    deltaPulse: true,
    ...extraOptions,
  });
  const state = stateStore.buildDefaultState();
  if (typeof seed === "function") seed(state);
  runtime._testing.setRuntimeStateForTest(state, NOW);
  runtime._testing.getDeltaDetector().check("baseline", state);
  return { runtime, state, detector: runtime._testing.getDeltaDetector() };
}

// Runs the stage's own run() with the real port (plus overrides), then diffs.
// `runOverride({ port, ... })` replaces stage.run (registered stage objects are frozen) - used to prove the helper bites.
async function runStageChecked(runtime, stageId, { portOverrides = {}, livingState = { flights: {}, actors: {} }, nowMs = NOW + 1000, pass, runOverride } = {}) {
  const t = runtime._testing;
  const stage = t.getPulseRegistry().list().find(entry => entry.id === stageId);
  if (!stage) throw new Error(`no pulse stage ${stageId}`);
  const port = { ...t.buildPulsePort(), ...portOverrides };
  await (runOverride || stage.run)({ port, pass: pass || { get: () => undefined, has: () => false }, livingState, nowMs, workBudget: null, stage });
  return t.getDeltaDetector().check(stageId, t.getRuntimeState());
}

module.exports = { build, runStageChecked, NOW };
