"use strict";

// The roaming kernel: NPC groups that stage, move and camp across systems, and
// the contacts they generate when two hostile groups intersect.
//
// A PEER OF livingConflict, WHICH IT WAS NOT BEFORE. tickRoamingConflict was the
// first line of tickLivingConflict, and the conflict pass reads the `changed`
// flag it returns in the SAME tick to decide which flights to reschedule. That
// coupling is why the item asking for this descriptor described roaming as a peer
// when the code had it nested. It is a peer now because the flag travels as a
// declared pass slot instead of a local variable -- see ../livingModuleHost.js on
// pass slots, and livingUniverseRuntime.dispatchConflict, whose default argument
// is the safe branch for when this module did not run.
//
// Gate camps are this module's behaviour, which is why giving it its own gate,
// throttle and status was worth the split rather than leaving it inside conflict.

const path = require("path");

// The gateKey is the declaration's, not a second spelling of the same string.
// server/tests/livingSubsystemGates.test.js checks this descriptor against it, so
// the host and every non-tick caller read one key by construction.
const gates = require(path.join(__dirname, "../../../../config/subsystemGates"));

// THIS MODULE'S GATE IS TWO KEYS, AND THAT IS WHY THE INNER CHECK STAYS.
// The real condition is livingConflictEnabled AND livingConflictRoamingEnabled --
// roaming is a mode of the conflict engine, not an independent subsystem. The
// host reads one gateKey per descriptor, so it reads the roaming half here, and
// livingUniverseRuntime.isRoamingConflictEnabled() still checks both before doing
// any work. Removing that inner check would let roaming run on a server with the
// conflict engine switched off, which is a behaviour change nobody asked for.
const clamps = require(path.join(__dirname, "../livingModuleClamps")).livingRoaming;

let runtime = null;
function getRuntime() {
  if (runtime === null) {
    runtime = require(path.join(__dirname, "../livingUniverseRuntime"));
  }
  return runtime;
}

module.exports = {
  id: "livingRoaming",
  gateKey: gates.keyOf("livingConflict.roaming"),
  order: 25,
  clamps,

  consumes: ["livingState"],
  produces: ["roamingResult"],

  tick({ runtime: spaceRuntime, nowMs, pass }) {
    if (!pass.has("livingState")) return;
    pass.set("roamingResult", getRuntime().pass.dispatchRoaming(spaceRuntime, nowMs));
  },

  status({ nowMs }) {
    const status = getRuntime().getStatus(nowMs);
    return status && status.roaming || null;
  },
};
