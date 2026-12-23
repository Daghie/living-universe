"use strict";
const path = require("path");
const gates = require(path.join(__dirname, "../../../../config/subsystemGates"));
module.exports = {
  // Protection is part of the conflict engine and always on with it, so it runs under that module's switch.
  id: "livingProtection", gateKey: gates.keyOf("livingConflict"), gateOf: "livingConflict", order: 31,
  tickIntervalMs: 10_000, consumes: ["livingState"],
  // The host runs `stages` below whenever a descriptor has them (one-shot passes
  // too, with no budget), so it no longer calls this. Kept for a caller that holds
  // the descriptor (tests, tools): the same dispatch in one call (R7 nit).
  tick({ nowMs, pass }) {
    if (!pass.has("livingState")) return;
    require(path.join(__dirname, "../livingUniverseRuntime")).protection.tick(nowMs);
  },
  // T2 (b29 perf): the host runs this stage; on a sliced pass the dispatch is cut
  // by the slice left (at least one flight or attempt per call), the rest in the
  // next tick with the same nowMs. On a one-shot pass it runs whole in one call.
  stages: [{
    id: "dispatch",
    run({ nowMs, pass, sliced, sliceRemainingMs }) {
      if (!pass.has("livingState")) return false;
      return require(path.join(__dirname, "../livingUniverseRuntime")).protection
        .tickSlice(nowMs, sliced ? sliceRemainingMs : Infinity) === true;
    },
  }],
  cleanupDisabled({ nowMs }) {
    require(path.join(__dirname, "../livingUniverseRuntime")).protection.stop(nowMs);
  },
};
