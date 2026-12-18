"use strict";

// The war-economy mobilization controller, stood up through its own clock.
//
// `update(inputs, nowMs)` takes the time it is given and `_reset()` puts the
// module-level state back, which together are enough to drive the whole
// controller from a test without a world: the level chases pressure with an
// asymmetric slew, and the only thing that advances it is the nowMs the caller
// passes. Nothing here touches the game store.
//
// Six clamped config readers sit between the operator's file and the
// controller, and each of them silently corrects a value out of range. Those
// clamps are pinned below because a clamp that stops clamping fails no other
// test in this tree.

require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));
const mobilization = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingEconomyMobilization",
));

const T0 = 1_700_000_000_000;
const MINUTE = 60_000;

// Config is a live object shared by everything already required, so every case
// puts back exactly what it found -- including "the key was absent", which is
// not the same state as "the key held its default".
function withConfig(overrides, body) {
  const previous = new Map();
  for (const key of Object.keys(overrides)) {
    previous.set(key, Object.prototype.hasOwnProperty.call(config, key)
      ? config[key]
      : undefined);
    config[key] = overrides[key];
  }
  try {
    return body();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) delete config[key];
      else config[key] = value;
    }
  }
}

// Pressure high enough to saturate the backlog term, so a case about the slew
// is not also a case about which term won.
function saturatingInputs() {
  return { pendingPackages: 10_000, oldestPendingAgeMs: 0 };
}

function reset() {
  mobilization._reset();
}

test("the gate answers before anything else does", () => {
  reset();
  withConfig({ livingEconomyMobilizationEnabled: false }, () => {
    assert.equal(mobilization.isEnabled(), false);
    const status = mobilization.update(saturatingInputs(), T0);
    assert.equal(status.enabled, false);
    assert.equal(status.level, 0);
    assert.equal(status.pressure, 0);
    // The consumers read through these three, so an operator turning the
    // controller off must see peacetime numbers from all of them.
    assert.equal(mobilization.getFreightRamp(), 0);
    assert.equal(mobilization.getIndustryRamp(), 0);
    assert.equal(mobilization.getWarTimeScale(), 1);
  });
});

test("a first update cannot move the level, however hard the pressure", () => {
  // lastUpdateAtMs starts at 0, so the first step has no elapsed time to slew
  // across. Mobilization is deliberately not instant even from a cold start.
  reset();
  const status = mobilization.update(saturatingInputs(), T0);
  assert.equal(status.pressure, 1);
  assert.equal(status.level, 0);
});

test("the level ramps up at the mobilize slew and no faster", () => {
  reset();
  withConfig({ livingEconomyMobilizationSlewPerMinute: 0.1 }, () => {
    mobilization.update(saturatingInputs(), T0);
    // Ten minutes at 0.1/minute is the whole way, so five is half.
    const halfway = mobilization.update(saturatingInputs(), T0 + 5 * MINUTE);
    assert.equal(halfway.level, 0.5);
    const full = mobilization.update(saturatingInputs(), T0 + 10 * MINUTE);
    assert.equal(full.level, 1);
  });
});

test("standing down is slower than mobilizing", () => {
  // The asymmetry IS the hysteresis -- there is no state machine underneath, so
  // if the two slews ever became one value the controller would flap.
  reset();
  withConfig({
    livingEconomyMobilizationSlewPerMinute: 0.1,
    livingEconomyMobilizationStandDownSlewPerMinute: 0.033,
  }, () => {
    mobilization.update(saturatingInputs(), T0);
    mobilization.update(saturatingInputs(), T0 + 10 * MINUTE);
    assert.equal(mobilization.getLevel(), 1);

    // Pressure gone. Ten minutes of stand-down is 0.33, not the whole way.
    const cooling = mobilization.update({ pendingPackages: 0 }, T0 + 20 * MINUTE);
    assert.equal(Number(cooling.level.toFixed(4)), 0.67);
  });
});

test("elapsed time is capped at ten minutes, so a stalled pulse is not a jump", () => {
  // A gap in the economy pulse -- a long tick, a paused process -- must not be
  // spent as slew budget the operator never saw accumulate.
  reset();
  withConfig({ livingEconomyMobilizationSlewPerMinute: 0.1 }, () => {
    mobilization.update(saturatingInputs(), T0);
    const afterAnHour = mobilization.update(saturatingInputs(), T0 + 60 * MINUTE);
    assert.equal(afterAnHour.level, 1); // capped at ten minutes' worth, which happens to be all of it
  });

  reset();
  withConfig({ livingEconomyMobilizationSlewPerMinute: 0.02 }, () => {
    mobilization.update(saturatingInputs(), T0);
    const afterADay = mobilization.update(saturatingInputs(), T0 + 24 * 60 * MINUTE);
    // 0.02/minute * 10 minutes, not * 1440.
    assert.equal(afterADay.level, 0.2);
  });
});

