"use strict";

// The split write path, tested without a database.
//
// Both subsystems that store state this way -- the NPC population and the Living
// Economy -- were covered only by the verify suite, which needs a generated world
// and half a minute. So the engine underneath them had nothing that ran in the
// five-second lane, and the two copies drifted for a release with nothing to say
// so. The database here is a plain object tree with the three methods gameStore
// exposes, which is all this module ever asks of it.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createSplitStorage } = require(path.join(
  repoRoot,
  "server/src/gameStore/splitStorage",
));

const LEGACY_PATH = "/widgets";

// gameStore addresses a row by a slash path and answers with a result envelope.
// Reads of a missing path are ENTRY_NOT_FOUND rather than an error, which is what
// lets a first boot read as "no snapshot yet" instead of as a failure. This file
// used to carry its own copy of that fake; it shares the helper now, so a gap in
// one is a gap the other notices.
const { createFakePersistenceStore: createFakeDatabase } = require(path.join(
  __dirname,
  "helpers/fakePersistenceStore",
));

function isRecord(value) {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function buildDefaultState() {
  return { updatedAtMs: 0, counter: 0, notes: null, widgets: {}, gadgets: {} };
}

function normalizeState(raw) {
  const source = isRecord(raw) ? raw : {};
  return {
    ...buildDefaultState(),
    ...source,
    widgets: isRecord(source.widgets) ? source.widgets : {},
    gadgets: isRecord(source.gadgets) ? source.gadgets : {},
  };
}

function buildMeta(state) {
  const meta = { ...buildDefaultState(), ...(isRecord(state) ? state : {}) };
  delete meta.widgets;
  delete meta.gadgets;
  delete meta.notes;
  return meta;
}

const PATHS = Object.freeze({
  manifest: "/testStorageV2",
  meta: "/testMetaV2",
  notes: "/testNotesV2",
  widgets: "/testWidgetsV2",
  gadgets: "/testGadgetsV2",
});

function buildStorage(overrides = {}) {
  const database = createFakeDatabase();
  const storage = createSplitStorage({
    database,
    tableName: "testState",
    label: "Test Domain",
    errorNamespace: "TEST_STORAGE",
    batchTokenPrefix: "TV2",
    storageSchemaVersion: 2,
    rowKeySeparator: "",
    paths: PATHS,
    collectionSpecs: [
      { stateKey: "widgets", path: PATHS.widgets, idField: "widgetID" },
      {
        stateKey: "gadgets",
        path: PATHS.gadgets,
        idField: "gadgetID",
        reconcileOption: "reconcileGadgetsRows",
      },
    ],
    flatRows: [{ name: "notes", keys: ["notes"], defaultDirty: true, required: true }],
    normalizeState,
    buildDefaultState,
    buildMeta,
    ...overrides,
  });
  return { database, storage };
}

function seedState(updatedAtMs = 1_000) {
  return normalizeState({
    updatedAtMs,
    counter: 3,
    notes: { text: "hello" },
    widgets: { w1: { widgetID: "w1", size: 1 }, w2: { widgetID: "w2", size: 2 } },
    gadgets: { g1: { gadgetID: "g1" } },
  });
}

test("a full rewrite lands one row per entity and a complete manifest", () => {
  const { database, storage } = buildStorage();

  const result = storage.writeState(seedState(), {}, LEGACY_PATH);

  assert.equal(result.success, true);
  assert.equal(result.fullRewrite, true);
  assert.equal(result.migration, true, "the first write of a snapshot is the migration");
  const rows = database.dump().testState;
  assert.deepEqual(Object.keys(rows.testWidgetsV2).sort(), ["w1", "w2"]);
  assert.equal(rows.testStorageV2.status, "complete");
  assert.equal(rows.testStorageV2.widgetsCount, 2);
  assert.equal(rows.testMetaV2.counter, 3, "a non-collection key rides in meta");
  assert.equal(rows.testNotesV2.notes.text, "hello", "a flat row owns its own keys");
  assert.equal(rows.testMetaV2.widgets, undefined, "meta does not carry the collections");
});

test("a requested rewrite keeps an opted-in flat row its caller calls clean", () => {
  const keepNotes = { flatRows: [{ name: "notes", keys: ["notes"], defaultDirty: true, required: true,
    keepOnRequestedRewrite: true }] };
  const kept = buildStorage(keepNotes);
  const state = seedState();
  state.notes = { text: "first" };
  kept.storage.writeState(state, { notesDirty: false }, LEGACY_PATH);
  assert.equal(kept.database.dump().testState.testNotesV2.notes.text, "first",
    "the migration write lands the row whatever the caller says");

  state.notes = { text: "unsaved" };
  state.counter = 9;
  assert.equal(kept.storage.writeState(state, { fullRewrite: true, notesDirty: false }, LEGACY_PATH).success, true);
  let rows = kept.database.dump().testState;
  assert.equal(rows.testNotesV2.notes.text, "first", "a clean row is not restated");
  assert.equal(rows.testMetaV2.counter, 9, "the rest of the rewrite still lands");

  kept.storage.writeState(state, { fullRewrite: true, notesDirty: true }, LEGACY_PATH);
  assert.equal(kept.database.dump().testState.testNotesV2.notes.text, "unsaved", "a dirty row is written");

  const plain = buildStorage();
  plain.storage.writeState(seedState(), {}, LEGACY_PATH);
  const other = seedState();
  other.notes = { text: "changed" };
  plain.storage.writeState(other, { fullRewrite: true, notesDirty: false }, LEGACY_PATH);
  rows = plain.database.dump().testState;
  assert.equal(rows.testNotesV2.notes.text, "changed", "without the opt-in a full rewrite restates every row");
});

test("what was written is what is read back", () => {
  const { storage } = buildStorage();
  const state = seedState();
  storage.writeState(state, {}, LEGACY_PATH);

  const snapshot = storage.readSnapshot(LEGACY_PATH);

  assert.equal(snapshot.source, "v2");
  assert.deepEqual(snapshot.state, state);
});

test("a delta writes only the rows it names", () => {
  const { database, storage } = buildStorage({ deltaFastPath: true });
  storage.writeState(seedState(), {}, LEGACY_PATH);
  database.writes.length = 0;

  const next = seedState(2_000);
  next.widgets.w1.size = 99;
  delete next.widgets.w2;
  const result = storage.writeState(next, {
    dirtyWidgetsIDs: ["w1"],
    removedWidgetsIDs: ["w2"],
  }, LEGACY_PATH);

  assert.equal(result.success, true);
  assert.equal(result.fullRewrite, false);
  assert.equal(result.stats.collections.widgets.upserts, 1);
  assert.equal(result.stats.collections.widgets.removals, 1);
  assert.equal(result.stats.collections.gadgets.upserts, 0, "an untouched collection is untouched");
  const written = database.writes.map((entry) => entry.path);
  assert.ok(!written.includes(`${PATHS.gadgets}/g1`), "the gadget row was not rewritten");
  assert.equal(database.dump().testState.testWidgetsV2.w2, undefined);
});

test("a record filed under the wrong ID is refused before anything is written", () => {
  const { database, storage } = buildStorage();
  storage.writeState(seedState(), {}, LEGACY_PATH);
  database.writes.length = 0;

  const next = seedState(2_000);
  next.widgets.w3 = { widgetID: "MISFILED" };
  const result = storage.writeState(next, { dirtyWidgetsIDs: ["w3"] }, LEGACY_PATH);

  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "TEST_STORAGE_RECORD_ID_MISMATCH");
  assert.deepEqual(database.writes, [], "the plan failed, so no row moved");
});

