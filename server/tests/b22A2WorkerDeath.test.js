"use strict";

// b22 A2 step 3, TO ruling #1 item 4: the persistence worker dies with batches in flight.
// The exact rows of every in-flight batch are re-dirtied (no silent loss), the next worker
// commits them, and the flush stays a partial diff. The first Worker is a fake that accepts
// posts and never answers; emitting its "exit" is the death. Later Workers are real.
require("./helpers/testEnv")({ persistenceDirect: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { EventEmitter } = require("node:events");
const wt = require("node:worker_threads");
const Database = require("better-sqlite3");

const RealWorker = wt.Worker;
const fakes = [];
let constructed = 0;
wt.Worker = class extends EventEmitter {
  constructor(...args) {
    constructed += 1;
    if (constructed > 1) return new RealWorker(...args);
    super();
    this.posts = [];
    fakes.push(this);
  }
  postMessage(message) { this.posts.push(message); }
  unref() {}
  terminate() { return Promise.resolve(0); }
};

const store = require("../src/gameStore");
const DB_PATH = path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite");
const count = (db, table, like) => { try { return db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE key LIKE ?`).get(like).n; } catch (e) { return 0; } };

test("worker death with batches in flight: exact rows re-dirtied, landed by the next worker, partial diff", async () => {
  const A = "shipDirt", B = "shipKillCounters";
  for (const table of [A, B]) { store.ensureTable(table); store.write(table, "/seed", { s: 1 }); }
  // everything below goes to the fake worker
  store.write(A, "/a1", { n: 1 }); store.write(A, "/a2", { n: 2 });
  store.write(B, "/b1", { n: 3 });
  store._flushTableAsyncForTests(A);
  store._flushTableAsyncForTests(B);
  assert.equal(fakes.length, 1, "the batches went to the (fake) first worker");
  assert.equal(fakes[0].posts.filter(m => m.type === "write-direct").length, 2);
  assert.equal(store._isTableDirtyForTests(A) && store._isTableDirtyForTests(B), false, "handed off, nothing dirty yet");
  const fullBefore = { ...store.getPersistenceCounters().fullDiffs };
  fakes[0].emit("exit", 1);                                   // the worker dies
  assert.equal(store._isTableDirtyForTests(A), true, "A's rows are dirty again");
  assert.equal(store._isTableDirtyForTests(B), true, "B's rows are dirty again");
  assert.equal(store.flushTableSync(A).success, true, "the next worker lands A");
  assert.equal(store.flushTableSync(B).success, true, "and B");
  const check = new Database(DB_PATH);
  assert.equal(count(check, A, "a%"), 2);
  assert.equal(count(check, B, "b1"), 1);
  assert.equal(count(check, A, "seed"), 1, "the seed row (same batch) was not lost either");
  check.close();
  assert.deepEqual(store.getPersistenceCounters().fullDiffs, fullBefore, "re-dirty was by exact row, not a full diff");
});
