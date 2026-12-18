"use strict";

// Which region and stations this pulse plans for.
//
// A STAGE THAT USED TO BE A BARE STATEMENT. `const planningShard =
// takeNextPlanningShard();` sat between the estate-receipt and retention stages,
// untimed and undeclared, and four later stages closed over the local it produced
// -- industry, procurement, miningStockDemand and marketReprice.
//
// Making it a stage costs one extra name in the work-budget report and buys two
// things: the shard advances at a declared point in the pulse rather than wherever
// the statement happened to sit, and the four consumers now say they depend on it,
// so one of them moved above this stage is a require-time throw. The shard rotates
// per pulse, so a stage reading it from the wrong side of this line would plan for
// the previous region.

module.exports = {
  id: "planningShard",
  order: 50,
  requires: ["takeNextPlanningShard"],
  produces: ["planningShard"],

  run({ port, pass }) {
    pass.set("planningShard", port.takeNextPlanningShard());
  },
};
