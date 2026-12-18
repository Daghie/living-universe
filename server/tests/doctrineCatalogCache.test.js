"use strict";

// The test lanes' doctrine catalog cache (helpers/doctrineCatalogCache.js) has one job: hand a
// test process the catalog it would have built. These cases hold it to that -- the same doctrines,
// frozen in the same places -- and to missing whenever an input it recorded has changed.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const cache = require("./helpers/doctrineCatalogCache");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

function scratchFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "doctrine-cache-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, "entry.json");
}

test("frozen objects are recorded by path and frozen again, and only those", () => {
  const root = Object.freeze([
    Object.freeze({ id: 1, modules: [{ typeID: 2 }], skills: Object.freeze([{ level: 5 }]) }),
    { id: 2, modules: [] },
  ]);
  const paths = cache.frozenPaths(root);
  const copy = cache.refreeze(JSON.parse(JSON.stringify(root)), paths);
  assert.deepEqual(cache.frozenPaths(copy), paths);
  assert.equal(Object.isFrozen(copy[0].skills), true);
  assert.equal(Object.isFrozen(copy[0].modules), false, "an open array stays writable");
  assert.equal(Object.isFrozen(copy[1]), false);
});

test("the entry key follows the gates, not the scratch store's paths or the cache's own switches", () => {
  const base = { EVEJS_LIVING_ECONOMY_ENABLED: "false", PATH: "x" };
  const key = cache.entryKey(base);
  assert.equal(cache.entryKey({ ...base, EVEJS_TEST_STORE_ROOT: path.join(os.tmpdir(), "a") }), key);
  assert.equal(cache.entryKey({ ...base, EVEJS_TEST_DOCTRINE_CACHE_WRITER: "1" }), key);
  assert.notEqual(cache.entryKey({ ...base, EVEJS_LIVING_ECONOMY_ENABLED: "true" }), key);
});

test("a saved entry reads back, and misses once a module it recorded has changed", (t) => {
  require(cache.CATALOG);
  const file = scratchFile(t);
  const doctrines = Object.freeze([Object.freeze({ doctrineID: "a", modules: [1, 2] })]);
  assert.equal(cache.save(doctrines, { file }), true);
  assert.deepEqual(cache.load({ file }), doctrines);

  const entry = JSON.parse(fs.readFileSync(file, "utf8"));
  const [first] = Object.keys(entry.modules);
  assert.ok(first, "the entry records the server/src modules loaded when it was built");
  fs.writeFileSync(file, JSON.stringify({ ...entry, modules: { ...entry.modules, [first]: "0".repeat(40) } }));
  assert.equal(cache.load({ file }), null, "an edited module is a rebuild, not a stale catalog");

  fs.writeFileSync(file, JSON.stringify({ ...entry, inputs: "changed" }));
  assert.equal(cache.load({ file }), null, "changed config or reference data is a rebuild");
});

test("a catalog read from a store leaves the override report a build would", { skip }, (t) => {
  // packageDoctrineOverrides.test.js reads that report after asking for the catalog, and the
  // first version of the cache returned the catalog without it.
  const governance = `${path.sep}governance${path.sep}`;
  const drop = () => {
    for (const key of Object.keys(require.cache)) if (key.includes(governance)) delete require.cache[key];
  };
  drop();
  t.after(drop);
  const catalog = require(cache.CATALOG);
  const stored = Object.freeze([]);
  catalog.setCatalogStore({ load: () => stored, save: () => assert.fail("a hit is not saved again") });
  assert.equal(catalog.getPackageDoctrines(), stored);
  const report = catalog.getOverrideReport();
  assert.ok(report, "the override layer ran");
  assert.ok(report.declared > 0);
});

test("a cached catalog is the catalog a build produces, frozen the same way", { skip }, (t) => {
  const catalog = require(cache.CATALOG);
  catalog.setCatalogStore(null);
  t.after(() => catalog.setCatalogStore(null));
  const built = catalog.getPackageDoctrines();
  const file = scratchFile(t);
  assert.equal(cache.save(built, { file }), true);
  const read = cache.load({ file });
  assert.deepStrictEqual(read, built);
  assert.deepEqual(cache.frozenPaths(read), cache.frozenPaths(built));
  assert.ok(built.length > 100, `${built.length} doctrines: that is not the package catalog`);
});
