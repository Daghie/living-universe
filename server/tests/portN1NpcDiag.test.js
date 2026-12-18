"use strict";

// R0 diag (n1; EVEJS_DELETE_KEY_CLASSES=1, diag-only). Rows:
//  (a) a slow npc chunk train's slow-txn records carry the per-class groups of each transaction, each class's docs/bytes and
//      fast/stock/created counts and the 5 largest documents {class, bytes, nodes, path, ms} - with NO row key or id in the record
//      (the T2 batch totals ride in the FINAL txn record: the row is in portN1NpcChunkedApply R1-h);
//  (b) off (env unset) = none of those fields;
//  (c) the pure row summary maps fast/stock/create rows to their class counts (the fast|stock per group the boot reads);
//  (d) splitStorage's restate line: reason + restateOnlyRows/Bytes per class for a row a full restate rewrites unmarked.
// RED on r94 4503bab00: no upsertGroups/topDocs/npc counters and no restate line exist there.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const Database = require("better-sqlite3");

const SEP = "\u001f";
const NPC = "npcRuntimeState";

function calibrate(ms) {
  const db = new Database(":memory:");
  const run = n => { const t0 = performance.now(); db.prepare("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<?) SELECT sum(x) FROM c").get(n); return performance.now() - t0; };
  run(200000);
  const at = run(2000000);
  db.close();
  return Math.round(2000000 * ms / at);
}

function records(database) {
  const directory = `${database}.diagnostics`;
  if (!fs.existsSync(directory)) return [];
  return fs.readdirSync(directory).filter(name => name.includes(".jsonl"))
    .flatMap(name => fs.readFileSync(path.join(directory, name), "utf8").trim().split("\n")
      .filter(Boolean).map(line => { try { return JSON.parse(line); } catch (_) { return null; } }))
    .filter(Boolean);
}

function scratch(t, env0 = {}) {
  const env = { EVEJS_GAMESTORE_OWNER_ROLE: "world", EVEJS_DIRECT_WRITER_GAP_MS: 0, ...env0 };
  const saved = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = String(v); }
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "evejs-n1diag-"));
  const dbPath = path.join(root, "n1.sqlite");
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const { _createControllerForTests } = require("../src/gameStore/persistenceWorker");
  sqliteStore.init(dbPath);
  const controller = _createControllerForTests({ journal: sqliteStore, exitTimeoutMs: 500, closeTimeoutMs: 3000, drainTimeoutMs: 30000 });
  let down = false;
  t.after(async () => {
    if (!down) { down = true; try { await controller.shutdown(); } catch (e) { /* closed */ } }
    sqliteStore.close();
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const open = () => { const db = new Database(dbPath); db.pragma("busy_timeout = 5000"); t.after(() => { try { db.close(); } catch (e) { /* closed */ } }); return db; };
  return { controller, dbPath, open };
}

const job = (i, pad) => [`livingEconomyJobsV2${SEP}jSecret000${i}`, JSON.stringify({
  jobID: `jSecret000${i}`, pad,
  receipts: Array.from({ length: 60 }, (_, r) => ({ at: 1000 + r, amount: r * 3, note: `receipt-${i}-${r}` })),
})];

async function train(f, ms) {
  const db = f.open();
  f.controller.submitDirect(f.dbPath, NPC, [[`livingUniverseFlightsV2${SEP}flightSecretF0`, JSON.stringify({ flightID: 7 })]]);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const oldRows = [];
  for (let i = 0; i < 4; i += 1) oldRows.push([job(i, "o")[0], JSON.stringify({ jobID: `jSecret000${i}`, pad: "o" })]);
  oldRows.push(["livingEconomyStorageV2", JSON.stringify({ status: "complete" })]);
  f.controller.submitDirect(f.dbPath, NPC, oldRows);
  assert.equal(f.controller.drain(10000).timedOut, false);
  const loop = calibrate(ms);
  // the train updates EXISTING rows, so the burn sits on both INSERT and UPDATE
  for (const event of ["INSERT", "UPDATE"]) {
    db.exec(`CREATE TRIGGER slow_${NPC}_${event.toLowerCase()} AFTER ${event} ON "${NPC}" WHEN new.key LIKE 'livingEconomyJobsV2${SEP}%' BEGIN
      SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${loop}) SELECT x FROM c); END`);
  }
  const rows = [];
  for (let i = 0; i < 4; i += 1) rows.push(job(i, "x".repeat(250000)));
  rows.push([`livingEconomyDepositsV2${SEP}dSecretNew`, JSON.stringify({ depositID: "dSecretNew" })]);
  rows.push(["livingEconomyStorageV2", JSON.stringify({ status: "complete", jobsCount: 4 })]);
  const op = f.controller.submitDirect(f.dbPath, NPC, rows, [`livingUniverseFlightsV2${SEP}flightSecretF0`]);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true);
  return { db };
}

