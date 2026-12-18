"use strict";
// b29 final review (nit 1): the saved-belt planning rule through the REAL stock wiring of
// space/asteroids/asteroidService.js (getAsteroidYieldSurveyDependencies, systemOreTypeIDs,
// readSavedBeltGeneration -> miningRuntimeState), not through stubs. A belt that was generated
// keeps its saved rocks; a policy change afterwards (the empire deep-ore switch adding Arkonor and
// Bistot to corridor belts) must not make NPC planning expect those ores there. Needs the world data.
require("./helpers/testEnv")({ durableFenceQueue: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData");
const linked = reference.linkWorldData(), skip = linked.available ? false : linked.reason;
const database = require("../src/gameStore");
const mining = require("../src/services/mining/miningRuntimeState");
const asteroids = require("../src/space/asteroids/asteroidService");
const asteroidData = require("../src/space/asteroids/asteroidData");
const { createAsteroidYieldSurvey } = require("../src/_secondary/asteroidYieldSurvey");

const TABLE = mining.MINING_RUNTIME_TABLE;
const SAMINER = 30001721; // a corridor lowsec system (lowsecResourcePolicyWorld.test.js)
const FRESH_CORRIDOR = 30000015; // SENDAYA, a second corridor system whose belts this test never generates
const DEEP = new Set([22, 17425, 17426, 1223, 17428, 17429]); // Arkonor and Bistot, base / II / III-Grade
test.after(() => database._closeSqliteForTests());

function scene(systemID) {
  const staticEntities = [];
  return { systemID, staticEntities, addStaticEntity(entity) { staticEntities.push(entity); return true; } };
}

test("through the real asteroidService wiring: a generated corridor belt keeps its rocks when the pool later gains Arkonor and Bistot", { skip }, t => {
  const config = require("../src/config");
  const before = config.livingEconomyEmpireDeepOresEnabled;
  t.after(() => { config.livingEconomyEmpireDeepOresEnabled = before; });
  database.ensureTable(TABLE);

  // 1. Switch OFF: generate every belt of SAMINER for real (the live scene path writes the saved generations).
  config.livingEconomyEmpireDeepOresEnabled = false;
  const belts = asteroidData.getBeltsForSystem(SAMINER);
  assert.ok(belts.length > 0, "the system has belts");
  const live = scene(SAMINER);
  for (const belt of belts) asteroids._testing.populateBeltField(live, belt);
  const saved = new Map(belts.map(belt => [belt.itemID, mining.readPersistedBeltGeneration(SAMINER, belt.itemID)]));
  for (const [beltID, generation] of saved) assert.ok(generation && generation.typeIDs.length > 0, `belt ${beltID} saved its generation`);
  const savedTypes = new Set([...saved.values()].flatMap(generation => generation.typeIDs));
  for (const typeID of savedTypes) assert.ok(!DEEP.has(typeID), "no Arkonor/Bistot was generated with the switch off");

  // 2. Switch ON afterwards: the replayed pool now has Arkonor and Bistot ...
  config.livingEconomyEmpireDeepOresEnabled = true;
  const pool = asteroids._testing.buildEnrichedSystemOrePool(SAMINER).orePool.map(row => row.typeID);
  assert.ok(pool.some(typeID => DEEP.has(typeID)), "the pool, replayed today, does hold Arkonor/Bistot");

  // 3. ... but the real planning answers come from the saved rocks.
  const types = asteroids.systemOreTypeIDs(SAMINER);
  assert.deepEqual([...new Set(types)].sort((a, b) => a - b), [...savedTypes].sort((a, b) => a - b),
    "systemOreTypeIDs (real wiring) = the saved rock types of the generated belts, not the pool");
  assert.ok(!types.some(typeID => DEEP.has(typeID)), "no Arkonor/Bistot is expected at generated belts");
  const rows = createAsteroidYieldSurvey(asteroids.getAsteroidYieldSurveyDependencies())(SAMINER).yields;
  for (const belt of belts) {
    const generation = saved.get(belt.itemID);
    const ordinary = rows.filter(row => Number(row.beltID) === Number(belt.itemID)).slice(0, generation.typeIDs.length);
    assert.deepEqual(ordinary.map(row => row.yieldTypeID), generation.typeIDs, `survey rows of belt ${belt.itemID} are its saved rocks, in order`);
  }

  // 4. A corridor system never visited has no saved generation: it answers from the pool, deep ores included.
  const fresh = asteroids.systemOreTypeIDs(FRESH_CORRIDOR);
  assert.ok(fresh.some(typeID => DEEP.has(typeID)), "an ungenerated corridor belt plans from the new pool");
  assert.deepEqual(fresh, asteroids._testing.buildEnrichedSystemOrePool(FRESH_CORRIDOR).orePool.map(row => row.typeID));
});
