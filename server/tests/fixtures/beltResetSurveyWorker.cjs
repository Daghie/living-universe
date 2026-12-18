"use strict";
// Child for tests/beltResetSurveyWorld.test.js. BELTRESET_RUN=seed: a live scene generates sample belts,
// one generation is overwritten as if an older ore catalog had frozen it, everything is flushed.
// BELTRESET_RUN=boot: the startup belt reset runs as bootstrap.js runs it (asteroidBeltStartupReset true,
// before any scene), then a live scene loads the same belts and is compared with the LU belt survey.
// The test sets the empire deep-ores switch per process (OFF for seed, ON for boot: the #608 D6 row), and
// the boot also generates the belts of BELTRESET_UNSEEN systems that the seed never loaded.
require("../helpers/testEnv")();
const fs = require("node:fs");
require("../helpers/referenceData").linkWorldData();
const database = require("../../src/gameStore");
const mining = require("../../src/services/mining/miningRuntimeState");
const asteroids = require("../../src/space/asteroids/asteroidService");
const asteroidData = require("../../src/space/asteroids/asteroidData");
const { createAsteroidYieldSurvey } = require("../../src/_secondary/asteroidYieldSurvey");
const report = row => fs.writeFileSync(process.env.BELTRESET_OUT, JSON.stringify(row));
const systems = JSON.parse(process.env.BELTRESET_SYSTEMS);
const sample = systemID => asteroidData.getBeltsForSystem(systemID).slice(0, 4);
const unseen = JSON.parse(process.env.BELTRESET_UNSEEN || "[]");
const policy = require("../../src/services/mining/lowsecResourcePolicy");
const poolFamilies = systemID => [...new Set(asteroids._testing.buildEnrichedSystemOrePool(systemID).orePool
  .map(row => policy.familyForTypeID(row.typeID)).filter(Boolean))].sort();