async function waitFor(f, predicate, ms = 8000) {
  const startedAt = performance.now();
  let found = [];
  while (performance.now() - startedAt < ms) {
    found = records(f.dbPath).filter(predicate);
    if (found.length) return found;
    await delay(100);
  }
  return found;
}

test("R0-a: an npc chunk train's records carry per-class groups, docs/bytes, fast|stock counts, topDocs and the T2 batch totals - no ids", async t => {
  const f = scratch(t, { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "1", EVEJS_DELETE_KEY_CLASSES: "1", EVEJS_DIRECT_CHUNK_MAX_BYTES: "400000" });
  await train(f, 300);
  const chunk = await waitFor(f, r => r.table === NPC && Array.isArray(r.topDocs)
    && r.topDocs.some(doc => doc.class === "livingEconomyJobsV2" && doc.bytes >= 250000));
  assert.ok(chunk.length, "a chunk record with topDocs");
  const record = chunk[0];
  assert.equal(record.upsertGroupsDetail.livingEconomyJobsV2.docs >= 1, true, JSON.stringify(record.upsertGroupsDetail));
  assert.ok(record.upsertGroupsDetail.livingEconomyJobsV2.bytes >= 250000, "the class's bytes");
  assert.ok(record.upsertGroups.livingEconomyJobsV2 >= 1, "the X3 key-class counts are back");
  const top = record.topDocs[0];
  assert.equal(top.class, "livingEconomyJobsV2", "class prefix only");
  assert.ok(top.bytes >= 250000 && top.ms >= 0, JSON.stringify(top));
  assert.equal(top.path, "n/a", "no counters on this scratch store");
  assert.equal(top.nodes, 0, "the node walk is NOT in the held txn (R37 R-2): nodes come from the post-commit record");
  assert.ok(Number.isFinite(record.r0DiagMs) && record.r0DiagMs >= 0, "the txn reports its own diag cost (R37 R-2)");
  // R37 R-2: the JSON node walk of the same top document runs AFTER the commit, as a standalone diag record
  const post = await waitFor(f, r => r.event === "diag-record" && r.type === "r0-topdocs" && r.table === NPC
    && Array.isArray(r.topDocs) && r.topDocs.some(doc => doc.class === "livingEconomyJobsV2" && doc.bytes >= 250000));
  assert.ok(post.length, "a post-commit r0-topdocs record with the node walk");
  const walked = post[0].topDocs.find(doc => doc.class === "livingEconomyJobsV2" && doc.bytes >= 250000);
  assert.ok(walked.nodes >= 100, `nodes counted after the commit: ${JSON.stringify(walked)}`);
  assert.deepEqual(record.deleteGroups, {}, "a chunk txn carries no deletes");
  // class prefixes only: no row key and no id anywhere in the records
  const text = JSON.stringify(records(f.dbPath));
  for (const id of ["jSecret0000", "jSecret0003", "dSecretNew", "flightSecretF0", `${SEP}`]) assert.equal(text.includes(id), false, `no row id in the diag records (${id})`);
});

test("R0-b: with the diag env unset the slow-txn record has none of the new fields", async t => {
  const f = scratch(t, { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "1", EVEJS_DIRECT_CHUNK_MAX_BYTES: "400000" });
  await train(f, 300);
  const found = await waitFor(f, r => r.table === NPC);
  assert.ok(found.length, "an npc slow-txn record");
  for (const record of found) {
    assert.equal(record.upsertGroups, undefined);
    assert.equal(record.upsertGroupsDetail, undefined);
    assert.equal(record.topDocs, undefined);
    assert.equal(record.npcBatchChunks, undefined);
    assert.equal(record.rowsMovedByFC, undefined);
  }
});

