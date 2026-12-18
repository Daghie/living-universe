"use strict";

// The durable single-document root.
//
// Twelve settlement tables and the alliance-departure ledger each carried their
// own copy of this read/write pair, and each copy carried the same warning: a
// gameStore read hands back the LIVE CACHE OBJECT, so a root mutated in place
// looks unchanged to the write's change detection and never reaches disk. The
// copies were untestable — every one bound the real gameStore at module scope —
// which is how a hazard got rediscovered twenty times instead of pinned once.
//
// This is the pin. The backend is injected, so nothing here opens a database.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  createDurableRootStore,
} = require(path.join(repoRoot, "server/src/gameStore/durableRootStore"));

const TABLE = "durableRootStoreTestTable";

// A gameStore-shaped fake that behaves like the real one in the way that
// matters: `read` returns the STORED OBJECT ITSELF, not a copy.
function createFakeStore(initial = undefined) {
  const state = {
    stored: initial,
    ensured: 0,
    writes: [],
    flushes: 0,
    writeResult: { success: true },
    flushResult: { success: true },
  };
  return {
    state,
    ensureTable(table) {
      assert.equal(table, TABLE);
      state.ensured += 1;
      return { success: true };
    },
    read(table, pathArg) {
      assert.equal(table, TABLE);
      assert.equal(pathArg, "/");
      return state.stored === undefined
        ? { success: false, errorMsg: "ENTRY_NOT_FOUND" }
        : { success: true, data: state.stored };
    },
    write(table, pathArg, value) {
      state.writes.push(value);
      if (state.writeResult.success) state.stored = value;
      return state.writeResult;
    },
    flushTableSync() {
      state.flushes += 1;
      return state.flushResult;
    },
  };
}

test("an unwritten table reads as the empty root, not as a failure", () => {
  const store = createFakeStore();
  const root = createDurableRootStore({
    table: TABLE,
    version: 3,
    counters: { nextOperationID: 1 },
    collections: ["byCharacter"],
    store,
  });
  assert.deepEqual(root.readRoot(), {
    version: 3,
    nextOperationID: 1,
    byCharacter: {},
  });
  assert.equal(store.state.ensured, 1, "the table is ensured before it is read");
});

test("the read is detached, so mutating a root cannot silently skip a write", () => {
  // The whole reason this module exists. The fake returns its stored object by
  // reference, exactly as the gameStore cache does.
  const store = createFakeStore({ version: 1, byCharacter: { 42: { paid: false } } });
  const root = createDurableRootStore({
    table: TABLE,
    collections: ["byCharacter"],
    store,
  });

  const first = root.readRoot();
  first.byCharacter[42].paid = true;

  assert.equal(
    store.state.stored.byCharacter[42].paid,
    false,
    "mutating the returned root must not reach into the cache",
  );
  assert.equal(root.readRoot().byCharacter[42].paid, false);
});

test("the written value is detached from the caller's root as well", () => {
  const store = createFakeStore();
  const root = createDurableRootStore({ table: TABLE, collections: ["pending"], store });

  const draft = { pending: { 7: { stage: "quoted" } } };
  root.writeRoot(draft);
  draft.pending[7].stage = "mutated after the write";

  assert.equal(store.state.stored.pending[7].stage, "quoted");
});

test("a BigInt in the root is written as its decimal string, not a thrown write", () => {
  // Marshal snapshots carry filetimes as { type: "long", value: <bigint> }. The
  // four corporation ledgers stringified these in their own copies; dropping that
  // here stranded alliance closures on "Do not know how to serialize a BigInt".
  const store = createFakeStore();
  const root = createDurableRootStore({ table: TABLE, collections: ["pending"], store });

  const result = root.writeRoot({
    pending: { 7: { startDate: { type: "long", value: 134318155043450000n } } },
  });

  assert.equal(result.success, true);
  assert.deepEqual(store.state.stored.pending[7].startDate, {
    type: "long",
    value: "134318155043450000",
  });
});

test("a successful write is flushed, and returns the write result", () => {
  const store = createFakeStore();
  const root = createDurableRootStore({ table: TABLE, collections: ["byCharacter"], store });

  const result = root.writeRoot({ byCharacter: { 1: { isk: 10 } } });

  assert.equal(result.success, true);
  assert.equal(store.state.flushes, 1, "a settlement only in the cache is not settled");
  assert.deepEqual(store.state.writes[0], { version: 1, byCharacter: { 1: { isk: 10 } } });
});

