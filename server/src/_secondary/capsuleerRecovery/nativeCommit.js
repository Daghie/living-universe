"use strict";

// A prepared destruction is a committed request to remove THIS original hull.
// Restart finishes that request; missing scene projection alone proves nothing.
// The exact rolled wreck stays inaccessible until the native custody fence and
// confirmation succeed, so replay cannot reroll drops or restore looted items.
function createNativeDestructionCommit(d) {
  return function commit(row, nowMs) {
    if (!row.evidence.wreck || !Array.isArray(row.evidence.wreckItems)) return false;
    const hull = d.live(row) || d.stored(row);
    if (hull && (Number(hull.itemID || hull.entityID) !== row.sourceEntityID ||
        hull.livingUniverseActorID && hull.livingUniverseActorID !== row.pilot.pilotID ||
        hull.capsuleerIssueToken && hull.capsuleerIssueToken !== row.pilot.issueToken)) {
      throw Error("CAPSULEER_NATIVE_REMOVAL_OWNER_COLLISION");
    }
    if (d.remove(row, nowMs) !== true) return false;
    if (d.wreck(row) !== true || d.dropHull(row) !== true) return false;
    return d.flush(row) === true;
  };
}

module.exports = { createNativeDestructionCommit };
