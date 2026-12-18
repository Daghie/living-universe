"use strict";

// A throttled module that consumes a pass slot another module produces in its PREPARE (livingState,
// from livingUniverse) must be admitted only in a pass where that producer is admitted too.
//
// Before: every module kept its own throttle clock and spent it at admission. livingState exists
// only in passes where livingUniverse (1000 ms) is admitted, so pirateHunts (2000 ms),
// livingProtection (10 s) and pirateMining (15 s) mostly landed in passes with no state, returned at
// their "no state" guard and waited a whole interval again -- running at a few percent of their
// designed cadence. See internal-docs/reviewers/logic/NOTE-host-slot-starvation-20261101.md.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  createLivingModuleHost,
} = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingModuleHost"));

const silentLog = { warn() {}, info() {}, error() {} };
const LIVING_MODULES = path.join(__dirname, "../src/space/npc/ambientTraffic/livingModules");

// Deterministic jitter, so the test cannot flake on a lucky seed.
function prng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

// The space tick is nominally 100 ms but each pass overshoots by however long the modules took, and
// an occasional heavy pass (a population pass, a persist) stretches the next tick a lot. This is the
// timing that makes the throttle clocks of two modules drift apart.
function* tickTimes(seed, durationMs) {
  const random = prng(seed);
  let now = 1_000_000;
  const end = now + durationMs;
  while (now < end) {
    yield now;
    const heavy = random() < 0.1;
    now += 100 + Math.floor(heavy ? 100 + random() * 300 : random() * 60);
  }
}

function buildHost({ producerInterval = 1_000, consumerInterval = 2_000 } = {}) {
  const config = { producerEnabled: true, consumerEnabled: true };
  const host = createLivingModuleHost({ config, log: silentLog });
  const seen = { producer: [], consumer: [] };
  host.register({
    id: "producer", gateKey: "producerEnabled", order: 40, tickIntervalMs: producerInterval,
    produces: ["livingState"],
    prepare({ pass, nowMs }) { pass.set("livingState", { openedAtMs: nowMs }); },
    tick({ nowMs }) { seen.producer.push(nowMs); },
  });
  host.register({
    id: "consumer", gateKey: "consumerEnabled", order: 45, tickIntervalMs: consumerInterval,
    consumes: ["livingState"],
    tick({ pass, nowMs }) { seen.consumer.push({ nowMs, hasState: pass.has("livingState") }); },
  });
  host.validateSlotGraph();
  return { host, seen, config };
}

function gaps(times) {
  const out = [];
  for (let index = 1; index < times.length; index += 1) out.push(times[index] - times[index - 1]);
  return out;
}

test("a 2000 ms consumer of a 1000 ms producer's slot gets the state every designed interval", () => {
  for (const seed of [1, 7, 42, 2026]) {
    const { host, seen } = buildHost();
    const runMs = 10 * 60_000;
    for (const now of tickTimes(seed, runMs)) host.tickAll({}, now);

    const withState = seen.consumer.filter((call) => call.hasState);
    // Every consumer run is a run with its state. Today most are not.
    assert.equal(withState.length, seen.consumer.length, `seed ${seed}: runs without state`);
    // Designed cadence is one run per ~2 s. The old behaviour managed ~3-10% of that (30-ish runs in
    // ten minutes); require at least 60% of the ideal count.
    assert.ok(withState.length >= (runMs / 2_000) * 0.6,
      `seed ${seed}: only ${withState.length} runs with state in ${runMs} ms`);
    // And it never goes quiet: the worst gap stays within one producer interval of the designed one.
    const worstGap = Math.max(...gaps(withState.map((call) => call.nowMs)));
    assert.ok(worstGap <= 2_000 + 1_000 + 600, `seed ${seed}: worst gap ${worstGap} ms`);
  }
});

test("slower consumers (10 s, 15 s) also keep their designed cadence", () => {
  for (const consumerInterval of [10_000, 15_000]) {
    const { host, seen } = buildHost({ consumerInterval });
    const runMs = 15 * 60_000;
    for (const now of tickTimes(99, runMs)) host.tickAll({}, now);
    assert.equal(seen.consumer.filter((call) => !call.hasState).length, 0);
    assert.ok(seen.consumer.length >= (runMs / consumerInterval) * 0.8,
      `${consumerInterval} ms consumer ran ${seen.consumer.length} times`);
    assert.ok(Math.max(...gaps(seen.consumer.map((call) => call.nowMs))) <= consumerInterval + 1_700);
  }
});

