"use strict";
module.exports = {
  id: "mineralReserves", order: 85,
  requires: ["refreshMineralPolicy"],
  run({ port, livingState, nowMs, workBudget }) {
    return port.refreshMineralPolicy(livingState, nowMs, workBudget);
  },
};
