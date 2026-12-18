"use strict";

// Minerals nobody can make become a mining trip. The other half of the pair with
// oreReprocessing above, and it reads what reprocessing has already promised so it
// does not send a miner for ore that is about to exist.

module.exports = {
  id: "miningDemand",
  order: 190,
  requires: [
    "miningDemand", "reprocessingStage", "runtimeState", "getReprocessing",
    "getNpcRefineryEfficiency", "getMiningDemandBlockedForMs", "getStockInputPlan", "addEvent",
  ],

  run({ port, nowMs }) {
    const promises = new Map();
    return port.miningDemand.raiseDemands(port.runtimeState, {
      reportFailure: port.reportFailure,
      reprocessing: port.getReprocessing(),
      sizingPolicy: port.runtimeState.mineralReservePolicy,
      resolveEfficiency: port.getNpcRefineryEfficiency,
      resolveMiner: port.runtimeState.mineralReservePolicy ? station => require("../../../../_secondary/mineralReserveMining").minerForStation(port.runtimeState.mineralReservePolicy, station) : undefined,
      promisedMineralsForStation: station => {
        const scope = require("../livingFactionPlanning").scope(station.corporationID);
        if (!promises.has(scope)) promises.set(scope, port.reprocessingStage.listPromisedMinerals(port.runtimeState, scope));
        return promises.get(scope);
      },
      blockedForMs: port.getMiningDemandBlockedForMs(),
      // Ordinary stock production's blocked minerals, after every replacement one.
      stockBlocked: port.getStockInputPlan()?.blockedShortfalls,
      addEvent: port.addEvent,
    }, nowMs);
  },
};