test("an entity key that could address another row is refused", () => {
  const { storage } = buildStorage();
  storage.writeState(seedState(), {}, LEGACY_PATH);

  for (const badKey of ["__proto__", "a/b", "ab", ""]) {
    const result = storage.writeState(seedState(2_000), { dirtyWidgetsIDs: [badKey] }, LEGACY_PATH);
    assert.equal(result.success, false, `${JSON.stringify(badKey)} must be refused`);
    assert.equal(result.errorMsg, "TEST_STORAGE_ENTITY_KEY_INVALID");
  }
});

test("a reconcile sweep drops the rows the state no longer has", () => {
  const { database, storage } = buildStorage();
  const state = seedState();
  state.gadgets.g2 = { gadgetID: "g2" };
  storage.writeState(state, {}, LEGACY_PATH);

  const next = seedState(2_000);
  delete next.gadgets.g1;
  const result = storage.writeState(next, {
    dirtyWidgetsIDs: [],
    reconcileGadgetsRows: true,
  }, LEGACY_PATH);

  assert.equal(result.success, true);
  assert.deepEqual(Object.keys(database.dump().testState.testGadgetsV2), []);
});

test("a newer legacy blob wins, and the next write migrates from it", () => {
  const { database, storage } = buildStorage();
  storage.writeState(seedState(1_000), {}, LEGACY_PATH);
  // An older build ran against this store and rewrote the blob it understands.
  database.write("testState", LEGACY_PATH, { updatedAtMs: 5_000, counter: 42 });

  const snapshot = storage.readSnapshot(LEGACY_PATH);
  assert.equal(snapshot.source, "legacy");
  assert.equal(snapshot.state.counter, 42);

  const result = storage.writeState(normalizeState({ updatedAtMs: 6_000, counter: 42 }), {
    dirtyWidgetsIDs: [],
  }, LEGACY_PATH);
  assert.equal(result.migration, true, "a newer blob forces a re-migration");
  assert.equal(result.fullRewrite, true);
});

