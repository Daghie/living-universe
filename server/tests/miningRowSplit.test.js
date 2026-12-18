"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

// perf-minerows (1 Nov 2026): miningRuntimeState kept one row per solar system -- every rock of every
// belt and the ring of off-grid mining receipts in it. The busiest system's row was 2.3 MB; a rock
// mined down rewrote it, twice (table + journal), and one such journal INSERT held the game thread
// for 6 s. Rocks are rows of 32 and each receipt is a row of its own now; callers still read and
// write /systems/<id>/entities/<rock>, nothing about the paths or the state changed.
//
//   * round trip: store layout -> nested state is lossless and order independent; every stored row
//     is what rowValueForKey says it is (the partial flush relies on it)
//   * bytes: a rock mined down writes one ~12 KB row, a receipt one ~1.3 KB row, not the system row
//   * the whole-record write the off-grid mining transaction makes still writes only what changed
//   * deletes: an emptied rock row, a pruned receipt and a removed system leave no stored rows behind
//   * a system saved without the marker for a field that appears later still keeps that field

const database = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const rowSubsplit = require("../src/gameStore/rowSubsplit");
const { createVirtualMiningTransactionService } = require("../src/services/mining/virtualMiningTransactions");
const fixture = require("./helpers/miningRowFixture");
const { diskRows } = require("./helpers/rowImage");
const { finishPending } = require("./helpers/finishPending");

const T = "miningRuntimeState";
const SEP = "\u001f";
test.after(() => database._closeSqliteForTests());

const { tapJournal } = require("./helpers/journalTap");

function captureWrites(t) {
  const writes = [];
  // b22 A2: one tap for the legacy journal INSERT and the direct lane's submit.
  tapJournal(t, (table, upserts, deletes) => {
    writes.push({ table, upserts: upserts.map(([key, json]) => ({ key, bytes: Buffer.byteLength(json) })), deletes: [...deletes] });
  });
  return writes;
}

function flush() {
  assert.equal(database.flushTableSync(T).success, true);
}

function rowsOf(writes) { return writes.flatMap(w => w.upserts); }

test("the stored rows put back give the same state, in any order, and every row matches rowValueForKey", () => {
  const state = { systems: fixture.buildSystems(), moonBeltClock: { revision: 1, onlineMs: 5 } };
  const rows = sqliteStore.explodeToRows(T, state);
  const keys = Object.keys(rows);
  assert.ok(keys.length > 60, `${keys.length} rows`);
  const assembled = sqliteStore.assembleFromRows(T, rows);
  assert.deepEqual(assembled, state);
  const shuffled = Object.fromEntries([...keys].reverse().map(key => [key, rows[key]]));
  assert.deepEqual(sqliteStore.assembleFromRows(T, shuffled), state);
  for (const key of keys) assert.deepEqual(sqliteStore.rowValueForKey(T, state, key), rows[key], key);
  const bytes = Object.fromEntries(keys.map(key => [key, Buffer.byteLength(JSON.stringify(rows[key]))]));
  const biggest = Math.max(...keys.filter(k => k.split(SEP).length === 4).map(k => bytes[k]));
  assert.ok(biggest < 16_000, `largest rock/receipt row ${biggest} bytes`);
  const record = bytes[`systems${SEP}${fixture.BIG}`];
  assert.ok(record < 3_000, `the system record row is ${record} bytes (was ~740 KB with the rocks in it)`);
  // the record keeps its field order and the fields that were empty or absent
  assert.deepEqual(Object.keys(assembled.systems[fixture.BIG]), ["moonBelts", "entities", "virtualMiningTransactions"]);
  assert.deepEqual(assembled.systems[fixture.NO_ROCKS], state.systems[fixture.NO_ROCKS]);
  assert.equal("entities" in assembled.systems[fixture.BARE], false);
});

test("a rock mined down writes its 32-rock row; a receipt writes its own row; nothing else", t => {
  database.ensureTable(T);
  assert.equal(database.write(T, "/systems", fixture.buildSystems()).success, true);
  flush();
  const writes = captureWrites(t);
  const rockID = fixture.BELT_BASE + 2048 * 2 + 77;
  const rock = database.read(T, `/systems/${fixture.BIG}/entities/${rockID}`).data;
  assert.equal(database.write(T, `/systems/${fixture.BIG}/entities/${rockID}`, { ...rock, remainingQuantity: 12, revision: 1 }).success, true);
  flush();
  const rows = rowsOf(writes);
  t.diagnostic(`bytes for one rock: ${rows.map(r => r.bytes).join("+")}`);
  assert.equal(rows.length, 1, JSON.stringify(rows));
  assert.match(rows[0].key, new RegExp(`^systems${SEP}${fixture.BIG}${SEP}entities${SEP}\\d+$`));
  assert.ok(rows[0].bytes < 16_000, `${rows[0].bytes} bytes (the whole system row is ~740 KB)`);
  assert.deepEqual(writes.map(w => w.deletes), [[]]);

  writes.length = 0;
  const id = "living_flight_9999:mining:1:000001:virtual:0:9999";
  assert.equal(database.write(T, `/systems/${fixture.BIG}/virtualMiningTransactions/${id}`, fixture.receipt(9999, fixture.BIG, 40_291_748)).success, true);
  flush();
  assert.equal(rowsOf(writes).length, 1);
  assert.ok(rowsOf(writes)[0].bytes < 3_000, `${rowsOf(writes)[0].bytes}`);
});

