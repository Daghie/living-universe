"use strict";

// Puts every pilot back against the assignment their corporation expects, before
// anything else reads an assignment. First in the pulse for that reason.

module.exports = {
  id: "assignmentReconcile",
  order: 10,
  requires: ["reconcileAssignments"],

  run({ port, nowMs, livingState }) {
    return port.reconcileAssignments(livingState, nowMs);
  },
};
