"use strict";

// The conflict engine: encounters between hostile flights, their materialization
// on a real grid when a player is watching, distress calls, responses and the
// losses that settle out of them.
//
// It had a config gate -- livingConflictEnabled -- read by scattered `if` lines
// rather than by the host, and no throttle, error isolation or status of its own.
// It was one statement inside livingUniverseRuntime.runPass.

const path = require("path");

// The gateKey is the declaration's, not a second spelling of the same string.
// server/tests/livingSubsystemGates.test.js checks this descriptor against it, so
// the host and every non-tick caller read one key by construction.
const gates = require(path.join(__dirname, "../../../../config/subsystemGates"));

// The four encounter clamps moved onto their own block when this became a module.
// They spent the interim on the livingUniverse block, which is where a reader
// looking for the encounter cap would not have thought to look.
const clamps = require(path.join(__dirname, "../livingModuleClamps")).livingConflict;

let runtime = null;
function getRuntime() {
  if (runtime === null) {
    runtime = require(path.join(__dirname, "../livingUniverseRuntime"));
  }
  return runtime;
}

module.exports = {
  id: "livingConflict",
  gateKey: gates.keyOf("livingConflict"),
  order: 30,
  clamps,

  // Ordered after both producers, which the host checks at registration: the
  // economy at order 20 produces eventProductionPaused, roaming at order 25
  // produces roamingResult. Getting this order wrong is now a require-time throw
  // naming both modules, rather than a conflict pass quietly reading a stale flag.
  consumes: ["livingState", "eventProductionPaused", "roamingResult"],

  tick({ runtime: spaceRuntime, nowMs, pass }) {
    if (!pass.has("livingState")) return;

    // THE SAFE BRANCH, AND WHY IT IS "SKIP".
    //
    // eventProductionPaused is the economy's backpressure signal. When it is set,
    // the conflict pass is skipped -- that is unchanged. When it is ABSENT,
    // because the economy was gated off, throttled or threw, this skips too.
    //
    // Absent is treated as paused rather than as running, because a conflict pass
    // against a half-ticked economy is the failure the old single-function runPass
    // never had to consider: it simply died, and nothing after it ran. Skipping
    // preserves that outcome for this module while the host keeps every OTHER
    // module ticking, which is the whole point of the split.
    if (!pass.has("eventProductionPaused") || pass.get("eventProductionPaused") === true) return;

    // Absent roamingResult means roaming was gated, throttled or threw. The
    // runtime's default argument -- { changed: false } -- is exactly what its
    // roaming pass returns when the roaming gate is off, so conflict behaves as it
    // does on a server with roaming disabled rather than guessing.
    const roamingResult = pass.has("roamingResult") ? pass.get("roamingResult") : undefined;
    getRuntime().pass.dispatchConflict(spaceRuntime, nowMs, roamingResult);
  },

  status({ nowMs }) {
    const status = getRuntime().getStatus(nowMs);
    return status && status.conflicts || null;
  },
};
