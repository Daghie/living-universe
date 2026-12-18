"use strict";

// The numbers that keep a later change from silently re-balling the fleet.
//
// The movement-lane harness records four spacing metrics per group; the live
// eyeball stays the final authority, but these are the regression gate. The
// first harness run captures today's numbers as the baseline, so the metric
// functions themselves have to be trustworthy pure geometry -- every expected
// value here is a worked example computed by hand, not by the code under
// test.
//
//   nearest-neighbour distances     is the group visibly spaced
//   shell occupancy                 is the group all on one orbit shell
//   band adherence                  is each hull inside its own role band
//   lateral spread at arrival       did the group arrive as a front or a column
//   line straightness               is the battle line a line
//   line separation                 did the two lines end up the intended gap apart
//   wing focus                      is a wing of five shooting one ship
//   melee containment               is the brawl one brawl

require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// Most of this file is arithmetic on positions and needs no item registry at all. Only the cases
// that build a fitted hull do, so the hull type IDs are resolved lazily inside `shipHull` and only
// those cases carry `skipWithoutRegistry` -- the module used to resolve them at load and skip
// whole, which cost thirteen passing maths cases on a checkout with no generated reference data.
const skipWithoutRegistry = reference.available ? false : reference.reason;

const repoRoot = path.join(__dirname, "..", "..");
const {
  nearestNeighbourStats,
  shellOccupancy,
  bandAdherence,
  lateralSpreadStats,
  lineStraightnessStats,
  lineSeparationStats,
  wingFocusShare,
  meleeContainment,
  captureFleetSpacingReport,
} = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetSpacingMetrics"),
);
const { resolveFleetSpread } = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetMovementDoctrine"),
);
const { resolveItemByName } = require(
  path.join(repoRoot, "server/src/services/inventory/itemTypeRegistry"),
);

function typeIDForName(name) {
  const resolved = resolveItemByName(name);
  const typeID = Number(resolved && resolved.match && resolved.match.typeID) || 0;
  assert.ok(typeID > 0, `${name} is not in this build's item registry`);
  return typeID;
}

function p(x, y = 0, z = 0) {
  return { x, y, z };
}

test("nearest-neighbour distances on a worked line of three", () => {
  // 0 -- 1000 -- 3000 on one axis: neighbour distances 1000, 1000, 2000.
  const stats = nearestNeighbourStats([p(0), p(1_000), p(3_000)]);
  assert.equal(stats.count, 3);
  assert.equal(stats.minMeters, 1_000);
  assert.equal(stats.medianMeters, 1_000);
  assert.equal(stats.maxMeters, 2_000);
});

test("nearest-neighbour on fewer than two hulls is empty, not a crash", () => {
  assert.equal(nearestNeighbourStats([]).count, 0);
  assert.equal(nearestNeighbourStats([p(5)]).count, 1);
  assert.equal(nearestNeighbourStats([p(5)]).minMeters, 0);
});

test("shell occupancy: four on the shell, one inside, reads 0.8", () => {
  const positions = [
    p(10_000, 0, 0),
    p(0, 10_000, 0),
    p(-10_000, 0, 0),
    p(0, 0, 10_000),
    p(5_000, 0, 0),
  ];
  // Median radius 10000; a 5% band around it holds four of five hulls.
  assert.equal(shellOccupancy(positions, p(0), 0.05), 0.8);
});

test("a perfectly balled group occupies one shell completely", () => {
  const positions = [p(8_000, 0, 0), p(0, 8_000, 0), p(0, 0, 8_000)];
  assert.equal(shellOccupancy(positions, p(0), 0.05), 1);
});

test("band adherence counts each hull against its own band", () => {
  const share = bandAdherence([
    { distanceMeters: 9_000, bandMinMeters: 8_000, bandMaxMeters: 19_000 },
    { distanceMeters: 19_000, bandMinMeters: 8_000, bandMaxMeters: 19_000 },
    { distanceMeters: 40_000, bandMinMeters: 8_000, bandMaxMeters: 19_000 },
  ]);
  assert.ok(Math.abs(share - (2 / 3)) < 1e-9);
});

