"use strict";

// Ore already on the dock becomes minerals.
//
// ORDERING, CARRIED FROM THE COMMENT IT REPLACES. This and miningDemand both read
// the coverage audit above, and both must land before industry so a line whose
// inputs this pulse rescued starts this pulse rather than next. Reprocessing goes
// first: ore already on the dock is faster than any miner, and a shortfall it
// covers is one nobody is sent out for.
//
// THE THIRD NAME FOR THE STOCK VERB WAS HERE. This stage passed `submitAdjustments`
// where salvage and industry passed `adjustStocks`, for the same seam. The port has
// one spelling and livingEconomyReprocessing.js now takes it.

module.exports = {
  id: "oreReprocessing",
  order: 180,
  requires: [
    "reprocessingStage", "runtimeState", "getReprocessing",
    "getNpcRefineryEfficiency", "workforce", "catalog",
    "getOreReprocessingMaxRunsPerPulse", "getStockInputPlan", "addEvent", "getCorporationStockLedger", "createFactionSupply",
  ],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, workBudget }) {
    const supply = port.createFactionSupply();
    return port.reprocessingStage.process(
      port.runtimeState,
      pass.get("stockMap"),
      {
        reportFailure: port.reportFailure,
        getStockRow: supply.getStockRow,
        stations: require("../../../../_secondary/pirateFactoryMaterials").materialStations(
          port.getCorporationStockLedger(), port.catalog, supply.stations()),
        factionScoped: true,
        refineAll: true,
        reprocessing: port.getReprocessing(),
        resolveEfficiency: port.getNpcRefineryEfficiency,
        getPilot: (stationID) => port.workforce.bestRefiningPilot(port.runtimeState, stationID),
        getStation: port.catalog.getStation,
        adjustStocks: supply.adjustStocks,
        getReprocessingCorrection: supply.getReprocessingCorrection,
        getReprocessingVerdicts: supply.getReprocessingVerdicts,
        maxRunsPerPulse: port.getOreReprocessingMaxRunsPerPulse(),
        // Minerals ordinary stock production has asked for; served after replacement.
        stockShortfallsByScope: port.getStockInputPlan()?.mineralShortfallsByScope,
        workingShortfallsByScope: port.getStockInputPlan()?.workingShortfallsByScope,
        reserveShortfallsByScope: port.getStockInputPlan()?.reserveShortfallsByScope,
        addEvent: port.addEvent,
        workBudget,
      },
      nowMs,
    );
  },
};
