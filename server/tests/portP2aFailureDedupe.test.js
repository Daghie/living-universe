"use strict";

// R23 (28 Nov): the direct-lane failure ERROR line is deduped per table + row key + schema error
// (not per retry; the operation id must not be part of the key). Own file: it loads the whole gameStore.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
test.after(() => require("../src/gameStore")._closeSqliteForTests());

test("a refused direct-lane row retried 3x logs one ERROR line; a new refusal after a good save logs one more", t => {
  const store = require("../src/gameStore");
  const log = require("../src/utils/logger");
  const lines = [];
  t.mock.method(log, "flushStack", () => {});
  t.mock.method(log, "writeServerLog", () => {});
  t.mock.method(log, "printError", (line) => lines.push(String(line)));
  const failure = (operationId) => ({ table: "dedupeTable", operationId,
    error: 'save refused upsert of dedupeTable row "bad1": CHECK constraint failed: json NOT LIKE' });
  // Each retry is a new batch with a new operation id: only table + row key + schema error may key the dedupe.
  for (let id = 1; id <= 3; id++) store._handleDirectLaneFailureForTests(failure(id));
  assert.equal(lines.filter((l) => l.includes("persistence direct write failed for dedupeTable")).length, 1);
  // A worker ack for the table clears the dedupe: the next refusal of the same row is a new event.
  // Mutant: delete 'directFailureLogged.delete(operation.table)' in handlePersistenceWorkerAcknowledged -> red.
  assert.deepEqual(store.getBlockedTables(), ["dedupeTable"], "the held table is exposed to the NOT SAVING surface");
  // The real ack handler (registered on persistenceWorker.onAcknowledged/onDirectAcknowledged) clears it.
  // operationId 0 <= the table's last completed id: a stale-duplicate ack, which returns after the clear.
  store._handleAcknowledgedForTests({ table: "dedupeTable", operationId: 0 });
  assert.deepEqual(store.getBlockedTables(), []);
  store._handleDirectLaneFailureForTests(failure(4));
  assert.equal(lines.filter((l) => l.includes("persistence direct write failed for dedupeTable")).length, 2);
});
