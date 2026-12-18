"use strict";

// Port 261126.2 F1 (exports check): stock commits skills/skillQueues/characters as ONE deferred submission; LU's lane
// takes one batch per table in strict FIFO order, so a crash can persist a PREFIX. The order must be source-before-sink:
// `skills` first, `skillQueues` last (a queue entry shifted without its skill = a completed skill lost for good), and
// gameStore.flushTablesAsync must not hand a later table to the lane while an earlier one is still blocked.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const store = require("../src/gameStore");

const TABLES = ["skills", "characters", "skillQueues"];

test.after(() => store._closeSqliteForTests());

test("the durable skill-commit list is ordered skills, characters, skillQueues", () => {
  const text = fs.readFileSync(path.join(__dirname, "../src/services/skills/training/skillQueueRuntime.js"), "utf8");
  const match = /const DURABLE_SKILL_TABLES = Object\.freeze\(\[([^\]]*)\]\)/.exec(text);
  assert.ok(match, "DURABLE_SKILL_TABLES found");
  const order = [...match[1].matchAll(/"([^"]+)"/g)].map(entry => entry[1]);
  assert.deepEqual(order, TABLES);
});

function seed() {
  for (const table of TABLES) {
    store.ensureTable(table);
    assert.equal(store.flushTableSync(table).success, true);
  }
}

test("flushTablesAsync hands every table to the lane, in order, when none is blocked", () => {
  seed();
  for (const table of TABLES) assert.equal(store.write(table, "/orderRow", { v: table }).success, true);
  store.flushTablesAsync(TABLES);
  for (const table of TABLES) assert.equal(store.isTableFlushInFlight(table), true, `${table} handed to the lane`);
});

test("flushTablesAsync does not let a later table pass an earlier one that is blocked behind its own batch", async () => {
  // Let the previous test's batches drain first.
  const deadline = Date.now() + 10_000;
  while (TABLES.some(table => store.isTableFlushInFlight(table)) && Date.now() < deadline) await new Promise(r => setTimeout(r, 10));
  assert.equal(store.isTableFlushInFlight("skills"), false, "previous batches acknowledged");
  assert.equal(store.write("skills", "/a", { n: 1 }).success, true);
  assert.equal(store._flushTableAsyncForTests("skills").success, true);
  assert.equal(store.isTableFlushInFlight("skills"), true, "skills has a batch on the worker (ack waits for this turn)");
  assert.equal(store.write("skills", "/a", { n: 2 }).success, true);      // dirty again: its next hand-off is blocked
  assert.equal(store.write("characters", "/b", { n: 2 }).success, true);
  assert.equal(store.write("skillQueues", "/c", { n: 2 }).success, true);
  store.flushTablesAsync(TABLES);
  assert.equal(store.isTableFlushInFlight("characters"), false, "characters did not pass the blocked skills batch");
  assert.equal(store.isTableFlushInFlight("skillQueues"), false, "skillQueues did not pass the blocked skills batch");
  assert.equal(store._isTableDirtyForTests("characters"), true);
  assert.equal(store._isTableDirtyForTests("skillQueues"), true);
});

// G1 (R26): the blocked table's later siblings still have their own armed debounce timers. Under load an ack takes
// seconds, so such a timer must not commit skillQueues/characters ahead of the re-flush of skills.
test("blocked path: a later table's own debounce timer never commits it ahead of the blocked skills batch", async () => {
  const drain = async () => {
    const deadline = Date.now() + 20_000;
    while (TABLES.some(table => store.isTableFlushInFlight(table) || store._isTableDirtyForTests(table)) && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 5));
    }
  };
  await drain();
  seed();
  assert.equal(store.write("skills", "/g1", { n: 1 }).success, true);
  assert.equal(store._flushTableAsyncForTests("skills").success, true);
  assert.equal(store.isTableFlushInFlight("skills"), true, "skills has a batch on the worker");
  assert.equal(store.write("skills", "/g1", { n: 2 }).success, true);       // dirty again: its hand-off is blocked
  assert.equal(store.write("characters", "/g1", { n: 2 }).success, true);   // armed debounce timer
  assert.equal(store.write("skillQueues", "/g1", { n: 2 }).success, true);  // armed debounce timer
  store.flushTablesAsync(TABLES);
  let overtaken = null;
  const deadline = Date.now() + 20_000;
  while (TABLES.some(table => store.isTableFlushInFlight(table) || store._isTableDirtyForTests(table)) && Date.now() < deadline) {
    if (store._isTableDirtyForTests("skills") && (!store._isTableDirtyForTests("characters") || !store._isTableDirtyForTests("skillQueues"))) {
      overtaken = overtaken || "a later table was handed to the lane while skills was still unsubmitted";
    }
    await new Promise(r => setTimeout(r, 2));
  }
  assert.equal(overtaken, null);
  for (const table of TABLES) {
    assert.equal(store._isTableDirtyForTests(table), false, `${table} reached the lane (not stranded without a timer)`);
  }
});

// R26: the shutdown flush must honour the same order. Insertion order here is skillQueues, then skills.
test("shutdown flush submits skills before characters before skillQueues even when they were dirtied in the opposite order", async () => {
  const deadline = Date.now() + 20_000;
  while (TABLES.some(table => store.isTableFlushInFlight(table) || store._isTableDirtyForTests(table)) && Date.now() < deadline) {
    await new Promise(r => setTimeout(r, 5));
  }
  seed();
  store.registerTableFlushOrder(TABLES);
  assert.equal(store.write("skillQueues", "/sd", { n: 1 }).success, true);
  assert.equal(store.write("characters", "/sd", { n: 1 }).success, true);
  assert.equal(store.write("skills", "/sd", { n: 1 }).success, true);
  const flushed = store.flushAllSync();
  assert.equal(flushed.success, true);
  assert.deepEqual(flushed.results.map(entry => entry.table).filter(table => TABLES.includes(table)), TABLES);
});
