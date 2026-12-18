"use strict";

// Faction shipyards get topped back up, so a fleet that lost hulls has somewhere
// to buy them.

module.exports = {
  id: "factionShipyard",
  order: 120,
  requires: ["replenishFactionShipyards", "finiteDeploymentStockEnabled"],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, workBudget }) {
    if (port.finiteDeploymentStockEnabled()) return;
    return port.replenishFactionShipyards(pass.get("stockMap"), nowMs, workBudget);
  },
};
