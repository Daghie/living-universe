"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const database = require(path.join(__dirname, "../src/gameStore"));
const sqlite = require(path.join(__dirname, "../src/gameStore/sqliteStore"));
const { createRuntimeStore, declarations } = require(path.join(__dirname, "../src/gameStore/runtimeStoreDeclarations"));

test.after(() => database._closeSqliteForTests());

for (const [table, specs] of Object.entries(declarations)) {
  test(`${table}: changed rows use a partial SQLite flush and survive another process`, () => {
    database.ensureTable(table);
    const state = { _meta: { nextID: 3 } };
    for (const spec of specs) {
      state[spec.stateKey] = Object.fromEntries(["1", "2"].map((id) => [id, {
        ...(spec.idField ? { [spec.idField]: Number(id) } : {}),
        nested: { quantity: 1 }, padding: "x".repeat(8192),
      }]));
    }
    const legacy = structuredClone(state);
    if (table === "structures") legacy.structures = Object.values(legacy.structures);
    assert.equal(database.write(table, "/", legacy).success, true);
    assert.equal(database.flushTableSync(table).success, true);
    const store = createRuntimeStore(database, table);
    assert.equal(store.writeState(store.readState()).success, true);
    assert.equal(database.flushTableSync(table).success, true);
    const next = store.readState();
    next[specs[0].stateKey]["1"].nested.quantity = 9;
    delete next[specs[0].stateKey]["2"];
    const fullBefore = database._flushStatsForTests.full;
    const partialBefore = database._flushStatsForTests.partial;
    const saved = store.writeState(next);
    assert.equal(saved.success, true, saved.error && saved.error.stack);
    assert.equal(database.flushTableSync(table).success, true);
    assert.equal(database._flushStatsForTests.full, fullBefore);
    assert.equal(database._flushStatsForTests.partial, partialBefore + 1);
    const script = `
      const sqlite = require(process.argv[1]);
      sqlite.init(process.argv[2], { readOnly: true });
      const rows = sqlite.loadExistingTableObject(process.argv[3]);
      delete rows._splitStorage;
      process.stdout.write(JSON.stringify(rows));
      sqlite.close();
    `;
    const child = spawnSync(process.execPath, ["-e", script,
      require.resolve("../src/gameStore/sqliteStore"), sqlite.getDatabasePath(), table,
    ], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout), next);
  });
}

test("a failed multi-row save preserves the last durable snapshot until retry", () => {
  const table = "industryJobs";
  const persisted = database.readPersisted(table, "/").data;
  let fail = true;
  const port = {
    ...database,
    write(name, rowPath, value, options) {
      if (fail && rowPath === "/jobs/2") return { success: false, errorMsg: "INJECTED_FAILURE" };
      return database.write(name, rowPath, value, options);
    },
  };
  const store = createRuntimeStore(port, table);
  const next = store.readState();
  next.jobs["1"].nested.quantity = 17;
  next.jobs["2"] = { jobID: 2, nested: { quantity: 23 } };
  assert.equal(store.writeState(next).success, false);
  assert.equal(database.flushTableSync(table).success, false);
  assert.deepEqual(database.readPersisted(table, "/").data, persisted);
  fail = false;
  assert.equal(store.writeState(next).success, true);
  assert.equal(database.flushTableSync(table).success, true);
  assert.equal(database.readPersisted(table, "/jobs/1").data.nested.quantity, 17);
});
