"use strict";

// How a pulse fails: the X-Eve durability breaker gates the whole pulse, and a
// pulse with a failed stage counts as a failed pulse.
require("./helpers/testEnv")();
require("./helpers/isolatedGameStore");

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const stateStore = require(path.join(AMBIENT, "./livingEconomyState"));
const { createLivingEconomyRuntime } = require(path.join(AMBIENT, "./livingEconomyRuntime"));
const isolation = require("../src/_secondary/economyFailureIsolation");

const NOW = 1_800_000_000_000;

function build({ bridge, stages } = {}) {
  const lines = { warn: [], error: [] };
  const calls = [];
  const runtime = createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: Boolean(bridge) },
    log: { warn: m => lines.warn.push(String(m)), error: m => lines.error.push(String(m)), info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async method => { calls.push(method); return []; } },
    ...(bridge ? { xEveEventBridge: bridge } : {}),
  });
  const state = stateStore.buildDefaultState();
  runtime._testing.setRuntimeStateForTest(state, NOW);
  // The stage bodies are not under test; the registry object is cached, so this
  // replaces what the pulse runs while keeping the real tick and runPulse.
  if (stages) runtime._testing.getPulseRegistry().run = stages;
  return { runtime, state, lines, calls };
}

let clock = NOW;
async function pulse(runtime) {
  const before = runtime.getStatus().pulseTiming.completedPulses;
  clock += 3_600_000;
  runtime.tick({ flights: {}, actors: {} }, clock);
  for (let i = 0; i < 400 && runtime.getStatus().pulseTiming.completedPulses === before; i++) {
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  return runtime.getStatus();
}

test("a paused X-Eve bridge stops the whole pulse before any stage runs", async () => {
  const bridge = {
    checkLivingEconomyProduction: () => ({ success: false, errorMsg: "X_EVE_EVENT_DURABILITY_CIRCUIT_OPEN" }),
    getStatus: () => ({ productionPaused: true }),
  };
  const ran = [];
  const { runtime, state, calls } = build({ bridge, stages: async () => { ran.push("stages"); return []; } });
  const status = await pulse(runtime);
  assert.deepEqual(ran, [], "no stage runs while production is paused");
  assert.deepEqual(calls, [], "nothing reaches the market while production is paused");
  assert.equal(status.pulseTiming.consecutivePulseFailures, 1);
  assert.match(status.lastPulseError, /X_EVE_EVENT_DURABILITY_CIRCUIT_OPEN/);
  assert.equal(state.stageFailures?.pulseInfrastructure?.failures, 1);
});

test("a paused-production error is never isolated by a failure helper", async () => {
  const paused = Object.assign(new Error("X_EVE_EVENT_DURABILITY_CIRCUIT_OPEN"), { xEveProductionPaused: true });
  const state = {};
  assert.throws(() => isolation.failItem(state, "stage", { jobID: "j" }, paused, 1), error => error === paused);
  assert.equal(state.stageFailures, undefined, "the pause is not recorded as an isolated item failure");
  await assert.rejects(isolation.settleBatch([{ a: 1 }], async () => { throw paused; }, () => {}), error => error === paused);
  await assert.rejects(isolation.settleBatch([{ a: 1 }], async () => [{ success: false, error: paused }], () => {}), error => error === paused);
  let submits = 0;
  await assert.rejects(isolation.settleBatch([{ a: 1 }, { a: 2 }], async rows => {
    submits++;
    if (submits === 1) throw new Error("ambiguous");
    if (rows[0].a === 2) throw paused;
    return [{ success: true }];
  }, () => {}), error => error === paused);
});

test("the registry stops the pulse on a paused-production error from a stage and isolates others", async () => {
  const { createPulseRegistry } = require(path.join(AMBIENT, "./livingEconomyPulseRegistry"));
  const paused = Object.assign(new Error("PAUSED"), { xEveProductionPaused: true });
  const ran = [];
  const registry = createPulseRegistry({ portKeys: [] });
  registry.register({ id: "a", order: 1, run() { ran.push("a"); throw new Error("ordinary"); } });
  registry.register({ id: "b", order: 2, run() { ran.push("b"); throw paused; } });
  registry.register({ id: "c", order: 3, run() { ran.push("c"); } });
  await assert.rejects(registry.run({ runStage: (_n, run) => run(), reportFailure() {} }), error => error === paused);
  assert.deepEqual(ran, ["a", "b"]);
});

test("a pulse with a failed stage counts toward the streak, keeps its error, and escalates", async () => {
  let failed = ["industry"];
  const { runtime, lines } = build({ stages: async () => failed });
  for (let n = 1; n <= 3; n++) {
    const status = await pulse(runtime);
    assert.equal(status.pulseTiming.consecutivePulseFailures, n);
    assert.match(status.lastPulseError, /industry/, "a failed stage is not reported as a healthy pulse");
  }
  assert.deepEqual(lines.error, []);
  const status = await pulse(runtime);
  assert.equal(status.pulseTiming.consecutivePulseFailures, 4);
  assert.equal(lines.error.length, 1);
  assert.match(lines.error[0], /Pulse failed 4x in a row/);
  failed = [];
  const recovered = await pulse(runtime);
  assert.equal(recovered.pulseTiming.consecutivePulseFailures, 0);
  assert.equal(recovered.lastPulseError, null);
});

test("a healthy bridge lets the pulse run its stages", async () => {
  const bridge = { checkLivingEconomyProduction: () => ({ success: true }), getStatus: () => ({ productionPaused: false }) };
  let ran = 0;
  const { runtime } = build({ bridge, stages: async () => { ran++; return []; } });
  const status = await pulse(runtime);
  assert.equal(ran, 1);
  assert.equal(status.pulseTiming.consecutivePulseFailures, 0);
});

test("a stage that throws a paused-production error ends the pulse as a failed pulse", async () => {
  const paused = Object.assign(new Error("X_EVE_EVENT_DURABILITY_CIRCUIT_OPEN"), { xEveProductionPaused: true });
  const { runtime } = build({ stages: async () => { throw paused; } });
  const status = await pulse(runtime);
  assert.equal(status.pulseTiming.consecutivePulseFailures, 1);
  assert.match(status.lastPulseError, /CIRCUIT_OPEN/);
});

test("a retryable market rejection is a warning, and a non-retryable one is a diagnostic with the real time", async () => {
  let message = "daemon unavailable";
  const lines = { warn: [] };
  const runtime = createLivingEconomyRuntime({
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false },
    log: { warn: m => lines.warn.push(String(m)), error() {}, info() {}, debug() {}, log() {}, success() {} },
    marketDaemonClient: { call: async () => { throw new Error(message); } },
  });
  const state = stateStore.buildDefaultState();
  runtime._testing.setRuntimeStateForTest(state, NOW);
  runtime._testing.getPulseRegistry().run = async () => [];
  await pulse(runtime);
  const adjust = deltaQuantity => runtime._testing.adjustStock({ adjustmentID: "adj-1", station: { stationID: 60000001 },
    good: { typeID: 34, priceAnchor: 1, minPrice: 1, maxPrice: 10 }, deltaQuantity, reason: "test", stockMap: new Map() });
  const before = Date.now();
  const retryable = await adjust(-1);
  assert.equal(retryable.retryable, true);
  assert.equal(state.stageFailures?.marketAdjustment, undefined, "a retryable rejection is not a red tile");
  assert.ok(lines.warn.some(line => /Market adjustment failed \(adj-1\): daemon unavailable/.test(line)));
  message = "seed stock quantity cannot become negative";
  const rejected = await adjust(-1);
  assert.equal(rejected.retryable, false);
  const row = state.stageFailures.marketAdjustment;
  assert.equal(row.failures, 1);
  assert.ok(row.lastFailure.atMs >= before && row.lastFailure.atMs <= Date.now(), "a failure outside a pulse carries the real time, not the last pulse's");
});

