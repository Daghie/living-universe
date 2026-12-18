"use strict";

const economy = require("../../../../_secondary/pirateEconomy");

module.exports = {
  id: "piratePurchases", order: 135,
  requires: ["getCorporationStockLedger", "runtimeState", "commitFactionSource"],
  run({ port, nowMs }) {
    const ledger = port.getCorporationStockLedger(), pool = ledger.factionResources;
    if (!pool) return;
    economy.purchase([], nowMs, {
      reportFailure: port.reportFailure,
      pendingAccounts: () => Object.values(port.runtimeState.procurement?.factions || {}).filter(a => a.piratePurchase),
      credit: receipt => pool.credit(receipt),
      checkpoint: sourceRecords => port.commitFactionSource({ sourceRecords }),
    });
  },
};
