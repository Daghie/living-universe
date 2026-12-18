"use strict";

// Item 87 lane B, phase P2: a combat pilot's window as a real flight.
//
// Owner Q4 (binding): the pilot flies to an empty spot nobody can reach,
// stays for the work period and comes back; no fight is shown. The window's
// work system comes from lane A's window-start planning (planFieldWork /
// planMission, which the settle books); this module only drives the flight.
// See playerCorpDutyFlights.js for the mover contract, the deep-space point
// and the hold/return rule.

const { createDutyFlights } = require("./playerCorpDutyFlights");

function createCorpCombatFlights(deps = {}) {
  return createDutyFlights({ ...deps, role: "combat", activity: "ratting", kind: "corp_work" });
}

module.exports = { createCorpCombatFlights };