// The harness's own seam: turn a live scene plus its NPC controllers into the
// four numbers, so profileFleetTick can print them per stage and the first
// run becomes the baseline. Faked scene and controllers, real published fits
// for the band derivation, hand-worked geometry for everything else.

// Resolved on first use rather than at module load, and memoised so a scene of four hulls is two
// registry lookups rather than eight. Every caller sits behind `skipWithoutRegistry`.
let hullTypeIDs = null;
function resolveHullTypeIDs() {
  if (!hullTypeIDs) {
    hullTypeIDs = {
      shipTypeID: typeIDForName("Rokh"),
      blasterTypeID: typeIDForName("Neutron Blaster Cannon II"),
    };
  }
  return hullTypeIDs;
}

function shipHull(itemID, position) {
  const { shipTypeID, blasterTypeID } = resolveHullTypeIDs();
  return {
    itemID,
    kind: "ship",
    nativeNpc: true,
    typeID: shipTypeID,
    fittedItems: [
      { itemID: itemID + 100, typeID: blasterTypeID, locationID: itemID, flagID: 27, online: true },
    ],
    position,
  };
}

function fakeScene(entities) {
  return { dynamicEntities: new Map(entities.map((entity) => [entity.itemID, entity])) };
}

function fakeNpcService(targetsByEntityID = {}) {
  return {
    getControllerByEntityID(entityID) {
      const targetID = targetsByEntityID[entityID];
      return targetID ? { currentTargetID: targetID } : null;
    },
  };
}

test("a scene of duel pairs reads as one shell with known spacing", { skip: skipWithoutRegistry }, () => {
  // Two pairs, each duelling at exactly 10 km, the pairs 50 km apart:
  // every nearest neighbour is 10 km away and every combat radius is 10 km.
  const scene = fakeScene([
    shipHull(9_910_001, p(0, 0, 0)),
    shipHull(9_910_002, p(10_000, 0, 0)),
    shipHull(9_910_003, p(0, 50_000, 0)),
    shipHull(9_910_004, p(10_000, 50_000, 0)),
  ]);
  const report = captureFleetSpacingReport(scene, fakeNpcService({
    9_910_001: 9_910_002,
    9_910_002: 9_910_001,
    9_910_003: 9_910_004,
    9_910_004: 9_910_003,
  }));
  assert.equal(report.count, 4);
  assert.equal(report.nearestNeighbour.minMeters, 10_000);
  assert.equal(report.nearestNeighbour.medianMeters, 10_000);
  assert.equal(report.nearestNeighbour.maxMeters, 10_000);
  assert.equal(report.shellOccupancy, 1, "identical radii are the ball we are fixing");
  assert.equal(report.lateralSpread, null, "no arrival geometry, no arrival metric");
});

test("band adherence in a report counts each hull against its doctrine band", { skip: skipWithoutRegistry }, () => {
  // One pair duels at its own band midpoint, the other at three times its
  // band ceiling: half the group is on-station.
  const probe = shipHull(9_920_001, p(0, 0, 0));
  const { bandMinMeters, bandMaxMeters } = resolveFleetSpread(probe, {}, {});
  const midMeters = Math.round((bandMinMeters + bandMaxMeters) / 2);
  const farMeters = bandMaxMeters * 3;
  const scene = fakeScene([
    shipHull(9_920_001, p(0, 0, 0)),
    shipHull(9_920_002, p(midMeters, 0, 0)),
    shipHull(9_920_003, p(0, 1_000_000, 0)),
    shipHull(9_920_004, p(farMeters, 1_000_000, 0)),
  ]);
  const report = captureFleetSpacingReport(scene, fakeNpcService({
    9_920_001: 9_920_002,
    9_920_002: 9_920_001,
    9_920_003: 9_920_004,
    9_920_004: 9_920_003,
  }));
  assert.equal(report.bandAdherence, 0.5);
});

