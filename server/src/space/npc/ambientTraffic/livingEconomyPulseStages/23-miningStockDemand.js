"use strict";

// The other direction of the loop: shelves the market has not refilled ask the
// corporation's own miners instead.
//
// ORDERING, CARRIED FROM THE COMMENT IT REPLACES. It runs after the blocked-line
// half at order 170 and after procurement, so the shortage it reads is the one the
// market has just declined to fix, and the blocked line has already had first claim
// on the corporation:ore key both halves share.

const watchScopes = require("../livingEconomyMiningDemandWatch");

module.exports = {
  id: "miningStockDemand",
  order: 230,
  requires: [
    "miningDemand", "procurement", "runtimeState", "getStockRow",
    "listReplacementRequirements", "listUncreditedCustodyStock",
    "getMiningDemandBlockedForMs", "addEvent",
    "getCorporationStockLedger", "catalog", "getStockInputPlan",
    "reprocessingStage", "getReprocessing", "getNpcRefineryEfficiency", "createFactionSupply",
  ],
  consumes: ["stockMap", "planningShard"],

  run({ port, pass, nowMs }) {
    const stockMap = pass.get("stockMap");
    const planningShard = pass.get("planningShard");
    const ledger = port.getCorporationStockLedger();
    if (port.runtimeState.mineralReservePolicy) {
      const reserve = port.runtimeState.mineralReservePolicy;
      const blocked = port.miningDemand.listBlockedShortfalls(port.runtimeState, nowMs, {
        stockBlocked: port.getStockInputPlan()?.blockedShortfalls,
      });
      const ore = require("../../../../_secondary/miningSupplySizing").factoryFirst(reserve.mining?.shortages || [], blocked, {
        station: port.catalog.getStation, employer: require("../factionProductionOwners").getEmployer,
        portion: (typeID, stationID) => port.reprocessingStage.describeOrePortion(port.getReprocessing(), typeID, port.getNpcRefineryEfficiency(stationID)),
      });
      // Recipe-based pirate need plus the owner's small all-faction ice minimum.
      const pirateIce = require("../livingPirateIceDemand").forPort(port)
        .shortages(reserve, (typeof port.getStockInputPlan === "function" && port.getStockInputPlan()?.rows) || []);
      return port.miningDemand.raiseStockDemands(port.runtimeState, {
        reportFailure: port.reportFailure,
        shortages: [...ore, ...pirateIce].map(row => ({ ...row, scanScope: row.scanScope || watchScopes.GLOBAL_SCAN_SCOPE })),
        evaluatedScopes: [watchScopes.GLOBAL_SCAN_SCOPE, watchScopes.regionScanScope(planningShard.regionID)], shortForMs: port.getMiningDemandBlockedForMs(), addEvent: port.addEvent,
      }, nowMs);
    }
    const supply = port.createFactionSupply();
    const miningBases = ledger.factionAccess.stations("mining")
      .map(base => ({ ...port.catalog.getStation(base.stationID), ...base }));
    const regionalScanScope = watchScopes.regionScanScope(
      planningShard && planningShard.regionID,
    );
    const lowsecShortages = require("../livingLowsecMiningDemand").shortages(
      miningBases,
      stockMap,
      supply.getStockRow,
      port.listUncreditedCustodyStock(),
      [...port.listReplacementRequirements(), ...(port.getStockInputPlan()?.rows || [])],
      port.catalog.getReserveTargetQuantity ? port.catalog : undefined,
    ).map(shortage => ({
      ...shortage,
      scanScope: watchScopes.GLOBAL_SCAN_SCOPE,
    }));
    const regionalShortages = port.procurement.listOreShortages(
      stockMap,
      port.getStockRow,
      {
        stations: planningShard.stations,
        priorityRequirements: port.listReplacementRequirements(),
        heldStock: port.listUncreditedCustodyStock(),
      },
    ).map(shortage => ({
      ...shortage,
      scanScope: regionalScanScope,
    }));
    return port.miningDemand.raiseStockDemands(port.runtimeState, {
      // Shared reserves are checked every pulse, independently of the rotating market region.
      reportFailure: port.reportFailure,
      shortages: [...lowsecShortages, ...regionalShortages],
      evaluatedScopes: [watchScopes.GLOBAL_SCAN_SCOPE, regionalScanScope],
      shortForMs: port.getMiningDemandBlockedForMs(),
      addEvent: port.addEvent,
    }, nowMs);
  },
};
