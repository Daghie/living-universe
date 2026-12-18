"use strict";

// Stock EveJS 261115.2 builds every solar-system scene with its in-space agent
// scenery (services/agent/inSpaceAgentScene.js), and that lookup reads the whole
// dungeon authority. A bare scratch store (testEnv without reference data) has no
// dungeonAuthority table, so building any scene there throws
// CONTENT_PACK_DUNGEON_BASE_UNAVAILABLE.
//
// Call this after testEnv in a file whose scenes carry no world data. It stands
// the agent scenery in for as empty for the whole process.
//
// Linking the shipped dungeon tables into every scratch store instead was
// rejected: the table parses to ~200 MB of heap per file, and
// gameStoreLazyStaticTables and nodeGraphAuthorityRetention write their own
// dungeonAuthority fixture, which would land through the link in the shipped
// copy.
function stubAgentScenery() {
  const scenery = require("../../src/services/agent/inSpaceAgentScene");
  scenery.getStaticEntitiesForSystem = () => [];
  return scenery;
}

module.exports = { stubAgentScenery };
