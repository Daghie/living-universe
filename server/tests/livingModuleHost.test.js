"use strict";

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const {
  createLivingModuleHost,
} = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingModuleHost"));

// The host is the Living Universe module contract: gate, throttle, clamps,
// metrics, status and disabled-cleanup, owned once instead of hand-rolled in
// four runtimes.
//
// None of this reaches space/runtime.js, so it runs in the five-second lane.

const silentLog = { warn() {}, info() {}, error() {} };

function host(config = {}) {
  return createLivingModuleHost({ config, log: silentLog });
}

function counter(overrides = {}) {
  const calls = { tick: 0, cleanup: 0, lastNowMs: null };
  const descriptor = {
    id: "sample",
    gateKey: "sampleEnabled",
    tick({ nowMs }) {
      calls.tick += 1;
      calls.lastNowMs = nowMs;
    },
    cleanupDisabled() {
      calls.cleanup += 1;
    },
    ...overrides,
  };
  return { calls, descriptor };
}

test("a descriptor missing a required field is refused at registration", () => {
  assert.throws(
    () => host().register({ gateKey: "x", tick() {} }),
    /missing required field "id"/,
  );
  assert.throws(
    () => host().register({ id: "a", tick() {} }),
    /missing required field "gateKey"/,
  );
  assert.throws(
    () => host().register({ id: "a", gateKey: "x", tick: "soon" }),
    /tick must be a function/,
  );
});

test("two modules cannot share an id or a gate key", () => {
  const subject = host();
  subject.register({ id: "a", gateKey: "aEnabled", tick() {} });
  assert.throws(
    () => subject.register({ id: "a", gateKey: "other", tick() {} }),
    /"a" is already registered/,
  );
  // One config switch quietly driving two modules is always a mistake, and
  // invisible once it is running.
  assert.throws(
    () => subject.register({ id: "b", gateKey: "aEnabled", tick() {} }),
    /"b" and "a" share gate key "aEnabled"/,
  );
});

test("a declared companion (gateOf) shares its module's switch; nobody else may", () => {
  const subject = host({ aEnabled: true });
  subject.register({ id: "a", gateKey: "aEnabled", tick() {} });
  assert.doesNotThrow(() => subject.register({ id: "aSlices", gateKey: "aEnabled", gateOf: "a", tick() {} }));
  // a third module on the key, or one naming another module, is still refused
  assert.throws(() => subject.register({ id: "c", gateKey: "aEnabled", tick() {} }), /"c" and "a" share gate key "aEnabled"/);
  assert.throws(() => subject.register({ id: "d", gateKey: "aEnabled", gateOf: "aSlices", tick() {} }),
    /"d" and "a" share gate key "aEnabled"/);
  assert.throws(() => host().register({ id: "e", gateKey: "x", gateOf: "", tick() {} }), /gateOf must be a module id/);
  // either registration order works (filename order is not load-bearing)
  const reversed = host();
  reversed.register({ id: "aSlices", gateKey: "aEnabled", gateOf: "a", tick() {} });
  assert.doesNotThrow(() => reversed.register({ id: "a", gateKey: "aEnabled", tick() {} }));
});

test("a clamp with no fallback is refused, because the fallback is the shipped default", () => {
  assert.throws(
    () => host().register({
      id: "a",
      gateKey: "aEnabled",
      tick() {},
      clamps: { cap: { key: "someKey" } },
    }),
    /clamp "cap" needs a fallback/,
  );
  assert.throws(
    () => host().register({
      id: "a",
      gateKey: "aEnabled",
      tick() {},
      clamps: { cap: { key: "k", fallback: 1, min: 9, max: 2 } },
    }),
    /has min 9 above max 2/,
  );
});

