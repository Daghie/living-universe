"use strict";

// Wormhole lifetimes, mass and the labels a pilot reads off one.
//
// The 5,193-line wormhole tree had no unit test at all, and the sharpest thing
// in it was arithmetic: the operator's `wormholeLifetimeScale` was clamped in
// four separately written copies, one per spawn path, and the two respawn
// delays in two and four more. Nothing failed when a copy drifted -- every
// caller stays inside its own copy's bounds -- so the drift would only ever
// show up as one kind of wormhole outliving another.
//
// Those copies are now one reader each (`resolveScaledLifetimeMinutes`,
// `getStaticRespawnDelayMs`, `getWanderingRespawnDelayMs`) and this file is the
// oracle for them, including a case that fails if a second copy is ever
// written back into the file.
//
// Everything below runs without the static universe: the mass and age
// arithmetic takes a plain pair object, and the presentation labels take
// numbers. Spawning a real pair needs the SDE and stays in the verify suite.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const config = require(path.join(repoRoot, "server/src/config"));
const presentation = require(path.join(
  repoRoot,
  "server/src/services/exploration/wormholes/wormholePresentation",
));
const wormholes = require(path.join(
  repoRoot,
  "server/src/services/exploration/wormholes/wormholeRuntime",
));

const RUNTIME_SOURCE_PATH = path.join(
  repoRoot,
  "server/src/services/exploration/wormholes/wormholeRuntime.js",
);
const { _testing } = wormholes;
const T0 = 1_700_000_000_000;
const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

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

test("every config read this file pins has exactly one copy in the runtime", () => {
  // The parity case. Four copies of the lifetime clamp is what this module was
  // filed for, and a fifth would be written by somebody adding a spawn path
  // and copying the line above it -- which is how the first four happened.
  const source = fs.readFileSync(RUNTIME_SOURCE_PATH, "utf8");
  for (const key of [
    "wormholeLifetimeScale",
    "wormholeStaticRespawnDelaySeconds",
    "wormholeWanderingRespawnDelaySeconds",
  ]) {
    const copies = source.split(`config.${key}`).length - 1;
    assert.equal(
      copies, 1,
      `config.${key} is read ${copies} times; route the new one through the ` +
      "existing reader rather than writing the clamp out again",
    );
  }
});

test("the lifetime scale is a multiplier with a floor, never zero", () => {
  withConfig({ wormholeLifetimeScale: 2 }, () => {
    assert.equal(_testing.getWormholeLifetimeScale(), 2);
  });
  // A `0` in the config file would otherwise expire every hole the instant it
  // spawned, and a negative one would spawn it already expired.
  withConfig({ wormholeLifetimeScale: 0 }, () => {
    assert.equal(_testing.getWormholeLifetimeScale(), 0.0001);
  });
  withConfig({ wormholeLifetimeScale: -5 }, () => {
    assert.equal(_testing.getWormholeLifetimeScale(), 0.0001);
  });
  withConfig({ wormholeLifetimeScale: "nonsense" }, () => {
    assert.equal(_testing.getWormholeLifetimeScale(), 1);
  });
});

test("a scaled lifetime is at least a minute, whatever the numbers say", () => {
  withConfig({ wormholeLifetimeScale: 1 }, () => {
    assert.equal(_testing.resolveScaledLifetimeMinutes(960), 960);
    // The authored minutes fall back to the type's own when the slot or the
    // profile did not say.
    assert.equal(_testing.resolveScaledLifetimeMinutes(undefined, 480), 480);
    assert.equal(_testing.resolveScaledLifetimeMinutes(0, 480), 1, "an authored zero is floored, not defaulted");
    // `null` is 0 to `Number`, not unparseable, so it reaches the floor rather
    // than the fallback -- an authored `null` is a one-minute hole, not a
    // default one. Pinned as it behaves; the spawn paths all pass an authored
    // field or `undefined`, never `null`.
    assert.equal(_testing.resolveScaledLifetimeMinutes(null, 480), 1);
  });

  withConfig({ wormholeLifetimeScale: 0.5 }, () => {
    assert.equal(_testing.resolveScaledLifetimeMinutes(960), 480);
    assert.equal(_testing.resolveScaledLifetimeMinutes(15), 8, "rounded, not truncated");
  });

  withConfig({ wormholeLifetimeScale: 0.0001 }, () => {
    // The floor on the result is the other half of the same protection: a
    // scale small enough to round to zero still leaves a hole worth jumping.
    assert.equal(_testing.resolveScaledLifetimeMinutes(960), 1);
  });

  withConfig({ wormholeLifetimeScale: 3 }, () => {
    assert.equal(_testing.resolveScaledLifetimeMinutes(960), 2_880);
  });
});