test("R0-c: the row summary maps a row's fast/stock/create path to its class counts (the boot's fast|stock per group)", () => {
  const sqliteStore = require("../src/gameStore/sqliteStore");
  const rows = [
    { key: `livingEconomyJobsV2${SEP}j1`, bytes: 100, ms: 1, path: "fast", json: "{\"a\":1}" },
    { key: `livingEconomyJobsV2${SEP}j2`, bytes: 300, ms: 2, path: "stock", json: "{\"a\":[1,2,-3]}" },
    { key: `livingEconomyJobsV2${SEP}j3`, bytes: 50, ms: 0, path: "create", json: "{}" },
    { key: `livingEconomyDepositsV2${SEP}d1`, bytes: 7, ms: 0, path: "fast", json: "\"x\"" },
  ];
  const { upsertGroupsDetail, topDocs } = sqliteStore._r0RowSummary(rows);
  assert.deepEqual(upsertGroupsDetail.livingEconomyJobsV2, { docs: 3, bytes: 450, fastDocs: 1, stockDocs: 1, createdDocs: 1 });
  assert.deepEqual(upsertGroupsDetail.livingEconomyDepositsV2, { docs: 1, bytes: 7, fastDocs: 1, stockDocs: 0, createdDocs: 0 });
  assert.equal(topDocs[0].class, "livingEconomyJobsV2");
  assert.equal(topDocs[0].bytes, 300);
  assert.equal(topDocs[0].nodes, undefined, "the in-txn summary does NOT parse documents (R37 R-2)");
  assert.equal(topDocs[0].path, "stock");
  // the post-commit walk adds the nodes: json_tree nodes of {a:[1,2,-3]} = root + array + 3 scalars
  assert.equal(sqliteStore._r0TopDocsWithNodes(rows)[0].nodes, 5);
  assert.equal(sqliteStore._keyClassOf(`livingEconomyJobsV2${SEP}j1`), "livingEconomyJobsV2", "class prefix, never the id");
  assert.equal(sqliteStore._diagPathOf({ stock: 0, created: 1, fastPath: 0 }, { stock: 0, created: 1, fastPath: 0 }), "other");
  assert.equal(sqliteStore._diagPathOf({ stock: 0, created: 1, fastPath: 0 }, { stock: 0, created: 2, fastPath: 0 }), "create");
  assert.equal(sqliteStore._diagPathOf({ stock: 1, created: 2, fastPath: 0 }, { stock: 2, created: 3, fastPath: 0 }), "stock");
  assert.equal(sqliteStore._diagPathOf({ stock: 0, created: 1, fastPath: 3 }, { stock: 0, created: 1, fastPath: 4 }), "fast");
});

test("R0-d: splitStorage prints the restate line with reason + restateOnlyRows/Bytes per class (and none when off)", () => {
  const repoRoot = path.join(__dirname, "..", "..");
  const { createSplitStorage } = require(path.join(repoRoot, "server/src/gameStore/splitStorage"));
  const { createFakePersistenceStore } = require(path.join(__dirname, "helpers/fakePersistenceStore"));
  const LEGACY = "/widgets";
  const PATHS = { manifest: "/testStorageV2", meta: "/testMetaV2", widgets: "/testWidgetsV2", gadgets: "/testGadgetsV2" };
  const build = (log) => {
    const database = createFakePersistenceStore();
    return {
      database,
      storage: createSplitStorage({
        database, tableName: "testState", label: "Test", errorNamespace: "TEST_STORAGE", batchTokenPrefix: "TV2",
        storageSchemaVersion: 2, rowKeySeparator: "\u001f", paths: PATHS,
        collectionSpecs: [{ stateKey: "widgets", path: PATHS.widgets, idField: "widgetID" },
          { stateKey: "gadgets", path: PATHS.gadgets, idField: "gadgetID" }],
        normalizeState: value => value, buildDefaultState: () => ({ widgets: {}, gadgets: {} }),
        buildMeta: state => ({ ...state, widgets: undefined, gadgets: undefined }), log,
      }),
    };
  };
  const state = () => ({ widgets: { w1: { widgetID: "w1", size: 1 }, w2: { widgetID: "w2", size: 2 } }, gadgets: { g1: { gadgetID: "g1" } } });
  const lines = [];
  const log = { info: message => lines.push(message), warn: message => lines.push(message) };
  const on = build(log);
  const saved = process.env.EVEJS_DELETE_KEY_CLASSES;
  process.env.EVEJS_DELETE_KEY_CLASSES = "1";
  try {
    on.storage.writeState(state(), {}, LEGACY);       // the migration write (a full rewrite; no reason passed)
    lines.length = 0;
    const next = state();
    next.widgets.w1.size = 99;                        // CHANGED but nobody named it dirty: an unmarked mutation
    const result = on.storage.writeState(next, { fullRewrite: true, diagRestateReason: "pulse-periodic" }, LEGACY);
    assert.equal(result.success, true);
    const line = lines.find(text => text.includes("diag-restate"));
    assert.ok(line, `a diag-restate line: ${lines.join(" | ")}`);
    assert.match(line, /reason=pulse-periodic/);
    assert.match(line, /fullRewrite=true/);
    assert.match(line, /restateOnlyRows=1 /, "only the unnamed, changed row counts");
    assert.match(line, /restateOnlyBytes=\d+ /);
    assert.match(line, /widgets:1\/\d+/);
    lines.length = 0;
    on.storage.writeState(next, { diagRestateReason: "delta", dirtyWidgetIDs: ["w1"] }, LEGACY);
    const delta = lines.find(text => text.includes("diag-restate"));
    assert.ok(delta && /reason=delta/.test(delta) && /restateOnlyRows=0 /.test(delta), `delta line: ${delta}`);
  } finally {
    if (saved === undefined) delete process.env.EVEJS_DELETE_KEY_CLASSES; else process.env.EVEJS_DELETE_KEY_CLASSES = saved;
  }
  const offLines = [];
  const off = build({ info: message => offLines.push(message), warn: message => offLines.push(message) });
  off.storage.writeState(state(), {}, LEGACY);
  offLines.length = 0;
  const next = state();
  next.widgets.w1.size = 7;
  off.storage.writeState(next, { fullRewrite: true, diagRestateReason: "pulse-periodic" }, LEGACY);
  assert.equal(offLines.some(text => text.includes("diag-restate")), false, "off = no diag line");
});