test("hulls without a target still space, but do not fake combat radii", { skip: skipWithoutRegistry }, () => {
  const scene = fakeScene([
    shipHull(9_930_001, p(0, 0, 0)),
    shipHull(9_930_002, p(10_000, 0, 0)),
    shipHull(9_930_003, p(20_000, 0, 0)),
  ]);
  // Only the first hull has a target; the others are idle.
  const report = captureFleetSpacingReport(scene, fakeNpcService({
    9_930_001: 9_930_002,
  }));
  assert.equal(report.count, 3, "idle hulls still count for spacing");
  assert.equal(report.nearestNeighbour.minMeters, 10_000);
  assert.equal(report.shellOccupancy, 1, "one radius, trivially one shell");
});

test("a member filter scopes the report to one side of a fight", { skip: skipWithoutRegistry }, () => {
  // Same duel-pair scene as above, but reported for one pair only: the other
  // pair 50 km away must not leak into the nearest-neighbour numbers.
  const scene = fakeScene([
    shipHull(9_950_001, p(0, 0, 0)),
    shipHull(9_950_002, p(10_000, 0, 0)),
    shipHull(9_950_003, p(0, 50_000, 0)),
    shipHull(9_950_004, p(2_000, 50_000, 0)),
  ]);
  const report = captureFleetSpacingReport(scene, fakeNpcService({
    9_950_001: 9_950_002,
    9_950_002: 9_950_001,
    9_950_003: 9_950_004,
    9_950_004: 9_950_003,
  }), { memberIDs: [9_950_001, 9_950_002] });
  assert.equal(report.count, 2);
  assert.equal(report.nearestNeighbour.minMeters, 10_000, "the 2 km pair is not ours");
  assert.equal(report.nearestNeighbour.maxMeters, 10_000);
});

test("an empty scene reports zeroes, not a crash", () => {
  const report = captureFleetSpacingReport(fakeScene([]), fakeNpcService());
  assert.equal(report.count, 0);
  assert.equal(report.nearestNeighbour.count, 0);
  assert.equal(report.shellOccupancy, null);
  assert.equal(report.bandAdherence, null);
  assert.equal(report.lateralSpread, null);
});

test("arrival geometry, when the caller has one, yields the lateral spread", { skip: skipWithoutRegistry }, () => {
  const scene = fakeScene([
    shipHull(9_940_001, p(20_000, 2_000, 0)),
    shipHull(9_940_002, p(20_000, -2_000, 0)),
    shipHull(9_940_003, p(20_000, 0, 2_000)),
  ]);
  const report = captureFleetSpacingReport(scene, fakeNpcService(), {
    arrival: { targetPosition: p(0), axis: p(1) },
  });
  assert.equal(report.lateralSpread.rmsMeters, 2_000);
  assert.equal(report.lateralSpread.maxMeters, 2_000);
});

test("lateral spread: a front measures its width, a column measures zero", () => {
  const target = p(0);
  const axis = p(1);
  const front = lateralSpreadStats(
    [p(20_000, 2_000, 0), p(20_000, -2_000, 0), p(20_000, 0, 2_000)],
    target,
    axis,
  );
  assert.equal(front.rmsMeters, 2_000);
  assert.equal(front.maxMeters, 2_000);

  const column = lateralSpreadStats(
    [p(20_000, 0, 0), p(30_000, 0, 0), p(40_000, 0, 0)],
    target,
    axis,
  );
  assert.equal(column.rmsMeters, 0);
});

// The battle line's own numbers. Same arithmetic as the lateral spread, asking
// the opposite question: there, distance off the axis was the good number.

