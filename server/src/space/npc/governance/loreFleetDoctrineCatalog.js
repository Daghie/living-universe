"use strict";
// The standard registry/snapshot adapter; primary cell lookup lives in the ladder.
module.exports.getLoreFleetDoctrines = () => require("./loreFleetLadder").getAuthoredDoctrines();
