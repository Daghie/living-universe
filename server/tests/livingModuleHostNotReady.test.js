"use strict";

// L15 (b29 perf): livingUniverse spreads its start-up over passes. Until it is
// done its prepare throws an error with the host's NOT_READY_CODE. The host must
// treat that pass like a failed prepare (no tick, no finalize, consumers wait and
// get their interval back) but count it on its own and log nothing: a new 20k
// world takes a hundred such passes, and each used to be a WARN and an error.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  createLivingModuleHost,
  NOT_READY_CODE,
} = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingModuleHost"));

function notReady() {
  const error = new Error("LIVING_UNIVERSE_GENESIS_BUILDING: next population-build");
  error.code = NOT_READY_CODE;
  return error;
}

function buildHost({ buildingPasses = 3, failWith = notReady, sliceBudgetMs = 0 } = {}) {
  const warnings = [];
  const log = { warn: (line) => warnings.push(line), info() {}, error() {} };
  const config = { producerEnabled: true, consumerEnabled: true };
  const host = createLivingModuleHost({ config, log, sliceBudgetMs });
  const seen = { prepares: 0, producerTicks: 0, finalizes: 0, consumer: [], slicedFlags: [] };
  host.register({
    id: "producer", gateKey: "producerEnabled", order: 40, tickIntervalMs: 1_000,
    produces: ["livingState"],
    prepare({ pass, nowMs, sliced }) {
      seen.prepares += 1;
      seen.slicedFlags.push(sliced);
      if (seen.prepares <= buildingPasses) throw failWith();
      pass.set("livingState", { openedAtMs: nowMs });
    },
    tick() { seen.producerTicks += 1; },
    finalize() { seen.finalizes += 1; },
  });
  host.register({
    id: "consumer", gateKey: "consumerEnabled", order: 45, tickIntervalMs: 1_000,
    consumes: ["livingState"],
    tick({ pass }) { seen.consumer.push(pass.has("livingState")); },
  });
  host.validateSlotGraph();
  return { host, seen, warnings };
}

const metricsOf = (host, id) => host.getStatus().modules.find((module) => module.id === id).metrics;

test("a not-ready prepare is a quiet 'building' pass: no tick, no finalize, no warning, no error", () => {
  const { host, seen, warnings } = buildHost({ buildingPasses: 3 });
  const outcomes = [];
  for (let pass = 0; pass < 5; pass += 1) outcomes.push(host.tickAll({}, 1_000_000 + pass * 1_000));

  assert.deepEqual(outcomes.slice(0, 3).map((outcome) => outcome.producer), ["building", "building", "building"]);
  assert.equal(outcomes[3].producer, "ticked");
  assert.deepEqual(warnings, [], "a building pass is logged nowhere");
  const metrics = metricsOf(host, "producer");
  assert.equal(metrics.errors, 0);
  assert.equal(metrics.lastErrorMessage, null);
  assert.equal(metrics.notReadyPasses, 3);
  // Tick and finalize only in the two passes after it was ready.
  assert.equal(seen.producerTicks, 2);
  assert.equal(seen.finalizes, 2);
});

test("consumers of a building producer wait without state and run with it once it is ready", () => {
  const { host, seen } = buildHost({ buildingPasses: 3 });
  for (let pass = 0; pass < 5; pass += 1) host.tickAll({}, 1_000_000 + pass * 1_000);
  assert.deepEqual(seen.consumer, [true, true], "the consumer never ran on a pass without the state");
  assert.equal(metricsOf(host, "consumer").awaitingProducerPasses, 3);
});

test("any other prepare error is still a warned, counted failure", () => {
  const { host, warnings } = buildHost({ buildingPasses: 1, failWith: () => new Error("prepare boom") });
  const outcome = host.tickAll({}, 1_000_000);
  assert.equal(outcome.producer, "error");
  assert.equal(metricsOf(host, "producer").errors, 1);
  assert.equal(metricsOf(host, "producer").notReadyPasses, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /producer prepare failed: prepare boom/);
});

test("prepare learns whether the pass is sliced (the start-up is spread only then)", () => {
  const oneShot = buildHost({ buildingPasses: 0 });
  oneShot.host.tickAll({}, 1_000_000);
  assert.deepEqual(oneShot.seen.slicedFlags, [false]);

  const sliced = buildHost({ buildingPasses: 0, sliceBudgetMs: 10 });
  sliced.host.tickAll({}, 1_000_000);
  assert.deepEqual(sliced.seen.slicedFlags, [true]);
});

// Reviewer 3 point 1: a building pass is retried at the NEXT pass of the module's
// own interval -- no back-off, no longer wait -- so N slices take N passes.
test("a building producer is retried every interval: N slices take N passes", () => {
  const { host, seen } = buildHost({ buildingPasses: 4 });
  const prepareTimes = [];
  const start = 1_000_000;
  for (let now = start; now < start + 6_000; now += 100) {
    const before = seen.prepares;
    host.tickAll({}, now);
    if (seen.prepares > before) prepareTimes.push(now - start);
  }
  assert.deepEqual(prepareTimes, [0, 1_000, 2_000, 3_000, 4_000, 5_000]);
  assert.equal(seen.producerTicks, 2, "ready from the fifth pass on");
});

// Reviewer 3 point 6: on a sliced host (L5), a building pass runs none of the
// producer's stages and leaves no pass in flight; the first ready pass is a
// normal sliced pass from its first stage.
test("a sliced host runs no stage of a building producer and leaves no half-open pass", () => {
  const log = { warn() {}, info() {}, error() {} };
  const host = createLivingModuleHost({ config: { stateEnabled: true }, log, sliceBudgetMs: 10 });
  let prepares = 0;
  const stagesRun = [];
  const stage = (id) => ({ id, run() { stagesRun.push(`${id}@${prepares}`); } });
  host.register({
    id: "state", gateKey: "stateEnabled", order: 40, tickIntervalMs: 1_000,
    produces: ["livingState"],
    prepare({ pass }) {
      prepares += 1;
      if (prepares <= 2) throw notReady();
      pass.set("livingState", {});
    },
    tick() {},
    stages: [stage("first"), stage("second")],
    finalize() {},
  });
  host.validateSlotGraph();
  const start = 1_000_000;
  for (let now = start; now < start + 2_000; now += 100) {
    host.tickAll({}, now);
    assert.equal(host.isPassInFlight(), false, `no pass left open at +${now - start} ms`);
  }
  assert.deepEqual(stagesRun, []);
  for (let now = start + 2_000; now < start + 3_000; now += 100) host.tickAll({}, now);
  assert.deepEqual(stagesRun, ["first@3", "second@3"]);
});
