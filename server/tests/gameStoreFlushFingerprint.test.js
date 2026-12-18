"use strict";

// The flush baseline keeps a fingerprint (length + SHA-1) of each row's last saved JSON text
// instead of the text (perf-flushhash, 2026-11-01: ~100 MB of heap for a played world). These tests
// pin that the "did this row change since the last save?" answer is the same one the text compare
// gave, on every path that builds or advances the baseline.

// Must precede every product import.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const sqliteStore = require(path.join(repoRoot, "server/src/gameStore/sqliteStore"));
const { fingerprintRowText, setHashForTests } = require(
  path.join(repoRoot, "server/src/gameStore/rowFingerprint"),
);

const TABLE = "mail";
const SEP = sqliteStore.ROW_KEY_SEP;
const rowKey = (id) => `mailboxes${SEP}${id}`;

// Every batch the store hands to the journal, as [table, upsert keys, upsert texts, delete keys].
const batches = [];
const realEnqueue = sqliteStore.enqueuePersistenceOperation;
sqliteStore.enqueuePersistenceOperation = function recordingEnqueue(table, upserts, deletes, ...rest) {
  batches.push({
    table,
    upserts: upserts.map(([key, text]) => [key, text]),
    deletes: [...deletes],
  });
  return realEnqueue.call(this, table, upserts, deletes, ...rest);
};

// b22 A2: the direct lane (default) hands the same batch to the worker instead.
const persistenceWorker = require(path.join(repoRoot, "server/src/gameStore/persistenceWorker"));
const realSubmitDirect = persistenceWorker.submitDirect;
persistenceWorker.submitDirect = function recordingSubmit(dbPath, table, upserts, deletes, ...rest) {
  batches.push({
    table,
    upserts: upserts.map(([key, text]) => [key, text]),
    deletes: [...deletes],
  });
  return realSubmitDirect.call(this, dbPath, table, upserts, deletes, ...rest);
};

function flushAndTake() {
  batches.length = 0;
  gameStore.flushTableSync(TABLE);
  return batches.filter((batch) => batch.table === TABLE).map((batch) => ({
    upserts: Object.fromEntries(batch.upserts),
    deletes: [...batch.deletes].sort(),
  }));
}

test.after(() => {
  setHashForTests();
  sqliteStore.enqueuePersistenceOperation = realEnqueue;
  persistenceWorker.submitDirect = realSubmitDirect;
  gameStore._closeSqliteForTests();
});

test("fingerprint: length first, then a 160-bit hash; a one-character change never matches", () => {
  const a = JSON.stringify({ unread: 1, name: "a".repeat(200) });
  const fp = fingerprintRowText(a);
  assert.match(fp, /^\d+:[A-Za-z0-9_-]{27}$/);
  assert.equal(fp.split(":")[0], String(a.length));
  assert.equal(fingerprintRowText(a), fp, "same text, same fingerprint");
  // Same length, one character different, over many rows.
  for (let i = 0; i < 2000; i += 1) {
    const x = JSON.stringify({ n: i, pad: "p".repeat(i % 50) });
    const y = x.replace(/\d/, (d) => String((Number(d) + 1) % 10));
    assert.equal(x.length, y.length);
    assert.notEqual(fingerprintRowText(x), fingerprintRowText(y), `row ${i}`);
  }
  assert.notEqual(fingerprintRowText("{}"), fingerprintRowText("[]"));
});

test("the baseline holds a short fingerprint, not the row text", () => {
  gameStore.ensureTable(TABLE);
  const big = { messages: "m".repeat(5000) };
  gameStore.write(TABLE, `/mailboxes/100`, big);
  flushAndTake();
  const entry = gameStore._flushBaselineEntryForTests(TABLE, rowKey(100));
  assert.equal(typeof entry, "string");
  assert.ok(entry.length < 64, `baseline entry is ${entry.length} chars`);
  assert.notEqual(entry, JSON.stringify(big));
  assert.equal(entry, fingerprintRowText(JSON.stringify(big)));
});

