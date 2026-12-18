"use strict";

// Freight that arrived gets unloaded and paid for.

module.exports = {
  id: "freightSettlement",
  order: 110,
  requires: ["processPendingDeliveries", "factionLogistics"],
  consumes: ["stockMap"],

  async run({ port, pass, nowMs, livingState, workBudget }) {
    // #272: staged, so a busy persistence worker delays settlement instead of
    // freezing the tick (synchronous when the durable fence queue is off).
    await port.factionLogistics.reconcileStaged(livingState, nowMs, { workBudget });
    return port.processPendingDeliveries(livingState, pass.get("stockMap"), nowMs, workBudget);
  },
};
