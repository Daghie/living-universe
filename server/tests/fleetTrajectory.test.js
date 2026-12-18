"use strict";

// Where the fleet ends up, asserted.
//
// allianceFcFleet.test.js checks what the supervisor posted. Nothing checked
// what happened next: the on-grid test stages real hulls and drives the
// supervisor but never ticks the engine, and the only thing that measured
// positions printed seven numbers to a console for a human to eyeball. Two
// sessions in a row changed supervisor behaviour, ran the fast lane green, and
// handed back "I have not flown this".
//
// This flies it. server/scripts/flightHarness.js stages the FC's mixed duel
// off authored fits, ticks the real runtime on a fixed simulated step, drives
// the supervisor on its own cadence, and reports where every fleet ended up;
// scripts/profileFleetTick.js prints that same report. Two adapters, one
// harness -- the console one for a human asking "how did it look", this one
// for the question "did it change".
//
// WHAT IS PINNED AND WHY. Nothing here is exact, because the fight is not
// repeatable to the metre or the hull. What survives from flight to flight is
// how each fleet is *arranged* and who is left standing: the k/n arrangement
// numbers hold within one hull, the hull counts within one, and where the two
// sides ended up relative to each other within 12%. Those are the goldens.
// Distances inside a fleet do not hold -- see the tolerance note below -- so
// they are recorded and printed but asserted only as a corridor. A regression
// worth catching moves all of this by multiples: a fleet that stops flying,
// re-balls onto one point, or gets wiped is nowhere near a one-hull drift. A
// diff is a question, not a verdict.
//
// The arrangement numbers are only asserted on fleets big enough to carry
// them. A share over one or two hulls steps further than the band on a single
// hull's noise -- see helpers/fleetArrangement.js -- so four of the eight
// fleets contribute hull counts and spacing here but no share comparison.
//
// RE-RECORD with PRINT_GOLDENS=1:
//   cd server && node --env-file=tests/world.env --test tests/fleetTrajectory.test.js
// That prints one flight in the goldens format. Fly it three or four times and
// centre each number across the runs rather than pasting one of them, or the
// bands end up hung off whichever flight you happened to take -- the shipped
// file was centred across four. Then say in the changelog which numbers moved
// and why.
//
// WORLD LANE ONLY. It needs the generated universe to build a scene and about
// fifteen seconds to fly it, so `npm --prefix server run test:world`. The fast
// lane skips it and says so.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const { flyScenario } = require(path.join(repoRoot, "server/scripts/flightHarness"));

const GOLDENS_PATH = path.join(__dirname, "fleetTrajectory.goldens.json");
const goldens = JSON.parse(fs.readFileSync(GOLDENS_PATH, "utf8"));

// 900 ticks at 100 ms is 90 seconds of flight: long enough for both sides to
// close, form and start shooting, short enough to stay inside the world lane's
// budget.
const TICKS = 900;
const SIM_STEP_MS = 100;

// How far a metre number may drift from its recording before the case calls
// it a change.
//
// Where the two sides ended up relative to each other is the steady number --
// every recorded flight, idle box or loaded, inside 12% of the same figure --
// so it gets a real band.
const SEPARATION_TOLERANCE = 0.4;

// Spacing *inside* a fleet does not get one, and the reason is worth knowing
// before anyone tries to add it back: the NPC behaviour loop is budgeted in
// *real* milliseconds -- three controllers or 2 ms of wall clock per tick,
// whichever runs out first (NPC_BEHAVIOR_TICK_BUDGET_MS in npcBehaviorLoop.js). Simulated time is fixed
// here, but how many hulls get to think inside each of those ticks is not, so
// the same flight thinks less on a busy machine and its hulls end up further
// apart. One fleet's median nearest-neighbour distance recorded 420 m alone
// and 1.8-2.5 km with the rest of the world lane running beside it: six times,
// with nothing changed. A band that survives that is a band that would survive
// the regression too.
//
// So the recording below is kept for a human to read -- PRINT_GOLDENS shows
// what today's flight did next to it -- and what is asserted is the corridor
// no arrangement of a working fleet leaves.
const MIN_FLEET_SPACING_METERS = 100;
const MAX_FLEET_SPACING_METERS = 30_000;

// Shell occupancy, band adherence and melee containment are all "how many of
// this fleet's hulls", over two or three hulls. One hull is 0.334 and that is
// also the observed run-to-run swing, so the band is one hull plus a little --
// tight enough that two hulls changing their minds fails.
const SHARE_TOLERANCE = 0.4;

// Which fleets that band can actually be applied to. A share over n hulls
// moves in steps of 1/n, and on a small enough fleet that step is wider than
// the band, so one hull changing its mind reads as a regression -- which is
// what made this file intermittently red on side B's cruiser brawlers, a fleet
// recorded at one hull whose shell occupancy is 1 or 0 and nothing else. The
// rule and its own tests are in helpers/fleetArrangement.js.
const { isArrangementMeasurable } = require(
  path.join(__dirname, "helpers", "fleetArrangement"),
);

// Combat kills hulls, and which fleet loses one is not the same every flight.
const HULL_TOLERANCE = 1;

