"use strict";

// Phantom bids: the read model the Monitor shows (plan section 0.7). Pure and on-request; the
// Monitor caches it for a minute with the market snapshot it travels in (schemaVersion 3).

function buildPhantomBlock({ scheduler, ledger, state, policy, universe, nowMs, serviceRunning = true }) {
  const status = scheduler.status();
  const summary = scheduler.summary();
  const budget = ledger.snapshot(nowMs);
  const meta = state.getMeta();
  const rowsLiveVisible = !meta.killSwitchEngaged && !meta.worldHalted;
  return {
    enabled: policy.enabled === true,
    state: status.state,
    reason: status.reason,
    activeStations: summary.activeStations,
    activeSystems: summary.activeSystems,
    rowsLive: rowsLiveVisible ? summary.rowsLive : 0,
    stationsTracked: summary.stationsTracked,
    marketSet: scheduler.marketSetSummary(),
    nextRolls: scheduler.nextRolls(10),
    budget,
    classBudget: summary.classes,
    skippedUnpriced: universe && universe.summary ? universe.summary.skippedUnpriced : 0,
    universe: universe && universe.summary ? { ranges: universe.summary.ranges, items: universe.summary.items,
      estimated: universe.summary.estimated || 0 } : null,
    // Counters since this process started, and the size of what is persisted (the Performance probe reads these;
    // the biggest row is the daily ledger, written at every reserve and settle).
    stats: scheduler.stats(),
    // b23 C2 price-follow; { enabled: false } only while the switch is off.
    follow: typeof scheduler.followStatus === "function" ? scheduler.followStatus() : { enabled: false },
    sizes: { dailyRowBytes: JSON.stringify(state.getDaily()).length, metaRowBytes: JSON.stringify(meta).length, stationRecords: summary.stationsTracked },
    worldHalted: meta.worldHalted === true,
    killSwitch: { engaged: meta.killSwitchEngaged === true },
    lastReconcile: meta.lastReconcile || null,
    lastDay: meta.lastDay || null,
    red: {
      worldCeiling: budget.red.worldCeiling,
      onePlayerShare: budget.red.onePlayerShare,
      // Rows still on sale while the service is not running: nobody is watching the caps.
      serviceStoppedWithRows: summary.rowsLive > 0 && rowsLiveVisible &&
        (serviceRunning === false || policy.enabled !== true),
    },
  };
}

module.exports = { buildPhantomBlock };
