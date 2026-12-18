"use strict";

// Child-process helper for tests/playerCorpReprocessYield.test.js.
//   node scripts/checkReprocessYield.js <eve.js tree root>
// Reads the reprocessing constants, the per-level yield percent of the three
// skills, an ore's own processing skill, and eve.js's getReprocessingYieldForType
// for ore, ice and scrap at several skill sets, next to LU Corp's estimateYield
// for the same inputs. Prints one JSON line. Same store rules as checkTree.js:
// runs outside node:test, on the throwaway EVEJS_GAMESTORE_DATA_DIR it inherits.

const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(process.argv[2] || "");
if (!fs.existsSync(path.join(root, "server", "src", "config"))) {
  console.error(`checkReprocessYield: not an eve.js tree: ${root}`);
  process.exit(2);
}
const dataDir = process.env.EVEJS_GAMESTORE_DATA_DIR ? path.resolve(process.env.EVEJS_GAMESTORE_DATA_DIR) : "";
const localDir = path.join(root, "_local");
if (!dataDir || dataDir === root || dataDir === localDir || dataDir.startsWith(localDir + path.sep)) {
  console.error("checkReprocessYield: refusing to run without a throwaway EVEJS_GAMESTORE_DATA_DIR outside the tree's _local");
  process.exit(2);
}

const corp = path.join(root, "server", "src", "_secondary", "playerCorporations");
const access = require(path.join(corp, "runtimeAccess.js"));
const { estimateYield } = require(path.join(corp, "jobs", "reprocessYield.js"));

const constants = access.game("reprocessingConstants");
const staticData = access.game("reprocessingStaticData");
const runtime = access.game("reprocessingRuntime");
const liveFittingState = access.game("liveFittingState");
const itemTypeRegistry = access.game("itemTypeRegistry");

const NAMES = ["TYPE_REPROCESSING", "TYPE_REPROCESSING_EFFICIENCY", "TYPE_SCRAPMETAL_PROCESSING", "DEFAULT_STATION_REPROCESSING_EFFICIENCY"];
const constantsOut = Object.fromEntries(NAMES.map((name) => [name, constants[name]]));

const mutator = (skillTypeID) => Number(liveFittingState.getTypeAttributeValue(skillTypeID, constants.ATTRIBUTE_REFINING_YIELD_MUTATOR)) || 0;
const percent = Object.fromEntries([constants.TYPE_REPROCESSING, constants.TYPE_REPROCESSING_EFFICIENCY, constants.TYPE_SCRAPMETAL_PROCESSING]
  .map((typeID) => [typeID, mutator(typeID)]));

const idOf = (name) => {
  const hit = itemTypeRegistry.listItemTypes().find((row) => row && row.name === name && row.published !== false);
  return hit ? Number(hit.typeID) : 0;
};
const oreID = idOf("Veldspar");
const iceID = idOf("Clear Icicle");
const scrapID = idOf("Miner I");
const specializationOf = (typeID) => Number((staticData.getReprocessingProfile(typeID) || {}).reprocessingSkillType) || 0;
const oreSkillType = specializationOf(oreID);

const TYPES = [oreID, iceID, scrapID].filter((typeID) => typeID > 0);
const LEVEL_SETS = [[0, 0, 0], [5, 5, 5], [3, 2, 1], [1, 4, 5]];
const formula = [];
for (const typeID of TYPES) {
  const special = specializationOf(typeID);
  for (const stationEfficiency of [0.5, 0.35]) {
    for (const [reprocessing, efficiency, own] of LEVEL_SETS) {
      const levels = { [constants.TYPE_REPROCESSING]: reprocessing, [constants.TYPE_REPROCESSING_EFFICIENCY]: efficiency, [constants.TYPE_SCRAPMETAL_PROCESSING]: own };
      if (special > 0) levels[special] = own;
      const skillMap = new Map(Object.entries(levels).map(([id, level]) => [Number(id), { skillLevel: level, trainedSkillLevel: level, effectiveSkillLevel: level }]));
      const evejs = runtime.getReprocessingYieldForType({ skillMap, implants: [], stationRecord: { reprocessingEfficiency: stationEfficiency } }, typeID);
      const estimate = estimateYield({
        skills: skillMap, typeID, stationEfficiency,
        yieldPercentPerLevel: mutator,
        oreSkillOf: specializationOf,
      });
      formula.push({ typeID, levels, estimate, evejs });
    }
  }
}

process.stdout.write(`${JSON.stringify({
  constants: constantsOut,
  percent,
  oreSkillType,
  orePercent: oreSkillType > 0 ? mutator(oreSkillType) : 0,
  formula,
})}\n`);
process.exit(0);
