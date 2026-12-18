"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { createNpcFightScenarios } = require("../src/space/npc/npcFightScenarios");
const { createScenarioDriver } = require("../src/space/npc/npcScenarioDriver");

test("importing scenario staging does not construct the space runtime", () => {
  assert.equal(require.cache[path.resolve(__dirname, "../src/space/runtime.js")], undefined);
});

test("a partial staging failure removes its ships and preserves the spawn error", () => {
  const removed = [];
  let calls = 0;
  const scenarios = createNpcFightScenarios({ ENTITY_TYPE: { NPC: "npc" },
    npcService: {
      spawnNpcBatchInSystem() {
        calls += 1;
        return calls === 1 ? { success: true, data: { spawned: [{ entity: { itemID: 7 } }] } }
          : { success: false, errorMsg: "FIT_REJECTED", suggestions: ["legal fit"] };
      },
      destroyNpcControllerByEntityID(id) { removed.push(id); },
    },
  });
  const entry = { profileID: "fixture", engagementRangeMeters: 10000 };
  const result = scenarios.stage({ systemID: 1 }, { itemID: 2 }, {
    entries: [entry, entry], catalog: [entry], clearExisting: false,
  });
  assert.deepEqual(result, { success: false, errorMsg: "FIT_REJECTED", suggestions: ["legal fit"] });
  assert.deepEqual(removed, [7]);
});

test("player-facing gang placement keeps every opponent in its weapon range", () => {
  const { __testing: staging } = createNpcFightScenarios({});
  const entries = [2000, 8000, 15000, 40000].map((engagementRangeMeters) => ({ engagementRangeMeters }));
  const ship = { position: { x: 100, y: 200, z: 300 }, direction: { x: 1, y: 0, z: 0 } };
  const plan = staging.buildNpcTestSpawnPlan(ship, entries, "player");
  for (const entry of plan.entries) {
    const position = entry.spawnState.position;
    const range = Math.hypot(position.x - 100, position.y - 200, position.z - 300);
    assert.ok(range <= entry.engagementRangeMeters, `${range} exceeds ${entry.engagementRangeMeters}`);
    assert.ok(range >= 1500);
  }
});

test("scenario clocks advance by the requested step and reject invalid input", () => {
  const turns = [];
  const scene = { lastWallclockTickAt: 1000, simTimeMs: 1000,
    tick(now) { this.simTimeMs = now; }, getEntityByID() { return null; } };
  const driver = createScenarioDriver({ scene, spawnedEntries: [], npcService: {
    tickControllersByEntityID(_scene, _ids, now) { turns.push(now); },
  } });
  assert.equal(driver.step(3, 100).nowMs, 1300);
  assert.deepEqual(turns, [1100, 1200, 1300]);
  for (const [ticks, step] of [[-1, 100], [0.5, 100], [1, 0], [1, Infinity]]) {
    assert.throws(() => driver.step(ticks, step), RangeError);
  }
  assert.equal(driver.observe().nowMs, 1300);
});

test("observations are detached and disposal owns only staged entities", () => {
  const ship = { itemID: 7, lockedTargets: new Set([8]), conditionState: { damage: 0.2 } };
  const removed = [];
  const driver = createScenarioDriver({ spawnedEntries: [{ entity: ship }],
    scene: { getEntityByID: () => ship }, npcService: {
      getControllerByEntityID: () => ({ currentTargetID: 8 }),
      destroyNpcControllerByEntityID(id) { removed.push(id); },
    } });
  const snapshot = driver.observe();
  snapshot.ships[0].locks.push(9);
  snapshot.ships[0].condition.damage = 1;
  assert.deepEqual([...ship.lockedTargets], [8]);
  assert.equal(ship.conditionState.damage, 0.2);
  driver.dispose();
  driver.dispose();
  assert.deepEqual(removed, [7]);
  assert.throws(() => driver.step(), /disposed/);
});