test("the off-grid mining transaction (reads the system, writes the whole record back) writes its rock and its receipt", async t => {
  database.ensureTable(T);
  assert.equal(database.write(T, "/systems", fixture.buildSystems()).success, true);
  flush();
  const writes = captureWrites(t);
  const service = createVirtualMiningTransactionService({ repository: database, tableName: T });
  const rockID = fixture.BELT_BASE + 5;
  // b22 A2: on the direct lane the save is durable when the worker acknowledges it, so the first call
  // answers pending and the retry (same frozen receipt) succeeds: the result and the rows are unchanged.
  const result = await finishPending(() => service.applyPersistedMiningBatch({ transactionID: "tx-split-1", eventID: "ev-split-1", systemID: fixture.BIG,
    beltID: 40_291_748, allocations: [{ entityID: rockID, requestedQuantity: 100 }] }, { isSystemSceneLoaded: () => false, nowMs: 1_793_999_999_000 }),
  r => r.success === true);
  assert.equal(result.success, true, JSON.stringify(result));
  const rows = rowsOf(writes);
  const total = rows.reduce((sum, row) => sum + row.bytes, 0);
  t.diagnostic(`rows: ${rows.map(r => `${r.key.split(SEP).slice(2).join("/")}=${r.bytes}`).join(", ")} total ${total}`);
  assert.ok(rows.length >= 2 && rows.length <= 4, `${rows.length} rows: ${rows.map(r => r.key).join(" | ")}`);
  assert.ok(rows.some(r => r.key.includes(`${SEP}entities${SEP}`)));
  assert.ok(rows.some(r => r.key.includes(`${SEP}virtualMiningTransactions${SEP}tx-split-1`)));
  assert.ok(total < 40_000, `${total} bytes for a transaction on a 2,000-rock system (one 740 KB row before)`);
  assert.equal(database.read(T, `/systems/${fixture.BIG}/entities/${rockID}`).data.remainingQuantity, 300);
});

test("writing a whole belt back unchanged (baseline seeding) writes nothing; one changed rock writes one row", t => {
  database.ensureTable(T);
  assert.equal(database.write(T, "/systems", fixture.buildSystems()).success, true);
  flush();
  const writes = captureWrites(t);
  const entities = database.read(T, `/systems/${fixture.BIG}/entities`).data;
  assert.equal(database.write(T, `/systems/${fixture.BIG}/entities`, entities).success, true);
  flush();
  assert.equal(rowsOf(writes).length, 0, "an identical write is not a change");
  const id = Object.keys(entities)[1500];
  entities[id].remainingQuantity = 3;
  assert.equal(database.write(T, `/systems/${fixture.BIG}/entities`, entities).success, true);
  flush();
  assert.equal(rowsOf(writes).length, 1);
});

test("deleting rows: an emptied rock row, a pruned receipt and a removed system leave nothing stored", () => {
  database.ensureTable(T);
  assert.equal(database.write(T, "/systems", fixture.buildSystems()).success, true);
  flush();
  const stored = () => Object.keys(diskRows(sqliteStore.getDatabasePath(), T));
  const before = stored().filter(key => key.startsWith(`systems${SEP}${fixture.SMALL}${SEP}`));
  assert.ok(before.length > 3);
  // remove every rock of the first bucket of the small system
  const entities = database.read(T, `/systems/${fixture.SMALL}/entities`).data;
  const firstBucket = rowSubsplit.bucketOf(rowSubsplit.fieldFor(rowSubsplit.specFor(T, "systems"), "entities"), Object.keys(entities)[0]);
  const spec = rowSubsplit.specFor(T, "systems"), field = rowSubsplit.fieldFor(spec, "entities");
  for (const id of Object.keys(entities)) {
    if (rowSubsplit.bucketOf(field, id) === firstBucket) assert.equal(database.remove(T, `/systems/${fixture.SMALL}/entities/${id}`).success, true);
  }
  const receiptID = Object.keys(database.read(T, `/systems/${fixture.SMALL}/virtualMiningTransactions`).data)[0];
  assert.equal(database.remove(T, `/systems/${fixture.SMALL}/virtualMiningTransactions/${receiptID}`).success, true);
  flush();
  const after = stored();
  assert.equal(after.includes(rowSubsplit.chunkRowKey("systems", String(fixture.SMALL), "entities", firstBucket)), false);
  assert.equal(after.includes(rowSubsplit.chunkRowKey("systems", String(fixture.SMALL), "virtualMiningTransactions", receiptID)), false);
  assert.equal(after.filter(key => key.startsWith(`systems${SEP}${fixture.SMALL}${SEP}`)).length, before.length - 2);
  assert.equal(database.remove(T, `/systems/${fixture.SMALL}`).success, true);
  flush();
  assert.deepEqual(stored().filter(key => key.startsWith(`systems${SEP}${fixture.SMALL}`)), []);
  const cold = sqliteStore.assembleFromRows(T, Object.fromEntries(Object.entries(diskRows(sqliteStore.getDatabasePath(), T)).map(([k, v]) => [k, JSON.parse(v)])));
  assert.deepEqual(cold.systems, database.read(T, "/systems").data);
});