test("a request queued at any moment is served within one consumer interval", () => {
  // The pirateHunts shape: tick returns at "no state" before it services its request queue.
  const served = [];
  const queue = [];
  const hunts = createLivingModuleHost({ config: { producerEnabled: true, huntsEnabled: true }, log: silentLog });
  hunts.register({
    id: "producer", gateKey: "producerEnabled", order: 40, tickIntervalMs: 1_000,
    produces: ["livingState"],
    prepare({ pass }) { pass.set("livingState", {}); },
    tick() {},
  });
  hunts.register({
    id: "hunts", gateKey: "huntsEnabled", order: 45, tickIntervalMs: 2_000,
    consumes: ["livingState"],
    tick({ pass, nowMs }) {
      if (!pass.get("livingState")) return;
      while (queue.length) served.push({ queuedAtMs: queue.shift(), servedAtMs: nowMs });
    },
  });
  hunts.validateSlotGraph();

  const random = prng(5);
  let nextRequestAt = 0;
  let enqueued = 0;
  for (const now of tickTimes(11, 10 * 60_000)) {
    if (now >= nextRequestAt) {
      queue.push(now);
      enqueued += 1;
      nextRequestAt = now + 3_000 + Math.floor(random() * 20_000);
    }
    hunts.tickAll({}, now);
  }
  assert.ok(enqueued >= 20);
  assert.ok(served.length >= enqueued - 1, `served ${served.length} of ${enqueued}`);
  const worstWait = Math.max(...served.map((entry) => entry.servedAtMs - entry.queuedAtMs));
  assert.ok(worstWait <= 2_000 + 1_000 + 600, `worst wait ${worstWait} ms`);
});

test("an awaiting consumer keeps its throttle clock and is reported as awaiting-producer", () => {
  const { host, config } = buildHost();
  // t0: producer and consumer both admitted.
  assert.deepEqual(host.tickAll({}, 10_000), { producer: "ticked", consumer: "ticked" });
  // 2.0 s later the consumer is due, but the producer was just admitted at 11 s and is throttled.
  host.tickAll({}, 11_000);
  const due = host.tickAll({}, 12_000);
  assert.equal(due.producer, "ticked");
  assert.equal(due.consumer, "ticked");
  // Producer throttled while the consumer is due: consumer waits without spending its interval.
  const waiting = host.tickAll({}, 14_000);
  assert.equal(waiting.consumer, "ticked", "producer admitted again (>= 1000 ms) so consumer runs");
  host.tickAll({}, 14_100);
  config.producerEnabled = false;
  const blocked = host.tickAll({}, 20_000);
  assert.equal(blocked.producer, "disabled");
  assert.equal(blocked.consumer, "awaiting-producer");
  config.producerEnabled = true;
  // Interval was not spent: the very next pass with the producer admitted runs the consumer.
  const back = host.tickAll({}, 20_100);
  assert.equal(back.producer, "ticked");
  assert.equal(back.consumer, "ticked");
  const metrics = host.getStatus(20_100).modules.find((module) => module.id === "consumer").metrics;
  assert.equal(metrics.awaitingProducerPasses, 1);
});

test("a consumer is throttled, not awaiting, while its own interval has not elapsed", () => {
  const { host } = buildHost();
  host.tickAll({}, 10_000);
  const next = host.tickAll({}, 11_000);
  assert.equal(next.producer, "ticked");
  assert.equal(next.consumer, "throttled");
});

test("unthrottled consumers are unchanged: they run every pass, with or without the slot", () => {
  const { host, seen } = buildHost({ consumerInterval: 0 });
  let withState = 0;
  let without = 0;
  const times = [...tickTimes(3, 60_000)];
  for (const now of times) host.tickAll({}, now);
  for (const call of seen.consumer) {
    if (call.hasState) withState += 1;
    else without += 1;
  }
  assert.equal(seen.consumer.length, times.length);
  assert.ok(without > 0 && withState > 0, "saw both producer and non-producer passes");
});

