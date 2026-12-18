"use strict";

// Ambient traffic: scripted convoy routes between stations.
//
// Everything this descriptor declares -- the gate, the throttle, the
// disabled-cleanup -- used to be hand-rolled at the top of
// ambientTrafficRuntime.tick(). The runtime writes behaviour only now.

const path = require("path");

// Beside the runtime, not in here: this directory is descriptors only, because
// index.js registers every .js it finds.
const clamps = require(path.join(__dirname, "../livingModuleClamps")).ambientTraffic;

// Lazy: requiring the runtime pulls in the traffic state and the NPC catalog,
// and the host is constructed at boot whether or not this module is gated on.
let runtime = null;
function getRuntime() {
  if (runtime === null) {
    runtime = require(path.join(__dirname, "../ambientTrafficRuntime"));
  }
  return runtime;
}

module.exports = {
  id: "ambientTraffic",
  gateKey: "ambientTrafficEnabled",
  order: 10,
  tickIntervalMs: 1_000,

  // Declared once, in ./ambientTrafficClamps.js, and shared with
  // ambientTrafficRuntime, which reads the same specs through applyClamp().
  clamps,

  tick({ runtime: spaceRuntime, nowMs }) {
    getRuntime().runPass(spaceRuntime, nowMs);
  },

  cleanupDisabled({ nowMs }) {
    getRuntime().cleanupDisabledRoutes(nowMs);
  },

  status({ nowMs }) {
    return getRuntime().getStatus(nowMs);
  },
};
