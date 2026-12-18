"use strict";
const path = require("node:path");
const supply = require(path.join(__dirname, "../livingFactionPassiveSupply"));
module.exports = {
  id:"factionPassiveSupply", order:75,
  requires:["getCorporationStockLedger","catalog"],
  run({port,nowMs}) { return supply.process({ledger:port.getCorporationStockLedger(),catalog:port.catalog,nowMs,reportFailure:port.reportFailure}); },
};