test("a consumer of a tick-produced slot is not held back by the producer's throttle", () => {
  // Only slots produced in PREPARE (an opened resource) gate the consumer. The economy produces
  // eventProductionPaused in its tick, and livingUniverse tolerates its absence.
  const config = { aEnabled: true, bEnabled: true };
  const host = createLivingModuleHost({ config, log: silentLog });
  host.register({
    id: "a", gateKey: "aEnabled", order: 1, tickIntervalMs: 5_000,
    produces: ["flag"], tick({ pass }) { pass.set("flag", true); },
  });
  host.register({
    id: "b", gateKey: "bEnabled", order: 2, tickIntervalMs: 1_000,
    consumes: ["flag"], tick() {},
  });
  host.validateSlotGraph();
  host.tickAll({}, 10_000);
  assert.equal(host.tickAll({}, 11_000).b, "ticked");
  assert.equal(host.tickAll({}, 12_000).b, "ticked");
});

test("a producer whose prepare throws leaves the consumer's interval unspent", () => {
  const config = { producerEnabled: true, consumerEnabled: true };
  const host = createLivingModuleHost({ config, log: silentLog });
  let failPrepare = true;
  const runs = [];
  host.register({
    id: "producer", gateKey: "producerEnabled", order: 1, tickIntervalMs: 1_000,
    produces: ["livingState"],
    prepare({ pass }) {
      if (failPrepare) throw new Error("open failed");
      pass.set("livingState", {});
    },
    tick() {},
  });
  host.register({
    id: "consumer", gateKey: "consumerEnabled", order: 2, tickIntervalMs: 2_000,
    consumes: ["livingState"],
    tick({ pass }) { runs.push(pass.has("livingState")); },
  });
  host.validateSlotGraph();
  const failed = host.tickAll({}, 10_000);
  assert.equal(failed.producer, "error");
  assert.equal(failed.consumer, "awaiting-producer");
  assert.deepEqual(runs, []);
  failPrepare = false;
  // 1000 ms later: the producer's own throttle (spent by the failed pass) has elapsed.
  const recovered = host.tickAll({}, 11_000);
  assert.equal(recovered.consumer, "ticked");
  assert.deepEqual(runs, [true]);
});

test("a 1000 ms consumer (gasHarvesting) runs in every pass the 1000 ms producer runs in", () => {
  const { host, seen } = buildHost({ consumerInterval: 1_000 });
  for (const now of tickTimes(8, 5 * 60_000)) host.tickAll({}, now);
  assert.ok(seen.producer.length > 200);
  assert.deepEqual(seen.consumer.map((call) => call.nowMs), seen.producer);
  assert.ok(seen.consumer.every((call) => call.hasState));
});

test("a producer's missing eventProductionPaused-style tick slot never blocks the producer", () => {
  // livingUniverse consumes eventProductionPaused (tick-produced by the economy) and must still run
  // when the economy is gated off, throttled or absent.
  const config = { econEnabled: false, uniEnabled: true };
  const host = createLivingModuleHost({ config, log: silentLog });
  host.register({
    id: "economy", gateKey: "econEnabled", order: 20, tickIntervalMs: 0,
    produces: ["eventProductionPaused"], tick({ pass }) { pass.set("eventProductionPaused", false); },
  });
  host.register({
    id: "universe", gateKey: "uniEnabled", order: 40, tickIntervalMs: 1_000,
    produces: ["livingState"], consumes: ["eventProductionPaused", "livingState"],
    prepare({ pass }) { pass.set("livingState", {}); },
    tick() {},
  });
  host.validateSlotGraph();
  assert.equal(host.tickAll({}, 10_000).universe, "ticked");
  assert.equal(host.tickAll({}, 11_000).universe, "ticked");
});