test("a snapshot with no manifest reads as default rather than as half a world", () => {
  const { database, storage } = buildStorage();
  storage.writeState(seedState(), {}, LEGACY_PATH);
  database.remove("testState", PATHS.manifest);

  const snapshot = storage.readSnapshot(LEGACY_PATH);

  assert.equal(snapshot.source, "default");
  assert.equal(snapshot.state, null);
  assert.equal(snapshot.reason, "manifest incomplete");
});

test("a row that arrives mangled is reported, not passed off as healthy", () => {
  const warnings = [];
  const { database, storage } = buildStorage({
    log: { warn: (message) => warnings.push(message) },
  });
  storage.writeState(seedState(), {}, LEGACY_PATH);
  // The notes row comes back as an array of three, which normalizeState will
  // quietly answer for. Before this was recorded, the read looked clean.
  database.write("testState", PATHS.notes, [1, 2, 3]);

  const snapshot = storage.readSnapshot(LEGACY_PATH);

  assert.equal(snapshot.source, "default", "a required row that is not a record is missing");
  const second = storage.getPersistenceStatus();
  assert.equal(second.lastError, "notes row missing");
  assert.equal(warnings.length, 0, "nothing was assembled, so nothing was repaired");
});

test("counts are only claimed by a writer that read every row", () => {
  const fast = buildStorage({ deltaFastPath: true });
  fast.storage.writeState(seedState(), {}, LEGACY_PATH);
  fast.storage.writeState(seedState(2_000), { dirtyWidgetsIDs: ["w1"] }, LEGACY_PATH);
  assert.equal(
    fast.database.dump().testState.testStorageV2.countsAuthoritative,
    false,
    "a delta did not read the whole world, so it may not vouch for the counts",
  );

  const whole = buildStorage({ deltaFastPath: false });
  whole.storage.writeState(seedState(), {}, LEGACY_PATH);
  whole.storage.writeState(seedState(2_000), { dirtyWidgetsIDs: ["w1"] }, LEGACY_PATH);
  assert.equal(whole.database.dump().testState.testStorageV2.countsAuthoritative, true);
});

test("removing the snapshot takes every row including the legacy blob", () => {
  const { database, storage } = buildStorage();
  storage.writeState(seedState(), {}, LEGACY_PATH);
  database.write("testState", LEGACY_PATH, { updatedAtMs: 1 });

  const result = storage.removeSnapshot(LEGACY_PATH);

  assert.equal(result.success, true);
  const rows = database.dump().testState;
  assert.equal(rows.testStorageV2, undefined);
  assert.equal(rows.testMetaV2, undefined);
  assert.equal(rows.testNotesV2, undefined);
  assert.equal(rows.widgets, undefined, "the legacy blob goes too");
  // The entity rows are addressed one per key, so what is left of a group here
  // is the empty parent this fake keeps and the real store never has.
  assert.deepEqual(Object.keys(rows.testWidgetsV2 || {}), []);
  assert.deepEqual(Object.keys(rows.testGadgetsV2 || {}), []);
});

