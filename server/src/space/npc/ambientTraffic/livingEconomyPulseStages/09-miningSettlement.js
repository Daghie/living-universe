"use strict";

// Ore that miners have landed gets credited to the corporation that owns it.

module.exports = {
  id: "miningSettlement",
  order: 90,
  requires: ["processPendingMiningDeposits", "getCorporationStockLedger", "catalog", "getStockRow", "adjustStock", "adjustStocks", "commitFactionSource", "runtimeState",
    "getStockInputPlan", "reportFailure", "demandCoverage", "planStockInputs", "industry", "workforce",
    // The borrowed demandCoverage stage below takes its faction view from the port (#271).
    "createFactionSupply"],
  consumes: ["stockMap"],

  async run({ port, pass, nowMs, livingState, workBudget }) {
    // Stock input requests are a derived cache, empty after load. Populate it
    // before a pending pirate deposit decides what to sell; otherwise the first
    // settlement pulse sells the very inputs the later coverage stage requests.
    //
    // This is an attempt, not a dependency. Ore settlement is custody and income;
    // it must not stop because planning cannot run. If the attempt throws, the
    // failure is recorded against this stage and settlement proceeds with whatever
    // plan the runtime already holds (the last good one, or none on a cold start).
    // The demandCoverage stage runs later in the pulse and reports its own failure.
    if (port.getCorporationStockLedger().factionAccess?.active() && !port.getStockInputPlan()) {
      try {
        await require("./17-demandCoverage").run({ port, pass, nowMs, workBudget });
      } catch (error) {
        if (error?.xEveProductionPaused === true) throw error;
        port.reportFailure("miningSettlement", "stockInputPlan", error);
      }
    }
    require("../livingFactionLogistics").prepareMiningDeposits(port.runtimeState, livingState);
    const supply = port.createFactionSupply();
    return port.processPendingMiningDeposits(
      livingState, pass.get("stockMap"), nowMs, workBudget, supply.adjustStocks,
    );
  },
};