function round(value, places = 3) {
  return Number.isFinite(value) ? Number(value.toFixed(places)) : value;
}

function distance(a, b) {
  if (!a || !b) return null;
  return Math.sqrt(((a.x - b.x) ** 2) + ((a.y - b.y) ** 2) + ((a.z - b.z) ** 2));
}

// One flight, shared by every case: staging and flying the duel is the whole
// cost of this file and it is the same duel each time.
let flown = null;

function fly() {
  if (flown) return flown;
  const report = flyScenario({
    scenario: "fcDuel",
    ticks: TICKS,
    simStepMs: SIM_STEP_MS,
  });
  const stage = report.stage;
  const groups = new Map(stage.groups.map((group) => [group.label, group]));
  flown = { report, stage, groups };
  return flown;
}

function observedGoldens(stage) {
  return {
    fleetCount: stage.groups.length,
    sideSeparationMeters: round(sideSeparation(stage.groups), 0),
    groups: stage.groups.map((group) => ({
      label: group.label,
      hulls: group.memberIDs.length,
      fcAlive: group.fcAlive,
      nearestNeighbourMedianMeters: round(group.spacing.nearestNeighbour.medianMeters, 0),
      shellOccupancy: round(group.spacing.shellOccupancy),
      bandAdherence: round(group.spacing.bandAdherence),
      meleeContainment: round(group.spacing.meleeContainment),
    })),
  };
}

// The two sides, centre to centre. The duel stages them apart and the fleets
// close; this is the one number that says whether anything flew at all.
function sideSeparation(groups) {
  const centres = [0, 1].map((sideIndex) => {
    const sideGroups = groups.filter(
      (group) => group.sideIndex === sideIndex && group.centroid,
    );
    if (sideGroups.length === 0) return null;
    return sideGroups.reduce((sum, group) => ({
      x: sum.x + (group.centroid.x / sideGroups.length),
      y: sum.y + (group.centroid.y / sideGroups.length),
      z: sum.z + (group.centroid.z / sideGroups.length),
    }), { x: 0, y: 0, z: 0 });
  });
  return distance(centres[0], centres[1]);
}

function assertShare(actual, expected, what) {
  if (actual === null || expected === null) return;
  assert.ok(
    Math.abs(actual - expected) <= SHARE_TOLERANCE,
    `${what}: recorded ${round(expected)}, measured ${round(actual)} ` +
    `(more than one hull's worth apart)`,
  );
}

function assertWithinTolerance(actual, expected, tolerance, what) {
  if (expected === 0) {
    assert.equal(round(actual, 0), 0, `${what}: recorded 0 m, measured ${round(actual, 0)} m`);
    return;
  }
  const drift = Math.abs(actual - expected) / expected;
  assert.ok(
    drift <= tolerance,
    `${what}: recorded ${round(expected, 0)} m, measured ${round(actual, 0)} m ` +
    `(${Math.round(drift * 100)}% off, tolerance ${Math.round(tolerance * 100)}%)`,
  );
}

test.after(() => {
  if (flown && process.env.PRINT_GOLDENS === "1") {
    console.log("\n=== fleetTrajectory.goldens.json ===");
    console.log(JSON.stringify(observedGoldens(flown.stage), null, 2));
  }
});

test("the duel actually flew: the engine ticked and the supervisor ran", { skip }, () => {
  const { stage } = fly();

  assert.equal(stage.ticks, TICKS, "the harness did not run the ticks it was asked for");
  assert.equal(stage.sceneTicks, TICKS, "count actual scene ticks, not just runtime requests");
  assert.ok(stage.sceneTotalMsPerSceneTick > 0, "the scene ran but its measured work was lost");
  const loop = stage.rows.find((row) => row.label === "mv.entityLoop");
  assert.equal(loop?.calls, TICKS, "the profiler must capture inline phases on every scene tick");
  assert.ok(loop.totalMs > 0);
  const parts = stage.rows.filter((row) => row.label.startsWith("mv.entityLoop."));
  if (process.env.EVEJS_TICK_PROFILE === "1") {
    const modules = parts.find((row) => row.label === "mv.entityLoop.effects");
    const cycles = parts.filter((row) => row.label.startsWith("mv.entityLoop.effects."));
    assert.ok(modules?.totalMs > 0 && modules.totalMs <= loop.totalMs);
    assert.ok(cycles.length > 0, "the engaged fleets completed no timed cycles");
    assert.ok(cycles.reduce((sum, row) => sum + row.totalMs, 0) <= modules.totalMs);
  } else {
    assert.equal(parts.length, 0, "per-host timing must stay off in normal operation");
  }
  // 90 seconds of simulated time at one pass per FC_TICK_MS is 60 passes, and
  // a flight runs 61 now that every clock it reads is the harness's own (high
  // forties before 2026-10-24). A zero is the whole defect this file exists
  // for: a duel that was staged, measured and never steered.
  assert.ok(
    stage.supervisorPasses >= 40,
    `${stage.supervisorPasses} supervisor passes over ${TICKS} ticks: the fleet was not being flown`,
  );
  assert.ok(stage.entities > 0, "nothing on grid after staging the duel");
  assert.ok(
    stage.rows.length > 0,
    "the tick profiler recorded no subsystem work, so the scene was not ticking",
  );
});

