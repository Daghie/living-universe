"use strict";

// Pilots who lost a ship raise a demand for its replacement package.

module.exports = {
  id: "replacementDemand",
  order: 140,
  requires: ["processReplacementDemands", "createFactionSupply"],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, workBudget, livingState }) {
    const supply = port.createFactionSupply();
    return port.processReplacementDemands(pass.get("stockMap"), nowMs, workBudget, supply, livingState);
  },
};