test("scripted changes write exactly the rows a text compare wrote (partial diff)", () => {
  gameStore.ensureTable(TABLE);
  flushAndTake();

  gameStore.write(TABLE, "/mailboxes/1", { unread: 1 });
  gameStore.write(TABLE, "/mailboxes/2", { unread: 2, tags: ["a", "b"] });
  assert.deepEqual(flushAndTake(), [{
    upserts: { [rowKey(1)]: '{"unread":1}', [rowKey(2)]: '{"unread":2,"tags":["a","b"]}' },
    deletes: [],
  }]);

  // Same text again (distinct object): nothing is written.
  gameStore.write(TABLE, "/mailboxes/1", { unread: 1 });
  assert.deepEqual(flushAndTake(), []);

  // Same length, different text.
  gameStore.write(TABLE, "/mailboxes/1", { unread: 7 });
  assert.deepEqual(flushAndTake(), [{ upserts: { [rowKey(1)]: '{"unread":7}' }, deletes: [] }]);

  // Different length.
  gameStore.write(TABLE, "/mailboxes/2", { unread: 2, tags: ["a", "b", "c"] });
  assert.deepEqual(flushAndTake(), [{
    upserts: { [rowKey(2)]: '{"unread":2,"tags":["a","b","c"]}' },
    deletes: [],
  }]);

  // Remove, then write back the same text: the row must be written again.
  gameStore.remove(TABLE, "/mailboxes/1");
  assert.deepEqual(flushAndTake(), [{ upserts: {}, deletes: [rowKey(1)] }]);
  gameStore.write(TABLE, "/mailboxes/1", { unread: 7 });
  assert.deepEqual(flushAndTake(), [{ upserts: { [rowKey(1)]: '{"unread":7}' }, deletes: [] }]);
});

test("a root write is diffed row by row against the same baseline (full diff)", () => {
  gameStore.ensureTable(TABLE);
  flushAndTake();
  const root = JSON.parse(JSON.stringify(gameStore.read(TABLE, "/").data));
  root.mailboxes[3] = { unread: 3 };
  root.mailboxes[2] = { unread: 2, tags: ["x"] };
  delete root.mailboxes[1];
  gameStore.write(TABLE, "/", root);
  const [batch] = flushAndTake();
  assert.deepEqual(batch.upserts, {
    [rowKey(3)]: '{"unread":3}',
    [rowKey(2)]: '{"unread":2,"tags":["x"]}',
  });
  assert.deepEqual(batch.deletes, [rowKey(1)]);

  // Writing the identical root again changes nothing.
  gameStore.write(TABLE, "/", JSON.parse(JSON.stringify(root)));
  assert.deepEqual(flushAndTake(), []);
});

test("a baseline rebuilt from the saved rows (restart / worker recovery) stays exact", () => {
  gameStore.ensureTable(TABLE);
  gameStore.write(TABLE, "/mailboxes/50", { unread: 5 });
  flushAndTake();
  const before = gameStore._flushBaselineEntryForTests(TABLE, rowKey(50));

  gameStore._rebuildFlushBaselineFromDiskForTests(TABLE);
  assert.equal(gameStore._flushBaselineEntryForTests(TABLE, rowKey(50)), before);
  gameStore.write(TABLE, "/mailboxes/50", { unread: 5 });
  assert.deepEqual(flushAndTake(), [], "unchanged row rewritten after a baseline rebuild");
  gameStore.write(TABLE, "/mailboxes/50", { unread: 6 });
  assert.deepEqual(flushAndTake(), [{ upserts: { [rowKey(50)]: '{"unread":6}' }, deletes: [] }]);

  // The load path (first read of a table after a restart) builds the same fingerprints.
  gameStore._loadSqliteTableForTests(TABLE);
  assert.equal(
    gameStore._flushBaselineEntryForTests(TABLE, rowKey(50)),
    fingerprintRowText('{"unread":6}'),
  );
  gameStore.write(TABLE, "/mailboxes/50", { unread: 6 });
  assert.deepEqual(flushAndTake(), []);
});

test("even a hash that collides on every row cannot hide a change of length", () => {
  gameStore.ensureTable(TABLE);
  gameStore.write(TABLE, "/mailboxes/60", { unread: 1 });
  flushAndTake();
  setHashForTests(() => "always-the-same");
  try {
    // The baseline of row 60 was built with SHA-1; rebuild it with the colliding hash.
    gameStore._rebuildFlushBaselineFromDiskForTests(TABLE);
    assert.equal(
      gameStore._flushBaselineEntryForTests(TABLE, rowKey(60)),
      `${'{"unread":1}'.length}:always-the-same`,
    );
    // Longer text: the length half of the fingerprint differs, so the write still happens.
    gameStore.write(TABLE, "/mailboxes/60", { unread: 1, extra: true });
    assert.deepEqual(flushAndTake(), [{
      upserts: { [rowKey(60)]: '{"unread":1,"extra":true}' },
      deletes: [],
    }]);
    // A second row whose text is new is written, and an identical re-save is still skipped.
    gameStore.write(TABLE, "/mailboxes/61", { unread: 9 });
    assert.equal(flushAndTake().length, 1);
    gameStore.write(TABLE, "/mailboxes/61", { unread: 9 });
    assert.deepEqual(flushAndTake(), []);
  } finally {
    setHashForTests();
    gameStore._rebuildFlushBaselineFromDiskForTests(TABLE);
  }
});