const TABLE = mining.MINING_RUNTIME_TABLE;
database.ensureTable(TABLE);
function load(systemID) {
  const entities = [];
  const live = { systemID, staticEntities: entities, addStaticEntity(entity) { entities.push(entity); return true; } };
  const byBelt = {};
  for (const belt of sample(systemID)) {
    const spawned = asteroids._testing.populateBeltField(live, belt);
    const count = mining.readPersistedBeltGeneration(systemID, belt.itemID).typeIDs.length;
    byBelt[belt.itemID] = spawned.slice(0, count).map(entity => [Number(entity.itemID), Number(entity.miningYieldTypeID)]);
  }
  return byBelt;
}
(async () => {
  if (process.env.BELTRESET_RUN === "seed") {
    // A world already on this build: its first boot wrote the keep marker (#608, N1).
    mining.resetPersistedBeltAsteroidState();
    const live = {}, tampered = {};
    for (const systemID of systems) live[systemID] = load(systemID);
    // An older catalog froze the first sampled belt of each system with another ore everywhere.
    for (const systemID of systems) {
      const beltID = sample(systemID)[0].itemID;
      const generation = mining.readPersistedBeltGeneration(systemID, beltID);
      const other = generation.typeIDs[0] === 1230 ? 1228 : 1230;
      database.write(TABLE, `/systems/${systemID}/belts/${beltID}`, { ...generation, typeIDs: generation.typeIDs.map(() => other) });
      tampered[systemID] = { beltID, typeID: other };
    }
    await new Promise(resolve => setImmediate(resolve));
    const pools = Object.fromEntries([...systems, ...unseen].map(id => [id, poolFamilies(id)]));
    report({ live, tampered, pools, flushed: database.flushTableSync(TABLE).success });
    process.exit(0);
  }
  const before = {};
  for (const systemID of systems) before[systemID] = sample(systemID).map(belt => Boolean(mining.readPersistedBeltGeneration(systemID, belt.itemID)));
  const startedAt = Date.now();
  const reset = mining.resetPersistedBeltAsteroidState();
  const resetMs = Date.now() - startedAt;
  const afterReset = {};
  for (const systemID of systems) afterReset[systemID] = sample(systemID).map(belt => Boolean(mining.readPersistedBeltGeneration(systemID, belt.itemID)));
  const survey = createAsteroidYieldSurvey(asteroids.getAsteroidYieldSurveyDependencies());
  const live = {}, surveyed = {};
  for (const systemID of systems) {
    live[systemID] = load(systemID);
    const rows = survey(systemID).yields.filter(row => !row.resourceSource);
    surveyed[systemID] = {};
    for (const belt of sample(systemID)) {
      surveyed[systemID][belt.itemID] = rows.filter(row => row.beltID === Number(belt.itemID)).map(row => [row.entityID, row.yieldTypeID]);
    }
  }
  const pools = Object.fromEntries([...systems, ...unseen].map(id => [id, poolFamilies(id)]));
  // R14 N2 fail-soft row: two kept rows this build rejects (a count mismatch; a type that is not an
  // asteroid). The belt must load, generated again, with a valid row saved in their place.
  const failSoft = { systemID: unseen[0], beltIDs: [] };
  if (unseen.length) {
    const [first, second] = asteroidData.getBeltsForSystem(unseen[0]);
    const bad = { version: 2, source: "legacy-systemID", sourceSha256: null, fieldSeed: first.fieldSeed, fieldStyleID: first.fieldStyleID,
      fieldProfile: { count: 3 }, fieldOrigin: { x: 0, y: 0, z: 0 }, geometryRngSkip: 0 };
    database.write(TABLE, `/systems/${unseen[0]}/belts/${first.itemID}`, { ...bad, typeIDs: [1230, 1230] });
    database.write(TABLE, `/systems/${unseen[0]}/belts/${second.itemID}`, { ...bad, typeIDs: [34, 34, 34] });
    failSoft.beltIDs = [Number(first.itemID), Number(second.itemID)];
    // R15 S1: the survey (scene-less, never writes) reads a rejected row as none: no throw, the
    // current pool's rocks (what the live scene draws below), and one warning per belt however often.
    const logger = require("../../src/utils/logger"), warn = logger.warn;
    let warns = 0;
    logger.warn = (...args) => { if (String(args[0]).includes("saved belt generation")) warns += 1; return warn.apply(logger, args); };
    const surveyBad = () => { const rows = survey(unseen[0]).yields.filter(row => !row.resourceSource);
      return Object.fromEntries(failSoft.beltIDs.map(id => [id, rows.filter(row => row.beltID === id).map(row => row.yieldTypeID)])); };
    failSoft.survey1 = surveyBad(); failSoft.survey2 = surveyBad(); failSoft.surveyWarns = warns;
  }
  const fresh = {};
  for (const systemID of unseen) {
    const entities = [];
    const scene = { systemID, staticEntities: entities, addStaticEntity(entity) { entities.push(entity); return true; } };
    fresh[systemID] = asteroidData.getBeltsForSystem(systemID).map(belt => {
      const saved = Boolean(mining.readPersistedBeltGeneration(systemID, belt.itemID));
      let rocks = [];
      try { rocks = asteroids._testing.populateBeltField(scene, belt); } catch (error) {
        return { beltID: Number(belt.itemID), saved, rocks: 0, families: [], error: error.message, after: null };
      }
      const after = mining.readPersistedBeltGeneration(systemID, belt.itemID);
      return { beltID: Number(belt.itemID), saved, rocks: rocks.length,
        types: failSoft.beltIDs.includes(Number(belt.itemID)) ? rocks.slice(0, after ? after.typeIDs.length : 0).map(entity => Number(entity.miningYieldTypeID)) : undefined,
        families: [...new Set(rocks.map(entity => policy.familyForTypeID(entity.miningYieldTypeID)).filter(Boolean))],
        after: after && { count: Number(after.fieldProfile?.count), typeIDs: [...new Set(after.typeIDs)], length: after.typeIDs.length } };
    });
  }
  // R14 N3: what the saved generations cost, per fully generated system.
  const bytes = Object.fromEntries([...systems, ...unseen].map(id => {
    const belts = database.read(TABLE, `/systems/${id}/belts`).data || {};
    return [id, { belts: Object.keys(belts).length, bytes: Buffer.byteLength(JSON.stringify(belts)) }];
  }));
  await new Promise(resolve => setImmediate(resolve));
  report({ before, reset, resetMs, afterReset, live, surveyed, pools, fresh, failSoft, bytes, flushed: database.flushTableSync(TABLE).success });
  process.exit(0);
})();
