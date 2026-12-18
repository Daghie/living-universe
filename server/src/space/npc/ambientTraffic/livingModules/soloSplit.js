"use strict";

// b28 solo split (owner Q-SOLO = C): saved worlds follow livingUniverseSoloPilotPercent. Idle docked
// hauler and miner wings split into one-ship flights, or solos merge back, a few every 30 s. The
// controller is _secondary/soloSplit; the runtime port is livingUniverseRuntime's soloSplit.
//
// Ticks between the population's prepare and finalize (after livingUniverse, order 40), so every row
// a change touches is persisted by the population's own finalize, in one batch.
const path = require("path");

// Lazy: the runtime is large and the host is built at boot whether or not this is gated on.
let runtime = null;
const getRuntime = () => runtime || (runtime = require(path.join(__dirname, "../livingUniverseRuntime")));

module.exports = {
  id: "soloSplit",
  gateKey: "livingUniverseSoloSplitEnabled",
  order: 46,
  tickIntervalMs: 30_000,
  consumes: ["livingState"],
  tick({ nowMs }) {
    getRuntime().soloSplit.tick(nowMs);
  },
  status() {
    return getRuntime().soloSplit.status();
  },
};
