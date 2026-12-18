"use strict";

// LU hostile-wing hunt: a point-carrying combat wing searches for a player in low/null sec with the
// previous hunt logic (public destinations, including anomalies; its own 250 km sensors) and commits on a
// real sighting. The roll is made on arrival events, so this tick only advances the (few) operations
// already running. On unless livingUniverseGankEnabled is switched off (owner 2 Dec 2026); turning it
// off ends every operation (cleanupDisabled).
module.exports = {
  id: "gank", gateKey: "livingUniverseGankEnabled", order: 47, tickIntervalMs: 2000,
  consumes: ["livingState"],
  tick({ nowMs }) {
    require("../livingUniverseRuntime").gank.tick(nowMs);
  },
  cleanupDisabled({ nowMs }) {
    require("../livingUniverseRuntime").gank.cleanup(nowMs);
  },
};