// W44/R39 Item 4 P2 (DESIGN-postboot-timing-20261201): the slow-txn record's upsertMs must time the
// upsert loop. sqliteStore.applyChangeStatements used to record `upsertStartedAt - startedAt` - the
// time BEFORE the loop - so the post-boot digest read upsertMs=0 while the transaction held 2.7 s.
// The row drives a direct batch on a non-npc table (so it takes the upserts-then-deletes branch) whose
// upsert loop burns ~150 ms per row through a SQLite trigger. RED on a63e325bf: upsertMs ~0 there.
test("P2: the slow-txn record's upsertMs times the upsert loop, not the moment before it", async t => {
  const TABLE2 = "w44TimingProbe";
  const f = scratch(t, { EVEJS_SQLITE_WRITE_DIAGNOSTICS: "1" });
  const db = f.open();
  const seed = [];
  for (let i = 0; i < 3; i += 1) seed.push([`w44-row-${i}`, JSON.stringify({ row: i, pad: "a".repeat(512) })]);
  f.controller.submitDirect(f.dbPath, TABLE2, seed);
  assert.equal(f.controller.drain(10000).timedOut, false, "the seed batch lands");
  const loop = calibrate(150);
  for (const event of ["INSERT", "UPDATE"]) {
    db.exec(`CREATE TRIGGER slow_w44_${event.toLowerCase()} AFTER ${event} ON "${TABLE2}" WHEN new.key LIKE 'w44-row-%' BEGIN
      SELECT sum(x) FROM (WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x+1 FROM c WHERE x<${loop}) SELECT x FROM c); END`);
  }
  const update = seed.map(([key], i) => [key, JSON.stringify({ row: i, pad: "b".repeat(512) })]);
  const op = f.controller.submitDirect(f.dbPath, TABLE2, update);
  assert.equal(f.controller.waitDirect(op.seq, 30000).durable, true, "the slow batch lands");
  const found = await waitFor(f, r => r.table === TABLE2 && Number.isFinite(r.upsertMs));
  assert.ok(found.length, "a slow-txn record for the slow batch");
  const record = found.sort((a, b) => (Number(b.upsertCount) || 0) - (Number(a.upsertCount) || 0))[0];
  const shown = JSON.stringify({ upsertMs: record.upsertMs, deleteMs: record.deleteMs,
    elapsedMs: record.elapsedMs, upsertCount: record.upsertCount, deleteCount: record.deleteCount });
  assert.equal(record.deleteCount, 0, "the batch is upserts only: it takes the upserts-then-deletes branch");
  assert.ok(record.upsertMs >= 40, `upsertMs ${record.upsertMs} does not time the 3 x ~150 ms loop (${shown})`);
  assert.ok(record.upsertMs <= record.elapsedMs + 1, `upsertMs ${record.upsertMs} exceeds the transaction's elapsed ${record.elapsedMs} (${shown})`);
});
