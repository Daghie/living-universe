"use strict";

// Freight jobs that stalled mid-route get picked back up, before any stage counts
// their cargo as missing and raises a demand for it again.

module.exports = {
  id: "freightRouteRecovery",
  order: 30,
  requires: ["recoverStaleFreightJobs"],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, livingState, workBudget }) {
    return port.recoverStaleFreightJobs(livingState, pass.get("stockMap"), nowMs, workBudget);
  },
};
