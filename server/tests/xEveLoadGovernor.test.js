"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const {
  MODE,
  WORK_CLASS,
  XEveLoadGovernor,
  normalizeOptions,
  percentile,
} = require(path.join(__dirname, "../src/services/xEve/xEveLoadGovernor"));

// WHY THIS RUNS IN THE FAST LANE.
//
// xEveLoadGovernor.js has no `require` at all -- not config, not the gameStore,
// not space/runtime. It is arithmetic over a list of tick durations plus a mode
// latch, so the whole module can be driven from synthetic samples with no
// database, no world load and no clock.
//
// What is worth pinning here is the clamp ladder in normalizeOptions and the
// mode machine. The ladder is the module's only defence against an operator
// writing an inverted config (a warning threshold above the overload one), and
// an inverted ladder does not crash -- it silently makes a threshold
// unreachable, which reads as "the governor never fires" months later.

const SANE = Object.freeze({
  warningMs: 120,
  overloadMs: 130,
  emergencyShedMs: 500,
  unplayableMs: 600,
  minimumSamples: 3,
  sampleCount: 10,
  recoveryMs: 5_000,
  recoveryThresholdMs: 115,
});

function samples(count, intervalMs) {
  return Array.from({ length: count }, () => ({ actualIntervalMs: intervalMs }));
}

test("percentile of an empty sample window is zero rather than NaN or undefined", () => {
  // The governor asks for a p95 on its very first evaluation, before any tick
  // has been recorded. A NaN here would compare false against every threshold
  // and quietly report the server as healthy forever.
  assert.equal(percentile([], 0.95), 0);
  assert.equal(percentile(null, 0.95), 0);
  assert.equal(percentile("not an array", 0.95), 0);
});

test("percentile of a single sample is that sample, at any fraction", () => {
  assert.equal(percentile([7], 0.95), 7);
  assert.equal(percentile([7], 0.5), 7);
  assert.equal(percentile([7], 0), 7);
});

test("percentile sorts its input and floors non-finite samples to zero", () => {
  // The caller hands over whatever the tick recorder collected, in arrival
  // order, and a dropped frame can leave a NaN in the window. Treating it as
  // zero keeps it from sorting to the top and declaring an emergency.
  assert.equal(percentile([50, Number.NaN, 10], 0.95), 50);
  assert.equal(percentile([50, Number.NaN, 10], 0.5), 10);
  assert.equal(percentile([5, -100, 1], 0.95), 5, "negatives clamp up to zero, not down");
});

test("normalizeOptions floors the warning threshold at 101 milliseconds", () => {
  // A warning threshold at or below the 100ms baseline would fire on every
  // healthy tick, so the floor is one millisecond above it.
  assert.equal(normalizeOptions({ warningMs: 10 }).warningMs, 101);
  assert.equal(normalizeOptions({ warningMs: 0 }).warningMs, 101);
  assert.equal(normalizeOptions({ warningMs: -5_000 }).warningMs, 101);
  assert.equal(normalizeOptions({ warningMs: 250 }).warningMs, 250);
});

test("an inverted threshold config is repaired into a monotonic ladder", () => {
  // The deliberately backwards case: an operator sets a warning threshold well
  // above the overload one. Each rung is clamped up to the rung below it, so
  // the ordering warning <= overload <= shed <= unplayable always holds.
  const options = normalizeOptions({ warningMs: 500, overloadMs: 10 });
  assert.equal(options.warningMs, 500);
  assert.equal(options.overloadMs, 500, "overload cannot sit below the warning");
  assert.equal(options.emergencyShedMs, 500);
  assert.equal(options.unplayableMs, 600);
  assert.ok(
    options.warningMs <= options.overloadMs &&
    options.overloadMs <= options.emergencyShedMs &&
    options.emergencyShedMs <= options.unplayableMs,
    "the ladder is monotonic",
  );
});

test("a fully inverted ladder collapses onto the highest rung supplied", () => {
  const options = normalizeOptions({
    warningMs: 900,
    overloadMs: 800,
    emergencyShedMs: 700,
    unplayableMs: 600,
  });
  assert.deepEqual(
    [options.warningMs, options.overloadMs, options.emergencyShedMs, options.unplayableMs],
    [900, 900, 900, 900],
  );
});

test("the recovery threshold is clamped down to the warning threshold, not up", () => {
  // Recovery is the one rung that clamps the other way. A recovery threshold
  // above the warning threshold would let the governor call the tick recovered
  // while it is still constrained, which oscillates.
  assert.equal(normalizeOptions({ warningMs: 120, recoveryThresholdMs: 5_000 })
    .recoveryThresholdMs, 120);
  assert.equal(normalizeOptions({ warningMs: 300, recoveryThresholdMs: 200 })
    .recoveryThresholdMs, 200);
  assert.equal(normalizeOptions({ warningMs: 10, recoveryThresholdMs: 500 })
    .recoveryThresholdMs, 101, "it follows the floored warning, not the raw one");
  assert.equal(normalizeOptions({ recoveryThresholdMs: 0 }).recoveryThresholdMs, 1);
});