test("the shipped throttled livingState consumers are covered by the rule", () => {
  // Read as text: requiring the descriptor loads the logger, which a bare tree may not have.
  const source = require("fs").readFileSync(path.join(LIVING_MODULES, "livingUniverse.js"), "utf8");
  assert.match(source, /produces:\s*\[\s*"livingState"/);
  assert.match(source, /\n\s*prepare\(/);
  const expected = {
    pirateHunts: 2_000,
    livingProtection: 10_000,
    pirateMining: 15_000,
    gasHarvesting: 1_000,
  };
  for (const [id, interval] of Object.entries(expected)) {
    const descriptor = require(path.join(LIVING_MODULES, `${id}.js`));
    assert.equal(descriptor.id, id);
    assert.equal(descriptor.tickIntervalMs, interval, `${id} interval`);
    assert.ok(descriptor.consumes.includes("livingState"), `${id} consumes livingState`);
  }
});

// OPTION B: at most one slower gated consumer per producer pass, most overdue first.

function buildFleet() {
  const config = { p: true, hunts: true, prot: true, mine: true, gas: true };
  const host = createLivingModuleHost({ config, log: silentLog });
  host.register({ id: "producer", gateKey: "p", order: 40, tickIntervalMs: 1_000,
    produces: ["livingState"], prepare({ pass }) { pass.set("livingState", {}); }, tick() {} });
  host.register({ id: "prot", gateKey: "prot", order: 31, tickIntervalMs: 10_000,
    consumes: ["livingState"], tick() {} });
  host.register({ id: "mine", gateKey: "mine", order: 44, tickIntervalMs: 15_000,
    consumes: ["livingState"], tick() {} });
  host.register({ id: "hunts", gateKey: "hunts", order: 45, tickIntervalMs: 2_000,
    consumes: ["livingState"], tick() {} });
  host.register({ id: "gas", gateKey: "gas", order: 46, tickIntervalMs: 1_000,
    consumes: ["livingState"], tick() {} });
  host.validateSlotGraph();
  return host;
}

test("B: never two slower gated consumers in one pass; the 1 s consumer is exempt", () => {
  for (const seed of [1, 7, 42]) {
    const host = buildFleet();
    let producerPasses = 0;
    let gasPasses = 0;
    for (const now of tickTimes(seed, 15 * 60_000)) {
      const outcome = host.tickAll({}, now);
      const slow = ["prot", "mine", "hunts"].filter((id) => outcome[id] === "ticked");
      assert.ok(slow.length <= 1, `seed ${seed} t=${now}: ${slow.join("+")} in one pass`);
      if (outcome.producer === "ticked") {
        producerPasses += 1;
        if (outcome.gas === "ticked") gasPasses += 1;
      }
    }
    assert.equal(gasPasses, producerPasses, `seed ${seed}: gas missed a producer pass`);
  }
});

test("B: capped consumers still keep their cadence, and the delay is bounded and reported", () => {
  const intervals = { prot: 10_000, mine: 15_000, hunts: 2_000 };
  for (const seed of [1, 7, 42]) {
    const host = buildFleet();
    const runs = { prot: [], mine: [], hunts: [] };
    const runMs = 15 * 60_000;
    for (const now of tickTimes(seed, runMs)) {
      const outcome = host.tickAll({}, now);
      for (const id of Object.keys(runs)) if (outcome[id] === "ticked") runs[id].push(now);
    }
    for (const [id, interval] of Object.entries(intervals)) {
      assert.ok(runs[id].length >= (runMs / interval) * 0.8, `${id}: ${runs[id].length} runs`);
      // Natural wait to the next producer pass (<= ~1.5 s) plus at most two passes behind others.
      assert.ok(Math.max(...gaps(runs[id])) <= interval + 4_500, `${id} worst gap`);
    }
    const status = host.getStatus(0).modules;
    const deferred = status.filter((module) => module.metrics.deferredPasses > 0);
    assert.ok(deferred.length > 0, "some consumer was deferred at least once");
    for (const module of status) {
      if (["producer", "gas"].includes(module.id)) assert.equal(module.metrics.deferredPasses, 0);
      assert.ok(module.metrics.maxDeferralMs <= 6_000, `${module.id} maxDeferralMs ${module.metrics.maxDeferralMs}`);
    }
    assert.ok(deferred.every((module) => module.metrics.maxDeferralMs > 0));
  }
});

test("B: when several are due in the same pass the most overdue goes first", () => {
  const host = buildFleet();
  // Nothing has run yet, so each is overdue by (now - interval): hunts (2 s) most, then protection
  // (10 s), then pirateMining (15 s).
  const order = [];
  for (const now of [100_000, 101_000, 102_000]) {
    const outcome = host.tickAll({}, now);
    order.push(["prot", "mine", "hunts"].filter((id) => outcome[id] === "ticked"));
  }
  assert.deepEqual(order, [["hunts"], ["prot"], ["mine"]]);
});

test("B: a deferral keeps the throttle clock, so the module is still due next pass", () => {
  const host = buildFleet();
  host.tickAll({}, 100_000);
  const metrics = () => host.getStatus(100_000).modules.find((module) => module.id === "mine").metrics;
  assert.equal(metrics().deferredPasses, 1);
  assert.equal(metrics().passes, 0);
  const next = host.tickAll({}, 101_000);
  assert.notEqual(next.mine, "throttled");
});
