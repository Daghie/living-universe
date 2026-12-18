"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const sqliteStore = require("../src/gameStore/sqliteStore");
const fixture = require("./helpers/miningRowFixture");

// perf-minerows (1 Nov 2026): restarts over the store. A world saved before the rock rows were split
// loads, converts on its first save (one journal batch, logged once), and loads identically; a torn
// layout is refused (nothing written) or, when the older record still holds everything, rebuilt.
// Each "restart" is a new process over the same scratch store.

const T = "miningRuntimeState", SEP = "\u001f";
const CHILD = path.join(__dirname, "fixtures", "miningRowSplitRestart.js");
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "mining-rows-"));
test.after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let store = null; // the scratch store of the scenario under way: env that attests it to each child
const roots = [];
test.after(() => { for (const root of roots) fs.rmSync(root, { recursive: true, force: true }); });

function child(phase, arg) {
  const env = { ...process.env, EVEJS_TEST_STORE_KEEP: "1" };
  if (store) Object.assign(env, store);
  else for (const name of ["EVEJS_TEST_STORE_ISOLATED", "EVEJS_TEST_STORE_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) delete env[name];
  const result = spawnSync(process.execPath, [CHILD, phase, ...(arg ? [arg] : [])], {
    encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, env });
  assert.equal(result.status, 0, `${phase} failed: ${result.stderr}\n${result.stdout}`);
  const line = result.stdout.split("\n").find(l => l.startsWith("RESULT "));
  assert.ok(line, `no RESULT in: ${result.stdout}`);
  return { ...JSON.parse(line.slice(7)), stdout: result.stdout };
}

// Every scenario gets a store of its own: the first child makes it, the rest reuse it.
function install(rows) {
  store = null;
  const file = path.join(scratch, `rows-${Math.random().toString(16).slice(2)}.json`);
  fs.writeFileSync(file, JSON.stringify(rows));
  const done = child("install", file);
  store = { EVEJS_TEST_STORE_ISOLATED: "1", EVEJS_TEST_STORE_ROOT: done.storeRoot, EVEJS_GAMESTORE_DATA_DIR: done.dataDir };
  roots.push(done.storeRoot);
  return done;
}

const olderLayout = () => {
  const rows = { systems: {} };
  for (const [id, record] of Object.entries(fixture.buildSystems())) rows[`systems${SEP}${id}`] = record;
  return rows;
};
const nested = () => ({ ...fixture.buildSystems() });

test("a world in the older layout loads, converts once on its first save, and loads again identically", () => {
  install(olderLayout());
  const first = child("load", "mutate");
  assert.equal(first.loadError, null);
  assert.match(first.stdout, /miningRuntimeState: 2 system row\(s\) in the older layout/);
  assert.equal(first.flushed, true);
  // the conversion is ONE journal batch: every system record, every rock row, every receipt row
  assert.equal(first.firstWrites.length, 1, JSON.stringify(first.firstWrites.map(w => w.upserts.length)));
  const batch = first.firstWrites[0];
  const keys = batch.upserts.map(([key]) => key);
  // every record that holds rocks or receipts (or empty maps) is rewritten with its markers; a record with neither is not
  for (const id of [fixture.BIG, fixture.SMALL, fixture.NO_ROCKS]) assert.ok(keys.includes(`systems${SEP}${id}`), `system ${id}`);
  assert.equal(keys.includes(`systems${SEP}${fixture.BARE}`), false);
  assert.ok(keys.some(key => key.includes(`${SEP}entities${SEP}`)));
  assert.ok(keys.some(key => key.includes(`${SEP}virtualMiningTransactions${SEP}`)));
  assert.deepEqual(batch.deletes, []);
  assert.ok(Math.max(...batch.upserts.map(([, bytes]) => bytes)) < 16_000, "no stored row is bigger than a 32-rock chunk");
  assert.deepEqual(first.secondWrites, [], "nothing more to save once converted");

  const second = child("load");
  assert.doesNotMatch(second.stdout, /older layout/, "converted once: the next start says nothing");
  assert.deepEqual(second.firstWrites, [], "and writes nothing");
  // same state as the older rows plus the one rock the first start changed
  const expected = nested();
  const system = Object.keys(first.state)[0], id = Object.keys(first.state[system].entities)[0];
  expected[system].entities[id] = { ...expected[system].entities[id], remainingQuantity: 1, revision: 9 };
  assert.deepEqual(second.state, JSON.parse(JSON.stringify(expected)));
  // Key ORDER may differ after a restart (receipts come back in row-key order, rocks by 32-rock row); the
  // consumers that care sort by entity id / completion time themselves.
});

test("stray rock rows beside an older record are an interrupted conversion: the older record wins and converts again", () => {
  const rows = sqliteStore.explodeToRows(T, { systems: nested() });
  const torn = { ...olderLayout() };
  // new-layout rock and receipt rows of one system arrived, its record is still the older one
  for (const [key, value] of Object.entries(rows)) if (key.split(SEP).length === 4 && key.includes(`${SEP}${fixture.SMALL}${SEP}`)) torn[key] = value;
  install(torn);
  const run = child("load");
  assert.equal(run.loadError, null);
  assert.match(run.stdout, /older layout.*interrupted conversion/);
  assert.deepEqual(run.state, JSON.parse(JSON.stringify(nested())));
  assert.equal(run.firstWrites.length, 1, "converted again, in one batch");
  assert.deepEqual(child("load").state, run.state);
});

test("a torn layout fails closed: the load is refused, the error names the backup, no row is written", () => {
  const rows = sqliteStore.explodeToRows(T, { systems: nested() });
  const lost = { ...rows }; delete lost[`systems${SEP}${fixture.SMALL}`];
  install(lost);
  const refused = child("load");
  assert.equal(refused.loadError.code, "ROW_SUBSPLIT_TORN");
  assert.match(refused.loadError.message, /restore the game store/);
  assert.equal(refused.state, null);
  assert.deepEqual(refused.firstWrites, []);
  // still refused on the next start, with the same rows on disk
  assert.equal(child("load").loadError.code, "ROW_SUBSPLIT_TORN");
});

test("a table saved in the new layout loads identically after a restart", () => {
  install(sqliteStore.explodeToRows(T, { systems: nested() }));
  const run = child("load");
  assert.equal(run.loadError, null);
  assert.doesNotMatch(run.stdout, /older layout/);
  assert.deepEqual(run.state, JSON.parse(JSON.stringify(nested())));
  assert.deepEqual(run.firstWrites, []);
});
