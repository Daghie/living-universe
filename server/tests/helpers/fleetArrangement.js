"use strict";

// Whether a fleet's arrangement shares can be compared with a recording.
//
// See fleetArrangementBand.test.js for what this is for and why it exists.

/**
 * True if a fleet of `hullCount` hulls is big enough that its share numbers
 * can drift by less than `shareTolerance`.
 *
 * An arrangement share is k hulls out of n, so the smallest step it can take
 * is one hull's worth, 1/n. Below the tolerance, a hull changing its mind
 * lands inside the band and a real regression still shows; at or above it,
 * every reading is either a pass or a failure with nothing in between, and the
 * assertion is measuring survivorship rather than arrangement.
 */
function isArrangementMeasurable(hullCount, shareTolerance) {
  if (!Number.isFinite(hullCount) || hullCount <= 0) return false;
  if (!Number.isFinite(shareTolerance) || shareTolerance <= 0) return false;
  return (1 / hullCount) < shareTolerance;
}

module.exports = { isArrangementMeasurable };
