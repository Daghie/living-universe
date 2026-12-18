"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");

// b29 L11 step 2a: the Living Economy event ring is chunk rows of 16 events behind a small header,
// not one flat row. Perf S0 (19 Nov, 5,000 pilots): the flat ring row was ~88 KB and was rewritten
// whole by every save that carried an event, ~160 MB of writes an hour.
//
//   * bytes: a save that adds one event to a full ring writes the newest chunk and the header only.
//   * round trip: through many saves, trims and chunk boundaries the ring loads back exactly.
//   * an event changed in place rewrites only its own chunk.
//   * migration: a schema-4 save (flat ring row) loads, its first save converts, it loads the same.
//   * an older build (schema 4) refuses the chunked save rather than reading an empty ring.
//   * a header beside chunk rows that do not add up to it is refused (torn), never loaded short.

const database = require("../src/gameStore");
const sqlite = require("../src/gameStore/sqliteStore");
const { createSplitStorage: engine } = require("../src/gameStore/splitStorage");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const economyStorage = require("../src/space/npc/ambientTraffic/livingEconomySplitStorage");
const chunks = require("../src/space/npc/ambientTraffic/livingEconomyEventChunks");
const world = require("./helpers/livingWorld");
const { SEP, diskRows, changedBytes, fakeDatabase, installRows } = require("./helpers/rowImage");

test.after(() => { database.flushTableSync("npcRuntimeState"); database._closeSqliteForTests(); });

const TABLE = "npcRuntimeState";
const ECONOMY = "livingEconomy";
const EVENTS_ROW = "livingEconomyEventsV2";
const CHUNK = chunks.CHUNK_ROW_PREFIX;
const SAVE = { fullRewrite: false, telemetryDirty: false, clocksDirty: false, mineralPolicyDirty: false, dirtyJobsIDs: [] };

const eventID = n => `LEE-${String(n).padStart(8, "0")}`;
const event = n => ({ eventID: eventID(n), kind: "job_delivered", jobID: `LEJ-${n}`, occurredAtMs: 1_000 + n,
  corporationID: 1000124, quantity: n % 97, systemID: 30000142, note: "x".repeat(60) });
// The ring the runtime keeps (normalizeState trims to it: 512 with X-Eve, 250 without).
const RING = stateStore._testing.normalizeState({ events: Array.from({ length: 5000 }, (_u, i) => event(i + 1)) }).events.length;

function stateWithEvents(count) {
  const state = world.buildEconomyState({});
  state.createdAtMs = 1;
  state.updatedAtMs = 10_000;
  state.events = Array.from({ length: count }, (_u, i) => event(i + 1)).slice(-RING);
  state.nextEventNumber = count + 1;
  return state;
}

// What the runtime's addEvent does to the ring.
function addEvent(state) {
  state.events.push(event(state.nextEventNumber));
  state.nextEventNumber += 1;
  if (state.events.length > RING) state.events = state.events.slice(-RING);
  state.updatedAtMs += 1000;
}

function flush() {
  assert.equal(stateStore.flushDurably().success, true);
  assert.equal(database.flushTableSync(TABLE).success, true);
  return diskRows(sqlite.getDatabasePath());
}
const economyRows = rows => Object.fromEntries(Object.entries(rows).filter(([key]) => key.startsWith(ECONOMY)));

function clearEconomy() {
  stateStore.removeState();
  for (const key of Object.keys(economyRows(diskRows(sqlite.getDatabasePath())))) {
    database.remove(TABLE, "/" + key.split(SEP).join("/"));
  }
  flush();
}

function loadImage(rows, log = null) {
  const storage = economyStorage.createSplitStorage({
    database: fakeDatabase(rows), tableName: TABLE, log,
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState,
  });
  return storage.readSnapshot("/livingEconomy");
}

test("a save that adds one event to a full ring writes the newest chunk and the header, not the ring", t => {
  clearEconomy();
  const state = stateWithEvents(RING + 40);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  let before = flush();
  const eventBytes = [];
  for (let step = 0; step < 20; step += 1) {
    addEvent(state);
    assert.equal(stateStore.writeState(state, SAVE).success, true);
    const after = flush();
    const written = changedBytes(before, after, ECONOMY);
    const ringKeys = written.keys.filter(key => key === EVENTS_ROW || key.startsWith(CHUNK));
    const ringBytes = ringKeys.reduce((total, key) => total + Buffer.byteLength(key) + Buffer.byteLength(after[key]), 0);
    eventBytes.push(ringBytes);
    // The header (count, newest ID) and the one chunk the event landed in.
    assert.equal(ringKeys.filter(key => key.startsWith(CHUNK)).length, 1, written.keys.join(", "));
    assert.ok(ringBytes < 4_500, `${ringBytes} bytes in ${ringKeys.join(", ")}`);
    before = after;
  }
  const flatRing = Buffer.byteLength(JSON.stringify({ storageSchemaVersion: 4, events: state.events }));
  t.diagnostic(`ring ${RING} events: the old flat row was ${flatRing} bytes a save; chunked saves wrote ` +
    `${Math.min(...eventBytes)}..${Math.max(...eventBytes)} bytes`);
  assert.deepEqual(stateStore.readState({}).events, state.events);
});

