"use strict";

// LU's fleet supervisor (_secondary/allianceAi/allianceFcFleet.js)
// loaded against a stub of modApi, so no EveJS server is needed.
// Every allianceAi module is loaded fresh, so they all see this stub.

const path = require("node:path");

const AI_DIR = path.join(__dirname, "..", "..", "..", "src", "_secondary", "allianceAi");

function loadSupervisor(npcService, extra = {}) {
  const modApiPath = require.resolve("../../../src/modApi");
  const saved = require.cache[modApiPath];
  for (const key of Object.keys(require.cache)) if (key.startsWith(AI_DIR)) delete require.cache[key];
  const stub = {
    npcService,
    npcBehaviorLoop: { resolveOrbitBandThresholds: (meters) => ({ settleMeters: meters + 1000 }) },
    // Hulls with nothing fitted: every module list is empty.
    npcEquipment: new Proxy({}, { get: () => () => [] }),
    damage: { getEntityMaxHealthLayers: () => ({ shield: 1, armor: 1, structure: 1 }) },
    allianceWarDoctrineCatalog: { getFleetIntent: () => null },
    npcCombatRelations: { set: () => {} },
    ...extra,
  };
  require.cache[modApiPath] = { id: modApiPath, filename: modApiPath, loaded: true, exports: stub };
  try {
    return require(path.join(AI_DIR, "allianceFcFleet"));
  } finally {
    if (saved) require.cache[modApiPath] = saved;
    else delete require.cache[modApiPath];
  }
}

module.exports = { loadSupervisor };
