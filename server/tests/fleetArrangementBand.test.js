"use strict";

// Which fleets are big enough to have their arrangement asserted at all.
//
// fleetTrajectory.test.js pins each fleet's arrangement numbers -- shell
// occupancy, band adherence, melee containment -- against a recording, within
// SHARE_TOLERANCE. Every one of those numbers is a *share*: k hulls out of n,
// so it can only take the values 0, 1/n, 2/n ... 1. Over a small enough fleet
// the gap between two of those values is wider than the tolerance, and then a
// single hull changing its mind is indistinguishable from a regression.
//
// That is not hypothetical -- it is the intermittent failure that kept the
// world lane from producing a verdict:
//
//   side B · Cruiser Brawlers: shell occupancy: recorded 1, measured 0
//
// recorded on a fleet of one hull, where the only two values a share can take
// are 0 and 1.
//
// So the flight case asks this module first. The rule lives here, away from the
// flight, because it is arithmetic about the tolerance rather than anything
// about the duel -- and because a rule that decides what is *not* asserted
// deserves to be asserted itself.
//
// Fast lane: no world, no flight, just the arithmetic.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { isArrangementMeasurable } = require(
  path.join(__dirname, "helpers", "fleetArrangement"),
);

// The tolerance fleetTrajectory.test.js ships, and the reasoning it ships with:
// "One hull is 0.334 and that is also the observed run-to-run swing, so the
// band is one hull plus a little". 0.334 is one hull of three, so three hulls
// is the fleet the tolerance was sized against.
const SHIPPED_SHARE_TOLERANCE = 0.4;

test("a fleet down to one hull has no arrangement worth asserting", () => {
  // A share over one hull is 1 or 0 with nothing in between, so the whole
  // range of the measurement is wider than the band.
  assert.equal(isArrangementMeasurable(1, SHIPPED_SHARE_TOLERANCE), false);
});

test("a two-hull fleet has none either: half a fleet is outside the band", () => {
  // Four of the eight recorded fleets are two hulls, and one of them losing a
  // hull moves every share it reports by 0.5 -- past a band of 0.4 on noise
  // the hull-count check already forgives. This is the same failure as the one
  // above, waiting on a different fleet.
  assert.equal(isArrangementMeasurable(2, SHIPPED_SHARE_TOLERANCE), false);
});

test("three hulls is the smallest fleet the shipped band was sized for", () => {
  // One hull of three is 0.334, and the band is 0.4: a hull either way fits
  // inside it, which is exactly what the tolerance was chosen to allow.
  assert.equal(isArrangementMeasurable(3, SHIPPED_SHARE_TOLERANCE), true);
});

test("widening the band lets smaller fleets back in", () => {
  // The floor is not the number three; it is wherever one hull's worth stops
  // fitting inside the band. Re-record fleetTrajectory with a band of 0.6 and
  // a two-hull fleet -- one hull is 0.5 of it -- is measurable again. This is
  // what stops the rule and the tolerance drifting apart.
  assert.equal(isArrangementMeasurable(2, 0.6), true);
  assert.equal(isArrangementMeasurable(1, 0.6), false);
});
