"use strict";

// LU Monitor read model for exotic supply (#261/#262). A pure summary of the
// economy's invention counters and the faction-stock exotic source rows, so the
// live bridge and the offline gamestore reader produce the same answer.

const num = value => Number.isFinite(Number(value)) ? Number(value) : 0;

function summarize(metrics = {}, factionStock = {}) {
  const lanes = (Array.isArray(factionStock?.exoticSources) ? factionStock.exoticSources : [])
    .filter(row => row && num(row.factionID) > 0)
    .map(row => ({
      factionID: num(row.factionID), lane: String(row.lane || ""), stationID: num(row.stationID),
      generated: num(row.generated), discarded: Math.round(num(row.discarded) * 100) / 100,
      serial: num(row.serial), reason: String(row.lastReason || ""),
      ratePerDay: Math.round(num(row.lastRatePerDay) * 1000) / 1000, cap: num(row.lastCap), held: num(row.lastHeld),
      quarantinedToken: row.quarantinedToken ? String(row.quarantinedToken) : null,
    }))
    .sort((left, right) => left.factionID - right.factionID || left.lane.localeCompare(right.lane));
  return {
    invention: {
      started: num(metrics.industryInventionJobsStarted),
      succeeded: num(metrics.industryInventionSucceeded),
      failed: num(metrics.industryInventionFailed),
      deferred: num(metrics.industryInventionDeferred),
      copyRunsCreated: num(metrics.industryInventionCopyRunsCreated),
      premiumHullDeferred: num(metrics.industryPremiumHullDeferred),
    },
    lanes,
    generated: lanes.reduce((sum, row) => sum + row.generated, 0),
    quarantined: lanes.filter(row => row.quarantinedToken).length,
  };
}

module.exports = { summarize };
