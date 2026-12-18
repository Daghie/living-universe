"use strict";

// b22 A2 step 2 (#272/#361): the capsuleer recovery records get their own table so
// a capsuleer fence flushes only its own rows, not everyone's npcRuntimeState.
// The economy and the LU state stay together in npcRuntimeState (exactly-once).
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/gameStore");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const fences = require("../src/gameStore/durableHandoff");
const { tapJournal } = require("./helpers/journalTap");
const { createRecoveryStorage, TABLE, LEGACY_TABLE } = require("../src/_secondary/capsuleerRecovery/state");

const NEW_TABLE = "capsuleerRecoveryState";
const OLD_TABLE = "npcRuntimeState";
const repo = () => createTableRepository("in-space", { strict: true });
const row = (id, extra = {}) => ({ id, version: 1, phase: "home", ...extra });

function recordJournal(t) {
  const ops = [];
  tapJournal(t, (table, upserts) => ops.push({ table, keys: upserts.map(([key]) => key) }));
  return ops;
}

test("the small records live in their own table, the old table stays the fallback", () => {
  assert.equal(TABLE, NEW_TABLE);
  assert.equal(LEGACY_TABLE, OLD_TABLE);
  assert.deepEqual(sqliteStore.rowGroupsFor(NEW_TABLE).sort(),
    ["capsuleerGroupsV1", "capsuleerHoldsV1", "capsuleerOutcomesV1", "capsuleerPilotsV1", "capsuleerSafeReturnsV1"]);
});

test("migration: old rows in npcRuntimeState are copied to the new table on first use", () => {
  store.ensureTable(OLD_TABLE);
  assert.equal(store.write(OLD_TABLE, "/capsuleerPilotsV1/mig-1", row("mig-1", { from: "old" })).success, true);
  assert.equal(store.write(OLD_TABLE, "/capsuleerHoldsV1/mig-h", row("mig-h")).success, true);
  const storage = createRecoveryStorage(repo(), fences);
  assert.deepEqual(storage.get("pilots", "mig-1"), row("mig-1", { from: "old" }));
  assert.deepEqual(storage.get("holds", "mig-h"), row("mig-h"));
  assert.deepEqual(store.read(NEW_TABLE, "/capsuleerPilotsV1/mig-1").data, row("mig-1", { from: "old" }), "copied");
  assert.deepEqual(store.read(OLD_TABLE, "/capsuleerPilotsV1/mig-1").data, row("mig-1", { from: "old" }), "old rows kept for one bundle");
});

test("migration is idempotent: a second boot does not copy again or overwrite newer rows", () => {
  store.ensureTable(OLD_TABLE);
  store.write(OLD_TABLE, "/capsuleerPilotsV1/idem-1", row("idem-1", { v: 1 }));
  const first = createRecoveryStorage(repo(), fences);
  first.get("pilots", "idem-1");
  first.put("pilots", "idem-1", row("idem-1", { v: 2 }));         // newer than the old copy
  const spy = repo();
  let writes = 0;
  const write = spy.write;
  spy.write = (...args) => { writes += 1; return write(...args); };
  const second = createRecoveryStorage(spy, fences);               // "reboot"
  assert.equal(second.get("pilots", "idem-1").v, 2, "the new table wins; the old copy is not re-applied");
  assert.equal(writes, 0, "no second copy");
});

test("read-old fallback: while the copy cannot be flushed, reads still see the old rows", t => {
  store.ensureTable(OLD_TABLE);
  store.write(OLD_TABLE, "/capsuleerPilotsV1/fb-1", row("fb-1", { from: "old" }));
  store.remove("capsuleerRecoveryState", "/migrationV1");           // a fresh world: copy not done yet
  const failing = repo();
  const sync = failing.flushTableSync;
  failing.flushTableSync = () => ({ success: false, errorMsg: "DISK" });
  failing.flushTableAsync = () => ({ success: false, errorMsg: "DISK" });
  const storage = createRecoveryStorage(failing, { handoffFence: () => ({ success: false }), handoffOrSync: () => ({ success: false }) });
  assert.deepEqual(storage.get("pilots", "fb-1"), row("fb-1", { from: "old" }));
  assert.deepEqual([...storage.entries("pilots")].map(([id]) => id).includes("fb-1"), true);
  failing.flushTableSync = sync;
  delete failing.flushTableAsync;
});

test("isolation: a capsuleer put fences only its own table; pending LU rows stay dirty", t => {
  store.ensureTable(OLD_TABLE);
  store.write(OLD_TABLE, "/livingUniverseActorsV2/iso-actor", { actorID: "iso-actor" });
  const storage = createRecoveryStorage(repo(), fences);
  storage.get("pilots", "warm");                                   // migration/ensure done before we record
  const ops = recordJournal(t);
  storage.put("pilots", "iso-1", row("iso-1"));
  assert.deepEqual([...new Set(ops.map(op => op.table))], [NEW_TABLE], "only the capsuleer table was journaled");
  assert.equal(store.readPersisted(OLD_TABLE, "/livingUniverseActorsV2/iso-actor").success === true &&
    store.readPersisted(OLD_TABLE, "/livingUniverseActorsV2/iso-actor").data != null, false,
    "the LU row was not written by the capsuleer fence");
});

test("economy and LU state stay in one table and one journal op", t => {
  const groups = sqliteStore.rowGroupsFor(OLD_TABLE);
  assert.equal(groups.includes("livingUniverseActorsV2"), true);
  assert.equal(groups.includes("livingEconomyJobsV2"), true);
  assert.equal(sqliteStore.rowGroupsFor(NEW_TABLE).some(group => /^living/.test(group)), false);
  store.ensureTable(OLD_TABLE);
  store.flushTableSync(OLD_TABLE);
  store.write(OLD_TABLE, "/livingUniverseActorsV2/one-op-a", { actorID: "one-op-a" });
  store.write(OLD_TABLE, "/livingEconomyJobsV2/one-op-j", { jobID: "one-op-j" });
  const ops = recordJournal(t);
  assert.equal(store.flushTableSync(OLD_TABLE).success, true);
  const mine = ops.filter(op => op.keys.some(key => /one-op-/.test(key)));
  assert.equal(mine.length, 1, "one op");
  assert.equal(mine[0].table, OLD_TABLE);
  assert.equal(mine[0].keys.filter(key => /one-op-/.test(key)).length, 2, "both rows in it");
});

test("fallback: after a failed migration fence a newer put wins; get, list and entries return the NEW value", () => {
  store.ensureTable(OLD_TABLE);
  store.write(OLD_TABLE, "/capsuleerPilotsV1/newer-1", row("newer-1", { v: "old" }));
  store.remove("capsuleerRecoveryState", "/migrationV1");
  const failing = repo();
  const sync = failing.flushTableSync;
  let failMigration = true;
  failing.flushTableSync = table => failMigration ? { success: false, errorMsg: "DISK" } : sync(table);
  const storage = createRecoveryStorage(failing, fences);
  assert.equal(storage.get("pilots", "newer-1").v, "old", "before the put the legacy value is what exists");
  failMigration = false;                                           // handoff fences still work
  storage.put("pilots", "newer-1", row("newer-1", { v: "new" }));
  assert.equal(storage.get("pilots", "newer-1").v, "new", "get");
  assert.equal(storage.list("pilots")["newer-1"].v, "new", "list");
  const seen = [...storage.entries("pilots")].filter(([id]) => id === "newer-1");
  assert.deepEqual(seen.map(([, value]) => value.v), ["new"], "entries: once, new value");
});