test("a failed write is reported and never flushed", () => {
  const store = createFakeStore();
  store.state.writeResult = { success: false, errorMsg: "TABLE_LOCKED" };
  const root = createDurableRootStore({ table: TABLE, collections: ["byCharacter"], store });

  assert.deepEqual(root.writeRoot({}), { success: false, errorMsg: "TABLE_LOCKED" });
  assert.equal(store.state.flushes, 0);
});

test("a failed flush is surfaced rather than reported as a successful write", () => {
  const store = createFakeStore();
  store.state.flushResult = { success: false, errorMsg: "DISK_FULL" };
  const root = createDurableRootStore({ table: TABLE, collections: ["byCharacter"], store });

  assert.deepEqual(root.writeRoot({}), { success: false, errorMsg: "DISK_FULL" });
});

test("a store that answers with nothing still produces a classified failure", () => {
  const silent = {
    ensureTable: () => ({ success: true }),
    read: () => undefined,
    write: () => undefined,
    flushTableSync: () => undefined,
  };
  const root = createDurableRootStore({ table: TABLE, collections: ["byCharacter"], store: silent });

  assert.deepEqual(root.readRoot(), { version: 1, byCharacter: {} });
  assert.deepEqual(root.writeRoot({}), { success: false, errorMsg: "WRITE_ERROR" });
});

test("a flush that answers with nothing is a FLUSH_ERROR, not a pass", () => {
  const store = createFakeStore();
  store.flushTableSync = () => undefined;
  const root = createDurableRootStore({ table: TABLE, collections: ["byCharacter"], store });

  assert.deepEqual(root.writeRoot({}), { success: false, errorMsg: "FLUSH_ERROR" });
});

test("counters coerce a corrupt allocator back to its fallback", () => {
  const store = createFakeStore({ nextOperationID: "not a number", byOperationID: {} });
  const root = createDurableRootStore({
    table: TABLE,
    counters: { nextOperationID: 1 },
    collections: ["byOperationID"],
    store,
  });

  assert.equal(root.readRoot().nextOperationID, 1);
  root.writeRoot({ nextOperationID: -4 });
  assert.equal(store.state.writes[0].nextOperationID, 1);
});

test("a non-object collection reads as empty rather than corrupting the root", () => {
  const store = createFakeStore({ byCharacter: "wiped by something" });
  const root = createDurableRootStore({ table: TABLE, collections: ["byCharacter"], store });
  assert.deepEqual(root.readRoot().byCharacter, {});
});

test("a collection normalizer runs on read and not on write", () => {
  // Migration is a read concern: running it on write would let a normalizer
  // rewrite a record the caller had just built.
  const seen = [];
  const store = createFakeStore({ pendingByAlliance: { 99: { legacy: true } } });
  const root = createDurableRootStore({
    table: TABLE,
    collections: [{
      key: "pendingByAlliance",
      normalize: (value) => {
        seen.push(value);
        return { migrated: true };
      },
    }],
    store,
  });

  assert.deepEqual(root.readRoot().pendingByAlliance, { migrated: true });
  assert.deepEqual(seen, [{ 99: { legacy: true } }]);

  root.writeRoot({ pendingByAlliance: { 1: { fresh: true } } });
  assert.equal(seen.length, 1, "the normalizer must not run on the write path");
  assert.deepEqual(store.state.writes[0].pendingByAlliance, { 1: { fresh: true } });
});

test("unknown top-level keys are dropped by default and kept when declared", () => {
  const stored = { byCharacter: {}, someOlderField: "kept?" };

  const strict = createDurableRootStore({
    table: TABLE,
    collections: ["byCharacter"],
    store: createFakeStore(stored),
  });
  assert.deepEqual(Object.keys(strict.readRoot()).sort(), ["byCharacter", "version"]);

  const lenient = createDurableRootStore({
    table: TABLE,
    collections: ["byCharacter"],
    preserveUnknown: true,
    store: createFakeStore(stored),
  });
  assert.equal(lenient.readRoot().someOlderField, "kept?");
});

test("declaring a store opens no database", () => {
  // No `store` option and no call: the backend is required lazily, which is
  // what lets a converted module load inside `node --test`.
  assert.doesNotThrow(() => createDurableRootStore({
    table: TABLE,
    collections: ["byCharacter"],
  }));
});

test("a table name is required, because a typo would silently write nowhere", () => {
  assert.throws(() => createDurableRootStore({ collections: [] }), /non-empty table name/);
  assert.throws(
    () => createDurableRootStore({ table: TABLE, collections: [42] }),
    /key string/,
  );
});
