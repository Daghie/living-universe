"use strict";

// Living Universe add-on on stock siteHazardDamage: a site-hazard death and the
// retiring of its receipts are on disk before the next step, so a crash cannot
// bring a dead hull back or lose or double what the death settled.
const path = require("path");
const database = require(path.join(__dirname, "../../gameStore"));

const DEATH_TABLES = ["characters", "items", "insuranceContracts", "notifications", "shipKillCounters"];

function flushDeath() {
  return database.flushTablesSync(DEATH_TABLES);
}

// Wraps stock retireEvents at its export; stock's own body is not changed.
function flushRetired(retire, check) {
  return (events) => {
    const result = retire(events);
    if (result && result.success) check(database.flushTableSync("items"));
    return result;
  };
}

module.exports = { flushDeath, flushRetired };
