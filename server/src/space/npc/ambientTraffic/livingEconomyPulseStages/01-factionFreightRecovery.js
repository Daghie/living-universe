"use strict";

module.exports = {
  id: "factionFreightRecovery", order: 15, requires: ["factionLogistics"],
  async run({ port, livingState, nowMs, workBudget }) {
    // b29 T2 item D step 3 (d): the stage now pauses between jobs on the pulse budget.
    await port.factionLogistics.reconcileStaged(livingState, nowMs, { workBudget });
  },
};
