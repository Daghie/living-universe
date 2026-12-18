"use strict";

// One station per solar system (owner order 26/28 Nov): the one-time move of seed rows onto each system's main station
// (factionMarkets/mainStationMove.js, shared with the phantom scheduler start; whichever runs first does it).
// Nothing here touches player orders.

const { runShared } = require("../../../../_secondary/factionMarkets/mainStationMove");
const { marketDaemonClient } = require("../../../../services/market/marketDaemonClient");
const log = require("../../../../utils/logger");

module.exports = {
  id: "mainStationMove",
  order: 18,
  requires: ["runtimeState"],

  async run({ nowMs, workBudget }) {
    await runShared({
      call: (method, params) => {
        const call = () => marketDaemonClient.call(method, params);
        return workBudget && typeof workBudget.waitFor === "function" ? workBudget.waitFor("main-station-move", call) : call();
      },
      nowMs, log,
    });
  },
};
