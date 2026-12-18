"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// perf-minerows (1 Nov 2026): the baseline hand-off no longer journals at once while another batch is in
// flight, so a crash can lose a seed that was parked. That must be harmless: the seed is built from the
// authored belt (same ids, same quantities), and a rock that was mined down is its own saved row, which
// a later seed never replaces.
const database = require("../src/gameStore");
const mining = require("../src/services/mining/miningRuntimeState");
const T = mining.MINING_RUNTIME_TABLE;
test.after(() => database._closeSqliteForTests());

test("a lost baseline re-seeds identical rocks, and a rock mined down is never refilled by a later seed", { skip }, () => {
  const asteroids = require("../src/space/asteroids");
  const system = require("../src/space/worldData").getSolarSystems()
    .find(row => asteroids.getAsteroidYieldSurveyDependencies().belts(row.solarSystemID).length);
  assert.ok(system);
  const id = system.solarSystemID, NOW = 1_800_000_000_000;
  database.ensureTable(T);
  const ordinary = () => Object.fromEntries(Object.entries(mining.readPersistedSystemEntities(id))
    .filter(([, row]) => row.resourceSource !== "moon-belt"));

  assert.equal(mining.ensurePersistedAsteroidBaselines(id, { nowMs: NOW, flush: false }).success, true);
  const first = ordinary();
  assert.ok(Object.keys(first).length > 10, `${Object.keys(first).length} rocks seeded`);

  // the parked seed never became durable: the rows are gone after the restart
  assert.equal(database.remove(T, `/systems/${id}/entities`).success, true);
  assert.deepEqual(ordinary(), {});
  assert.equal(mining.ensurePersistedAsteroidBaselines(id, { nowMs: NOW, flush: false }).success, true);
  assert.deepEqual(ordinary(), first, "the same ids, ore types and quantities come back");

  // a rock that was mined down (its own saved row) is not replaced by a later seed
  const victim = Object.values(first)[3];
  assert.equal(database.write(T, `/systems/${id}/entities/${victim.entityID}`, { ...victim, remainingQuantity: 0, revision: 4 }).success, true);
  assert.equal(mining.ensurePersistedAsteroidBaselines(id, { nowMs: NOW + 1000, flush: false }).success, true);
  assert.equal(ordinary()[victim.entityID].remainingQuantity, 0);
  assert.equal(ordinary()[victim.entityID].revision, 4);
  assert.equal(Object.keys(ordinary()).length, Object.keys(first).length);
});
