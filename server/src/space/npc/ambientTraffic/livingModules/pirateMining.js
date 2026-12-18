"use strict";

module.exports = {
  id: "pirateMining", gateKey: "livingUniversePirateMiningEnabled", order: 44, tickIntervalMs: 15000,
  consumes: ["livingState"],
  tick({ nowMs }) {
    require("../livingUniverseRuntime").expeditions.dispatchPirates(nowMs);
  },
  // T2 item C (b29 perf): the 15 s call as three host stages, so a sliced pass can
  // put the deposit and Curse-site updates and the dispatch in different ticks.
  // Same order and pass time as tick(); same faults: a deposit or Curse-site fault
  // does not stop the later parts, and the last fault is raised after the
  // dispatch (as the nested finally of dispatchPirates does).
  stages: [
    { id: "deposits", run: ({ nowMs }) => part("deposits", nowMs, true) },
    { id: "curseSites", run: ({ nowMs }) => part("curseSites", nowMs) },
    { id: "dispatch", run: ({ nowMs }) => part("dispatch", nowMs, false, true) },
  ],
};

let carried = null;
function part(name, nowMs, first = false, last = false) {
  if (first) carried = null;
  try {
    require("../livingUniverseRuntime").expeditions.pirateParts[name](nowMs);
  } catch (error) {
    if (!last) { carried = error; return false; }
    carried = null;
    throw error;
  }
  if (last && carried) { const error = carried; carried = null; throw error; }
  return false;
}
