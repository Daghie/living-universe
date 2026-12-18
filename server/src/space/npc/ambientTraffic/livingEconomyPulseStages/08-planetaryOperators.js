"use strict";
const path = require("node:path");

// #260: PI operators replace the passive planetary trickle (75, disabled).
// Re-plans one faction and accrues at most sixteen due planet lanes. Goods stay
// on the planet; faction freight planning (235) offers them to real haulers.
module.exports = {
  id: "planetaryOperators", order: 82,
  requires: ["getCorporationStockLedger", "getStockInputPlan", "reportFailure"],
  run({ port, livingState, nowMs }) {
    const ledger = port.getCorporationStockLedger();
    if (!ledger.factionAccess?.active()) return { success: true, skipped: "FACTION_ACCESS_INACTIVE" };
    return require(path.join(__dirname, "../../../../_secondary/planetaryOperators/runtime")).getDefault().pass({
      ledger, livingState, nowMs, requirements: port.getStockInputPlan()?.rows || [], reportFailure: port.reportFailure,
    });
  },
};