test("the gate decides whether behaviour runs at all", () => {
  const { calls, descriptor } = counter();
  const off = host({ sampleEnabled: false });
  off.register(descriptor);
  assert.equal(off.tickAll({}, 1_000).sample, "disabled");
  assert.equal(calls.tick, 0);

  const on = host({ sampleEnabled: true });
  const second = counter();
  on.register(second.descriptor);
  assert.equal(on.tickAll({}, 1_000).sample, "ticked");
  assert.equal(second.calls.tick, 1);
});

test("a gate key that is merely truthy is still off -- the check is === true", () => {
  const { calls, descriptor } = counter();
  const subject = host({ sampleEnabled: "yes" });
  subject.register(descriptor);
  assert.equal(subject.tickAll({}, 1_000).sample, "disabled");
  assert.equal(calls.tick, 0);
});

test("upgrade readiness requires a clean completed pass in the current observation", () => {
  const subject = host({ sampleEnabled: true, offEnabled: false });
  let refused = true;
  subject.register(counter({ finalize() { if (refused) throw new Error("save refused"); } }).descriptor);
  subject.register({ id: "off", gateKey: "offEnabled", tick() {} });
  subject.tickAll({}, 1_000);
  const observation = subject.observeStartupCompletion();
  assert.deepStrictEqual(observation.read(), [{ id: "sample", complete: false }]);
  subject.tickAll({}, 2_000);
  assert.deepStrictEqual(observation.read(), [{ id: "sample", complete: false }]);
  refused = false;
  subject.tickAll({}, 3_000);
  assert.deepStrictEqual(observation.read(), [{ id: "sample", complete: true }]);
  refused = true;
  subject.tickAll({}, 4_000);
  assert.deepStrictEqual(observation.read(), [{ id: "sample", complete: false }]);
  observation.stop();
  refused = false;
  subject.tickAll({}, 5_000);
  assert.deepStrictEqual(observation.read(), [{ id: "sample", complete: false }]);
});

test("the throttle holds a module to its declared interval", () => {
  const { calls, descriptor } = counter({ tickIntervalMs: 1_000 });
  const subject = host({ sampleEnabled: true });
  subject.register(descriptor);

  assert.equal(subject.tickAll({}, 10_000).sample, "ticked");
  assert.equal(subject.tickAll({}, 10_500).sample, "throttled");
  assert.equal(subject.tickAll({}, 11_000).sample, "ticked");
  assert.equal(calls.tick, 2);
});

test("disabled-cleanup runs once per disable, not once per tick", () => {
  const { calls, descriptor } = counter();
  const config = { sampleEnabled: false };
  const subject = createLivingModuleHost({ config, log: silentLog });
  subject.register(descriptor);

  subject.tickAll({}, 1_000);
  subject.tickAll({}, 2_000);
  subject.tickAll({}, 3_000);
  assert.equal(calls.cleanup, 1, "three disabled passes, one cleanup");

  // Re-enable, then disable again: the latch re-arms.
  config.sampleEnabled = true;
  subject.tickAll({}, 4_000);
  config.sampleEnabled = false;
  subject.tickAll({}, 5_000);
  assert.equal(calls.cleanup, 2);
});

// The failure isolation the seam pilot lost and was reverted for.
// docs/SEAM-PILOT.md § Why the conversion was reverted
test("one module throwing does not stop the others ticking", () => {
  const warnings = [];
  const subject = createLivingModuleHost({
    config: { aEnabled: true, bEnabled: true, cEnabled: true },
    log: { warn: (message) => warnings.push(message) },
  });
  const after = { ticked: false };
  subject.register({ id: "a", gateKey: "aEnabled", order: 1, tick() {} });
  subject.register({
    id: "b",
    gateKey: "bEnabled",
    order: 2,
    tick() { throw new Error("module b is broken"); },
  });
  subject.register({
    id: "c",
    gateKey: "cEnabled",
    order: 3,
    tick() { after.ticked = true; },
  });

  const outcomes = subject.tickAll({}, 1_000);
  assert.equal(outcomes.a, "ticked");
  assert.equal(outcomes.b, "error");
  assert.equal(outcomes.c, "ticked");
  assert.ok(after.ticked, "a module after the failing one still ran");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /b tick failed: module b is broken/);
});