test("the respawn delays are seconds, clamped at zero, defaulting to a minute", () => {
  withConfig({ wormholeStaticRespawnDelaySeconds: 120 }, () => {
    assert.equal(_testing.getStaticRespawnDelayMs(), 120_000);
  });
  withConfig({ wormholeStaticRespawnDelaySeconds: -30 }, () => {
    assert.equal(_testing.getStaticRespawnDelayMs(), 0, "immediate, never in the past");
  });
  withConfig({ wormholeStaticRespawnDelaySeconds: "nonsense" }, () => {
    assert.equal(_testing.getStaticRespawnDelayMs(), 60_000);
  });

  withConfig({ wormholeWanderingRespawnDelaySeconds: 900 }, () => {
    assert.equal(_testing.getWanderingRespawnDelayMs(), 900_000);
  });
  withConfig({ wormholeWanderingRespawnDelaySeconds: 0 }, () => {
    assert.equal(_testing.getWanderingRespawnDelayMs(), 0);
  });
});

// A pair as the spawn paths build one, with only the fields the mass and age
// arithmetic reads.
function pair(overrides = {}) {
  return {
    pairID: 1,
    kind: "static",
    state: "active",
    createdAtMs: T0,
    expiresAtMs: T0 + 16 * HOUR,
    collapseAtMs: 0,
    totalMass: 1_000_000_000,
    remainingMass: 1_000_000_000,
    massRegeneration: 0,
    maxJumpMass: 300_000_000,
    lastMassStateAtMs: T0,
    massRegenRemainder: 0,
    ...overrides,
  };
}

test("a jump takes its ship's mass out of the hole", () => {
  const hole = pair();
  assert.equal(_testing.applyJumpMassConsumption(hole, 250_000_000, T0 + 1_000), 750_000_000);
  assert.equal(hole.lastMassStateAtMs, T0 + 1_000);
  // A hole cannot go below empty, however heavy the last ship through was.
  assert.equal(_testing.applyJumpMassConsumption(hole, 10_000_000_000, T0 + 2_000), 0);
});

test("an unlimited hole is never spent", () => {
  // The family-estate connections are permanent: they exist so an estate is
  // always reachable, which a mass limit would quietly undo.
  const permanent = pair({ unlimitedMass: true, totalMass: 5_000 });
  assert.equal(_testing.applyJumpMassConsumption(permanent, 4_000_000_000, T0), 5_000);
  assert.equal(_testing.resolveWormholeSize(permanent, T0 + DAY), 1.0);
});

test("a ship too heavy for the hole is refused, and an unrestricted hole refuses nobody", () => {
  assert.equal(_testing.exceedsShipMassLimit(pair(), 299_000_000), false);
  assert.equal(_testing.exceedsShipMassLimit(pair(), 300_000_001), true);
  assert.equal(
    _testing.exceedsShipMassLimit(pair({ unrestrictedShipMass: true }), 4_000_000_000),
    false,
  );
  // A hole with no authored limit is not a hole with a limit of zero.
  assert.equal(_testing.exceedsShipMassLimit(pair({ maxJumpMass: 0 }), 4_000_000_000), false);
});

test("mass regenerates over a day, and the fraction is carried rather than lost", () => {
  const regenerating = pair({
    totalMass: 1_000_000_000,
    remainingMass: 0,
    massRegeneration: 500_000_000,
  });
  // Projection is a read: it says what the hole would have without writing it.
  assert.equal(_testing.projectRemainingMass(regenerating, T0 + DAY), 500_000_000);
  assert.equal(regenerating.remainingMass, 0, "projecting changed nothing");

  _testing.applyMassRegeneration(regenerating, T0 + DAY / 2);
  assert.equal(regenerating.remainingMass, 250_000_000);

  // Two half-regenerations in a row are worth one whole one; the remainder
  // exists so a hole ticked often does not regenerate more slowly than one
  // ticked rarely.
  const stepped = pair({ totalMass: 1_000_000_000, remainingMass: 0, massRegeneration: 3 });
  for (let step = 1; step <= 3; step += 1) {
    _testing.applyMassRegeneration(stepped, T0 + (DAY / 3) * step);
  }
  assert.equal(stepped.remainingMass, 3);
});

test("regeneration stops at full and never overshoots", () => {
  const full = pair({ remainingMass: 999_999_999, massRegeneration: 1_000_000_000 });
  _testing.applyMassRegeneration(full, T0 + DAY);
  assert.equal(full.remainingMass, 1_000_000_000);
  assert.equal(full.massRegenRemainder, 0);
});

test("a hole with no regeneration authored stays where the last jump left it", () => {
  const spent = pair({ remainingMass: 100, massRegeneration: 0 });
  _testing.applyMassRegeneration(spent, T0 + 10 * DAY);
  assert.equal(spent.remainingMass, 100);
});

