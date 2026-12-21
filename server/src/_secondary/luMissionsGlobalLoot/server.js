"use strict";

// +510 global combat missions: registers the guaranteed mission loot (luMissions/globalLoot.js) with the
// NPC catalog at boot. Always on, like luMissionsContent: a mission a pilot already holds must keep
// spawning its rats and dropping their loot whatever the mission switches say.
//
// The rows are committed data (generated/combat-global-loot.json); a missing file is reported once here
// and nothing else changes (the missions' own shells still register; their sites would not spawn rats).

const path = require("node:path");
const engine = require(path.join(__dirname, "../../modApi"));
const log = require(path.join(__dirname, "../../utils/logger"));
const globalLoot = require(path.join(__dirname, "../luMissions/globalLoot"));

function exec() {
  const registered = globalLoot.ensureRowSource();
  const profiles = globalLoot.profiles().length;
  const tables = globalLoot.tables().length;
  const behaviors = globalLoot.behaviorProfiles().length;
  if (!registered) {
    log.warn("[LuMissions] global mission loot generated file is missing or unreadable; the +510 " +
      "missions' rats still spawn, as their stock profiles without the guaranteed mission loot, until it is restored (no other loot changes)");
    return { registered: false, profiles: 0, tables: 0, behaviors: 0 };
  }
  log.info(`[LuMissions] global mission loot registered: profiles=${profiles} tables=${tables} behaviors=${behaviors}`);
  return { registered: true, profiles, tables, behaviors };
}

module.exports = {
  enabled: true,
  serviceName: "luMissionsGlobalLoot",
  exec,
};
