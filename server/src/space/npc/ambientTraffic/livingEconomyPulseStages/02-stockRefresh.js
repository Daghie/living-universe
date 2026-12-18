"use strict";

// Reads every pilot's stock into one map for the rest of the pulse.
//
// THE MOST DEPENDED-ON STAGE IN THE PULSE: fourteen later stages read the
// `stockMap` it produces. That dependency used to be a local variable and the
// sequence of statements; it is declared now, so a stage that reads stock before
// this one runs is a require-time throw rather than a stage quietly seeing an
// empty map.

module.exports = {
  id: "stockRefresh",
  order: 20,
  requires: ["readPilotStock"],
  produces: ["stockMap"],

  async run({ port, pass, nowMs, workBudget }) {
    pass.set("stockMap", await port.readPilotStock(workBudget, nowMs));
  },
};