test("unparseable option values fall back to the shipped defaults", () => {
  const options = normalizeOptions({
    baselineMs: "nonsense",
    warningMs: "later",
    minimumSamples: Number.NaN,
    healthyMaxJobs: undefined,
  });
  assert.equal(options.baselineMs, 100);
  assert.equal(options.warningMs, 120);
  assert.equal(options.minimumSamples, 20);
  assert.equal(options.healthyMaxJobs, 32);
});

test("sample and job counts are whole numbers with a hard minimum", () => {
  const options = normalizeOptions({
    minimumSamples: 2.9,
    sampleCount: 0,
    healthyMaxJobs: 0,
    healthyBudgetMs: 0,
  });
  assert.equal(options.minimumSamples, 2);
  assert.equal(options.sampleCount, 2);
  assert.equal(options.healthyMaxJobs, 1);
  assert.equal(options.healthyBudgetMs, 0.1);
});

test("the governor holds in warming until it has its minimum number of samples", () => {
  const governor = new XEveLoadGovernor(SANE);
  assert.equal(governor.mode, MODE.WARMING);
  assert.equal(governor.evaluate(samples(1, 10), 1_000).mode, MODE.WARMING);
  assert.equal(governor.evaluate(samples(2, 10), 2_000).mode, MODE.WARMING);
  // The third sample reaches minimumSamples, so the window is finally trusted.
  assert.equal(governor.evaluate(samples(3, 10), 3_000).mode, MODE.HEALTHY);
});

test("warming refuses planning and maintenance work but still allows deadlines", () => {
  const governor = new XEveLoadGovernor(SANE);
  const policy = governor.evaluate(samples(1, 10), 1_000);
  assert.equal(policy.reason, "waiting-for-stable-tick-window");
  assert.deepEqual(policy.allowedWorkClasses, [WORK_CLASS.SETTLEMENT, WORK_CLASS.DEADLINE]);
  assert.equal(policy.maxJobs, 1);
});

test("a healthy window opens every work class", () => {
  const governor = new XEveLoadGovernor(SANE);
  const policy = governor.evaluate(samples(5, 10), 1_000);
  assert.equal(policy.mode, MODE.HEALTHY);
  assert.equal(policy.reason, "tick-p95-healthy");
  assert.deepEqual(policy.allowedWorkClasses, Object.values(WORK_CLASS));
  assert.equal(policy.maxJobs, 32);
});

test("a sustained p95 above the warning threshold is constrained, above overload is overloaded", () => {
  const constrained = new XEveLoadGovernor(SANE).evaluate(samples(5, 125), 1_000);
  assert.equal(constrained.mode, MODE.CONSTRAINED);
  assert.equal(constrained.reason, "planning-deferred-for-tick-pressure");
  // go1q 41 (4 Dec): maintenance keeps the one-job trickle under sustained pressure; planning
  // does not. A maintenance-only kernel (observe_event) otherwise never runs on a busy world.
  assert.deepEqual(constrained.allowedWorkClasses,
    [WORK_CLASS.SETTLEMENT, WORK_CLASS.DEADLINE, WORK_CLASS.MAINTENANCE]);

  const overloaded = new XEveLoadGovernor(SANE).evaluate(samples(5, 140), 1_000);
  assert.equal(overloaded.mode, MODE.OVERLOADED);
  assert.equal(overloaded.reason, "sustained-overload-deadlines-and-maintenance");
  assert.deepEqual(overloaded.allowedWorkClasses,
    [WORK_CLASS.SETTLEMENT, WORK_CLASS.DEADLINE, WORK_CLASS.MAINTENANCE]);
  assert.equal(overloaded.allowedWorkClasses.includes(WORK_CLASS.PLANNING), false,
    "planning is still deferred under pressure");
});

test("the latest stalled tick sheds immediately, without waiting for the window to fill", () => {
  // This is the comment in the module made executable: one stalled tick must
  // shed now, rather than waiting for enough samples to leave warming.
  const governor = new XEveLoadGovernor(SANE);
  const policy = governor.evaluate([{ actualIntervalMs: 550 }], 1_000);
  assert.equal(policy.mode, MODE.SHED);
  assert.equal(policy.reason, "emergency-background-shed");
  assert.deepEqual(policy.allowedWorkClasses, []);
  assert.equal(policy.budgetMs, 0);
  assert.equal(policy.maxJobs, 0);
});

test("a latest tick past the unplayable threshold trips the circuit breaker", () => {
  const governor = new XEveLoadGovernor(SANE);
  const policy = governor.evaluate([{ actualIntervalMs: 900 }], 1_000);
  assert.equal(policy.mode, MODE.UNPLAYABLE);
  assert.equal(policy.reason, "unplayable-circuit-breaker");
  assert.equal(policy.maxJobs, 0);
});

