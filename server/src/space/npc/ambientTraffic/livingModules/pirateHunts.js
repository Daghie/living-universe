"use strict";
const path = require("path");
const gates = require(path.join(__dirname, "../../../../config/subsystemGates"));
// One instance, resolved on first use so requiring the descriptor stays cheap. The module is a
// factory now; production takes the default instance so the tick and the cleanup share a
// coordinator, an intel pass and a discovery cursor.
const hunts = () => require(path.join(__dirname, "../livingPirateHunts")).getDefaultPirateHunts();
module.exports = {
  id: "pirateHunts", gateKey: gates.keyOf("livingUniverse.pirateHunts"), order: 45, tickIntervalMs: 2000,
  consumes: ["livingState"],
  tick(context) { hunts().tick(context); },
  cleanupDisabled(context) {
    if (gates.isEnabled("livingUniverse", context.config)) hunts().stop(context);
    else hunts().disable(context.nowMs);
  },
};
