"use strict";

// The war-economy mobilization level, from the replacement-demand backlog.
//
// BEFORE THE SUPPLY STAGES ON PURPOSE: a level change here is reflected by every
// cap consumed later in this same pulse. Moving it after them would delay every
// surge by one pulse.

// A pending demand that has gone this long without ANY staging progress -- a
// station orphaned by a cross-version catalog change, a good removed -- must not
// pin the age signal at full pressure forever. It still counts toward the backlog
// term, which is bounded, but stops driving the unbounded age term. Live
// starvation keeps pressure through the backlog and rate terms regardless.
const AGE_SIGNAL_STALE_HORIZON_MS = 4 * 60 * 60 * 1000;

module.exports = {
  id: "mobilization",
  order: 80,
  requires: ["mobilization", "runtimeState", "toFiniteNumber"],

  async run({ port, nowMs, workBudget }) {
    const { runtimeState, toFiniteNumber } = port;
    let pendingPackages = 0;
    let oldestPendingAgeMs = 0;
    let scanned = 0;
    for (const demand of Object.values(runtimeState.replacementDemands || {})) {
      scanned += 1;
      // eslint-disable-next-line no-await-in-loop
      if (scanned % 256 === 0) await workBudget.checkpoint();
      if (!demand || demand.status !== "pending") continue;
      pendingPackages += 1;
      const createdAtMs = toFiniteNumber(demand.createdAtMs, nowMs);
      const lastActivityMs = Math.max(
        createdAtMs,
        toFiniteNumber(demand.lastProgressAtMs, 0),
      );
      if (nowMs - lastActivityMs > AGE_SIGNAL_STALE_HORIZON_MS) continue;
      const ageMs = nowMs - createdAtMs;
      if (ageMs > oldestPendingAgeMs) oldestPendingAgeMs = ageMs;
    }
    port.mobilization.update({
      pendingPackages,
      oldestPendingAgeMs,
      demandsCreatedTotal: toFiniteNumber(
        runtimeState.metrics && runtimeState.metrics.replacementDemandsCreated,
        0,
      ),
      demandsFulfilledTotal: toFiniteNumber(
        runtimeState.metrics && runtimeState.metrics.replacementDemandsFulfilled,
        0,
      ),
    }, nowMs);
  },
};