test("age reports what a scanner would say about how long is left", () => {
  const hole = pair({ createdAtMs: T0, expiresAtMs: T0 + 2 * DAY });
  assert.equal(_testing.resolveWormholeAge(hole, T0), 0, "more than a day");
  assert.equal(_testing.resolveWormholeAge(hole, T0 + DAY + HOUR), 1, "less than a day");
  assert.equal(_testing.resolveWormholeAge(hole, T0 + 2 * DAY - 3 * HOUR), 2, "less than four hours");
  assert.equal(_testing.resolveWormholeAge(hole, T0 + 2 * DAY - HOUR / 2), 3, "less than an hour");
  assert.equal(_testing.resolveWormholeAge(hole, T0 + 10 * DAY), 3, "past its expiry, still shown as dying");

  // A collapsing hole reads as lingering whatever its clock said.
  assert.equal(
    _testing.resolveWormholeAge(pair({ state: "collapsing", collapseAtMs: T0 + 60_000 }), T0),
    4,
  );
  // A permanent connection has no age to report.
  assert.equal(_testing.resolveWormholeAge(pair({ persistent: true }), T0 + 10 * DAY), 0);
});

test("size is the three-step stability a pilot sees, not a continuous ratio", () => {
  assert.equal(_testing.resolveWormholeSize(pair(), T0), 1.0);
  assert.equal(_testing.resolveWormholeSize(pair({ remainingMass: 900_000_000 }), T0), 0.7);
  assert.equal(_testing.resolveWormholeSize(pair({ remainingMass: 400_000_000 }), T0), 0.4);
  assert.equal(_testing.resolveWormholeSize(pair({ totalMass: 0 }), T0), 1.0);
});

test("the ship-mass category brackets follow the mass, not the hole's name", () => {
  assert.equal(_testing.resolveMaxShipMassCategory(20_000_000), 1);
  assert.equal(_testing.resolveMaxShipMassCategory(20_000_001), 2);
  assert.equal(_testing.resolveMaxShipMassCategory(300_000_000), 2);
  assert.equal(_testing.resolveMaxShipMassCategory(300_000_001), 3);
  assert.equal(_testing.resolveMaxShipMassCategory(1_500_000_000), 3);
  assert.equal(_testing.resolveMaxShipMassCategory(1_500_000_001), 4);
});

test("the labels the client shows are the ones the numbers mean", () => {
  // These strings are read by a player deciding whether to take a battleship
  // through, so they are checked as text rather than as codes.
  assert.equal(presentation.resolveAgeLabel(0), "More Than 1 Day Remaining");
  assert.equal(presentation.resolveAgeLabel(3), "Less Than 1 Hour Remaining");
  assert.equal(presentation.resolveAgeLabel(4), "Lingering");
  assert.equal(presentation.resolveStabilityLabel(1), "Stability Not Disrupted");
  assert.equal(presentation.resolveStabilityLabel(0.7), "Stability Reduced");
  assert.equal(presentation.resolveStabilityLabel(0.4), "Stability Critically Disrupted");
  assert.equal(presentation.resolveShipMassLabel(1), "Only The Smallest Ships Can Enter");
  assert.equal(presentation.resolveShipMassLabel(4), "Very Large Ships Can Enter");
  assert.equal(presentation.resolveShipMassLabel(99), "Unknown Ship Restriction");
  assert.equal(presentation.resolveInfoWindowClassLabel(6), "Deadly Unknown Space");
  assert.equal(presentation.resolveInfoWindowClassLabel(12), "Thera");
  assert.equal(presentation.resolveInfoWindowClassLabel(99), "Class 99");
  // The jump message and the info window disagree deliberately: a C5 is "deep
  // unknown" on the way in and "dangerous unknown" once you read the window.
  assert.equal(presentation.resolveJumpClassLabel(5), "Deep Unknown Space");
  assert.equal(presentation.resolveInfoWindowClassLabel(5), "Dangerous Unknown Space");
  // An unlisted class falls back to the info-window label rather than to "Space".
  assert.equal(presentation.resolveJumpClassLabel(18), "Drifter Space");
});

test("a presentation snapshot is the labels for one hole, in one read", () => {
  const snapshot = presentation.buildWormholePresentationSnapshot({
    otherSolarSystemClass: 6,
    wormholeAge: 3,
    wormholeSize: 0.4,
    maxShipJumpMass: 2,
  });
  assert.deepEqual(snapshot, {
    classID: 6,
    classLabel: "Deadly Unknown Space",
    jumpClassLabel: "Deep Unknown Space",
    ageState: 3,
    ageLabel: "Less Than 1 Hour Remaining",
    sizeRatio: 0.4,
    stabilityLabel: "Stability Critically Disrupted",
    maxShipJumpMass: 2,
    shipMassLabel: "Up To Medium Ships Can Enter",
  });
  // Called with nothing at all it still answers, because the client asks
  // before the endpoint has been scanned.
  assert.equal(
    presentation.buildWormholePresentationSnapshot().stabilityLabel,
    "Stability Not Disrupted",
  );
});
