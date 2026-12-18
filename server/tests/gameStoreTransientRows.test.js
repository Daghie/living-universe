"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const { createTransientRowIndex } = require("../src/gameStore/transientRows");

test("per-row transient resolution agrees with full snapshot filtering for flat, grouped and nested paths", () => {
  const source = { meta: { clock: 1, temporary: 2 }, entities: {
    a: { entityID: 1, nested: { saved: 3, temporary: 4 } }, b: { entityID: 2 }, c: { entityID: 3 },
  } };
  const table = "npcEntities";
  for (const paths of [[], ["/entities/b"], ["/entities/a/nested/temporary", "/meta/temporary"],
    ["/entities/a/nested", "/entities/a/nested/temporary"], ["/entities"], ["/"], ["/absent/deeper"]]) {
    const index = createTransientRowIndex(sqlite), markers = new Set(paths), expected = structuredClone(source);
    for (const path of paths) {
      index.add(table, path);
      const parts = path.split("/").filter(Boolean);
      if (!parts.length) { for (const key of Object.keys(expected)) delete expected[key]; continue; }
      let parent = expected;
      for (let i = 0; i < parts.length - 1 && parent; i++) parent = parent[parts[i]];
      if (parent) delete parent[parts.at(-1)];
    }
    const full = sqlite.explodeToRows(table, expected);
    for (const key of Object.keys(sqlite.explodeToRows(table, source)))
      assert.deepEqual(index.value(table, source, key, markers), full[key], `${paths}: ${key}`);
    assert.deepEqual(source.entities.a.nested, { saved: 3, temporary: 4 }, "filtering does not mutate live rows");
  }
});

test("marker replacement, prefix removal and root reset retain durable row contents in a cold reader", () => {
  const table = "npcEntities", row = { entityID: 701, nested: { saved: 3, temporary: 4 } };
  assert.equal(database.write(table, "/", { nextEntityID: 702, entities: { 701: row, 702: { entityID: 702 } } }).success, true);
  assert.equal(database.flushTableSync(table).success, true);
  const flush = () => {
    // An ordinary metadata write schedules the same table flush as production.
    assert.equal(database.write(table, "/nextEntityID", database.read(table, "/nextEntityID").data + 1).success, true);
    assert.equal(database.flushTableSync(table).success, true);
    const child = spawnSync(process.execPath, ["-e", `
      const store = require(process.argv[1]);
      store.init(process.argv[2], { readOnly: true });
      process.stdout.write(JSON.stringify(store.loadExistingTableObject(process.argv[3])));
      store.close();
    `, require.resolve("../src/gameStore/sqliteStore"), sqlite.getDatabasePath(), table], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.ifError(child.error); assert.equal(child.signal, null); assert.equal(child.status, 0, child.stderr);
    return JSON.parse(child.stdout);
  };
  database.setTransientPaths(table, ["/entities/701/nested/temporary", "/entities/702"], true);
  let saved = flush();
  assert.deepEqual(saved.entities, { 701: { entityID: 701, nested: { saved: 3 } } });
  assert.deepEqual(database.read(table, "/entities/701").data, row);
  // Replace a marked row in place; the exclusion follows its current value.
  assert.equal(database.write(table, "/entities/701", { ...row, nested: { saved: 7, temporary: 8 } }).success, true);
  saved = flush(); assert.deepEqual(saved.entities[701].nested, { saved: 7 });
  database.setTransientPaths(table, "/entities/701/nested", false);
  saved = flush(); assert.deepEqual(saved.entities[701].nested, { saved: 7, temporary: 8 });
  database.setTransientPaths(table, "/", false);
  saved = flush(); assert.deepEqual(saved.entities[702], { entityID: 702 });
  database.setTransientPaths(table, "/entities", true);
  assert.equal(flush().entities, undefined);
  database.setTransientPaths(table, "/entities", false);
  assert.deepEqual(flush().entities, { 701: { entityID: 701, nested: { saved: 7, temporary: 8 } }, 702: { entityID: 702 } });
  database.setTransientPaths(table, "/entities/701/nested/temporary", true);
  assert.equal(database.remove(table, "/entities/701").success, true);
  assert.deepEqual(flush().entities, { 702: { entityID: 702 } });
  assert.equal(database.write(table, "/entities/701", row).success, true);
  assert.deepEqual(flush().entities[701], row, "prefix deletion also clears sub-row exclusions before ID reuse");
});
