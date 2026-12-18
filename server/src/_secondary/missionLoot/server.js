"use strict";

// LU special mission loot (b29): registers the loot tables for the 110 special mission profiles
// with the NPC catalog registry at boot. No setting: the rows only add tables that the profile map
// points at, and a profile ruled empty never reaches them. See ./index.js.

const missionLoot = require("./index");

function exec() {
  missionLoot.ensureRowSource();
  return { tables: missionLoot.TABLES.length, profiles: missionLoot.PROFILE_TABLE_BY_ID.size };
}

module.exports = {
  serviceName: "missionLoot",
  exec,
  stop() {},
};
