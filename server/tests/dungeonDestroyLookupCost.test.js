"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const state = require("../src/services/dungeon/dungeonRuntimeState");
const runtime = require("../src/services/dungeon/dungeonRuntime");
const sites = require("../src/services/dungeon/dungeonUniverseSiteService");
const SYSTEM = 30000142;

function seed() {
  const instancesByID = {};
  for (let id = 1; id <= 64; id++) instancesByID[id] = {
    instanceID: id, templateID: "kill-cost-fixture", solarSystemID: SYSTEM,
    lifecycleState: "active", metadata: { killCostProbe: true, payload: "x".repeat(16000) },
    spawnState: { encounterStatesByKey: { wave: { spawnedEntityIDs: [100000 + id], remainingEntityIDs: [200000 + id] } } },
  };
  assert.ok(state.writeState({ instancesByID, nextInstanceSequence: 65 }));
}

test("destroying a bystander snapshots no unrelated dungeon sites", t => {
  seed();
  let snapshots = 0;
  const stringify = JSON.stringify;
  const mock = t.mock.method(JSON, "stringify", function(value, ...args) {
    if (value?.instanceID && value?.metadata?.killCostProbe) snapshots++;
    return stringify.call(this, value, ...args);
  });
  const result = sites.handleEncounterEntityDestroyed({ systemID: SYSTEM }, 999999);
  mock.mock.restore();
  assert.equal(result.success, true);
  assert.deepEqual(result.data.matchedInstanceIDs, []);
  console.log("DUNGEON_UNRELATED_SNAPSHOTS=" + snapshots);
  assert.equal(snapshots, 0);
});

test("encounter membership follows authoritative writes, lifecycle, reset and cold cache", () => {
  seed();
  const find = (entityID, systemID = SYSTEM) => runtime.listActiveInstancesBySystem(systemID, { full: true, encounterEntityID: entityID });
  assert.deepEqual(find(100001).map(row => row.instanceID), [1]);
  assert.deepEqual(find(200002).map(row => row.instanceID), [2]);
  assert.deepEqual(find(100001, SYSTEM + 1), []);
  const snapshot = find(100001)[0];
  snapshot.spawnState.encounterStatesByKey.wave.spawnedEntityIDs.push(777);
  assert.deepEqual(find(777), []);
  assert.equal(state.mutateState(table => {
    table.instancesByID[1].spawnState.encounterStatesByKey.wave.spawnedEntityIDs = [777];
    table.instancesByID[2].lifecycleState = "completed";
  }).success, true);
  assert.deepEqual(find(100001), []);
  assert.deepEqual(find(777).map(row => row.instanceID), [1]);
  assert.deepEqual(find(200002), []);
  state.clearRuntimeCache();
  assert.deepEqual(find(777).map(row => row.instanceID), [1]);
  assert.equal(state.mutateState(table => { delete table.instancesByID[1]; }).success, true);
  assert.deepEqual(find(777), []);
  state.resetRuntimeStateForTests();
  assert.deepEqual(find(100003), []);
});

test("destroy hook preserves objective targets and strict fetch trigger identity", t => {
  t.mock.method(require("../src/services/dungeon/dungeonAuthority"), "getTemplateByID", () => null);
  seed();
  assert.equal(state.mutateState(table => {
    const target = table.instancesByID[1];
    target.runtimeFlags.missionRuntime = true;
    target.spawnState.populationHints = { fetchObjective: {
      objectiveTypeID: 1230, objectiveQuantity: 3, mechanic: "container_on_trigger_kill",
      triggerEntity: { typeID: 587, nameID: 118688 },
    } };
  }).success, true);
  // With no positive siteID there is no materialized-site behavior tick to run;
  // these are the real destruction objective/fetch handlers and durable writes.
  const scene = { systemID: SYSTEM, sessions: new Map(), dynamicEntities: new Map() };
  const wrongName = sites.handleEncounterEntityDestroyed(scene, { itemID: 100001, typeID: 587, nameID: 1 }, { nowMs: 100 });
  assert.deepEqual(wrongName.data.matchedInstanceIDs, [1]);
  assert.equal(wrongName.data.fetchObjectiveGrants, 0);
  const killed = { itemID: 100001, typeID: 587, nameID: 118688,
    dungeonObjectiveProgressTarget: true, position: { x: 1, y: 2, z: 3 } };
  const matched = sites.handleEncounterEntityDestroyed(scene, killed, { nowMs: 101 });
  assert.deepEqual(matched.data.matchedInstanceIDs, [1]);
  assert.equal(matched.data.objectiveTargetsSatisfied, 1);
  assert.equal(matched.data.fetchObjectiveGrants, 1);
  const saved = state.getInstanceSnapshot(1);
  assert.equal(saved.spawnState.fetchObjectiveContainerTriggeredAtMs, 101);
  assert.deepEqual(saved.spawnState.fetchObjectiveContainerPosition, killed.position);
  assert.equal(sites.handleEncounterEntityDestroyed(scene, killed, { nowMs: 102 }).data.fetchObjectiveGrants, 0);
  assert.equal(state.getInstanceSnapshot(2).spawnState.fetchObjectiveContainerTriggeredAtMs, undefined);
});