test("a new system, and a field that appears after the record was saved, survive a cold read", () => {
  database.ensureTable(T);
  const cold = () => sqliteStore.assembleFromRows(T, Object.fromEntries(Object.entries(diskRows(sqliteStore.getDatabasePath(), T)).map(([k, v]) => [k, JSON.parse(v)])));
  // a system that first exists because a rock is written into it
  assert.equal(database.write(T, "/systems/30009001/entities/9001", fixture.rock(9001, 40000001)).success, true);
  flush();
  assert.deepEqual(cold().systems["30009001"], { entities: { 9001: fixture.rock(9001, 40000001) } });
  // a record saved with only a moon belt slot, which later gets rocks and a receipt
  assert.equal(database.write(T, "/systems/30009002/moonBelts/40000002", { phase: "ready" }).success, true);
  flush();
  assert.deepEqual(cold().systems["30009002"], { moonBelts: { 40000002: { phase: "ready" } } });
  assert.equal(database.write(T, "/systems/30009002/entities/9002", fixture.rock(9002, 40000002)).success, true);
  assert.equal(database.write(T, "/systems/30009002/virtualMiningTransactions/tx-late", { status: "COMMITTED" }).success, true);
  flush();
  assert.deepEqual(cold().systems["30009002"], {
    moonBelts: { 40000002: { phase: "ready" } }, entities: { 9002: fixture.rock(9002, 40000002) },
    virtualMiningTransactions: { "tx-late": { status: "COMMITTED" } } });
});

test("a split table refuses transient paths, and a torn layout is refused instead of guessed", () => {
  assert.throws(() => database.setTransientPaths(T, ["/systems/1/entities/2"], true), /not supported/);
  const rows = sqliteStore.explodeToRows(T, { systems: fixture.buildSystems() });
  // a split row without its system record
  const lost = { ...rows }; delete lost[`systems${SEP}${fixture.SMALL}`];
  assert.throws(() => sqliteStore.assembleFromRows(T, lost), error => error.code === "ROW_SUBSPLIT_TORN" && /restore the game store/.test(error.message));
  // a record with a revision this build does not know
  const future = { ...rows, [`systems${SEP}${fixture.SMALL}`]: { ...rows[`systems${SEP}${fixture.SMALL}`], entities: { __rowSplit: 99 } } };
  assert.throws(() => sqliteStore.assembleFromRows(T, future), error => error.code === "ROW_SUBSPLIT_TORN");
  // stray split rows beside a record still in the older layout: the older record wins
  const older = { ...rows, [`systems${SEP}${fixture.SMALL}`]: fixture.buildSystems()[fixture.SMALL] };
  assert.deepEqual(sqliteStore.assembleFromRows(T, older).systems[fixture.SMALL], fixture.buildSystems()[fixture.SMALL]);
});

test("a transaction over two rock rows travels as ONE journal operation: both rock rows and the receipt, nothing else", async t => {
  database.ensureTable(T);
  assert.equal(database.write(T, "/systems", fixture.buildSystems()).success, true);
  flush();
  const writes = captureWrites(t);
  const service = createVirtualMiningTransactionService({ repository: database, tableName: T });
  // two rocks of ONE belt (the transaction only debits its own belt) that sit in different 32-rock rows
  const [a, b] = [fixture.BELT_BASE + 3, fixture.BELT_BASE + 300];
  const result = await finishPending(() => service.applyPersistedMiningBatch({ transactionID: "tx-atomic", eventID: "ev-atomic", systemID: fixture.BIG,
    beltID: 40_291_748, allocations: [{ entityID: a, requestedQuantity: 10 }, { entityID: b, requestedQuantity: 20 }] },
  { isSystemSceneLoaded: () => false, nowMs: 1_793_999_999_000 }), r => r.success === true);
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(writes.length, 1, "one journal operation for the whole transaction");
  const keys = writes[0].upserts.map(row => row.key).sort();
  const field = rowSubsplit.fieldFor(rowSubsplit.specFor(T, "systems"), "entities");
  const rockRow = id => rowSubsplit.chunkRowKey("systems", String(fixture.BIG), "entities", rowSubsplit.bucketOf(field, id));
  assert.deepEqual(keys, [rockRow(a), rockRow(b), rowSubsplit.chunkRowKey("systems", String(fixture.BIG), "virtualMiningTransactions", "tx-atomic")].sort());
  assert.notEqual(rockRow(a), rockRow(b));
  assert.deepEqual(writes[0].deletes, []);
});
