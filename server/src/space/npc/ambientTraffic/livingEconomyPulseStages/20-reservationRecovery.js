"use strict";

// Jobs stuck holding a reservation they never used release it, so industry below
// can claim the stock instead.

module.exports = {
  id: "reservationRecovery",
  order: 200,
  requires: ["recoverReservingJobs"],
  consumes: ["stockMap"],

  run({ port, pass, nowMs, livingState, workBudget }) {
    return port.recoverReservingJobs(livingState, pass.get("stockMap"), nowMs, workBudget);
  },
};
