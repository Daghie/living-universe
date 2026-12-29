"use strict";

// Port 261126.2 stock seam, r89 FIX-1 'npc in-place reach' (W6 DESIGN-port-npc-lockhold-20261129 sec 3/5, R31 conditions C1-C5).
// W5's B-1 rows wrote the fragment view directly; production writes through npcRuntimeState, whose PARENT trigger deleted the
// scope link first (and with it the fragment document), so the in-place trigger never saw saved nodes. These rows go through the
// real npcRuntimeState path of the real generated npc schema:
//  R1-real  same-shape re-upsert: every document takes the in-place path (counters), the document / link rows are KEPT
//           (row ids unchanged), nothing is deleted or re-created                                   [RED on 815d5c261]
//  R2-real  CPU <= 1/3 and WAL frames <= 1/2 of the stock-trigger store in the same test (in-lane); R2-real-WALL <= 1/4 wall time,
//           ALONE-ONLY (W5_R1_WALL=1, exclusive window; otherwise NOT MEASURED, never a pass)       [RED on 815d5c261]
//  R3       read-back == json(input) == the stock store, for same-shape / shape-change / kind-change / > 2^63 / odd keys
//  R4       SQL pin: every other typed table's generated SQL is byte-identical to the port baseline fixture (regenerated
//           for the 261130.2 port, whose 815d5c261-era npc forms are kept); npcEntities differs only by the S-4 delete and
//           npcRuntimeState only in the parent trigger (guarded link delete + ON CONFLICT DO NOTHING)
//  R5       boot swap: a store built with 815d5c261's parent trigger is swapped by upgradeStateDocumentWriteTriggers /
//           applySharedSchemaUpgrades, documents byte-identical, second call false; EVEJS_NPC_TYPED_INPLACE=0 -> both triggers stock
//  R6       kill -9 inside one batch through npcRuntimeState: every document wholly old, fk / integrity ok
//  R7       corrected counters (C4): exact fast / stock / created for a batch of deletes + shape changes + same-shape rows
//  C2/C3    orphan checks on npc_state_documents AND npc_runtime_scope_contents after deletes + shape changes; a scope that stops
//           being an object (guard path, generic root) leaves no orphan document or link
//  BITES    drop the guard / drop ON CONFLICT / env=0 -> R1-real RED (the same rows run on the mutated trigger text)

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const Database = require("better-sqlite3");

const SRC = path.join(__dirname, "../src/gameStore/shared-schema");
const FIX = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/portSchemaSha815d5c261.json"), "utf8"));
const npcSchemas = () => require(path.join(SRC, "npcRuntimeSchemas"));
const counters = () => require(path.join(SRC, "npcInPlaceCounters"));
const { upgradeStateDocumentWriteTriggers, applySharedSchemaUpgrades } = require(path.join(SRC, "upgrades"));
const PARENT = "npc_runtime_scopes_write";
const SCOPE = "json_type(json_object('scope', json_object('value', json(NEW.json))), '$.scope')";

