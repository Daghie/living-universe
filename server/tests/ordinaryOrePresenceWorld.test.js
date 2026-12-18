"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const { createOrdinaryOrePresence } = require("../src/_secondary/ordinaryOrePresence");
const { createAsteroidYieldSurvey, createMiningBeltSurvey } = require("../src/_secondary/asteroidYieldSurvey");

test("native ordinary presence equals the compact survey across every pirate home and corridor with depletion and replacement", {
  skip: reference.available ? false : reference.reason,
}, t => {
  const world = require("../src/space/worldData");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(world).corridors;
  const systems = [...new Set(corridors.flatMap(c => [...c.homeSystemIDs.slice(0, 2), ...c.admitted.slice(0, 2).map(r => r.systemID)]))];
  // Ordinary existence never reconciles unrelated moon generations. Compare
  // the native ordinary identities; moon admission retains its existing owner.
  const d = { ...require("../src/space/asteroids").getAsteroidYieldSurveyDependencies(),
    moons: () => [], available: (_id, row) => row.resourceSource !== "moon-belt" };
  const generate = createAsteroidYieldSurvey(d), has = createOrdinaryOrePresence(d);
  let questions = 0;
  assert.equal(corridors.length, 5); assert.ok(systems.length >= 10);
  for (const systemID of systems) {
    const generated = generate(systemID).yields;
    const types = [...new Set([...d.pool(systemID).orePool.map(r => Number(r.typeID)), 1230, 17426, 999999])];
    const cases = [new Map(), new Map(generated.map(row => [row.entityID, { ...row, remainingQuantity: 0 }]))];
    if (generated.length) cases.push(new Map(generated.filter((_, i) => i % 2 === 0).map((row, i) => [row.entityID,
      { ...row, yieldTypeID: i % 3 ? row.yieldTypeID : 17426, remainingQuantity: i % 5 ? 10 : 0 }])));
    for (const saved of cases) {
      const full = createMiningBeltSurvey({ generate, saved: () => Object.fromEntries(saved), available: d.available })(systemID);
      const positives = new Set(full.map(row => Number(row.yieldTypeID)));
      for (const typeID of types) {
        assert.equal(has(systemID, typeID, saved), positives.has(typeID), `system ${systemID}, type ${typeID}, saved ${saved.size}`);
        questions++;
      }
    }
  }
  t.diagnostic(JSON.stringify({ systems: systems.length, questions, factions: corridors.map(c => c.pirateFactionID) }));
});
