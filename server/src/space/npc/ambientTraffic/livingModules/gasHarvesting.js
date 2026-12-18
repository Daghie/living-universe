"use strict";

// The gate pauses this module. miningMissionsEnabled separately stops dispatch
// while existing operations keep their cargo and finish delivery/recovery.
module.exports = {
  id: "gasHarvesting", gateKey: "livingUniverseGasHarvestingEnabled", order: 45, tickIntervalMs: 1000,
  consumes: ["livingState"],
  tick({ nowMs }) {
    require("../livingUniverseRuntime").gasHarvesting.tick(nowMs);
  },
};