test("an error is counted and named in the module's metrics", () => {
  const subject = host({ aEnabled: true });
  subject.register({
    id: "a",
    gateKey: "aEnabled",
    tick() { throw new Error("boom"); },
  });
  subject.tickAll({}, 1_000);
  subject.tickAll({}, 2_000);
  const { modules } = subject.getStatus(2_000);
  assert.equal(modules[0].metrics.errors, 2);
  assert.equal(modules[0].metrics.lastErrorMessage, "boom");
  assert.equal(modules[0].metrics.passes, 0);
});

test("modules tick in declared order, not registration order", () => {
  const order = [];
  const subject = host({ aEnabled: true, bEnabled: true });
  subject.register({
    id: "late", gateKey: "aEnabled", order: 99, tick() { order.push("late"); },
  });
  subject.register({
    id: "early", gateKey: "bEnabled", order: 1, tick() { order.push("early"); },
  });
  subject.tickAll({}, 1_000);
  assert.deepEqual(order, ["early", "late"]);
});

// The whole reason the clamp concern is on the host: one key, one default.
test("a clamp applies its declared fallback, minimum and maximum", () => {
  function capWith(configured) {
    const subject = createLivingModuleHost({
      config: { aEnabled: true, cap: configured },
      log: silentLog,
    });
    subject.register({
      id: "a",
      gateKey: "aEnabled",
      tick() {},
      clamps: { cap: { key: "cap", fallback: 4, min: 1, max: 10, integer: true } },
    });
    return subject.readClamp("a", "cap");
  }

  assert.equal(capWith(undefined), 4, "unset reads the one declared default");
  assert.equal(capWith(7), 7);
  assert.equal(capWith(0), 1, "below the minimum clamps up");
  assert.equal(capWith(99), 10, "above the maximum clamps down");
  assert.equal(capWith(6.7), 6, "integer clamps truncate");
  assert.equal(capWith("nonsense"), 4, "unparseable falls back");
});

test("a boolean clamp does not go through the numeric path", () => {
  const subject = createLivingModuleHost({
    config: { aEnabled: true },
    log: silentLog,
  });
  subject.register({
    id: "a",
    gateKey: "aEnabled",
    tick() {},
    clamps: { verbose: { key: "verbose", fallback: false } },
  });
  assert.equal(subject.readClamp("a", "verbose"), false);
});

test("a clamp nobody declared fails loudly rather than reading undefined", () => {
  const subject = host({ aEnabled: true });
  subject.register({ id: "a", gateKey: "aEnabled", tick() {} });
  assert.throws(() => subject.readClamp("a", "ghost"), /has no clamp "ghost"/);
  assert.throws(() => subject.readClamp("nobody", "ghost"), /"nobody" is not registered/);
});

test("behaviour reads clamps through the context it is handed", () => {
  let seen = null;
  const subject = createLivingModuleHost({
    config: { aEnabled: true, cap: 3 },
    log: silentLog,
  });
  subject.register({
    id: "a",
    gateKey: "aEnabled",
    clamps: { cap: { key: "cap", fallback: 4, min: 1, max: 10 } },
    tick({ clamp }) { seen = { one: clamp("cap"), all: clamp.all() }; },
  });
  subject.tickAll({}, 1_000);
  assert.deepEqual(seen, { one: 3, all: { cap: 3 } });
});