// #452 S1e wiring (W1): the real tick ages orphaned pending source intents in completed pulses only. A pulse with a
// failed stage, or one that ends with production paused, ages nothing; 4 clean pulses age them, released once durable.
test("438 S1e the tick ages orphans in clean completed pulses only, then drains them to 0", async () => {
  const held = { success: false, pending: true, busy: true, timedOut: true, errorMsg: "FLUSH_PENDING" };
  let pausedAtEnd = false, failStage = false;
  const bridge = {
    checkLivingEconomyProduction: () => ({ success: true }),
    getStatus: () => ({ productionPaused: pausedAtEnd }),
    publishLivingUniverseEvent: () => held, // the offer pends, and the producer never repeats it
    isLivingEconomyEventObserved: () => true, // X-Eve holds the event
    reportLivingEconomyDurabilityFailure() {},
  };
  const { runtime } = build({ bridge, stages: async () => (failStage ? ["stub"] : []) });
  const add = runtime._testing.buildPulsePort().addEvent;
  for (let n = 0; n < 5; n++) {
    assert.throws(() => add("job_created", { jobID: "orphan" + n }, { quantity: n }, clock), e => e.pending);
  }
  const entries = () => runtime._testing.getPendingIntentStats().entries;
  assert.equal(entries(), 5);
  failStage = true;
  for (let p = 0; p < 4; p++) await pulse(runtime);
  assert.equal(entries(), 5, "pulses with a failed stage do not age the orphans");
  failStage = false; pausedAtEnd = true;
  for (let p = 0; p < 4; p++) await pulse(runtime);
  assert.equal(entries(), 5, "pulses that end with production paused do not age them");
  pausedAtEnd = false;
  for (let p = 0; p < 3; p++) await pulse(runtime);
  assert.equal(entries(), 5, "3 clean pulses: still owed");
  // the 4th clean pulse ages them; its sweep hands the journal rows to the background flush, which reports pending the
  // first time, so the release may come one pulse later, once the rows are durable
  // Load-hardening (#457): "released once durable" depends on the real worker acknowledging that hand-off. pulse()
  // waits for the pulse, not for the worker, so on a loaded host the 5th pulse could still see the batch un-acked
  // (5 !== 0 in parallel lanes). Wait for the journal table's acknowledgment between the two pulses, then the 5th
  // clean pulse must release every orphan; the aging count (none before the 4th clean pulse) is unchanged.
  await pulse(runtime);
  if (entries() > 0) {
    await require("../src/gameStore").waitForTableFlush("livingEconomyEventJournal");
    await pulse(runtime);
  }
  assert.equal(entries(), 0, "drained to 0 within 5 clean pulses, through the real tick");
});