test("the backlog term ramps between the target and the full count", () => {
  reset();
  withConfig({
    livingEconomyMobilizationTargetBacklogPackages: 30,
    livingEconomyMobilizationFullBacklogPackages: 130,
  }, () => {
    const atTarget = mobilization.update({ pendingPackages: 30 }, T0);
    assert.equal(atTarget.terms.backlog, 0);
    reset();
    const halfway = mobilization.update({ pendingPackages: 80 }, T0);
    assert.equal(halfway.terms.backlog, 0.5);
    reset();
    const full = mobilization.update({ pendingPackages: 130 }, T0);
    assert.equal(full.terms.backlog, 1);
  });
});

test("the age term ramps from fifteen minutes to an hour", () => {
  reset();
  const young = mobilization.update({ oldestPendingAgeMs: 15 * MINUTE }, T0);
  assert.equal(young.terms.age, 0);
  reset();
  const middling = mobilization.update({ oldestPendingAgeMs: 37.5 * MINUTE }, T0);
  assert.equal(middling.terms.age, 0.5);
  reset();
  const old = mobilization.update({ oldestPendingAgeMs: 120 * MINUTE }, T0);
  assert.equal(old.terms.age, 1);
});

test("the rate term stays silent until the window is wide enough to trust", () => {
  // Two minutes is the minimum span. Under it, a demand spike with nothing
  // fulfilled reads as no information rather than as maximum pressure.
  reset();
  mobilization.update({ demandsCreatedTotal: 0, demandsFulfilledTotal: 0 }, T0);
  const tooSoon = mobilization.update(
    { demandsCreatedTotal: 100, demandsFulfilledTotal: 0, pendingPackages: 0 },
    T0 + 60_000,
  );
  assert.equal(tooSoon.terms.rate, 0);
});

test("demand flowing with nothing fulfilled is maximal rate pressure", () => {
  reset();
  withConfig({ livingEconomyMobilizationTargetBacklogPackages: 30 }, () => {
    mobilization.update(
      { demandsCreatedTotal: 0, demandsFulfilledTotal: 0, pendingPackages: 100 },
      T0,
    );
    const starved = mobilization.update(
      { demandsCreatedTotal: 100, demandsFulfilledTotal: 0, pendingPackages: 100 },
      T0 + 3 * MINUTE,
    );
    // The ratio is undefined with a zero denominator; backlog above target is
    // what makes that undefined ratio mean "nothing is keeping up".
    assert.equal(starved.terms.rate, 1);
  });
});

test("a counter that went backwards is an unknown window, not pressure", () => {
  // Cumulative counters reset when the process does. A negative delta must not
  // be read as a rate at all.
  reset();
  mobilization.update({ demandsCreatedTotal: 500, demandsFulfilledTotal: 400 }, T0);
  const afterRestart = mobilization.update(
    { demandsCreatedTotal: 3, demandsFulfilledTotal: 0, pendingPackages: 0 },
    T0 + 3 * MINUTE,
  );
  assert.equal(afterRestart.terms.rate, 0);
  assert.equal(afterRestart.inputs.createdPerHour, 0);
});

test("creation outrunning fulfilment ramps the rate term between 1.2x and 4x", () => {
  reset();
  mobilization.update({ demandsCreatedTotal: 0, demandsFulfilledTotal: 0 }, T0);
  const doubled = mobilization.update(
    { demandsCreatedTotal: 20, demandsFulfilledTotal: 10 },
    T0 + 5 * MINUTE,
  );
  // A 2:1 ratio sits between the 1.2 floor and the 4 ceiling.
  assert.equal(Number(doubled.terms.rate.toFixed(4)), Number(((2 - 1.2) / 2.8).toFixed(4)));
  assert.equal(doubled.inputs.createdPerHour, 240);
  assert.equal(doubled.inputs.fulfilledPerHour, 120);
});

test("freight surges at double the industry ramp, and both stop at the operator's cap", () => {
  reset();
  mobilization._setLevelForTest(0.25);
  assert.equal(mobilization.getIndustryRamp(), 0.25);
  assert.equal(mobilization.getFreightRamp(), 0.5);

  withConfig({ livingEconomyMobilizationMaxLevel: 0.3 }, () => {
    // MaxLevel is an operator throttle on the whole mobilization, so the
    // doubled freight ramp is subject to it too -- it is not a way around it.
    assert.equal(mobilization.getFreightRamp(), 0.3);
  });
});

test("war-time job scaling interpolates from peacetime down to the floor", () => {
  reset();
  withConfig({ livingEconomyMobilizationWarTimeScaleFactor: 0.1 }, () => {
    mobilization._setLevelForTest(0);
    assert.equal(mobilization.getWarTimeScale(), 1);
    mobilization._setLevelForTest(0.5);
    assert.equal(Number(mobilization.getWarTimeScale().toFixed(4)), 0.55);
    mobilization._setLevelForTest(1);
    assert.equal(Number(mobilization.getWarTimeScale().toFixed(4)), 0.1);
  });
});

