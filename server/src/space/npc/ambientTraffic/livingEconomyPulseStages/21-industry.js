"use strict";

// Production: minerals and parts become modules, ammunition and hulls.
//
// THIS IS THE STAGE MANUFACTURING GROWS FROM, and the reason the whole registry
// exists. "Proper manufacturing" is at least one new stage and probably several;
// before this directory, each would have been another edit to a 187-line function
// whose ordering constraints were prose comments. Orders are spaced by ten, so a
// new stage slots either side of this one without renumbering anything.
//
// b26 L6a (build to order, default off): while on, runProduction also plans customer lines for player buy
// orders, and after it the finished ones are sold into their bids (_secondary/factionMarkets/buildToOrder.js).
// Off: one flag read, and the build-to-order state is dropped once.

module.exports = {
  id: "industry",
  order: 210,
  requires: ["runProduction", "buildToOrderEnabled", "settleBuildOrders", "dropBuildOrders", "placeBuildToOrderTestBid"],
  consumes: ["stockMap", "planningShard"],

  async run({ port, pass, nowMs, workBudget }) {
    const buildToOrder = port.buildToOrderEnabled();
    if (!buildToOrder) port.dropBuildOrders();
    else await port.placeBuildToOrderTestBid();
    const result = await port.runProduction(
      pass.get("stockMap"), nowMs, pass.get("planningShard"), workBudget,
    );
    if (buildToOrder) await port.settleBuildOrders(nowMs, workBudget);
    return result;
  },
};