test("status reports every module, its gate and its resolved clamps", () => {
  const subject = createLivingModuleHost({
    config: { aEnabled: true, bEnabled: false, cap: 8 },
    log: silentLog,
  });
  subject.register({
    id: "a",
    gateKey: "aEnabled",
    order: 1,
    clamps: { cap: { key: "cap", fallback: 4, min: 1, max: 10 } },
    tick() {},
    status: () => ({ detail: "from the module" }),
  });
  subject.register({ id: "b", gateKey: "bEnabled", order: 2, tick() {} });
  subject.tickAll({}, 5_000);

  const status = subject.getStatus(6_000);
  assert.equal(status.moduleCount, 2);
  assert.equal(status.enabledCount, 1);
  assert.equal(status.modules[0].id, "a");
  assert.equal(status.modules[0].enabled, true);
  assert.deepEqual(status.modules[0].clamps, { cap: 8 });
  assert.equal(status.modules[0].metrics.passes, 1);
  assert.equal(status.modules[0].sinceLastTickMs, 1_000);
  assert.deepEqual(status.modules[0].detail, { detail: "from the module" });
  assert.equal(status.modules[1].enabled, false);
  assert.equal(status.modules[1].sinceLastTickMs, null);
});

test("a module whose status throws does not take the host's status down", () => {
  const subject = host({ aEnabled: true });
  subject.register({
    id: "a",
    gateKey: "aEnabled",
    tick() {},
    status() { throw new Error("status is broken"); },
  });
  const status = subject.getStatus(1_000);
  assert.equal(status.modules[0].detail, null);
  assert.match(status.modules[0].detailError, /status is broken/);
});

test("LU JOB M: details:false skips every module's status() and keeps the host's own fields", () => {
  let calls = 0;
  const subject = host({ aEnabled: true });
  subject.register({ id: "a", gateKey: "aEnabled", tick() {}, status() { calls += 1; return { walked: true }; } });
  subject.tickAll({}, 1_000);
  const full = subject.getStatus(2_000);
  assert.equal(calls, 1, "the default still asks the module");
  assert.deepEqual(full.modules[0].detail, { walked: true });
  const light = subject.getStatus(2_000, { details: false });
  assert.equal(calls, 1, "details:false never calls status()");
  assert.equal("detail" in light.modules[0], false);
  const { detail: _detail, ...base } = full.modules[0];
  assert.deepEqual(light.modules[0], base, "every host field identical");
  assert.equal(light.moduleCount, full.moduleCount);
  assert.equal(light.enabledCount, full.enabledCount);
});

test("the profiler section wraps each module and is named for it", () => {
  const sections = [];
  const subject = createLivingModuleHost({
    config: { aEnabled: true, bEnabled: true },
    log: silentLog,
    section: (name, run) => {
      sections.push(name);
      return run();
    },
  });
  subject.register({ id: "a", gateKey: "aEnabled", order: 1, tick() {} });
  subject.register({ id: "b", gateKey: "bEnabled", order: 2, tick() {} });
  subject.tickAll({}, 1_000);
  assert.deepEqual(sections, ["a", "b"]);
});

test("throttled and disabled passes are counted separately from real ones", () => {
  const config = { aEnabled: true };
  const subject = createLivingModuleHost({ config, log: silentLog });
  subject.register({ id: "a", gateKey: "aEnabled", tickIntervalMs: 1_000, tick() {} });

  subject.tickAll({}, 10_000);
  subject.tickAll({}, 10_100);
  subject.tickAll({}, 10_200);
  config.aEnabled = false;
  subject.tickAll({}, 10_300);

  const [module] = subject.getStatus(10_300).modules;
  assert.equal(module.metrics.passes, 1);
  assert.equal(module.metrics.throttledPasses, 2);
  assert.equal(module.metrics.disabledPasses, 1);
});

// PASS SLOTS AND PHASES.
//
// Why these exist: the Living Universe was one module because its parts pass
// values along -- the economy decides eventProductionPaused, which gates the
// conflict and population passes, and roaming produces a `changed` flag conflict
// needs in the same tick. Splitting them into modules meant giving those values
// somewhere declared to travel, and giving the host a way to check at
// REGISTRATION that a consumer runs after its producer. These tests are that
// check's specification.

