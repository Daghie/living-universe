"use strict";

// L14 / #274 (PLAN-perf-scale 19 Nov 2026): the rest of a pirate mining pass. The
// pass itself stays on its 15 s cadence (./pirateMining.js); when it runs out of
// livingUniversePirateMiningSliceMs it keeps the wings it has not reached, and this
// descriptor gives them the next slice about a second later. With nothing open it
// returns after one check. Every 1 s, so the host runs it in every producer pass
// rather than queueing it behind the slower consumers (hunts, protection, mining).
// Ordered before ./pirateMining.js so a slice and a new pass never share one pass.
// Same switch as pirate mining, declared to the host with gateOf (one module, two cadences).
module.exports = {
  id: "pirateMiningSlices", gateKey: "livingUniversePirateMiningEnabled", gateOf: "pirateMining", order: 43, tickIntervalMs: 1000,
  consumes: ["livingState"],
  tick({ nowMs }) {
    const expeditions = require("../livingUniverseRuntime").expeditions;
    expeditions.resumePirates?.(nowMs);
    // b30: Curse sites still due after a long stop, one refill every 5 s (see curseMiningSites.js).
    expeditions.curseCatchUp?.(nowMs);
  },
};