test("the option names a collection answers to are derived from its state key", () => {
  const { storage } = buildStorage();
  const [widgets, gadgets] = storage.COLLECTION_SPECS;

  assert.equal(widgets.dirtyOption, "dirtyWidgetsIDs");
  assert.equal(widgets.removedOption, "removedWidgetsIDs");
  assert.equal(widgets.countField, "widgetsCount");
  // A caller whose option names are already a published interface spells them
  // out instead, and keeps what it wrote.
  assert.equal(gadgets.reconcileOption, "reconcileGadgetsRows");
});

test("a durable flush moves the status from staged to durable", () => {
  const { storage } = buildStorage();
  storage.writeState(seedState(), {}, LEGACY_PATH);
  assert.equal(storage.getPersistenceStatus().source, "v2-migration-staged");

  storage.markFlushResult({ success: true });
  assert.equal(storage.getPersistenceStatus().source, "v2-migration-durable");

  storage.markFlushResult({ success: false, errorMsg: "DISK_FULL" });
  assert.equal(storage.getPersistenceStatus().lastError, "DISK_FULL");
});

// A collection added after a save was written. The old manifest has no count
// for it and there is no row for it, and that save is still a whole world.
function buildStorageWithLaterCollection() {
  const later = { stateKey: "extras", path: "/testExtrasV2", idField: "extraID", introducedLater: true };
  const specs = [
    { stateKey: "widgets", path: PATHS.widgets, idField: "widgetID" },
    { stateKey: "gadgets", path: PATHS.gadgets, idField: "gadgetID", reconcileOption: "reconcileGadgetsRows" },
    later,
  ];
  const normalize = (raw) => ({ ...normalizeState(raw), extras: isRecord(raw && raw.extras) ? raw.extras : {} });
  const buildMetaLater = (state) => {
    const meta = buildMeta(state);
    delete meta.extras;
    return meta;
  };
  return buildStorage({
    collectionSpecs: specs,
    normalizeState: normalize,
    buildMeta: buildMetaLater,
    paths: { ...PATHS, extras: "/testExtrasV2" },
  });
}

test("a save that predates a later collection loads intact and the next write restates the count", () => {
  // Written by the build that had no `extras` collection at all.
  const old = buildStorage();
  old.storage.writeState(seedState(), {}, LEGACY_PATH);
  const { database, storage } = buildStorageWithLaterCollection();
  for (const [table, rows] of Object.entries(old.database.dump())) {
    for (const [key, row] of Object.entries(rows)) database.write(table, `/${key}`, row);
  }

  const snapshot = storage.readSnapshot(LEGACY_PATH);

  assert.equal(snapshot.source, "v2", snapshot.reason);
  assert.deepEqual(Object.keys(snapshot.state.widgets).sort(), ["w1", "w2"]);
  assert.deepEqual(snapshot.state.extras, {});
  storage.writeState(snapshot.state, {}, LEGACY_PATH);
  assert.equal(database.dump().testState.testStorageV2.extrasCount, 0);
});

test("rows with no count in the manifest, or a wrong count, still fail validation", () => {
  const old = buildStorage();
  old.storage.writeState(seedState(), {}, LEGACY_PATH);
  const { database, storage } = buildStorageWithLaterCollection();
  for (const [table, rows] of Object.entries(old.database.dump())) {
    for (const [key, row] of Object.entries(rows)) database.write(table, `/${key}`, row);
  }
  database.write("testState", "/testExtrasV2/e1", { extraID: "e1" });

  const snapshot = storage.readSnapshot(LEGACY_PATH);

  assert.equal(snapshot.source, "default");
  assert.equal(snapshot.reason, "extras count mismatch");
});

test("a collection that is not marked introduced-later still needs its count", () => {
  const { database, storage } = buildStorage();
  storage.writeState(seedState(), {}, LEGACY_PATH);
  const manifest = { ...database.dump().testState.testStorageV2 };
  delete manifest.widgetsCount;
  database.write("testState", PATHS.manifest, manifest);

  assert.equal(storage.readSnapshot(LEGACY_PATH).reason, "widgets count mismatch");
});