test("line straightness: a formed line reads zero, a collapsed one reads its depth", () => {
  const centre = p(0);
  const axis = p(1);
  const formed = lineStraightnessStats(
    [p(-5_000, 0, 0), p(0, 0, 0), p(5_000, 0, 0)],
    centre,
    axis,
  );
  assert.equal(formed.rmsMeters, 0, "three hulls on the axis are a line");

  const sagging = lineStraightnessStats(
    [p(-5_000, 0, 3_000), p(0, 0, 3_000), p(5_000, 0, 3_000)],
    centre,
    axis,
  );
  assert.equal(sagging.rmsMeters, 3_000, "a line 3 km off its axis is 3 km off");
});

test("line separation is measured centroid to centroid against the intended gap", () => {
  const ours = [p(0, 0, -1_000), p(0, 0, 1_000)];
  const theirs = [p(42_000, 0, -1_000), p(42_000, 0, 1_000)];
  const stats = lineSeparationStats(ours, theirs, 40_000);
  assert.equal(stats.measuredMeters, 42_000);
  assert.equal(stats.intendedMeters, 40_000);
  assert.equal(stats.errorMeters, 2_000);
  assert.equal(stats.errorFraction, 0.05);
});

test("one line and no other is no separation to measure", () => {
  assert.equal(lineSeparationStats([p(0)], [], 40_000), null);
  assert.equal(lineSeparationStats([], [p(0)], 40_000), null);
});

test("wing focus: a wing on one ship reads one, five ways reads a fifth", () => {
  const focused = wingFocusShare([
    { wingIndex: 0, targetID: 77 },
    { wingIndex: 0, targetID: 77 },
    { wingIndex: 0, targetID: 77 },
  ]);
  assert.equal(focused, 1);

  const scattered = wingFocusShare([
    { wingIndex: 0, targetID: 1 },
    { wingIndex: 0, targetID: 2 },
    { wingIndex: 0, targetID: 3 },
    { wingIndex: 0, targetID: 4 },
  ]);
  assert.equal(scattered, 0.25);
});

test("wing focus averages over the wings, and ignores hulls with no lock", () => {
  const share = wingFocusShare([
    { wingIndex: 0, targetID: 10 },
    { wingIndex: 0, targetID: 10 },
    { wingIndex: 0, targetID: 0 },
    { wingIndex: 1, targetID: 20 },
    { wingIndex: 1, targetID: 21 },
  ]);
  // Wing 0 is two of two on one ship; wing 1 is one of two.
  assert.equal(share, 0.75);
  assert.equal(wingFocusShare([]), null);
});

test("melee containment: one brawl reads high, two balls read half", () => {
  const together = meleeContainment(
    [p(0), p(1_000), p(2_000), p(3_000)],
    30_000,
  );
  assert.equal(together, 1);

  // Two packs 400 km apart: the centroid sits between them and nobody is
  // within a melee radius of it.
  const apart = meleeContainment(
    [p(0), p(1_000), p(400_000), p(401_000)],
    30_000,
  );
  assert.equal(apart, 0);
  assert.equal(meleeContainment([], 30_000), null);
});

test("a report carries the line and wing numbers when the caller has them", { skip: skipWithoutRegistry }, () => {
  const scene = fakeScene([
    shipHull(9_960_001, p(-5_000, 0, 0)),
    shipHull(9_960_002, p(0, 0, 0)),
    shipHull(9_960_003, p(5_000, 0, 0)),
  ]);
  const report = captureFleetSpacingReport(scene, fakeNpcService({
    9_960_001: 9_960_003,
    9_960_002: 9_960_003,
    9_960_003: 9_960_001,
  }), {
    line: { lineCenter: p(0), axis: p(1) },
    wingIndexByEntityID: { 9_960_001: 0, 9_960_002: 0, 9_960_003: 0 },
  });
  assert.equal(report.lineStraightness.rmsMeters, 0, "the three hulls are on the axis");
  assert.ok(
    Math.abs(report.wingFocus - (2 / 3)) < 1e-9,
    "two of the three wingmates agree on a target",
  );
  assert.equal(report.meleeContainment, 1);
});
