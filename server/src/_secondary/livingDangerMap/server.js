"use strict";

// Danger map service: builds the shared map at boot and wires the onAttack feed, so a system turns
// red from the first attack on. Memory only; nothing is saved.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const { shared, wireFeed } = require("./index");

module.exports = {
  serviceName: "livingDangerMap",
  enabled: true,
  exec: function exec() {
    const map = shared();
    // WIRING POINT: LU Combat Pilot Logic's calls.onAttack (modApi.livingCombatPilots). Absent on a
    // tree without the combat module: then nothing turns red.
    const combat = engine.livingCombatPilots;
    if (combat && combat.calls && combat.calls.onAttack) wireFeed(combat.calls.onAttack.subscribe);
    return map;
  },
};
