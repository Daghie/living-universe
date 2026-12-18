"use strict";

// Item 87 lane B, phase P2: an explorer's window as a real flight.
//
// The explorer flies to an empty deep-space point in its work system (its
// home system today, planExplore), works its window there and flies home.
// See playerCorpDutyFlights.js for the mover contract and the hold/return rule.

const { createDutyFlights } = require("./playerCorpDutyFlights");

function createCorpExploreFlights(deps = {}) {
  return createDutyFlights({ ...deps, role: "explorer", activity: "exploration", kind: "corp_work" });
}

module.exports = { createCorpExploreFlights };
