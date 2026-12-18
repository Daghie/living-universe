"use strict";

// Port 261115.2: stock's raw-text boot baseline, adapted to LU's fingerprints. Loading a
// table fingerprints the text SQLite returned instead of JSON.stringify of the value just
// parsed from it. A row whose stored text is not JSON.stringify's own output reads as
// changed once and is written again in canonical form; nothing is dirty after the load,
// and nothing is written twice.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const sqliteStore = require(path.join(repoRoot, "server/src/gameStore/sqliteStore"));
const persistenceWorker = require(path.join(repoRoot, "server/src/gameStore/persistenceWorker"));
const { fingerprintRowText } = require(path.join(repoRoot, "server/src/gameStore/rowFingerprint"));

const TABLE = "mail";
const SEP = sqliteStore.ROW_KEY_SEP;
const rowKey = (id) => `mailboxes${SEP}${id}`;
const CANONICAL = '{"unread":1}';
const LOOSE = '{ "unread": 2 }'; // valid JSON, not JSON.stringify output

const batches = [];
const realEnqueue = sqliteStore.enqueuePersistenceOperation;
sqliteStore.enqueuePersistenceOperation = function recordingEnqueue(table, upserts, deletes, ...rest) {
  batches.push({ table, upserts: upserts.map(([key, text]) => [key, text]), deletes: [...deletes] });
  return realEnqueue.call(this, table, upserts, deletes, ...rest);
};
const realSubmitDirect = persistenceWorker.submitDirect;
persistenceWorker.submitDirect = function recordingSubmit(dbPath, table, upserts, deletes, ...rest) {
  batches.push({ table, upserts: upserts.map(([key, text]) => [key, text]), deletes: [...deletes] });
  return realSubmitDirect.call(this, dbPath, table, upserts, deletes, ...rest);
};

function forceFullDiffAndTake() {
  batches.length = 0;
  // A forced root write of the live object: the next flush diffs every row.
  assert.equal(gameStore.write(TABLE, "/", gameStore.read(TABLE, "/").data, { force: true }).success, true);
  assert.equal(gameStore.flushTableSync(TABLE).success, true);
  return batches.filter((batch) => batch.table === TABLE).map((batch) => ({
    upserts: Object.fromEntries(batch.upserts),
    deletes: [...batch.deletes].sort(),
  }));
}

test.after(() => {
  sqliteStore.enqueuePersistenceOperation = realEnqueue;
  persistenceWorker.submitDirect = realSubmitDirect;
  gameStore._closeSqliteForTests();
});

test("the load fingerprints SQLite's own text; a non-canonical row is rewritten once", t => {
  gameStore.ensureTable(TABLE);
  assert.equal(gameStore.flushTableSync(TABLE).success, true);
  // The row group's own skeleton row is stored too, as on a real store.
  t.mock.method(sqliteStore, "loadExistingRows", () => [
    { key: "mailboxes", json: "{}" },
    { key: rowKey(1), json: CANONICAL },
    { key: rowKey(2), json: LOOSE },
  ]);
  gameStore._loadSqliteTableForTests(TABLE);
  t.mock.restoreAll();

  assert.equal(gameStore._flushBaselineEntryForTests(TABLE, rowKey(1)), fingerprintRowText(CANONICAL));
  assert.equal(gameStore._flushBaselineEntryForTests(TABLE, rowKey(2)), fingerprintRowText(LOOSE),
    "the baseline is the raw text's fingerprint, not a second JSON.stringify");
  assert.equal(gameStore._isTableDirtyForTests(TABLE), false, "nothing is dirty after the load");
  assert.deepEqual(gameStore.read(TABLE, "/mailboxes/2").data, { unread: 2 });

  assert.deepEqual(forceFullDiffAndTake(), [{ upserts: { [rowKey(2)]: '{"unread":2}' }, deletes: [] }],
    "only the non-canonical row is written, in canonical form");
  assert.equal(gameStore._flushBaselineEntryForTests(TABLE, rowKey(2)), fingerprintRowText('{"unread":2}'));
  assert.deepEqual(forceFullDiffAndTake(), [], "a second full diff writes nothing");
});