test("eight fleets are on grid, one per side, class and role", { skip }, () => {
  const { stage } = fly();

  assert.equal(
    stage.groups.length,
    goldens.fleetCount,
    "the mixed duel is one fleet per side, class and role",
  );
  const labels = stage.groups.map((group) => group.label);
  assert.deepEqual(
    labels.slice().sort(),
    goldens.groups.map((group) => group.label).sort(),
    "the set of fleets changed",
  );
});

test("the two sides moved off the separation they were staged at", { skip }, () => {
  const { stage } = fly();
  const measured = sideSeparation(stage.groups);

  assert.ok(measured !== null, "neither side has a position, so nothing can be measured");
  // Staged at 10 km and measured wider: the snipers back off toward their own
  // engagement range and drag their side's centre with them. The direction is
  // not the point -- a fleet that is still sitting on its spawn separation
  // never flew, and that is what this catches.
  assert.ok(
    Math.abs(measured - stage.stagedSeparationMeters) > 1_000,
    `the sides are ${Math.round(measured)} m apart and were staged ` +
    `${stage.stagedSeparationMeters} m apart: nobody flew anywhere`,
  );
  assertWithinTolerance(
    measured,
    goldens.sideSeparationMeters,
    SEPARATION_TOLERANCE,
    "side separation after the flight",
  );
});

test("every fleet ends the flight arranged the way it was recorded", { skip }, () => {
  const { groups } = fly();

  for (const golden of goldens.groups) {
    const group = groups.get(golden.label);
    assert.ok(group, `${golden.label}: no such fleet on grid`);

    // Hull counts are survivorship. Which fleet loses a hull moves between
    // flights, so one either way is noise and two is a fight that went
    // differently. Side B's cruiser brawlers are down to their last hull in
    // the recording and sometimes lose it, which is why this is a band and not
    // a floor.
    assert.ok(
      Math.abs(group.memberIDs.length - golden.hulls) <= HULL_TOLERANCE,
      `${golden.label}: ${group.memberIDs.length} hulls left, recorded ${golden.hulls}`,
    );
    assert.equal(
      group.fcAlive,
      golden.fcAlive,
      `${golden.label}: commander ${group.fcAlive ? "alive" : "dead"}, recorded the opposite`,
    );

    // A fleet with nothing left has no arrangement to compare, and neither
    // does one small enough that a single hull moves its shares further than
    // the band -- the hull count above already calls that fleet's composition
    // noise, and its arrangement is measured on the same noise. Today that is
    // the fleets recorded at one and two hulls; the rule is stated in terms of
    // SHARE_TOLERANCE so it follows the band if the band is ever re-recorded.
    if (!isArrangementMeasurable(group.memberIDs.length, SHARE_TOLERANCE)) continue;

    // The arrangement numbers, each within one hull's worth of its
    // recording. A null is "this fleet had no live target to measure a radius
    // against when the flight ended", which happens to a fleet whose called
    // target died late; there is nothing to compare it with.
    assertShare(
      group.spacing.shellOccupancy,
      golden.shellOccupancy,
      `${golden.label}: shell occupancy`,
    );
    assertShare(
      group.spacing.bandAdherence,
      golden.bandAdherence,
      `${golden.label}: band adherence -- how many hulls sit at the range their fits want`,
    );
    assertShare(
      group.spacing.meleeContainment,
      golden.meleeContainment,
      `${golden.label}: melee containment -- how much of the fleet is one group`,
    );

    if (group.memberIDs.length < 2) continue;
    const spacingMeters = group.spacing.nearestNeighbour.medianMeters;
    assert.ok(
      spacingMeters >= MIN_FLEET_SPACING_METERS &&
      spacingMeters <= MAX_FLEET_SPACING_METERS,
      `${golden.label}: hulls sit ${Math.round(spacingMeters)} m from their nearest ` +
      `neighbour, outside ${MIN_FLEET_SPACING_METERS}-${MAX_FLEET_SPACING_METERS} m ` +
      `(recorded ${golden.nearestNeighbourMedianMeters} m on an idle box)`,
    );
  }
});

test("no fleet re-balls: every multi-hull fleet keeps its hulls apart", { skip }, () => {
  const { stage } = fly();

  // Not a golden -- an invariant. Hulls sharing a point is the failure the
  // whole fleet-movement effort exists to prevent, and it should fail on its
  // own terms rather than as a percentage drift off a recording.
  for (const group of stage.groups) {
    if (group.memberIDs.length < 2) continue;
    // A battleship is a few hundred metres long, so 50 m centre to centre is
    // two hulls occupying the same space.
    assert.ok(
      group.spacing.nearestNeighbour.minMeters > 50,
      `${group.label}: two hulls are ${Math.round(group.spacing.nearestNeighbour.minMeters)} m ` +
      "apart -- the fleet has collapsed into a ball",
    );
  }
});
