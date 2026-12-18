"use strict";

// A wing sent home while it is still travelling to its next belt carries the
// ore of the belt it finished. The hop reopened the cargo record (completedAtMs
// 0, siteSequence counting the hop) because the new belt was still to be worked. Abandoning
// the hop closes the record again, so the home deposit can credit the order and
// ordinary duty does not keep mining into it.
function settleAbandonedHop(flight, nowMs) {
  const manifest = flight?.miningManifest;
  if (flight?.family !== "miner" || !(manifest?.siteSequence > 0) || manifest.completedAtMs > 0 ||
      !(manifest.ore || []).some(row => Number(row.quantity) > 0)) return false;
  manifest.completedAtMs = Number(nowMs) || 1;
  delete manifest.siteTravelPending;
  delete flight.miningSiteTransition;
  return true;
}

module.exports = { settleAbandonedHop };