test("through many saves, trims and chunk boundaries the ring loads back exactly", () => {
  clearEconomy();
  const state = stateWithEvents(7);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  for (let step = 0; step < RING + 70; step += 1) {
    addEvent(state);
    if (step % 3 === 0) addEvent(state);
    assert.equal(stateStore.writeState(state, SAVE).success, true);
    if (step % 37 === 0) {
      const disk = flush();
      assert.deepEqual(stateStore.readState({}).events, state.events, `step ${step}`);
      assert.deepEqual(loadImage(economyRows(disk)).state.events, state.events, `step ${step}, from disk`);
      const chunkRows = Object.keys(disk).filter(key => key.startsWith(CHUNK)).length;
      assert.ok(chunkRows <= Math.ceil(RING / chunks.EVENTS_PER_CHUNK) + 1, `${chunkRows} chunk rows`);
    }
  }
  assert.equal(state.events.length, RING);
  const disk = flush();
  assert.deepEqual(loadImage(economyRows(disk)).state.events, state.events);
});

test("an event changed in place (its producer key released) rewrites only its own chunk", () => {
  clearEconomy();
  const state = stateWithEvents(RING + 5);
  state.events[40].producerKey = "abc";
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const before = flush();
  delete state.events[40].producerKey;
  assert.equal(stateStore.writeState(state, SAVE).success, true);
  const after = flush();
  const ringKeys = changedBytes(before, after, ECONOMY).keys.filter(key => key === EVENTS_ROW || key.startsWith(CHUNK));
  const number = Number(state.events[40].eventID.slice(4));
  assert.deepEqual(ringKeys, [`${CHUNK}${String(Math.floor((number - 1) / 16)).padStart(10, "0")}`]);
  assert.deepEqual(stateStore.readState({}).events, state.events);
});

// A world as the build before this change (schema 4) left it: the ring in its flat row.
function asSchema4(rows, events) {
  const out = {};
  for (const [key, json] of Object.entries(rows)) {
    if (key.startsWith(CHUNK)) continue;
    const value = JSON.parse(json);
    if (value && typeof value === "object" && value.storageSchemaVersion === 5) value.storageSchemaVersion = 4;
    out[key] = JSON.stringify(value);
  }
  out[EVENTS_ROW] = JSON.stringify({ storageSchemaVersion: 4, events });
  const manifest = JSON.parse(out.livingEconomyStorageV2);
  delete manifest.eventChunksCount;
  out.livingEconomyStorageV2 = JSON.stringify(manifest);
  return out;
}

test("a schema-4 save (flat ring row) loads, its first save converts to chunks, and it loads the same", () => {
  clearEconomy();
  const state = stateWithEvents(RING + 23);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const old = asSchema4(economyRows(flush()), state.events);
  assert.equal(loadImage(old).source, "v2");
  assert.deepEqual(loadImage(old).state.events, state.events);

  clearEconomy();
  installRows(database, old);
  assert.equal(flush()[EVENTS_ROW], old[EVENTS_ROW]);
  const loaded = stateStore.readState({});
  assert.equal(stateStore.getPersistenceStatus().source, "v2");
  assert.deepEqual(loaded.events, state.events);
  const result = stateStore.writeState(loaded, SAVE);
  assert.equal(result.success, true);
  assert.equal(result.fullRewrite, true, "the first save converts");
  const converted = economyRows(flush());
  assert.equal(JSON.parse(converted.livingEconomyStorageV2).storageSchemaVersion, 5);
  const header = JSON.parse(converted[EVENTS_ROW]);
  assert.equal(header.events, undefined, "the flat ring is gone");
  assert.equal(header.eventCount, state.events.length);
  assert.ok(Object.keys(converted).some(key => key.startsWith(CHUNK)));
  assert.deepEqual(stateStore.readState({}).events, state.events);
  assert.deepEqual(loadImage(converted).state.events, state.events);
  const again = stateStore.writeState(stateStore.readState({}), SAVE);
  assert.equal(again.fullRewrite, false, "and only once");
});