// b29 asm #1 (MJW:473): a save whose own check after the write failed left its rows and its complete
// manifest in place. When the check said torn, every later save answered ROW_SPLIT_TORN and the next
// start refused the load: one bad write stopped all saving. The write is put back instead.
test("a save that fails its own check after the write is rolled back, and the next save lands", () => {
  const poisoned = (row) => (isRecord(row) && isRecord(row.notes) && row.notes.text === "poison"
    ? { valid: false, reason: "notes row poisoned", torn: true } : null);
  const { database, storage } = buildStorage({
    flatRows: [{ name: "notes", keys: ["notes"], defaultDirty: true, required: true, validate: poisoned }],
  });
  const state = seedState();
  assert.equal(storage.writeState(state, {}, LEGACY_PATH).success, true);
  const before = JSON.stringify(database.dump().testState);

  state.notes = { text: "poison" };
  state.widgets.w3 = { widgetID: "w3", size: 3 };
  state.updatedAtMs = 2_000;
  const failed = storage.writeState(state, { dirtyWidgetsIDs: ["w3"] }, LEGACY_PATH);
  assert.equal(failed.success, false);
  assert.equal(failed.errorMsg, "TEST_STORAGE_SNAPSHOT_INVALID");
  assert.match(failed.error.message, /notes row poisoned/);
  assert.equal(JSON.stringify(database.dump().testState), before, "the store is the previous save, row for row");
  assert.equal(storage.readSnapshot(LEGACY_PATH).source, "v2", "and reads as that save, not as torn");
  assert.equal(failed.error.torn, true, "the check called it torn");
  assert.equal(failed.rolledBack, true, failed.error.message);

  state.notes = { text: "fine" };
  const next = storage.writeState(state, { dirtyWidgetsIDs: ["w3"] }, LEGACY_PATH);
  assert.equal(next.success, true, `${next.errorMsg} - the next save is not refused`);
  assert.equal(database.dump().testState.testWidgetsV2.w3.size, 3);
  assert.equal(storage.readSnapshot(LEGACY_PATH).state.notes.text, "fine");
});

test("the rollback warn prints once per reason, again every 5 minutes while it repeats, with the streak", t => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const lines = [];
  const poisoned = (row) => (isRecord(row) && isRecord(row.notes) && row.notes.text === "poison"
    ? { valid: false, reason: "notes row poisoned", torn: true } : null);
  const { storage } = buildStorage({
    log: { warn: line => lines.push(String(line)), info() {}, error() {} },
    flatRows: [{ name: "notes", keys: ["notes"], defaultDirty: true, required: true, validate: poisoned }],
  });
  const state = seedState();
  assert.equal(storage.writeState(state, {}, LEGACY_PATH).success, true);
  state.notes = { text: "poison" };
  const fail = () => assert.equal(storage.writeState(state, { dirtyWidgetsIDs: [] }, LEGACY_PATH).rolledBack, true);
  const rollbackLines = () => lines.filter(line => line.includes("rolled back"));

  fail(); t.mock.timers.tick(60_000); fail(); t.mock.timers.tick(60_000); fail();
  assert.equal(rollbackLines().length, 1, "once per reason, not once per attempt");
  assert.match(rollbackLines()[0], /notes row poisoned; the write was rolled back \(\d+ row\(s\)\) and the previous save stands/);
  assert.match(rollbackLines()[0], /saves failed in a row: 1; last save that landed: 0 s ago/);
  t.mock.timers.tick(5 * 60_000);
  fail();
  assert.equal(rollbackLines().length, 2, "again after 5 minutes of the same failure");
  assert.match(rollbackLines()[1], /saves failed in a row: 4; last save that landed: 420 s ago/);

  state.notes = { text: "fine" };
  assert.equal(storage.writeState(state, { dirtyWidgetsIDs: [] }, LEGACY_PATH).success, true);
  state.notes = { text: "poison" };
  fail();
  assert.equal(rollbackLines().length, 3, "a new streak after a save landed is reported at once");
  assert.match(rollbackLines()[2], /saves failed in a row: 1; last save that landed: 0 s ago/);
});