test("an old spike inside the window does not by itself keep the governor shed", () => {
  // maximumMs is reported as telemetry but is deliberately not a decision
  // input; only latestMs and the p95 are.
  const governor = new XEveLoadGovernor({ ...SANE, sampleCount: 20 });
  const policy = governor.evaluate(
    [{ actualIntervalMs: 900 }, ...samples(19, 10)],
    1_000,
  );
  assert.equal(policy.maximumMs, 900);
  assert.equal(policy.latestMs, 10);
  assert.notEqual(policy.mode, MODE.UNPLAYABLE);
});

test("leaving pressure passes through recovering until the recovery window elapses", () => {
  const governor = new XEveLoadGovernor(SANE);
  assert.equal(governor.evaluate(samples(5, 140), 1_000).mode, MODE.OVERLOADED);
  assert.equal(governor.evaluate(samples(5, 10), 2_000).mode, MODE.RECOVERING);
  assert.equal(governor.evaluate(samples(5, 10), 3_000).mode, MODE.RECOVERING);
  // 5,000ms after the recovery started, background work is allowed back.
  assert.equal(governor.evaluate(samples(5, 10), 7_000).mode, MODE.HEALTHY);
});

test("a still-elevated p95 holds the governor constrained rather than recovering", () => {
  // 118ms clears the 120ms warning threshold but not the 115ms recovery one,
  // which is the band where a naive governor would flap.
  const governor = new XEveLoadGovernor(SANE);
  governor.evaluate(samples(5, 140), 1_000);
  const policy = governor.evaluate(samples(5, 118), 2_000);
  assert.equal(policy.mode, MODE.CONSTRAINED);
});

test("an isolated one-tick pause does not arm the recovery timer", () => {
  // A durability pause already cost the pass that saw it. Holding the recovery
  // timer afterwards would starve maintenance whenever flushes are routine.
  const governor = new XEveLoadGovernor({ ...SANE, sampleCount: 20 });
  assert.equal(governor.evaluate([...samples(19, 10), { actualIntervalMs: 550 }], 1_000).mode,
    MODE.SHED);
  const policy = governor.evaluate(samples(5, 10), 2_000);
  assert.equal(policy.mode, MODE.HEALTHY);
  assert.equal(policy.recoveryStartedAtMs, 0);
});

test("every evaluation is counted against the mode it produced", () => {
  const governor = new XEveLoadGovernor(SANE);
  governor.evaluate(samples(5, 125), 1_000);
  governor.evaluate(samples(5, 140), 2_000);
  governor.evaluate([{ actualIntervalMs: 550 }], 3_000);
  governor.evaluate([{ actualIntervalMs: 900 }], 4_000);
  const status = governor.getStatus();
  assert.equal(status.mode, MODE.UNPLAYABLE);
  assert.equal(status.metrics.evaluations, 4);
  assert.equal(status.metrics.constrainedEvaluations, 1);
  assert.equal(status.metrics.overloadedEvaluations, 1);
  assert.equal(status.metrics.shedEvaluations, 1);
  assert.equal(status.metrics.unplayableEvaluations, 1);
});

test("only the newest sampleCount summaries are considered", () => {
  const governor = new XEveLoadGovernor({ ...SANE, sampleCount: 3 });
  // Ten stalled ticks followed by three quiet ones: the stall has aged out.
  const policy = governor.evaluate([...samples(10, 400), ...samples(3, 10)], 1_000);
  assert.equal(policy.sampleCount, 3);
  assert.equal(policy.maximumMs, 10);
  assert.equal(policy.mode, MODE.HEALTHY);
});

test("malformed summaries are read as zero-length ticks rather than throwing", () => {
  const governor = new XEveLoadGovernor(SANE);
  const policy = governor.evaluate([null, undefined, {}, { actualIntervalMs: "slow" }], 1_000);
  assert.equal(policy.p95Ms, 0);
  assert.equal(policy.latestMs, 0);
  assert.equal(policy.mode, MODE.HEALTHY);
});

test("the returned policy owns its work-class list, so a caller cannot mutate the governor", () => {
  const governor = new XEveLoadGovernor(SANE);
  const policy = governor.evaluate(samples(5, 10), 1_000);
  policy.allowedWorkClasses.length = 0;
  assert.deepEqual(governor.getStatus().policy.allowedWorkClasses, Object.values(WORK_CLASS));
});

test("a negative or unparseable clock reading is floored rather than propagated", () => {
  const governor = new XEveLoadGovernor(SANE);
  assert.equal(governor.evaluate(samples(5, 10), -1).nowMs, 0);
  assert.equal(governor.evaluate(samples(5, 10), 1_500.9).nowMs, 1_500);
});

test("status before any evaluation reports warming with no policy yet", () => {
  const status = new XEveLoadGovernor(SANE).getStatus();
  assert.equal(status.mode, MODE.WARMING);
  assert.equal(status.policy, null);
  assert.equal(status.metrics.evaluations, 0);
});