test("a produced slot is readable by a module ordered after the producer", () => {
  const seen = [];
  const subject = host({ aEnabled: true, bEnabled: true });
  subject.register({
    id: "a", gateKey: "aEnabled", order: 1, produces: ["answer"],
    tick({ pass }) { pass.set("answer", 42); },
  });
  subject.register({
    id: "b", gateKey: "bEnabled", order: 2, consumes: ["answer"],
    tick({ pass }) { seen.push(pass.has("answer") ? pass.get("answer") : "absent"); },
  });
  subject.validateSlotGraph();
  subject.tickAll({}, 1_000);
  assert.deepEqual(seen, [42]);
});

test("a consumer ordered before its producer is refused at registration", () => {
  const subject = host({ aEnabled: true, bEnabled: true });
  subject.register({
    id: "late", gateKey: "aEnabled", order: 9, produces: ["answer"], tick() {},
  });
  subject.register({
    id: "early", gateKey: "bEnabled", order: 1, consumes: ["answer"], tick() {},
  });
  // Both ids and both orders, because the fix is to change one of them and the
  // reader needs to know which two are in the wrong sequence.
  assert.throws(() => subject.validateSlotGraph(),
    /"early" \(order 1\) consumes pass slot "answer" but its producer "late" \(order 9\)/);
});

test("consuming a slot no module produces is refused at registration", () => {
  const subject = host({ aEnabled: true });
  subject.register({ id: "a", gateKey: "aEnabled", consumes: ["ghost"], tick() {} });
  assert.throws(() => subject.validateSlotGraph(),
    /"a" consumes pass slot "ghost", which no module produces/);
});

test("two modules producing one slot are refused at registration", () => {
  const subject = host({ aEnabled: true, bEnabled: true });
  subject.register({ id: "a", gateKey: "aEnabled", produces: ["answer"], tick() {} });
  assert.throws(
    () => subject.register({ id: "b", gateKey: "bEnabled", produces: ["answer"], tick() {} }),
    /"b" and "a" both produce pass slot "answer"/,
  );
});

test("an undeclared read or write throws rather than silently working", () => {
  const subject = host({ aEnabled: true, bEnabled: true });
  subject.register({
    id: "writer", gateKey: "aEnabled", order: 1,
    tick({ pass }) { pass.set("smuggled", 1); },
  });
  subject.register({
    id: "reader", gateKey: "bEnabled", order: 2,
    tick({ pass }) { pass.get("smuggled"); },
  });
  // An undeclared slot is invisible to validateSlotGraph, so it would reintroduce
  // exactly the undeclared ordering constraint the graph exists to remove. Both
  // halves are caught, and both are isolated as ordinary module errors.
  const outcomes = subject.tickAll({}, 1_000);
  assert.equal(outcomes.writer, "error");
  assert.equal(outcomes.reader, "error");
});

test("a slot does not survive into the next pass", () => {
  const seen = [];
  const config = { aEnabled: true, bEnabled: true };
  const subject = createLivingModuleHost({ config, log: silentLog });
  subject.register({
    id: "a", gateKey: "aEnabled", order: 1, produces: ["answer"],
    tick({ pass }) { pass.set("answer", 42); },
  });
  subject.register({
    id: "b", gateKey: "bEnabled", order: 2, consumes: ["answer"],
    tick({ pass }) { seen.push(pass.has("answer")); },
  });
  subject.tickAll({}, 1_000);
  config.aEnabled = false;
  subject.tickAll({}, 2_000);
  // A stale eventProductionPaused carried into the next tick would present as an
  // intermittent stall, which is the bug this asserts against.
  assert.deepEqual(seen, [true, false]);
});

