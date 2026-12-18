"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createFakePersistenceStore } = require(path.join(__dirname, "helpers/fakePersistenceStore"));
const { createRuntimeStore, declarations } = require(path.join(__dirname, "../src/gameStore/runtimeStoreDeclarations"));
const { createAmbientTrafficStorage } = require(path.join(__dirname, "../src/space/npc/ambientTraffic/ambientTrafficStorage"));

function fixture(specs) {
  const state = { _meta: { version: 1, nextID: 99 }, futureField: { kept: true } };
  for (const spec of specs) {
    state[spec.stateKey] = Object.fromEntries(["1", "2", "3"].map((id) => [id, {
      ...(spec.idField ? { [spec.idField]: Number(id) } : {}),
      quantity: 4, padding: "x".repeat(4096),
    }]));
  }
  return state;
}

for (const [tableName, specs] of Object.entries(declarations)) {
  test(`${tableName}: migration, one-row update, deletion and fresh reader`, () => {
    const expected = fixture(specs);
    const legacy = structuredClone(expected);
    if (tableName === "structures") legacy.structures = Object.values(legacy.structures);
    const database = createFakePersistenceStore({ [tableName]: legacy });
    const store = createRuntimeStore(database, tableName);
    assert.deepEqual(store.readState(), expected);
    assert.equal(store.writeState(store.readState()).success, true);
    assert.deepEqual(store.readState(), expected);
    const revision = store.getRevision();
    database.writes.length = 0;
    const next = store.readState();
    const key = specs[0].stateKey;
    next[key]["2"].quantity = 8;
    assert.equal(store.writeState(next).success, true);
    assert.notEqual(store.getRevision(), revision);
    assert.deepEqual(database.writes.filter((row) => row.path !== "/_splitStorage").map((row) => row.path), [`/${key}/2`]);
    assert.ok(database.writes.reduce((sum, row) => sum + row.bytes, 0) < 6000);
    assert.equal(database.writes.some((row) => row.path === "/"), false);
    for (const spec of specs.slice(1)) {
      database.writes.length = 0;
      next[spec.stateKey]["2"].quantity = 11;
      assert.equal(store.writeState(next).success, true);
      assert.deepEqual(database.writes.filter((row) => row.path !== "/_splitStorage").map((row) => row.path), [`/${spec.stateKey}/2`]);
    }
    delete next[key]["1"];
    assert.equal(store.writeState(next).success, true);
    assert.ok(database.removals.some((row) => row.path === `/${key}/1`));
    assert.deepEqual(createRuntimeStore(database, tableName).readState(), next);
    const detached = store.readState();
    detached[key]["2"].quantity = 100;
    assert.equal(store.readState()[key]["2"].quantity, 8);
  });

  test(`${tableName}: rejects bad keys before mutation and retries a failed save`, () => {
    const database = createFakePersistenceStore();
    const store = createRuntimeStore(database, tableName);
    const state = fixture(specs);
    assert.equal(store.writeState(state).success, true);
    const before = database.dump();
    const invalid = structuredClone(state);
    invalid[specs[0].stateKey]["bad/key"] = {};
    assert.equal(store.writeState(invalid).success, false);
    assert.deepEqual(database.dump(), before);
    const key = specs[0].stateKey;
    state[key]["1"].quantity = 20;
    database.failPath = `/${key}/1`;
    assert.equal(store.writeState(state).success, false);
    assert.throws(() => createRuntimeStore(database, tableName).readState(), /incomplete split save/);
    database.failPath = null;
    assert.equal(store.writeState(state).success, true);
    assert.deepEqual(store.readState(), state);
  });
}

test("structures: duplicate legacy IDs cannot silently discard an asset", () => {
  const database = createFakePersistenceStore({ structures: { structures: [
    { structureID: 1 }, { structureID: 1 },
  ] } });
  const store = createRuntimeStore(database, "structures");
  assert.throws(() => store.readState(), /duplicate structureID/);
  assert.equal(database.writes.length, 0);
});

test("ID-bearing collections still reject records filed under another ID", () => {
  for (const table of ["industryJobs", "structures"]) {
    const database = createFakePersistenceStore();
    const state = fixture(declarations[table]);
    const spec = declarations[table][0];
    state[spec.stateKey]["1"][spec.idField] = 2;
    assert.equal(createRuntimeStore(database, table).writeState(state).success, false);
    assert.equal(database.writes.length, 0);
  }
});

test("ambient traffic: retains legacy blob and changes only the named route", () => {
  const legacy = { schemaVersion: 1, routes: { a: { routeID: "a", count: 1 }, b: { routeID: "b" } } };
  const database = createFakePersistenceStore({ npcRuntimeState: { ambientTraffic: legacy } });
  const store = createAmbientTrafficStorage(database);
  assert.deepEqual(store.readState(), legacy);
  assert.equal(store.upsertRoute({ routeID: "a", count: 2 }).success, true);
  database.writes.length = 0;
  assert.equal(store.upsertRoute({ routeID: "a", count: 3 }).success, true);
  assert.deepEqual(database.writes.filter((row) => !row.path.includes("StorageV2")).map((row) => row.path), ["/ambientTrafficRoutesV2/a"]);
  assert.deepEqual(database.dump().npcRuntimeState.ambientTraffic, legacy);
  assert.equal(store.removeRoute("b").success, true);
  assert.deepEqual(createAmbientTrafficStorage(database).listRoutes(), [{ routeID: "a", count: 3 }]);
});
