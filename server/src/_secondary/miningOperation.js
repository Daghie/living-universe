"use strict";

const CLOSED = new Set(["complete", "cancelled", "lost", "failed"]);

// Finished records remain available to their receipt collector. They no longer
// own ordinary mining's ore, geography, travel or former escort.
function activeMiningOperation(flight) {
  return [flight?.gasExpedition, flight?.knownSpaceIceExpedition, flight?.lowsecExpedition]
    .find(op => op && !CLOSED.has(op.status)) || null;
}

module.exports = { activeMiningOperation };