test("every prepare runs before any tick, and every finalize after both", () => {
  const order = [];
  const subject = host({ aEnabled: true, bEnabled: true });
  subject.register({
    id: "a", gateKey: "aEnabled", order: 1,
    prepare() { order.push("a:prepare"); },
    tick() { order.push("a:tick"); },
    finalize() { order.push("a:finalize"); },
  });
  subject.register({
    id: "b", gateKey: "bEnabled", order: 2,
    prepare() { order.push("b:prepare"); },
    tick() { order.push("b:tick"); },
    finalize() { order.push("b:finalize"); },
  });
  subject.tickAll({}, 1_000);
  assert.deepEqual(order, [
    "a:prepare", "b:prepare", "a:tick", "b:tick", "a:finalize", "b:finalize",
  ]);
});

test("a module that throws in prepare loses its own tick, not everyone else's", () => {
  const ran = [];
  const subject = host({ aEnabled: true, bEnabled: true });
  subject.register({
    id: "broken", gateKey: "aEnabled", order: 1,
    prepare() { throw new Error("no state"); },
    tick() { ran.push("broken:tick"); },
    finalize() { ran.push("broken:finalize"); },
  });
  subject.register({
    id: "healthy", gateKey: "bEnabled", order: 2,
    tick() { ran.push("healthy:tick"); },
  });
  const outcomes = subject.tickAll({}, 1_000);
  // Running the second half of a module whose first half failed is how a
  // half-open resource gets used; taking the OTHER module down with it is the
  // defect docs/SEAM-PILOT.md was reverted over.
  assert.deepEqual(ran, ["healthy:tick"]);
  assert.equal(outcomes.broken, "error");
  assert.equal(outcomes.healthy, "ticked");
});

test("finalize still runs when the module's own tick threw", () => {
  const ran = [];
  const subject = host({ aEnabled: true });
  subject.register({
    id: "a", gateKey: "aEnabled",
    tick() { throw new Error("mid-pass"); },
    finalize() { ran.push("finalize"); },
  });
  subject.tickAll({}, 1_000);
  // State opened in prepare and never persisted is a worse outcome than the error
  // that caused it, so a failed tick must not cost the finalize.
  assert.deepEqual(ran, ["finalize"]);
});

test("a module producing in prepare may consume its own slot; in tick it may not", () => {
  const legal = host({ aEnabled: true });
  legal.register({
    id: "a", gateKey: "aEnabled", produces: ["state"], consumes: ["state"],
    prepare({ pass }) { pass.set("state", 1); },
    tick({ pass }) { pass.get("state"); },
  });
  assert.equal(legal.validateSlotGraph(), true);

  const illegal = host({ aEnabled: true });
  illegal.register({
    id: "a", gateKey: "aEnabled", produces: ["state"], consumes: ["state"], tick() {},
  });
  assert.throws(() => illegal.validateSlotGraph(),
    /"a" both produces and consumes pass slot "state" in its tick/);
});

test("the gate decision is made once and applied to every phase", () => {
  const ran = [];
  const config = { aEnabled: true };
  const subject = createLivingModuleHost({ config, log: silentLog });
  subject.register({
    id: "a", gateKey: "aEnabled",
    // A gate flipped between phases must not open the state and skip the persist.
    prepare() { ran.push("prepare"); config.aEnabled = false; },
    tick() { ran.push("tick"); },
    finalize() { ran.push("finalize"); },
  });
  subject.tickAll({}, 1_000);
  assert.deepEqual(ran, ["prepare", "tick", "finalize"]);
});

test("the status projection names each module's slots and phases", () => {
  const subject = host({ aEnabled: true });
  subject.register({
    id: "a", gateKey: "aEnabled", produces: ["state"],
    prepare() {}, tick() {},
  });
  const [module] = subject.getStatus(1_000).modules;
  // "Which module was supposed to produce the value this one is missing" is the
  // first question a stalled pass raises.
  assert.deepEqual(module.produces, ["state"]);
  assert.deepEqual(module.consumes, []);
  assert.deepEqual(module.phases, ["prepare", "tick"]);
});
