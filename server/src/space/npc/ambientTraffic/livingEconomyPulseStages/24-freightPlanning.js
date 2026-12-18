"use strict";

// Turns everything the pulse decided it needs moved into actual freight jobs.

const ESTATE_CHECK_INTERVAL_MS = 10 * 60_000;

// Station trading suspends legacy public freight, which is also the only path
// that dispatches new family-estate deliveries (they draw public seed stock).
// Saved estate jobs still reconcile in their own stages. #255 Phase 0 makes the
// suspended dispatch visible instead of silent; where estate deliveries should
// come from in trading mode is an open owner question.
function noteSuspendedEstateDispatch(state, nowMs) {
  const previous = state.estateDispatchBlocker;
  if (previous && nowMs - previous.observedAtMs < ESTATE_CHECK_INTERVAL_MS) return;
  const requirements = require("../../../../services/estate/familyEstateProjectsRuntime")
    .getCommissionedMaterialRequirements({ nowMs });
  state.estateDispatchBlocker = requirements.length
    ? { reason: "ESTATE_DISPATCH_SUSPENDED_BY_STATION_TRADING", requirements: requirements.length, observedAtMs: nowMs }
    : { reason: null, requirements: 0, observedAtMs: nowMs };
}

module.exports = {
  id: "freightPlanning",
  order: 240,
  requires: ["createJobs", "stationTradingEnabled", "runtimeState", "reportFailure"],
  consumes: ["stockMap", "factionFreightAssignments"],

  run({ port, pass, nowMs, livingState, workBudget }) {
    if (port.stationTradingEnabled()) {
      try { noteSuspendedEstateDispatch(port.runtimeState, nowMs); }
      catch (error) { port.reportFailure("freightPlanning", "estateDispatchBlocker", error); }
      return 0;
    }
    return port.createJobs(livingState, pass.get("stockMap"), nowMs, workBudget, pass.get("factionFreightAssignments"));
  },
  _testing: { noteSuspendedEstateDispatch },
};
