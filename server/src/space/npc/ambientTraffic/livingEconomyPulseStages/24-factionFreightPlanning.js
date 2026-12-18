"use strict";

module.exports = {
  id: "factionFreightPlanning", order: 235, requires: ["factionLogistics"],
  produces: ["factionFreightAssignments"],
  async run({ port, pass, livingState, nowMs, workBudget }) {
    pass.set("factionFreightAssignments", await port.factionLogistics.plan(livingState, nowMs, workBudget));
  },
};
