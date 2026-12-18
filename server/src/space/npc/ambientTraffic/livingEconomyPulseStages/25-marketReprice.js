"use strict";

// Prices move where the pulse found shortages. Last of the work stages, so it
// reprices against everything the pulse just did rather than a stale picture.

module.exports = {
  id: "marketReprice",
  order: 250,
  requires: ["repriceShortages"],
  consumes: ["stockMap", "planningShard"],

  run({ port, pass, nowMs, workBudget }) {
    return port.repriceShortages(
      pass.get("stockMap"), nowMs, pass.get("planningShard"), workBudget,
    );
  },
};
