"use strict";
const { processIntake } = require("../livingFactionMarketIntake");
module.exports = {
  id: "factionMarketIntake", order: 130,
  requires: ["getCorporationStockLedger", "catalog", "adjustStock"],
  consumes: ["stockMap"],
  run({ port, pass, nowMs }) {
    return processIntake({ ledger: port.getCorporationStockLedger(), catalog: port.catalog,
      stockMap: pass.get("stockMap"), adjustStock: port.adjustStock, nowMs, reportFailure: port.reportFailure });
  },
};
