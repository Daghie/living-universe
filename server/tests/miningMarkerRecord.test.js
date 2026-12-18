"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

// perf-markerfix (1 Nov 2026): the flush baseline holds a fingerprint of each row, not its text
// (perf-flushhash), so the row split could no longer see in the baseline that a system's record row
// already carried its markers, and rewrote the record (every system field but the rocks) with every
// rock write. rowSubsplit keeps its own memory-only note of the markers it saw where gameStore
// saved or loaded the record. These tests pin the behaviour that note buys:
//   * a rock write after the record was saved writes the rock row and nothing else
//   * the same after a restart (the note is rebuilt from the stored rows)
//   * a new or older-layout record is written once with its first rock row, then not again
//   * the note follows the baseline: a deleted row or a rebuilt table leaves nothing behind

const database = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const rowSubsplit = require("../src/gameStore/rowSubsplit");
const { setHashForTests } = require("../src/gameStore/rowFingerprint");
const crypto = require("node:crypto");
const fixture = require("./helpers/miningRowFixture");

const T = "miningRuntimeState";
const SEP = "\u001f";
const recordKey = id => `systems${SEP}${id}`;
test.after(() => { setHashForTests(); database._closeSqliteForTests(); });

// A record row that is looked at is fingerprinted (a split record row is the only text with a marker in it), so
// counting those fingerprints counts how often a flush re-serialized and compared a record row. A row that is
// unchanged is not written either way, so the cost this fix removes is that work, not a journal row.
function countRecordFingerprints() {
  const seen = { count: 0 };
  setHashForTests(text => { if (text.includes('"__rowSplit"')) seen.count += 1; return crypto.hash("sha1", text, "base64url"); });
  return seen;
}

const { tapJournal } = require("./helpers/journalTap");

function captureWrites(t) {
  const writes = [];
  tapJournal(t, (table, upserts, deletes) => {
    writes.push({ table, keys: upserts.map(([key]) => key), deletes: [...deletes] });
  });
  return writes;
}

function flush() {
  assert.equal(database.flushTableSync(T).success, true);
}

const keysOf = writes => writes.flatMap(write => write.keys);
const isChunk = key => key.split(SEP).length === 4;
const isRecord = key => key.split(SEP).length === 2;

function mineRock(systemID, rockID, quantity) {
  const path = `/systems/${systemID}/entities/${rockID}`;
  const rock = database.read(T, path).data;
  assert.ok(rock, `rock ${rockID} exists`);
  assert.equal(database.write(T, path, { ...rock, remainingQuantity: quantity, revision: quantity }).success, true);
}

function saveSystem(systemID, belts, rocksPerBelt) {
  const system = fixture.system(systemID, belts, rocksPerBelt, 2);
  assert.equal(database.write(T, `/systems/${systemID}`, system).success, true);
  flush();
  return Object.keys(system.entities);
}

test("after a system's record is saved with its markers, 100 rock writes write 100 rock rows, no record row, and never look at it", t => {
  database.ensureTable(T);
  const rocks = saveSystem(30011001, 2, 80);
  assert.equal(rowSubsplit.hasSavedMarker(T, recordKey(30011001), "entities"), true);
  assert.equal(rowSubsplit.hasSavedMarker(T, recordKey(30011001), "virtualMiningTransactions"), true);
  const writes = captureWrites(t);
  const looked = countRecordFingerprints();
  for (let i = 0; i < 100; i += 1) {
    mineRock(30011001, rocks[i], 399 - i);
    flush();
  }
  const keys = keysOf(writes);
  assert.equal(keys.filter(isChunk).length, 100, "one rock row per write");
  assert.equal(keys.filter(isRecord).length, 0, "the record row is not rewritten");
  assert.equal(keys.length, 100);
  assert.equal(looked.count, 0, "the record row is not even re-serialized and compared");
  setHashForTests();
});

test("after a restart (load from SQLite) the first rock writes neither write nor look at the record row", t => {
  database.ensureTable(T);
  const rocks = saveSystem(30011002, 1, 70);
  rowSubsplit.resetSavedRows(T); // what a new process starts with
  database._loadSqliteTableForTests(T); // the restart: rebuilds the baseline and the note from the stored rows
  assert.equal(rowSubsplit.hasSavedMarker(T, recordKey(30011002), "entities"), true, "rebuilt from the stored record");
  const writes = captureWrites(t);
  const looked = countRecordFingerprints();
  mineRock(30011002, rocks[3], 12);
  flush();
  mineRock(30011002, rocks[40], 13);
  flush();
  const keys = keysOf(writes);
  assert.equal(keys.filter(isRecord).length, 0, JSON.stringify(keys));
  assert.equal(keys.filter(isChunk).length, 2);
  assert.equal(looked.count, 0, "and does not look at it");
  setHashForTests();
});

