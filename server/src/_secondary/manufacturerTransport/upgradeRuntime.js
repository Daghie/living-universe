"use strict";

const { createShipExchange } = require("./shipExchange");

// Cache the small Manufacturer cohort by population identity. No per-tick
// world walk; new population plans invalidate it by replacing the actors map.
function createUpgradeRuntime(d) {
  const exchange = createShipExchange(d);
  let source = null, cohort = [], nextAtMs = 0;
  function refresh() {
    const actors = d.state()?.actors;
    if (actors !== source) {
      source = actors;
      cohort = Object.values(actors || {}).filter(actor => actor.role === "manufacturer");
      nextAtMs = 0;
    }
  }
  function recover(nowMs) {
    refresh();
    for (const actor of cohort) if (actor.manufacturerExchangeIntent) {
      const result = exchange.apply(actor, nowMs);
      if (!result.success) throw Error(result.errorMsg);
    }
  }
  function tick(nowMs) {
    refresh();
    if (nowMs < nextAtMs) return;
    nextAtMs = nowMs + 60_000;
    for (const actor of cohort) {
      const result = exchange.exchange(actor, nowMs);
      if (!result.success && actor.manufacturerExchangeIntent) d.onError?.(result.errorMsg);
    }
  }
  return { recover, tick, exchange };
}

module.exports = { createUpgradeRuntime };
