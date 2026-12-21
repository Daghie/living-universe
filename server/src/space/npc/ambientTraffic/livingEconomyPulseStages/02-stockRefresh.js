"use strict";

// Reads every pilot's stock into one map for the rest of the pulse.
//
// THE MOST DEPENDED-ON STAGE IN THE PULSE: fourteen later stages read the
// `stockMap` it produces. That dependency used to be a local variable and the
// sequence of statements; it is declared now, so a stage that reads stock before
// this one runs is a require-time throw rather than a stage quietly seeing an
// empty map.

const { isPending: isPersistencePending } = require("../../../../_secondary/persistencePending");

module.exports = {
  id: "stockRefresh",
  order: 20,
  requires: ["readPilotStock"],
  produces: ["stockMap"],

  // MK-1 (owner CRITICAL 18 Dec): a refresh that throws after the cache was built used to fail this stage every
  // pulse, so every later stockMap consumer was deferred and the economy stalled behind one ERROR line. Now the
  // pulse carries on with the last stock the cache really held (nothing invented), and the failure is recorded on
  // the stage's diagnostic row, which is the Monitor's "Economy: stockRefresh" warning tile plus the rate-limited
  // STALLED warning in the log. Before the cache exists there is no real stock to carry on with: the stage still
  // fails, as before, and the next pulse retries the bootstrap.
  async run({ port, pass, nowMs, workBudget, reportFailure }) {
    try {
      pass.set("stockMap", await port.readPilotStock(workBudget, nowMs));
    } catch (error) {
      const lastGood = typeof port.lastGoodStock === "function" ? port.lastGoodStock() : null;
      if (!lastGood || isPersistencePending(error) || error?.xEveProductionPaused === true) throw error;
      require("../../../../_secondary/economyFailureIsolation").failItem(
        port.runtimeState || {}, "stockRefresh", "readPilotStock", error, nowMs, reportFailure);
      pass.set("stockMap", lastGood);
    }
  },
};
