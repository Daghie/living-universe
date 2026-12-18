"use strict";

// Exotic materials (#261/#262): the only materials that genuinely spawn.
// Datacores, decryptors, each pirate's own NET Resonator and the two orphaned
// rig salvage types accrue slowly, capped and receipted at one authorized base
// per faction; real haulers move them on. Runs after the mineral-reserve stage,
// which advances the online usage clock this stage reads.
const path = require("path");

module.exports = {
  id: "exoticAccrual",
  order: 95,
  requires: ["getCorporationStockLedger", "getPilotProductionUsage", "runtimeState", "reviewMiningRefitRequests"],

  async run({ port, nowMs, livingState, workBudget }) {
    await port.reviewMiningRefitRequests(livingState, nowMs, workBudget);
    return require(path.join(__dirname, "../livingExoticMaterials")).runStage({
      ledger: port.getCorporationStockLedger(),
      usage: port.getPilotProductionUsage(),
      state: port.runtimeState, livingState,
      nowMs,
      reportFailure: port.reportFailure,
    });
  },
};