test("an older build (schema 4) refuses the chunked save instead of loading an empty ring", () => {
  clearEconomy();
  const state = stateWithEvents(30);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const rows = economyRows(flush());
  assert.equal(economyStorage.STORAGE_SCHEMA_VERSION, 5);
  const olderBuild = engine({
    database: fakeDatabase(rows), tableName: TABLE, label: "Living Economy",
    errorNamespace: "LIVING_ECONOMY_STORAGE", batchTokenPrefix: "LEV2", storageSchemaVersion: 4,
    legacyStorageSchemaVersions: [2, 3], rowKeySeparator: SEP, paths: economyStorage.V2_PATHS,
    collectionSpecs: economyStorage.COLLECTION_SPECS.filter(spec => spec.idField), flatRows: [],
    normalizeState: stateStore._testing.normalizeState, buildDefaultState: stateStore.buildDefaultState,
    buildMeta: stateStore._testing.buildMeta, deltaFastPath: true,
  });
  const refused = olderBuild.readSnapshot("/livingEconomy");
  // The engine stands in for the older build, so it answers as a build WITH the b29 newer-build guard
  // (refused, torn); the real older engine answered "manifest incomplete" and fell back to the legacy copy.
  assert.equal(refused.source, "refused");
  assert.match(String(refused.reason), /newer build/);
});

test("a header beside chunk rows that do not add up to it is refused as torn, never loaded short", () => {
  clearEconomy();
  const state = stateWithEvents(RING + 9);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const rows = economyRows(flush());
  assert.deepEqual(loadImage(rows).state.events, state.events);
  const chunkKeys = Object.keys(rows).filter(key => key.startsWith(CHUNK)).sort();
  // a chunk row missing
  const missing = { ...rows };
  delete missing[chunkKeys[3]];
  // the newest chunk one event behind its header
  const stale = { ...rows };
  const newest = JSON.parse(stale[chunkKeys[chunkKeys.length - 1]]);
  newest.events.pop();
  stale[chunkKeys[chunkKeys.length - 1]] = JSON.stringify(newest);
  for (const [label, image] of [["missing", missing], ["stale", stale]]) {
    const result = loadImage(image, { warn() {}, info() {}, error() {} });
    assert.equal(result.source, "refused", label);
    assert.equal(result.torn, true, label);
  }
});

test("chunk keys: numbered by event, the trimmed front of the oldest chunk kept as stored; other rings positional", () => {
  const ring = Array.from({ length: 40 }, (_u, i) => event(i + 5));
  const built = chunks.buildEventChunks(ring);
  assert.deepEqual(Object.keys(built), ["0000000000", "0000000001", "0000000002"]);
  assert.deepEqual(chunks.eventsFromChunks(built, 40).events, ring);
  // The front trimmed off: the oldest chunk as stored (with events 1..16) is kept, not rewritten.
  const stored = { events: Array.from({ length: 16 }, (_u, i) => event(i + 1)) };
  const trimmed = chunks.buildEventChunks(ring.slice(3), key => (key === "0000000000" ? stored : null));
  assert.equal(trimmed["0000000000"], stored);
  assert.deepEqual(chunks.eventsFromChunks(trimmed, 37).events, ring.slice(3));
  // A stored chunk that is not the same events is not kept.
  const changed = { events: stored.events.map(row => ({ ...row, kind: "other" })) };
  assert.notEqual(chunks.buildEventChunks(ring.slice(3), () => changed)["0000000000"], changed);
  // Out of order: positional chunks, exact round trip.
  const odd = [event(9), event(3), { eventID: "weird", kind: "k", occurredAtMs: 1 }, ...ring];
  const positional = chunks.buildEventChunks(odd);
  assert.ok(Object.keys(positional).every(key => key.startsWith("u")));
  assert.deepEqual(chunks.eventsFromChunks(positional, odd.length).events, odd);
  assert.deepEqual(chunks.buildEventChunks([]), {});
});

// R4 point 5: a save stamped by a NEWER build (schema 6 here) is refused and never written over;
// before, it read as "manifest incomplete", loaded the legacy copy or defaults, and the next save
// rewrote the newer rows with them.
test("a save stamped by a newer build is refused and nothing is written over it", () => {
  clearEconomy();
  const state = stateWithEvents(40);
  assert.equal(stateStore.writeState(state, { fullRewrite: true }).success, true);
  const rows = economyRows(flush());
  const newer = { ...rows, livingEconomyStorageV2: JSON.stringify({ ...JSON.parse(rows.livingEconomyStorageV2), storageSchemaVersion: 6 }) };
  const result = loadImage(newer, { warn() {}, info() {}, error() {} });
  assert.equal(result.source, "refused");
  assert.equal(result.torn, true);
  assert.match(String(result.reason), /newer build/);

  clearEconomy();
  installRows(database, newer);
  const before = economyRows(flush());
  assert.throws(() => stateStore.readState({}), { code: "LIVING_ECONOMY_ROW_SPLIT_TORN" });
  const write = stateStore.writeState(stateWithEvents(3), { fullRewrite: true });
  assert.equal(write.success, false);
  assert.equal(write.torn, true);
  assert.deepEqual(economyRows(flush()), before, "not one economy row changed");
});