test("a new system's record row is written once with its first rock row, then not again", t => {
  database.ensureTable(T);
  // a system known only by its moon belts: its record row carries no marker yet
  assert.equal(database.write(T, "/systems/30011003", { moonBelts: { 40000005: { phase: "preparing" } } }).success, true);
  flush();
  assert.equal(rowSubsplit.hasSavedMarker(T, recordKey(30011003), "entities"), false);
  const writes = captureWrites(t);
  const rock = fixture.rock(fixture.BELT_BASE + 5, 40_291_748);
  assert.equal(database.write(T, `/systems/30011003/entities/${rock.entityID}`, rock).success, true);
  flush();
  assert.deepEqual(keysOf(writes).filter(isRecord), [recordKey(30011003)], "once, with the first rock row");
  assert.equal(keysOf(writes).filter(isChunk).length, 1);
  assert.equal(rowSubsplit.hasSavedMarker(T, recordKey(30011003), "entities"), true);
  writes.length = 0;
  mineRock(30011003, rock.entityID, 7);
  flush();
  assert.equal(keysOf(writes).filter(isRecord).length, 0, "not again");
  assert.equal(keysOf(writes).filter(isChunk).length, 1);
});

test("an older-layout record (no marker) is converted with its rock rows once, then left alone", t => {
  database.ensureTable(T);
  const id = 30011004;
  const system = fixture.system(id, 1, 50, 1);
  // the stored row as an older build wrote it: the rocks inside the record, no marker
  sqliteStore.applyChanges(T, [[recordKey(id), JSON.stringify(system)]], [], database._persistenceOwnerFenceForTests());
  database._loadSqliteTableForTests(T);
  assert.equal(rowSubsplit.hasSavedMarker(T, recordKey(id), "entities"), false, "no marker in the older row");
  const writes = captureWrites(t);
  flush();
  assert.ok(keysOf(writes).includes(recordKey(id)), "the record is rewritten with its markers");
  assert.ok(keysOf(writes).some(isChunk), "and its rock rows are written");
  assert.equal(rowSubsplit.hasSavedMarker(T, recordKey(id), "entities"), true);
  writes.length = 0;
  mineRock(id, Object.keys(system.entities)[2], 5);
  flush();
  assert.equal(keysOf(writes).filter(isRecord).length, 0);
  assert.equal(keysOf(writes).filter(isChunk).length, 1);
});

test("the note follows the baseline: a deleted record row and a rebuilt table leave no markers behind", () => {
  database.ensureTable(T);
  const before = rowSubsplit.savedMarkerCount(T);
  saveSystem(30011005, 1, 40);
  assert.equal(rowSubsplit.savedMarkerCount(T), before + 1);
  assert.equal(database.remove(T, "/systems/30011005").success, true);
  flush();
  assert.equal(rowSubsplit.hasSavedMarker(T, recordKey(30011005), "entities"), false, "baseline row deleted -> forgotten");
  assert.equal(rowSubsplit.savedMarkerCount(T), before);

  // remove every system this file made, then rebuild the table's baseline from the (empty) disk
  const systems = database.read(T, "/systems").data || {};
  for (const id of Object.keys(systems)) assert.equal(database.remove(T, `/systems/${id}`).success, true);
  flush();
  assert.equal(rowSubsplit.savedMarkerCount(T), 0);
  saveSystem(30011006, 1, 10);
  assert.equal(rowSubsplit.savedMarkerCount(T), 1);
  database.remove(T, "/systems/30011006");
  flush();
  database._rebuildFlushBaselineFromDiskForTests(T);
  // (the empty "systems" group row itself stays in the baseline)
  assert.equal(database._flushBaselineEntryForTests(T, recordKey(30011006)), undefined);
  assert.equal(rowSubsplit.savedMarkerCount(T), 0, "a rebuilt baseline starts the note again");
});

test("the note is bounded by the record rows: chunk rows, other tables and unsplit groups are never noted", () => {
  const text = JSON.stringify({ entities: { __rowSplit: 1 } });
  rowSubsplit.resetSavedRows(T);
  rowSubsplit.noteSavedRow(T, `systems${SEP}1${SEP}entities${SEP}0`, text);
  rowSubsplit.noteSavedRow(T, `other${SEP}1`, text);
  rowSubsplit.noteSavedRow("someOtherTable", `systems${SEP}1`, text);
  rowSubsplit.noteSavedRow(T, `systems${SEP}1`, null);
  assert.equal(rowSubsplit.savedMarkerCount(T), 0);
  rowSubsplit.noteSavedRow(T, `systems${SEP}1`, JSON.stringify({ entities: { __rowSplit: 1 }, virtualMiningTransactions: { a: 1 } }));
  assert.equal(rowSubsplit.hasSavedMarker(T, `systems${SEP}1`, "entities"), true);
  assert.equal(rowSubsplit.hasSavedMarker(T, `systems${SEP}1`, "virtualMiningTransactions"), false, "only the marker counts");
  // a row saved again without a marker no longer counts
  rowSubsplit.noteSavedRow(T, `systems${SEP}1`, JSON.stringify({ moonBelts: {} }));
  assert.equal(rowSubsplit.savedMarkerCount(T), 0);
  rowSubsplit.resetSavedRows(T);
});
