"use strict";

// Item 87 lane B, phase P2: a salvager's window as a real flight.
//
// Owner Q7 (binding): the salvage pilot flies to the salvage system like the
// explorer. A Fleet Logistics pilot's careerRole is "logistics", which is the
// flight role registered here; the salvage run itself stays the existing
// planSalvage work, and the settle books the intent's system.
// See playerCorpDutyFlights.js for the mover contract and the hold/return rule.

const { createDutyFlights } = require("./playerCorpDutyFlights");

function createCorpSalvageFlights(deps = {}) {
  return createDutyFlights({ ...deps, role: "logistics", activity: "salvage", kind: "corp_work" });
}

module.exports = { createCorpSalvageFlights };