test("scaleUp never returns below the base and never above the hard maximum", () => {
  assert.equal(mobilization.scaleUp(10, 3, 0, 100), 10);
  assert.equal(mobilization.scaleUp(10, 3, 0.5, 100), 20);
  assert.equal(mobilization.scaleUp(10, 3, 1, 100), 30);
  // The subsystem's own clamp still wins over the surge.
  assert.equal(mobilization.scaleUp(10, 3, 1, 12), 12);
  // ...but never below the base, even when the hard maximum is under it. A cap
  // the operator configured is not something mobilization may lower.
  assert.equal(mobilization.scaleUp(10, 3, 1, 4), 10);
  // A multiplier under 1 would be a stand-down, which this direction does not do.
  assert.equal(mobilization.scaleUp(10, 0.5, 1, 100), 10);
});

test("scaleDown never returns above the base and never below the hard minimum", () => {
  assert.equal(mobilization.scaleDown(100, 4, 0, 1), 100);
  assert.equal(mobilization.scaleDown(100, 4, 0.5, 1), 63); // 100 - 75*0.5, rounded
  assert.equal(mobilization.scaleDown(100, 4, 1, 1), 25);
  assert.equal(mobilization.scaleDown(100, 4, 1, 50), 50);
  assert.equal(mobilization.scaleDown(100, 4, 1, 500), 100);
  // A divisor under 1 would lengthen the interval; the floor of 1 forbids it.
  assert.equal(mobilization.scaleDown(100, 0.25, 1, 1), 100);
});

test("the six config readers clamp an out-of-range file rather than trusting it", () => {
  reset();
  const clamped = withConfig({
    livingEconomyMobilizationTargetBacklogPackages: 100_000,
    livingEconomyMobilizationFullBacklogPackages: 1,
    livingEconomyMobilizationMaxLevel: 12,
    livingEconomyMobilizationWarTimeScaleFactor: -4,
  }, () => mobilization.getStatus());

  assert.equal(clamped.config.targetBacklogPackages, 500);
  // Full is always at least target + 5, whatever the file says, or the backlog
  // term would have no ramp to normalize across.
  assert.equal(clamped.config.fullBacklogPackages, 505);
  assert.equal(clamped.config.maxLevel, 1);
  assert.equal(clamped.config.warTimeScaleFloor, 0.02);

  const garbage = withConfig({
    livingEconomyMobilizationTargetBacklogPackages: "not a number",
    livingEconomyMobilizationMaxLevel: null,
  }, () => mobilization.getStatus());
  assert.equal(garbage.config.targetBacklogPackages, 30);
  // `null` is NOT unparseable to `Number` -- it is 0 -- so it reaches the clamp
  // rather than the fallback and turns mobilization off entirely. Pinned as it
  // behaves, because a key explicitly set to null in a config file is a live
  // shape and this is the one value in these six where "garbage" and "zero" are
  // the same read.
  assert.equal(garbage.config.maxLevel, 0);
});

test("activations and stand-downs are counted at the halfway mark", () => {
  reset();
  withConfig({
    livingEconomyMobilizationSlewPerMinute: 0.1,
    livingEconomyMobilizationStandDownSlewPerMinute: 0.1,
  }, () => {
    mobilization.update(saturatingInputs(), T0);
    mobilization.update(saturatingInputs(), T0 + 4 * MINUTE);
    assert.equal(mobilization.getStatus().metrics.activations, 0);
    mobilization.update(saturatingInputs(), T0 + 6 * MINUTE);
    assert.equal(mobilization.getStatus().metrics.activations, 1);

    mobilization.update({ pendingPackages: 0 }, T0 + 16 * MINUTE);
    const status = mobilization.getStatus();
    assert.equal(status.metrics.standDowns, 1);
    assert.equal(status.metrics.activations, 1);
  });
});

test("time spent at full mobilization is accumulated, and the clock starts once", () => {
  reset();
  withConfig({ livingEconomyMobilizationSlewPerMinute: 1 }, () => {
    mobilization.update(saturatingInputs(), T0);
    mobilization.update(saturatingInputs(), T0 + MINUTE);
    const first = mobilization.getStatus();
    assert.equal(first.level, 1);
    assert.equal(first.fullSinceMs, T0 + MINUTE);

    mobilization.update(saturatingInputs(), T0 + 3 * MINUTE);
    const later = mobilization.getStatus();
    // The window it was full for, not the window since the run started.
    assert.equal(later.metrics.msAtFullLevel, 3 * MINUTE);
    assert.equal(later.fullSinceMs, T0 + MINUTE, "still the same rise, not a new one");

    mobilization.update({ pendingPackages: 0 }, T0 + 4 * MINUTE);
    assert.equal(mobilization.getStatus().fullSinceMs, null);
  });
});