function tempFile(tag) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), `r89-${tag}-`));
  return { dir, file: path.join(dir, "r89.sqlite"), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
function withEnv(value, fn) {
  const previous = process.env.EVEJS_NPC_TYPED_INPLACE;
  if (value === undefined) delete process.env.EVEJS_NPC_TYPED_INPLACE; else process.env.EVEJS_NPC_TYPED_INPLACE = value;
  try { return fn(); } finally { if (previous === undefined) delete process.env.EVEJS_NPC_TYPED_INPLACE; else process.env.EVEJS_NPC_TYPED_INPLACE = previous; }
}
// The real generated npc schema, as the product installs it (entities first: it owns the shared npc_state_documents tables).
// variant: "product" | "stock" (EVEJS_NPC_TYPED_INPLACE=0 at generation) | { mutate(parentTriggerSql) } | "815" (815d5c261's parent trigger).
function openStore(file, variant = "product") {
  const db = new Database(file);
  db.pragma("journal_mode = WAL"); db.pragma("synchronous = NORMAL"); db.pragma("foreign_keys = ON");
  db.pragma("cache_size = -32768"); db.pragma("wal_autocheckpoint = 0");
  if (variant === "existing") return db;
  withEnv(variant === "stock" ? "0" : undefined, () => { db.exec(npcSchemas().npcEntitiesSchema()); db.exec(npcSchemas().npcRuntimeSchema()); });
  const swap = sql => { db.exec(`DROP TRIGGER ${PARENT}`); db.exec(sql); };
  if (variant === "815") swap(FIX.npcRuntimeParentTrigger);
  else if (variant && typeof variant === "object") swap(variant.mutate(parentTrigger(db)));
  return db;
}
const parentTrigger = db => db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(PARENT).sql;

let seed = 8989;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const real = () => Math.round(rnd() * 1e8) / 100;
function pilot(i, scale = 2) {
  const d = { id: 900000000 + i, phase: ["travel", "mine", "dock", "fight"][i % 4], name: `Pilot ${i} of corp ${i % 97}`,
    pos: { x: real(), y: real(), z: real() }, vel: [real(), real(), real()], timers: {}, route: [], cargo: { items: [] }, flags: {},
    plan: { leg: i % 7, stops: [{ sys: 30000142, st: 60003760 }, { sys: 30002187, st: 60008494 }], notes: "steady" },
    big: 18446744073709551615, empty: {}, list: [], text: "žλ \"q\" \\ \n", nothing: null, "odd \"key\"é": 1 };
  for (let k = 0; k < 16 * scale; k += 1) d.timers[`t${k}`] = Math.floor(1.79e12 + rnd() * 1e6);
  for (let k = 0; k < 12 * scale; k += 1) d.route.push(30000000 + Math.floor(rnd() * 5000));
  for (let k = 0; k < 8 * scale; k += 1) d.cargo.items.push({ typeID: 34 + k, qty: Math.floor(rnd() * 1e5), stamp: `x${k}` });
  for (let k = 0; k < 10; k += 1) d.flags[`f${k}`] = rnd() < 0.5;
  return d;
}
const clone = d => JSON.parse(JSON.stringify(d));
const tick = d => { const n = clone(d); n.pos.x = real(); n.vel[0] = real(); n.timers.t3 += 1000; n.cargo.items[2].qty += 1; n.flags.f1 = !n.flags.f1; return n; };
// Production form (sqliteStore getUpsertStatement): VALUES (?, jsonb(?)). text = true binds plain text instead (R3 runs both).
const put = (db, text = false) => { const s = db.prepare(`INSERT INTO npcRuntimeState (key, json) VALUES (?, ${text ? "?" : "jsonb(?)"})`); return (k, d) => s.run(k, JSON.stringify(d)); };
const del = db => { const s = db.prepare("DELETE FROM npcRuntimeState WHERE key = ?"); return k => s.run(k); };
const batch = (db, fn) => db.transaction(fn).immediate();
const canon = db => { const s = db.prepare("SELECT json(?) AS j"); return d => s.get(JSON.stringify(d)).j; };
const readKey = db => { const s = db.prepare("SELECT json FROM npcRuntimeState WHERE key = ?"); return k => s.get(k)?.json; };
const one = (db, sql) => db.prepare(sql).pluck().get();
// Row identity of one record's document + link (the values the old parent trigger deleted and re-created).
const identity = db => db.prepare(`SELECT s.legacy_key AS k, l.rowid AS link, l.snapshot_key AS snap, d.row_id AS doc
  FROM npc_runtime_scopes s JOIN npc_runtime_scope_contents l ON l.parent_id = s.row_id
  JOIN npc_state_documents d ON d.legacy_key = l.snapshot_key ORDER BY s.legacy_key`).all();
function integrity(db) {
  assert.deepEqual(db.pragma("foreign_key_check"), [], "foreign_key_check");
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
}
// C2: both tables hold exactly one row per record (no orphan document, no orphan link, no node without a document).
function orphans(db, records) {
  const bad = {
    docsWithoutLink: one(db, "SELECT count(*) FROM npc_state_documents d WHERE NOT EXISTS (SELECT 1 FROM npc_runtime_scope_contents l WHERE l.snapshot_key = d.legacy_key)"),
    linksWithoutDoc: one(db, "SELECT count(*) FROM npc_runtime_scope_contents l WHERE NOT EXISTS (SELECT 1 FROM npc_state_documents d WHERE d.legacy_key = l.snapshot_key)"),
    nodesWithoutDoc: one(db, "SELECT count(*) FROM npc_state_values v WHERE NOT EXISTS (SELECT 1 FROM npc_state_documents d WHERE d.row_id = v.document_id)"),
  };
  assert.deepEqual(bad, { docsWithoutLink: 0, linksWithoutDoc: 0, nodesWithoutDoc: 0 });
  assert.equal(one(db, "SELECT count(*) FROM npc_state_documents"), records, "npc_state_documents count == record count");
  assert.equal(one(db, "SELECT count(*) FROM npc_runtime_scope_contents"), records, "npc_runtime_scope_contents count == record count");
  assert.equal(one(db, "SELECT count(*) FROM npc_runtime_scopes"), records, "npc_runtime_scopes count == record count");
}

// ---- R1-real ---------------------------------------------------------------------------------------------------------------
// Returns what the same-shape re-upsert did on a store of the given variant (the rows below assert on it; the bite rows run it on mutants).
function sameShapeRun(variant, count = 300) {
  const t = tempFile("r1");
  const db = openStore(t.file, variant);
  try {
    counters().installNpcInPlaceCounters(db);
    const write = put(db);
    const docs = Array.from({ length: count }, (_, i) => [`living_pilot_${i}`, pilot(i, 1)]);
    batch(db, () => docs.forEach(([k, d]) => write(k, d)));
    const before = identity(db), c0 = counters().readNpcInPlaceCounters(db);
    const next = docs.map(([k, d]) => [k, tick(d)]);
    batch(db, () => next.forEach(([k, d]) => write(k, d)));
    const c1 = counters().readNpcInPlaceCounters(db), after = identity(db);
    const read = readKey(db), want = canon(db);
    return { before, after, docs: c1.docs - c0.docs, created: c1.created - c0.created, stock: c1.stock - c0.stock,
      deleted: c1.deleted - c0.deleted, fast: c1.fastPath - c0.fastPath, count,
      keptRows: before.length === after.length && before.every((row, i) => row.link === after[i].link && row.doc === after[i].doc && row.snap === after[i].snap),
      readBad: next.filter(([k, d]) => read(k) !== want(d)).length };
  } finally { db.close(); t.done(); }
}
const reaches = r => r.fast === r.count && r.docs === r.count && r.created === 0 && r.stock === 0 && r.deleted === 0 && r.keptRows && r.readBad === 0;

test("R1-real a same-shape npcRuntimeState re-upsert takes the in-place path for EVERY document and keeps its document + link rows", () => {
  const r = sameShapeRun("product");
  console.log("R89-R1-real " + JSON.stringify({ ...r, before: undefined, after: undefined }));
  assert.equal(r.readBad, 0, "read-back == json(input)");
  assert.equal(r.keptRows, true, "document and link row ids are the same before and after (not deleted and re-created)");
  assert.deepEqual({ docs: r.docs, fast: r.fast, created: r.created, stock: r.stock, deleted: r.deleted },
    { docs: r.count, fast: r.count, created: 0, stock: 0, deleted: 0 });
});

// ---- R2-real ---------------------------------------------------------------------------------------------------------------
function measureReal({ docs = 1500, size = 1000 } = {}) {
  const run = variant => {
    const t = tempFile("r2");
    const db = openStore(t.file, variant);
    try {
      const write = put(db);
      const state = Array.from({ length: docs }, (_, i) => [`living_pilot_${i}`, pilot(i, 1)]);
      batch(db, () => state.forEach(([k, d]) => write(k, d)));
      const frames = () => (fs.existsSync(`${t.file}-wal`) ? Math.max(0, fs.statSync(`${t.file}-wal`).size - 32) / 4120 : 0);
      const rounds = [];
      for (const offset of [0, Math.floor(size / 4), Math.floor(size / 2)]) {
        const rows = []; for (let i = offset; i < offset + size; i += 1) { state[i][1] = tick(state[i][1]); rows.push(state[i]); }
        db.pragma("wal_checkpoint(TRUNCATE)");
        const c0 = process.cpuUsage(), t0 = process.hrtime.bigint();
        batch(db, () => rows.forEach(([k, d]) => write(k, d)));
        const wall = Number(process.hrtime.bigint() - t0) / 1e6, cpu = process.cpuUsage(c0);
        rounds.push({ cpu: (cpu.user + cpu.system) / 1000 / size, wall: wall / size, frames: frames() / size });
      }
      const read = readKey(db), want = canon(db);
      const bad = state.slice(0, size + Math.floor(size / 2)).filter(([k, d]) => read(k) !== want(d)).length;
      return { cpu: Math.min(...rounds.map(x => x.cpu)), wall: Math.min(...rounds.map(x => x.wall)), frames: Math.min(...rounds.map(x => x.frames)), bad };
    } finally { db.close(); t.done(); }
  };
  // alternate so load noise hits both; the first round of each variant warms the page cache and is part of the best-of-3
  return { product: run("product"), stock: run("stock") };
}
test("R2-real a same-shape npcRuntimeState batch needs <= 1/3 of the stock CPU per row and <= 1/2 of the stock WAL frames", () => {
  const m = measureReal();
  console.log("R89-R2-real " + JSON.stringify(m));
  assert.equal(m.product.bad + m.stock.bad, 0, "read-back");
  assert.ok(m.stock.frames > 3, `pinned: the stock trigger writes ${m.stock.frames} frames per row`);
  assert.ok(m.product.frames <= m.stock.frames / 2, `frames/row ${m.product.frames} vs stock ${m.stock.frames} (needs <= 1/2)`);
  assert.ok(m.product.cpu <= m.stock.cpu / 3, `CPU ms/row ${m.product.cpu} vs stock ${m.stock.cpu} (needs <= 1/3)`);
});
const WALL_ON = process.env.W5_R1_WALL === "1";
if (!WALL_ON) console.log("R89-R2-real-WALL NOT MEASURED: needs the exclusive window (W5_R1_WALL=1, both slot locks, nothing else running)");
test("R2-real-WALL a same-shape npcRuntimeState batch needs <= 1/4 of the stock WALL time per row (exclusive window only)",
  { skip: WALL_ON ? false : "NOT MEASURED: R2-real-WALL runs only in the exclusive window (W5_R1_WALL=1)" }, () => {
    const m = measureReal();
    console.log("R89-R2-real-WALL " + JSON.stringify(m));
    assert.equal(m.product.bad + m.stock.bad, 0, "read-back");
    assert.ok(m.product.wall <= m.stock.wall / 4, `WALL ms/row ${m.product.wall} vs stock ${m.stock.wall} (needs <= 1/4)`);
  });

// ---- R3 read-back ----------------------------------------------------------------------------------------------------------
const CHANGES = [
  ["same: int to real", d => { d.plan.leg = 2.5; return d; }],
  ["same: text to null", d => { d.phase = null; return d; }],
  ["same: int beyond 2^63", d => { d.id = 18446744073709551616; d.big = -18446744073709551615; return d; }],
  ["same: bool flips", d => { for (const k of Object.keys(d.flags)) d.flags[k] = !d.flags[k]; return d; }],
  ["same: quote/backslash/unicode", d => { d.text = "☃ \"x\" \\ \t"; d["odd \"key\"é"] = "é\"é"; return d; }],
  ["shape: key added", d => { d.extra = { added: 1, list: [1, 2] }; return d; }],
  ["shape: key removed", d => { delete d.plan; return d; }],
  ["shape: array grown", d => { d.route.push(1, 2, 3); return d; }],
  ["shape: array shrunk", d => { d.route.length = 3; return d; }],
  ["shape: renamed key, same node count", d => { d.flags.g0 = d.flags.f0; delete d.flags.f0; return d; }],
  ["shape: kind change with children", d => { d.cargo.items = { a: 1, b: [2] }; return d; }],
  ["shape: container becomes a leaf", d => { d.plan = 7; return d; }],
];
test("R3 read-back through npcRuntimeState == json(input) == the stock store, no orphan document or link (C2), for every kind of change", () => {
  const tp = tempFile("r3p"), ts = tempFile("r3s");
  const product = openStore(tp.file), stock = openStore(ts.file, "stock");
  try {
    const keys = CHANGES.map((_, i) => `living_pilot_${i}`);
    let docs = keys.map((k, i) => [k, pilot(i, 1)]);
    for (const db of [product, stock]) { const w = put(db); batch(db, () => docs.forEach(([k, d]) => w(k, d))); }
    let rowsAfterShapeChange = null;
    for (let round = 0; round < 2; round += 1) {
      docs = docs.map(([k, d], i) => [k, CHANGES[i][1](clone(d))]);
      if (round === 1) docs = docs.map(([k, d]) => [k, d.pos ? { ...clone(d), pos: { ...d.pos, x: real() } } : d]);
      for (const db of [product, stock]) { const w = put(db, round === 1); batch(db, () => docs.forEach(([k, d]) => w(k, d))); }
      const rp = readKey(product), rs = readKey(stock), want = canon(product);
      docs.forEach(([k, d], i) => { assert.equal(rp(k), want(d), `${CHANGES[i][0]} (round ${round}) == json(input)`); assert.equal(rp(k), rs(k), `${CHANGES[i][0]} == stock`); });
      orphans(product, docs.length); orphans(stock, docs.length);
      // R32: a shape change must not leave the kept link pointing at a re-created / missing document id (jsonb-bound real path)
      assert.deepEqual(product.pragma("foreign_key_check"), [], `foreign_key_check after round ${round} (shape changes included)`);
      assert.deepEqual(identity(product).map(r => r.snap), identity(product).map(r => `npc_runtime_scope_contents:${one(product, `SELECT row_id FROM npc_runtime_scopes WHERE legacy_key = '${r.k}'`)}`), "every kept link resolves to its document by snapshot_key");
      if (round === 0) rowsAfterShapeChange = identity(product);
    }
    assert.deepEqual(identity(product).map(r => [r.k, r.link, r.doc]), rowsAfterShapeChange.map(r => [r.k, r.link, r.doc]), "document + link row ids survive the next round too");
    // deletes: every other record, then shape changes on the survivors, then the deleted keys come back
    const dp = del(product);
    batch(product, () => docs.forEach(([k], i) => { if (i % 2 === 0) dp(k); }));
    orphans(product, Math.floor(docs.length / 2));
    const survivors = docs.filter((_, i) => i % 2 === 1).map(([k, d]) => [k, { ...clone(d), grew: [1, { a: 2 }] }]);
    const wp = put(product);
    batch(product, () => survivors.forEach(([k, d]) => wp(k, d)));
    orphans(product, Math.floor(docs.length / 2));
    const back = docs.filter((_, i) => i % 2 === 0);
    batch(product, () => back.forEach(([k, d]) => wp(k, d)));
    orphans(product, docs.length);
    const rp = readKey(product), want = canon(product);
    for (const [k, d] of survivors.concat(back)) assert.equal(rp(k), want(d), `${k} after delete / shape change / re-add`);
    integrity(product); integrity(stock);
  } finally { product.close(); stock.close(); tp.done(); ts.done(); }
});

// C3: the scope can only stop being an object for a root without the npc fromLegacy wrapper; a generic root with the same opt-in fragment
// runs the real guard path: the link (and so the fragment document) goes when the scope stops being an object, and comes back.
test("C3 a scope that stops being an object (and a removed record) leaves no orphan document or link", () => {
  const { nestedRecordSchema } = require(path.join(SRC, "nestedRecordSql"));
  const { typedStateDocumentSchema } = require(path.join(SRC, "typedStateDocumentSql"));
  const fragment = { table: "c3_documents", values: "c3_values", view: "c3DocumentJson", inPlaceValues: true };
  const t = tempFile("c3");
  const db = new Database(t.file);
  try {
    db.pragma("journal_mode = WAL"); db.pragma("foreign_keys = ON");
    db.exec(typedStateDocumentSchema(fragment));
    db.exec(nestedRecordSchema("c3State", [{ when: "1", node: { table: "c3_scopes", fields: [], children: [{
      property: "scope", kind: "object", node: { table: "c3_scope_contents", fragment } }] } }]));
    assert.match(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'c3_scopes_write'").get().sql, /IS NOT 'object'/, "the guard is in the generic root too");
    const w = db.prepare("INSERT INTO c3State (key, json) VALUES (?, ?)");
    const counts = () => ({ docs: one(db, "SELECT count(*) FROM c3_documents"), links: one(db, "SELECT count(*) FROM c3_scope_contents"),
      nodes: one(db, "SELECT count(*) FROM c3_values"), scopes: one(db, "SELECT count(*) FROM c3_scopes") });
    w.run("a", JSON.stringify({ scope: { x: 1, y: [1, 2] } }));
    w.run("b", JSON.stringify({ scope: { x: 2 } }));
    assert.deepEqual(counts(), { docs: 2, links: 2, nodes: 7, scopes: 2 });
    const docA = one(db, "SELECT row_id FROM c3_documents WHERE legacy_key LIKE 'c3_scope_contents:' || (SELECT row_id FROM c3_scopes WHERE legacy_key = 'a')");
    w.run("a", JSON.stringify({ scope: { x: 3, y: [1, 2] } }));
    assert.equal(one(db, "SELECT row_id FROM c3_documents WHERE legacy_key LIKE 'c3_scope_contents:' || (SELECT row_id FROM c3_scopes WHERE legacy_key = 'a')"), docA, "object -> object keeps the document row");
    for (const bad of [5, "text", [1]]) {
      assert.throws(() => w.run("a", JSON.stringify({ scope: bad })), /Invalid c3_scopes field or shape/, "a non-object scope is refused by the root's own validation");
      assert.deepEqual(counts(), { docs: 2, links: 2, nodes: 7, scopes: 2 }, "a refused write changes nothing");
    }
    for (const gone of [null]) {
      w.run("a", JSON.stringify({ scope: gone }));
      assert.deepEqual(counts(), { docs: 1, links: 1, nodes: 2, scopes: 2 }, `scope ${JSON.stringify(gone)}: no orphan document / link / node`);
      w.run("a", JSON.stringify({ scope: { x: 4 } }));
      assert.deepEqual(counts(), { docs: 2, links: 2, nodes: 4, scopes: 2 });
    }
    w.run("a", JSON.stringify({}));
    assert.deepEqual(counts(), { docs: 1, links: 1, nodes: 2, scopes: 2 }, "scope property absent");
    db.prepare("DELETE FROM c3State WHERE key = ?").run("b");
    assert.deepEqual(counts(), { docs: 0, links: 0, nodes: 0, scopes: 1 }, "removed record");
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  } finally { db.close(); t.done(); }
});

// ---- R4 SQL pin ------------------------------------------------------------------------------------------------------------
function typedTableSql() {
  const { TYPED_TABLES } = require(path.join(SRC, "version"));
  const { installRuntimeTable } = require(path.join(SRC, "install"));
  const out = {};
  for (const [table, schemaFile] of TYPED_TABLES) { let sql = ""; installRuntimeTable({ exec: s => { sql = s; } }, table, schemaFile); out[table] = sql; }
  return out;
}
const sha = text => crypto.createHash("sha256").update(text).digest("hex");
// Port 261223.2: stock's paid medal awards (two tables). The digest pins them; without them the generator must give the
// baseline's text, so nothing else in the corporation tables moved.
const MEDAL_AWARD_SQL = "1fff5616b3956b53a9f526c42f6c7afb6e9557845f11d56614f4dcb5c831ad65";
const corporationSqlBeforeMedalAwards = require("./helpers/corporationSqlBeforeMedalAwards");
// Advanced Ops adds typed fields for the reserve, assigned repairs, issued
// ammo and rearm, physical mining custody, wreck attribution and paid mining.
// PR #715's own hashes were taken on dev (pre-port); four of its domains also
// carry the 261130.2 port's generated-SQL changes, re-pinned here after
// normalising them out and checking the rest is byte-identical to #715's text:
//   walletAuthorityState, npcCargo, npcWrecks: the port's elementJson one-pass
//   scalar read (nestedRecordSql.js) replaces json(parent -> entry.fullkey);
//   items: stock 261130.2 (f3db40bf9 baseline) removed the career combat
//   receipts/events tables from inventorySchema, nothing else changed.
//   miningCargoCommits also carries PR #696's six trailing custody fields
//   (custody_version ... custody_acknowledged), so its pin is on the merged schema.
// repairOperations and npcWreckItems match #715's hashes.
const ADVANCED_OPS_SQL = {
  walletAuthorityState: "923822563b74c18b395c969b9bddc4003798288091113807b88959ea051f738f",
  repairOperations: "0ed82bbcc34dcb524e66dfcb9019a40218c3c168be41ee1dd60e84000c6a6616",
  items: "b6ef44987226921bf3586ba6cc6f8cc4fbb2879af0b572cc88ae4b9f91fa97d0",
  npcCargo: "85c9d5b8bbe37c5dd61290056e380a0446640a401bc3052c706b17ab0c9e51f5",
  npcWrecks: "62c1300d85bc4673b3cd2d1d3b62d6c0295bd9094690a46cc3e956fc2d8b47d0",
  npcWreckItems: "d1a614e99bf4105be5c2937b35bf98bf6dbc5ae22c774920cf6bcbbd4ca4134c",
  miningCargoCommits: "08712e9eb4696640a752e504878bb1d00fef02c304d8f69f1cb865537dd92801",
};
test("R4 every typed table's generated SQL equals the port baseline except npcEntities' S-4 delete, npcRuntimeState's parent trigger, the LU chain root, stock's medal award tables and the reviewed Advanced Ops tables", () => {
  const sql = withEnv(undefined, typedTableSql);
  assert.deepEqual(Object.keys(sql).sort(), Object.keys(FIX.tables).sort(), "same typed table set (133)");
  const expected = { ...FIX.tables, ...ADVANCED_OPS_SQL };
  const changed = Object.keys(sql).filter(table => sha(sql[table]) !== expected[table]);
  // S-4 (r92, R32 S4-4): npcEntities installs the npc fragment whose in-place write trigger now carries the shape guard INSIDE the document-id lookup of
  // its DELETE. That one statement is the whole difference: put the old statement back and the table is the fixture baseline's, byte for byte.
  // +510 missions P2 (2 Dec 2026): missionRuntimeState gained the LU chain progress root (two tables, the
  // map child and the document projection). Off, the generator is the port fixture's text byte for byte, so the
  // whole difference is that one root and nothing else moved.
  assert.deepEqual(changed.sort(), ["corporationRuntime", "missionRuntimeState", "npcEntities", "npcRuntimeState"],
    "only stock's medal awards, the LU chain root, npcEntities (the S-4 delete) and npcRuntimeState differ");
  assert.equal(sha(sql.corporationRuntime), MEDAL_AWARD_SQL, "corporationRuntime = the baseline's + stock's medal award tables");
  assert.equal(sha(corporationSqlBeforeMedalAwards()), FIX.tables.corporationRuntime,
    "corporationRuntime without the medal award tables is the fixture baseline's, byte for byte");
  assert.equal(sha(require(path.join(SRC, "missionRuntimeSchema")).missionRuntimeSchema({ includeLuChains: false })),
    FIX.tables.missionRuntimeState, "missionRuntimeState without the LU chain root is the fixture baseline's, byte for byte");
  const lookup = /DELETE FROM npc_state_values WHERE document_id = \(SELECT row_id FROM npc_state_documents WHERE legacy_key = NEW\.key\n\s+AND \(SELECT json_group_array\(document_path ORDER BY visit_order\) FROM npc_state_values WHERE document_id = npc_state_documents\.row_id\)\n\s+IS NOT \(SELECT json_group_array\(fullkey ORDER BY id\) FROM json_tree\(NEW\.json\)\)\);/;
  assert.match(sql.npcEntities, lookup, "the S-4 delete is in the npcEntities fragment trigger");
  const oldDelete = "DELETE FROM npc_state_values WHERE document_id = (SELECT row_id FROM npc_state_documents WHERE legacy_key = NEW.key)\n    AND (SELECT json_group_array(document_path ORDER BY visit_order) FROM npc_state_values WHERE document_id = (SELECT row_id FROM npc_state_documents WHERE legacy_key = NEW.key))\n      IS NOT (SELECT json_group_array(fullkey ORDER BY id) FROM json_tree(NEW.json));";
  assert.equal(sha(sql.npcEntities.replace(lookup, () => oldDelete)), FIX.tables.npcEntities, "npcEntities = the baseline's with only that statement replaced");
  // the difference is exactly the parent trigger: without it the text is 815d5c261's, and the trigger is 815d5c261's plus the two edits
  const text = sql.npcRuntimeState, start = text.indexOf(`CREATE TRIGGER ${PARENT} `), end = text.indexOf("\n    END;", start) + "\n    END".length;
  assert.equal(sha(text.slice(0, start) + text.slice(end)), FIX.npcRuntimeWithoutParentTriggerSha256, "rest of npcRuntimeState byte-identical");
  const guarded = FIX.npcRuntimeParentTrigger
    .replace(/(DELETE FROM npc_runtime_scope_contents WHERE parent_id = \(SELECT row_id FROM npc_runtime_scopes WHERE legacy_key = NEW\.key\));/,
      `$1 AND ${SCOPE} IS NOT 'object';`)
    .replace(/(INSERT INTO npc_runtime_scope_contents \(parent_id\)[\s\S]*?WHERE json_type\(source\.document, '\$\.scope'\) = 'object')(;)/, "$1\n        ON CONFLICT (parent_id) DO NOTHING$2");
  assert.notEqual(guarded, FIX.npcRuntimeParentTrigger);
  assert.equal(text.slice(start, end).replace(/\s+/g, " "), guarded.replace(/\s+/g, " ").replace(/;?$/, ""), "the parent trigger = 815d5c261's + the guarded link delete + ON CONFLICT DO NOTHING");
  // The NPC rollback switch restores that parent trigger and leaves the Ops schemas alone.
  const rolled = withEnv("0", typedTableSql);
  for (const [table, digest] of Object.entries(ADVANCED_OPS_SQL)) {
    assert.equal(sha(rolled[table]), digest, table + " SQL is unchanged by the NPC rollback switch");
  }
  assert.equal(sha(rolled.npcRuntimeState.slice(0, start) + rolled.npcRuntimeState.slice(rolled.npcRuntimeState.indexOf("\n    END;", start) + "\n    END".length)), FIX.npcRuntimeWithoutParentTriggerSha256);
  assert.equal(rolled.npcRuntimeState.slice(start, rolled.npcRuntimeState.indexOf("\n    END;", start) + "\n    END".length), FIX.npcRuntimeParentTrigger, "EVEJS_NPC_TYPED_INPLACE=0: the parent trigger is 815d5c261's");
});

// ---- R5 boot swap ----------------------------------------------------------------------------------------------------------
test("R5 a store built by 815d5c261 gets the parent trigger swapped (documents byte-identical, idempotent); the rollback switch swaps both back", () => {
  const t = tempFile("r5");
  const db = openStore(t.file, "815");
  try {
    const w = put(db);
    const docs = Array.from({ length: 40 }, (_, i) => [`living_pilot_${i}`, pilot(i, 1)]);
    batch(db, () => docs.forEach(([k, d]) => w(k, d)));
    const read = readKey(db), snapshot = () => docs.map(([k]) => read(k));
    const before = snapshot();
    assert.equal(parentTrigger(db), FIX.npcRuntimeParentTrigger.replace(/;$/, ""), "the store carries 815d5c261's parent trigger");
    const fragmentBefore = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'npc_state_documents_write'").get().sql;
    assert.equal(upgradeStateDocumentWriteTriggers(db), true, "the swap ran");
    assert.match(parentTrigger(db), /ON CONFLICT \(parent_id\) DO NOTHING/);
    assert.match(parentTrigger(db), /IS NOT 'object'/);
    assert.equal(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'npc_state_documents_write'").get().sql, fragmentBefore, "the B-1 trigger is kept");
    assert.deepEqual(snapshot(), before, "documents byte-identical across the swap");
    assert.equal(upgradeStateDocumentWriteTriggers(db), false, "second call: nothing to do");
    // and the swapped store reaches the in-place path
    const ids = identity(db), c = counters(); c.installNpcInPlaceCounters(db);
    batch(db, () => docs.forEach(([k, d]) => w(k, tick(d))));
    assert.equal(c.readNpcInPlaceCounters(db).fastPath, docs.length, "after the swap every same-shape write is in place");
    assert.deepEqual(identity(db), ids);
    // the shipped upgrade list runs it too (a boot on this store)
    withEnv("0", () => assert.equal(upgradeStateDocumentWriteTriggers(db), true, "rollback switch: both triggers back to stock"));
    assert.equal(parentTrigger(db), FIX.npcRuntimeParentTrigger.replace(/;$/, ""), "EVEJS_NPC_TYPED_INPLACE=0: the parent trigger is 815d5c261's byte for byte");
    assert.doesNotMatch(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'npc_state_documents_write'").get().sql, /npc in-place values/);
    assert.equal(upgradeStateDocumentWriteTriggers(db), true, "a normal start swaps forward again");
    assert.equal(upgradeStateDocumentWriteTriggers(db), false);
    const result = applySharedSchemaUpgrades(db, Database);
    assert.equal(result.stateDocumentWriteTriggers, false, "applySharedSchemaUpgrades runs the swap (already current)");
    integrity(db);
  } finally { db.close(); t.done(); }
});
test("R5b boot swap through applySharedSchemaUpgrades itself", () => {
  const t = tempFile("r5b");
  const db = openStore(t.file, "815");
  try {
    const result = applySharedSchemaUpgrades(db, Database);
    assert.equal(result.stateDocumentWriteTriggers, true, "the boot upgrade list swapped the triggers of an 815d5c261-shaped store");
    assert.match(parentTrigger(db), /ON CONFLICT \(parent_id\) DO NOTHING/);
  } finally { db.close(); t.done(); }
});

// ---- R6 crash --------------------------------------------------------------------------------------------------------------
test("R6 a SIGKILL inside one npcRuntimeState batch leaves every document wholly old (no torn document, no orphan)", () => {
  const t = tempFile("r6");
  try {
    const setup = openStore(t.file);
    const w = put(setup);
    const docs = Array.from({ length: 80 }, (_, i) => [`living_pilot_${i}`, pilot(i, 1)]);
    batch(setup, () => docs.forEach(([k, d]) => w(k, d)));
    const read = readKey(setup);
    const before = Object.fromEntries(docs.map(([k]) => [k, read(k)]));
    const linksBefore = identity(setup);
    setup.pragma("wal_checkpoint(TRUNCATE)"); setup.close();
    const child = spawnSync(process.execPath, ["-e", `
      const Database = require("better-sqlite3");
      const db = new Database(${JSON.stringify(t.file)});
      db.pragma("journal_mode = WAL"); db.pragma("foreign_keys = ON");
      const docs = ${JSON.stringify(docs)};
      const w = db.prepare("INSERT INTO npcRuntimeState (key, json) VALUES (?, jsonb(?))");
      db.exec("BEGIN IMMEDIATE");
      docs.forEach(([k, d], i) => {
        d.pos.x = 1; d.timers.t3 = 1; if (i % 3 === 0) d.extra = [i, { shape: true }];
        w.run(k, JSON.stringify(d));
        if (i === 40) process.kill(process.pid, "SIGKILL");
      });
    `], { encoding: "utf8" });
    assert.equal(child.signal, "SIGKILL", "the child was killed inside the batch");
    const db = openStore(t.file, "existing");
    try {
      const r = readKey(db);
      for (const [k, json] of Object.entries(before)) assert.equal(r(k), json, `${k} is wholly old`);
      assert.deepEqual(identity(db), linksBefore, "document and link rows wholly old");
      orphans(db, docs.length); integrity(db);
    } finally { db.close(); }
  } finally { t.done(); }
});

// ---- R7 counters (C4) ------------------------------------------------------------------------------------------------------
test("R7 corrected counters: exact fast / created / stock for deletes + shape changes + same-shape rows (never negative)", () => {
  const t = tempFile("r7");
  const db = openStore(t.file);
  try {
    const c = counters(); c.installNpcInPlaceCounters(db);
    const w = put(db), d = del(db);
    const docs = Array.from({ length: 20 }, (_, i) => [`living_pilot_${i}`, pilot(i, 1)]);
    batch(db, () => docs.forEach(([k, doc]) => w(k, doc)));
    assert.deepEqual(c.readNpcInPlaceCounters(db), { docs: 20, stock: 0, created: 20, deleted: 0, fastPath: 0, stockPath: 0 }, "first writes = created");
    batch(db, () => {
      for (let i = 0; i < 8; i += 1) w(docs[i][0], tick(docs[i][1]));                       // 8 same shape
      for (let i = 8; i < 11; i += 1) w(docs[i][0], { ...clone(docs[i][1]), extra: [i] });    // 3 shape changes
      for (let i = 11; i < 15; i += 1) d(docs[i][0]);                                         // 4 record deletes
      w("living_pilot_new", pilot(99, 1));                                                    // 1 new record
      w("not_a_pilot_wide", { a: 1 });                                                        // another new record
    });
    assert.deepEqual(c.readNpcInPlaceCounters(db), { docs: 20 + 8 + 3 + 2, stock: 3 + 4, created: 20 + 2, deleted: 4, fastPath: 8, stockPath: 3 },
      "fast 8, shape changes 3 (stock deletes = 3 shape changes + 4 record deletes), created 2 new");
    orphans(db, 20 - 4 + 2);
  } finally { db.close(); t.done(); }
});

// ---- BITES: the same rows on mutated trigger text --------------------------------------------------------------------------
test("BITE no guard (link always deleted) / no ON CONFLICT / switch off / 815d5c261's trigger: R1-real is RED each time", () => {
  assert.equal(reaches(sameShapeRun("product")), true, "control: the product passes");
  const mutants = {
    "815d5c261 parent trigger": "815",
    "stock generator (EVEJS_NPC_TYPED_INPLACE=0)": "stock",
    "guard dropped (delete always)": { mutate: sql => { const m = sql.replace(` AND ${SCOPE} IS NOT 'object'`, ""); assert.notEqual(m, sql); return m; } },
  };
  for (const [name, variant] of Object.entries(mutants)) assert.equal(reaches(sameShapeRun(variant)), false, `${name} must be red on R1-real`);
  // ON CONFLICT dropped: the kept link makes the second insert a UNIQUE violation -> the write itself fails
  assert.throws(() => sameShapeRun({ mutate: sql => { const m = sql.replace("\n        ON CONFLICT (parent_id) DO NOTHING", ""); assert.notEqual(m, sql); return m; } }),
    /UNIQUE|constraint/i, "without ON CONFLICT DO NOTHING the same-shape write must fail");
});

// BITE for the R32 row (R3: kept link + document ids across shape-change rounds, foreign_key_check): a scratch mutant parent trigger that
// deletes the scope's document before the fragment write (so it is re-created with a NEW row id while the link is kept) must make the
// id assertion fail on its own; the same run on the product passes. The foreign key itself cannot see it (the link is tied by legacy_key and
// the document is back before the statement ends), so foreign_key_check alone would pass: the id assertion is the bite.
function idsAcrossShapeChange(variant, { defer = false } = {}) {
  const t = tempFile("bite");
  const db = openStore(t.file, variant);
  try {
    if (defer) db.pragma("defer_foreign_keys = ON");
    const w = put(db);
    const docs = Array.from({ length: 12 }, (_, i) => [`living_pilot_${i}`, pilot(i, 1)]);
    batch(db, () => docs.forEach(([k, d]) => w(k, d)));
    const before = identity(db).map(r => [r.k, r.link, r.doc]);
    batch(db, () => docs.forEach(([k, d], i) => w(k, { ...clone(d), extra: [i, { shape: true }] })));
    const after = identity(db).map(r => [r.k, r.link, r.doc]);
    return { same: JSON.stringify(before) === JSON.stringify(after), fk: db.pragma("foreign_key_check") };
  } finally { db.close(); t.done(); }
}
const recreateDoc = { mutate: sql => {
  const m = sql.replace("INSERT INTO npcStateDocumentJson", "DELETE FROM npc_state_documents WHERE legacy_key = 'npc_runtime_scope_contents:' || (SELECT row_id FROM npc_runtime_scopes WHERE legacy_key = NEW.key);\n      INSERT INTO npcStateDocumentJson");
  assert.notEqual(m, sql); return m;
} };
test("BITE (R32 FK row) a mutant that re-creates the scope's document under a kept link fails the R3 id assertion; control passes", () => {
  const control = idsAcrossShapeChange("product");
  assert.deepEqual(control, { same: true, fk: [] }, "control: shape changes keep link + document row ids, no fk violation");
  const mutant = idsAcrossShapeChange(recreateDoc, { defer: true });
  assert.equal(mutant.same, false, "the re-created document has a new row id: the R3 id assertion is RED");
  assert.deepEqual(mutant.fk, [], "(the foreign key itself is satisfied by legacy_key: only the id assertion bites)");
  assert.equal(idsAcrossShapeChange(recreateDoc).same, false, "also with immediate foreign keys (the document is back before the statement ends): the id assertion is what bites");
});
