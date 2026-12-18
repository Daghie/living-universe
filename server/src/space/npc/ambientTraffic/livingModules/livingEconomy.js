"use strict";

// The living economy: production, freight, mining settlement, procurement and
// the market repricing that follows them.
//
// It has a config gate -- livingEconomyEnabled -- and until now that gate was
// read by scattered `if` lines inside the runtime rather than by the host, so the
// economy had no throttle, no error isolation and no status of its own. It was
// three statements inside livingUniverseRuntime.runPass.
//
// NO tickIntervalMs. The economy's own wake schedule is finer than any fixed
// interval this descriptor could declare: livingEconomyRuntime computes the next
// wake from its own backlog via getNextWakeAtMs(), and livingUniverseRuntime's
// dispatchEconomy honours it. Declaring an interval here as well would be a
// second throttle on top of a better one, and the two would disagree.

const path = require("path");

// The gateKey is the declaration's, not a second spelling of the same string.
// server/tests/livingSubsystemGates.test.js checks this descriptor against it, so
// the host and every non-tick caller read one key by construction.
const gates = require(path.join(__dirname, "../../../../config/subsystemGates"));

// Declared here, read by livingEconomyRuntime and livingEconomyTelemetry through
// applyClamp(). Same arrangement as every other descriptor: the host resolves them
// for `status`, the runtimes resolve the same specs against their own config.
const clamps = require(path.join(__dirname, "../livingModuleClamps")).livingEconomy;

// Lazy for the reason every descriptor in here is lazy: the host is constructed
// at boot whether or not this module is gated on, and this require pulls in the
// 7,600-line economy runtime behind the 8,000-line universe runtime.
let runtime = null;
function getRuntime() {
  if (runtime === null) {
    runtime = require(path.join(__dirname, "../livingUniverseRuntime"));
  }
  return runtime;
}

module.exports = {
  id: "livingEconomy",
  gateKey: gates.keyOf("livingEconomy"),
  order: 20,
  clamps,

  // Reads the population state livingUniverse opened, and publishes the one
  // decision the rest of the pass depends on.
  consumes: ["livingState"],
  produces: ["eventProductionPaused"],

  tick({ runtime: spaceRuntime, nowMs, pass }) {
    // livingUniverse's prepare opens the state. If it was gated off or threw,
    // there is no state to tick an economy against and the safe branch is to do
    // nothing -- which also leaves eventProductionPaused unset, so the conflict
    // and population passes take their own safe branches in turn.
    if (!pass.has("livingState")) return;
    pass.set("eventProductionPaused", getRuntime().pass.dispatchEconomy(spaceRuntime, nowMs));
  },

  status({ nowMs }) {
    // Only the economy block is read: skip the pilot work evidence it never shows.
    return getRuntime().getStatus(nowMs, { roleWork: false }).economy || null;
  },
};
