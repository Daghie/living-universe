"use strict";

// What the corporation cannot make, it buys off the market.
//
// `procurement.review` takes (state, stockMap, dependencies, nowMs) like every other stage (#73);
// getStockRow and addEvent travel in `dependencies` beside the rest. The arguments come from one
// declared place, the port.

module.exports = {
  id: "procurement",
  order: 220,
  requires: [
    "procurement", "runtimeState", "addEvent", "reportFailure",
    "listReplacementRequirements", "listUncreditedCustodyStock",
    "commitFactionSource", "createFactionSupply",
  ],
  consumes: ["stockMap", "planningShard"],

  run({ port, pass, nowMs, workBudget }) {
    const supply = port.createFactionSupply();
    const planningShard = pass.get("planningShard");
    return port.procurement.review(
      port.runtimeState,
      pass.get("stockMap"),
      {
        getStockRow: supply.getStockRow,
        addEvent: port.addEvent,
        regionID: planningShard.regionID,
        stations: supply.stations(planningShard.stations),
        // b22 #362: lazily, the station ids of every planning shard, so bids outside all of them
        // (never in any shard's review) get a bounded round-robin reconcile. Built only when a
        // review finds open bids outside its own shard. The port member is optional.
        planningStationIDs: typeof port.listPlanningShards === "function"
          ? () => new Set(port.listPlanningShards().flatMap(
            shard => supply.stations(shard.stations).map(station => Number(station.stationID)),
          ))
          : undefined,
        priorityRequirements: port.listReplacementRequirements(),
        heldStock: port.listUncreditedCustodyStock(),
        workBudget,
        reportFailure: port.reportFailure,
        forceReview: true,
        // go1q 74 F1: the live review also withdraws legacy/off-main/duplicate/orphan faction bids.
        withdrawLegacyBids: true,
        checkpoint: orderIDs => port.commitFactionSource({
          sourceRecords: orderIDs.map(id => ({ collection: "procurementOrders", id })),
        }),
      },
      nowMs,
    );
  },
};
