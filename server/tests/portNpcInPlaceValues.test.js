"use strict";

// Port 261126.2 stock seam, W5 B-1 (class B, DESIGN-port-classB-boot-20261129 section 3, R31 conditions C1-C4):
// the npc state documents (npcExtension) write through a value-in-place trigger. A pilot row re-saved with the same
// tree shape only updates the changed value columns instead of deleting and re-inserting ~150 nodes (5 index entries
// each); any other shape runs the stock body. Rows:
//  R1 perf + WAL, relative to the stock trigger measured in the same test (machine independent): same-shape batch
//     needs <= 1/2 of the stock WAL frames per row AND <= 1/4 of the stock time per row;
//  R2/R3 read-back == the stock trigger's read-back == json(NEW.json) for every kind of change (same shape: int<->real,
//     text<->null, bool flips, int > 2^63, {} <-> [], odd keys; other shapes: key added/removed, array grown/shrunk,
//     a renamed key with the same node count, a container kind change with children);
//  R4 a store built with the stock trigger is swapped by applySharedSchemaUpgrades (only the opted-in trigger), idempotent;
//  R5 bites: the stock trigger fails R1; a count-only shape test fails R3 (renamed key);
//  R6 crash: a SIGKILL inside one npc batch leaves every document wholly old;
//  C1 only the view reads values.node_id; C2 EVEJS_NPC_TYPED_INPLACE=0 swaps back to the stock trigger and returns;
//  C3 fastPath / stockPath / created counters; C4 default OFF in stock terms, only npcExtension opts in, listed seam.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const Database = require("better-sqlite3");

const SRC = path.join(__dirname, "../src/gameStore/shared-schema");
const stockSchema = require("./fixtures/stockTypedStateDocumentSql").typedStateDocumentSchema;
const generator = require(path.join(SRC, "typedStateDocumentSql"));
const NPC = { table: "npc_state_documents", values: "npc_state_values", view: "npcStateDocumentJson" };
// The product's own option set (the real npcExtension); on a tree without the seam it is the stock names.
const productNpc = () => require(path.join(SRC, "npcRuntimeSchemas")).npcExtension || NPC;
const REF = { table: "ref_documents", values: "ref_values", view: "refDocumentJson" };

function tempFile(tag) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), `w5-${tag}-`));
  return { dir, file: path.join(dir, "w5.sqlite"), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

function open(file) {
  const db = new Database(file);
  db.pragma("journal_mode = WAL"); db.pragma("synchronous = NORMAL"); db.pragma("foreign_keys = ON");
  db.pragma("cache_size = -32768"); db.pragma("wal_autocheckpoint = 0");
  return db;
}

// Twin tables: the product's npc tables and a stock-trigger reference with other names, in one database.
function twin(db, triggerSql) {
  db.exec(generator.typedStateDocumentSchema(productNpc()));
  if (triggerSql) { db.exec(`DROP TRIGGER ${NPC.table}_write`); db.exec(triggerSql); }
  db.exec(stockSchema(REF));
}
const triggerOf = sql => /CREATE TRIGGER[\s\S]*END;/.exec(sql)[0];

let seed = 424242;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
// Short reals: SQLite renders a real with 15 digits, so a long one would differ from its own input text (also on the stock trigger).
const real = () => Math.round(rnd() * 1e8) / 100;
function pilot(i, scale = 2) {
  const d = { id: 900000000 + i, phase: ["travel", "mine", "dock", "fight"][i % 4], name: `Pilot ${i} of corp ${i % 97}`,
    pos: { x: real(), y: real(), z: real() }, vel: [real(), real(), real()], timers: {}, route: [],
    cargo: { items: [] }, flags: {}, plan: { leg: i % 7, stops: [{ sys: 30000142, st: 60003760 }, { sys: 30002187, st: 60008494 }], notes: "steady" },
    big: 18446744073709551615, empty: {}, list: [], text: "žλ \"q\" \\ \n", nothing: null, "odd \"key\"é": 1 };
  for (let k = 0; k < 16 * scale; k += 1) d.timers[`t${k}`] = Math.floor(1.79e12 + rnd() * 1e6);
  for (let k = 0; k < 12 * scale; k += 1) d.route.push(30000000 + Math.floor(rnd() * 5000));
  for (let k = 0; k < 8 * scale; k += 1) d.cargo.items.push({ typeID: 34 + k, qty: Math.floor(rnd() * 1e5), stamp: `x${k}` });
  for (let k = 0; k < 10; k += 1) d.flags[`f${k}`] = rnd() < 0.5;
  return d;
}
const clone = d => JSON.parse(JSON.stringify(d));
// A normal pilot tick: ~5 changed leaves, same shape.
const tick = d => { const n = clone(d); n.pos.x = real(); n.vel[0] = real(); n.timers.t3 += 1000; n.cargo.items[2].qty += 1; n.flags.f1 = !n.flags.f1; return n; };

function writer(db, view, withJsonb) {
  const stmt = db.prepare(`INSERT INTO ${view} (key, json) VALUES (?, ${withJsonb ? "jsonb(?)" : "?"})`);
  return (key, doc) => stmt.run(key, JSON.stringify(doc));
}
const readers = (db) => {
  const a = db.prepare(`SELECT json FROM ${productNpc().view} WHERE key = ?`);
  const r = db.prepare(`SELECT json FROM ${REF.view} WHERE key = ?`);
  const canon = db.prepare("SELECT json(?) AS json");
  return { product: key => a.get(key)?.json, ref: key => r.get(key)?.json, canon: doc => canon.get(JSON.stringify(doc)).json };
};
function writeBoth(db, entries, jsonbEvery = 0) {
  const toA = writer(db, productNpc().view, false), toAj = writer(db, productNpc().view, true), toR = writer(db, REF.view, false);
  db.transaction(() => {
    entries.forEach(([key, doc], index) => {
      (jsonbEvery > 0 && index % jsonbEvery === 0 ? toAj : toA)(key, doc);
      toR(key, doc);
    });
  }).immediate();
}
function mismatches(db, entries) {
  const read = readers(db);
  let bad = 0; const first = [];
  for (const [key, doc] of entries) {
    const want = read.canon(doc);
    const got = read.product(key);
    if (got !== want || got !== read.ref(key)) { bad += 1; if (first.length < 3) first.push(key); }
  }
  return { bad, first };
}
function integrity(db) {
  assert.deepEqual(db.pragma("foreign_key_check"), [], "foreign_key_check");
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
}
function nodeCountMatches(db, key, doc) {
  const stored = db.prepare(`SELECT count(*) AS n FROM ${NPC.values} WHERE document_id = (SELECT row_id FROM ${NPC.table} WHERE legacy_key = ?)`).get(key).n;
  return stored === db.prepare("SELECT count(*) AS n FROM json_tree(?)").get(JSON.stringify(doc)).n;
}

// R1 measurement: seeded store, one same-shape batch into both twins, product and reference timed apart.
function measureBatch(triggerSql, { docs = 1500, batch = 1000, sync = true } = {}) {
  const t = tempFile("r1");
  const db = open(t.file);
  try {
    twin(db, triggerSql);
    // W81 (2 Dec): the twins share one WAL, so the per-batch WAL-header fsync that follows each TRUNCATE checkpoint landed in BOTH
    // timed runs (a common additive cost); that kept product/stock wall at ~0.28-0.44x while CPU sat at 0.23-0.24x. sync=false runs
    // the timed batches with synchronous=OFF (both twins: one connection, one file): no disk sync, wall tracks the trigger's work.
    if (!sync) db.pragma("synchronous = OFF");
    const state = Array.from({ length: docs }, (_, i) => [`k${i}`, pilot(i)]);
    writeBoth(db, state);
    const toA = writer(db, productNpc().view, false), toR = writer(db, REF.view, false);
    const walFrames = () => (fs.existsSync(`${t.file}-wal`) ? Math.max(0, fs.statSync(`${t.file}-wal`).size - 32) / 4120 : 0);
    const run = (apply, sliceStart) => {
      const rows = []; for (let i = sliceStart; i < sliceStart + batch; i += 1) { state[i][1] = tick(state[i][1]); rows.push(state[i]); }
      db.pragma("wal_checkpoint(TRUNCATE)");
      // CPU time of this process (user + system), not wall time: the slots share the machine with other jobs, and the
      // wall time of either twin swings by +-40% under that load; the CPU the trigger burns per row does not.
      const c0 = process.cpuUsage();
      const t0 = process.hrtime.bigint();
      db.transaction(() => { for (const [key, doc] of rows) apply(key, doc); }).immediate();
      const wallMs = Number(process.hrtime.bigint() - t0) / 1e6;
      const cpu = process.cpuUsage(c0);
      return { msPerRow: (cpu.user + cpu.system) / 1000 / batch, wallMsPerRow: wallMs / batch, framesPerRow: walFrames() / batch };
    };
    const best = (list) => ({ msPerRow: Math.min(...list.map(m => m.msPerRow)), wallMsPerRow: Math.min(...list.map(m => m.wallMsPerRow)),
      framesPerRow: Math.min(...list.map(m => m.framesPerRow)) });
    // Three rounds each (the first warms the page cache), best taken; alternating twins so load noise hits both.
    const offsets = [0, Math.floor(batch / 4), Math.floor(batch / 2)];
    const p = [], r = [];
    for (const offset of offsets) { p.push(run(toA, offset)); r.push(run(toR, offset)); }
    const product = best(p), reference = best(r);
    // Each twin only saw its own rounds: bring both to the same final documents (untimed) before the read-back comparison.
    writeBoth(db, state.slice(0, batch + Math.floor(batch / 2)));
    const readBack = mismatches(db, state.slice(0, batch + Math.floor(batch / 2)));
    return { product, reference, readBack };
  } finally { db.close(); t.done(); }
}
const meetsR1 = m => m.product.framesPerRow <= m.reference.framesPerRow / 2 && m.product.msPerRow <= m.reference.msPerRow / 4;

test("R1 a same-shape npc batch needs <= 1/2 of the stock WAL frames and <= 1/4 of the stock CPU time per row", () => {
  const m = measureBatch();
  console.log("W5-R1 " + JSON.stringify(m));
  assert.equal(m.readBack.bad, 0, `read-back differs for ${m.readBack.first}`);
  assert.ok(m.reference.framesPerRow > 3, `pinned: the stock trigger writes ${m.reference.framesPerRow} frames per row`);
  assert.ok(m.product.framesPerRow <= m.reference.framesPerRow / 2,
    `frames/row ${m.product.framesPerRow} vs stock ${m.reference.framesPerRow} (needs <= 1/2)`);
  assert.ok(m.product.msPerRow <= m.reference.msPerRow / 4,
    `CPU ms/row ${m.product.msPerRow} vs stock ${m.reference.msPerRow} (needs <= 1/4; wall ${m.product.wallMsPerRow} vs ${m.reference.wallMsPerRow})`);
});

// R1-WALL (R31 + coord, 29 Nov; re-spec W81, 2 Dec): the claim behind R1 is the write-lock HOLD time = wall time. R1 above measures the
// trigger's CPU (load independent, fast lane); this row holds the same 1/4 bar to WALL ms/row. Re-spec: both twins are timed with
// synchronous=OFF (they share one WAL, so the old common fsync kept the ratio above 1/4 regardless of the trigger), keeping the 1/4 bar and
// the stock bite (R5a) unchanged. Wall time still swings with whatever else the machine runs, so it is ALONE-ONLY: the TO runs it ONCE in
// an exclusive window (both slot locks, nothing else) with W5_R1_WALL=1; one run decides. Anywhere else it is
// reported NOT MEASURED (a skipped row with its reason, and the line below), never a pass.
const R1_WALL_ON = process.env.W5_R1_WALL === "1";
if (!R1_WALL_ON) console.log("W5-R1-WALL NOT MEASURED: needs the exclusive window (W5_R1_WALL=1, both slot locks, nothing else running)");
test("R1-WALL a same-shape npc batch needs <= 1/4 of the stock WALL time per row (exclusive window only)",
  { skip: R1_WALL_ON ? false : "NOT MEASURED: R1-WALL runs only in the exclusive window (W5_R1_WALL=1)" }, () => {
  const m = measureBatch(undefined, { sync: false });
  console.log("W5-R1-WALL " + JSON.stringify(m));
  assert.equal(m.readBack.bad, 0, `read-back differs for ${m.readBack.first}`);
  assert.ok(m.product.wallMsPerRow <= m.reference.wallMsPerRow / 4,
    `WALL ms/row ${m.product.wallMsPerRow} vs stock ${m.reference.wallMsPerRow} (needs <= 1/4)`);
});

test("R5a bite: the stock trigger on the same measurement misses R1 (this is what f0fbc17e6 does)", () => {
  const stockTrigger = triggerOf(stockSchema(NPC));
  // sync:false = the same no-sync measurement R1-WALL uses, so this row still bites R1-WALL after the W81 re-spec.
  const m = measureBatch(stockTrigger, { docs: 600, batch: 400, sync: false });
  console.log("W5-R5a " + JSON.stringify(m));
  assert.equal(m.readBack.bad, 0);
  assert.equal(meetsR1(m), false, "a stock trigger must be red on R1");
  assert.ok(m.product.wallMsPerRow > m.reference.wallMsPerRow / 4, "a stock trigger must be red on R1-WALL too");
});

function kindsOfChange() {
  const base = i => pilot(i, 1);
  const same = [
    ["int to real", d => { d.plan.leg = 2.5; return d; }],
    ["real to int", d => { d.pos.x = 7; return d; }],
    ["text to null", d => { d.phase = null; return d; }],
    ["null to text", d => { d.nothing = "now text"; return d; }],
    ["text to int", d => { d.name = 5; return d; }],
    ["bool flips", d => { for (const k of Object.keys(d.flags)) d.flags[k] = !d.flags[k]; return d; }],
    ["int to int beyond 2^63", d => { d.id = 18446744073709551616; d.big = -18446744073709551615; return d; }],
    ["beyond 2^63 back to small", d => { d.big = 3; return d; }],
    ["empty object to empty array", d => { d.empty = []; return d; }],
    ["empty array to empty object", d => { d.list = {}; return d; }],
    ["quote, backslash and unicode text", d => { d.text = "☃ \"x\" \\ \t"; d["odd \"key\"é"] = "é\"é"; return d; }],
    ["text to bool", d => { d.plan.notes = true; return d; }],
  ];
  const shape = [
    ["key added", d => { d.extra = { added: 1, list: [1, 2] }; return d; }],
    ["key removed", d => { delete d.plan; return d; }],
    ["array grown", d => { d.route.push(1, 2, 3); return d; }],
    ["array shrunk", d => { d.route.length = 3; return d; }],
    ["renamed key, same node count", d => { d.flags.g0 = d.flags.f0; delete d.flags.f0; return d; }],
    ["same keys in another order", d => { const { flags, ...rest } = d; return { flags, ...rest }; }],
    ["container kind change with children", d => { d.cargo.items = { a: 1, b: [2] }; return d; }],
    ["leaf becomes a container", d => { d.plan.notes = { deep: [1, { x: 2 }] }; return d; }],
    ["container becomes a leaf", d => { d.plan = 7; return d; }],
  ];
  return { base, same, shape };
}

test("R2 same-shape changes read back exactly like the stock trigger and like json(NEW.json) (text and jsonb input)", () => {
  const t = tempFile("r2");
  const db = open(t.file);
  try {
    twin(db);
    const { base, same } = kindsOfChange();
    const docs = same.map(([, ], i) => [`k${i}`, base(i)]);
    writeBoth(db, docs);
    for (const jsonbEvery of [0, 2]) {
      const changed = docs.map(([key, doc], i) => [key, same[i][1](clone(doc))]);
      writeBoth(db, changed, jsonbEvery);
      const result = mismatches(db, changed);
      assert.equal(result.bad, 0, `same-shape read-back differs (jsonbEvery ${jsonbEvery}): ${result.first} -> ${result.first.map(k => same[Number(k.slice(1))][0])}`);
      for (let i = 0; i < docs.length; i += 1) { docs[i][1] = changed[i][1]; assert.ok(nodeCountMatches(db, docs[i][0], docs[i][1]), same[i][0]); }
    }
    // randomised ticks on top, many rounds
    const entries = Array.from({ length: 60 }, (_, i) => [`r${i}`, pilot(i, 1)]);
    writeBoth(db, entries);
    for (let round = 0; round < 6; round += 1) {
      for (const entry of entries) entry[1] = tick(entry[1]);
      writeBoth(db, entries, round % 2 === 0 ? 3 : 0);
      assert.equal(mismatches(db, entries).bad, 0, `round ${round}`);
    }
    integrity(db);
  } finally { db.close(); t.done(); }
});

test("R3 every other shape takes the stock path and reads back exactly like the stock trigger", () => {
  const t = tempFile("r3");
  const db = open(t.file);
  try {
    twin(db);
    const { base, shape } = kindsOfChange();
    const docs = shape.map(([, ], i) => [`s${i}`, base(i)]);
    writeBoth(db, docs);
    const changed = docs.map(([key, doc], i) => [key, shape[i][1](clone(doc))]);
    writeBoth(db, changed);
    const result = mismatches(db, changed);
    assert.equal(result.bad, 0, `shape-change read-back differs: ${result.first.map(k => shape[Number(k.slice(1))][0])}`);
    for (let i = 0; i < docs.length; i += 1) assert.ok(nodeCountMatches(db, changed[i][0], changed[i][1]), `node count: ${shape[i][0]}`);
    // and back again to the original shapes
    const back = changed.map(([key], i) => [key, docs[i][1]]);
    writeBoth(db, back);
    assert.equal(mismatches(db, back).bad, 0, "back to the first shape");
    integrity(db);
  } finally { db.close(); t.done(); }
});

test("R5b bite: a count-only shape test misses the renamed key (R3 would be red) and the product trigger does not", () => {
  const t = tempFile("r5b");
  const db = open(t.file);
  try {
    const sql = generator.typedStateDocumentSchema(productNpc());
    const trigger = triggerOf(sql);
    const pathTest = /\(SELECT json_group_array\(document_path ORDER BY visit_order\)[\s\S]*?IS NOT \(SELECT json_group_array\(fullkey ORDER BY id\) FROM json_tree\(NEW\.json\)\)/.exec(trigger);
    assert.ok(pathTest, "the ordered-path shape test is found in the product trigger");
    const mutant = trigger.replace(pathTest[0], `(SELECT count(*) FROM ${NPC.values} WHERE document_id = (SELECT row_id FROM ${NPC.table} WHERE legacy_key = NEW.key))
      IS NOT (SELECT count(*) FROM json_tree(NEW.json))`);
    assert.notEqual(mutant, trigger);
    twin(db, mutant);
    const doc = pilot(1, 1);
    writeBoth(db, [["k", doc]]);
    const renamed = clone(doc); renamed.flags.g0 = renamed.flags.f0; delete renamed.flags.f0;
    writeBoth(db, [["k", renamed]]);
    assert.ok(mismatches(db, [["k", renamed]]).bad > 0, "the count-only mutant must read back wrong");
  } finally { db.close(); t.done(); }
});

test("R4 a store built with the stock trigger is swapped by the shared-schema upgrade: only the opted-in trigger, documents byte-identical, second call a no-op", () => {
  const { applySharedSchemaUpgrades, upgradeStateDocumentWriteTriggers } = require(path.join(SRC, "upgrades"));
  assert.equal(typeof upgradeStateDocumentWriteTriggers, "function", "the upgrade exists");
  const t = tempFile("r4");
  const db = open(t.file);
  try {
    db.exec(stockSchema(NPC));          // a store converted by the stock-trigger build
    db.exec(stockSchema(REF));          // a second typed fragment that must stay as it is
    const entries = Array.from({ length: 40 }, (_, i) => [`k${i}`, pilot(i, 1)]);
    const w = writer(db, NPC.view, false);
    db.transaction(() => { for (const [k, d] of entries) w(k, d); })();
    const read = () => db.prepare(`SELECT key, json FROM ${NPC.view} ORDER BY key`).all();
    const triggers = () => Object.fromEntries(db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger'").all().map(r => [r.name, r.sql]));
    const before = read(); const triggersBefore = triggers();
    const nodes = db.prepare(`SELECT count(*) AS n FROM ${NPC.values}`).get().n;
    assert.equal(upgradeStateDocumentWriteTriggers(db), true, "the stock npc trigger is swapped");
    const after = triggers();
    assert.notEqual(after[`${NPC.table}_write`], triggersBefore[`${NPC.table}_write`]);
    assert.equal(after[`${REF.table}_write`], triggersBefore[`${REF.table}_write`], "another typed fragment's trigger is untouched");
    assert.equal(`${after[`${NPC.table}_write`]};`, triggerOf(generator.typedStateDocumentSchema(productNpc())), "the swapped trigger is the generator's text");
    assert.deepEqual(read(), before, "documents read back byte-identical");
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${NPC.values}`).get().n, nodes, "node rows untouched");
    assert.equal(upgradeStateDocumentWriteTriggers(db), false, "second call changes nothing");
    // the swapped trigger works
    const next = entries.map(([k, d]) => [k, tick(d)]);
    db.transaction(() => { for (const [k, d] of next) w(k, d); })();
    const canon = db.prepare("SELECT json(?) AS json");
    for (const [k, d] of next) assert.equal(db.prepare(`SELECT json FROM ${NPC.view} WHERE key = ?`).get(k).json, canon.get(JSON.stringify(d)).json);
    integrity(db);
    // wired into the boot-time upgrade list
    const text = fs.readFileSync(path.join(SRC, "luUpgrades.js"), "utf8");
    assert.match(text, /stateDocumentWriteTriggers: upgradeStateDocumentWriteTriggers\(db\)/);
    assert.equal(typeof applySharedSchemaUpgrades, "function");
  } finally { db.close(); t.done(); }
});

test("R4b boot path: opening a stock-trigger store through the shared-schema upgrade list swaps the trigger once", () => {
  const { applySharedSchemaUpgrades } = require(path.join(SRC, "upgrades"));
  const t = tempFile("r4b");
  const db = open(t.file);
  try {
    db.exec(stockSchema(NPC));
    const result = applySharedSchemaUpgrades(db, Database);
    assert.equal(result.stateDocumentWriteTriggers, true);
    assert.equal(applySharedSchemaUpgrades(db, Database).stateDocumentWriteTriggers, false);
  } finally { db.close(); t.done(); }
});

test("R6 crash: a SIGKILL inside one npc batch leaves every document wholly old and the store consistent", () => {
  const t = tempFile("r6");
  try {
    const setup = open(t.file);
    twin(setup);
    const docs = Array.from({ length: 80 }, (_, i) => [`k${i}`, pilot(i, 1)]);
    writeBoth(setup, docs);
    const before = Object.fromEntries(docs.map(([k]) => [k, setup.prepare(`SELECT json FROM ${NPC.view} WHERE key = ?`).get(k).json]));
    setup.pragma("wal_checkpoint(TRUNCATE)");
    setup.close();
    const child = spawnSync(process.execPath, ["-e", `
      const Database = require("better-sqlite3");
      const db = new Database(${JSON.stringify(t.file)});
      db.pragma("journal_mode = WAL"); db.pragma("foreign_keys = ON");
      const docs = ${JSON.stringify(docs)};
      const w = db.prepare("INSERT INTO ${NPC.view} (key, json) VALUES (?, ?)");
      db.exec("BEGIN IMMEDIATE");
      docs.forEach(([k, d], i) => {
        d.pos.x = 1; d.timers.t3 = 1; if (i % 3 === 0) { d.extra = [i, { shape: true }]; }
        w.run(k, JSON.stringify(d));
        if (i === 40) process.kill(process.pid, "SIGKILL");
      });
    `], { encoding: "utf8" });
    assert.equal(child.signal, "SIGKILL", "the child was killed inside the batch");
    const db = open(t.file);
    try {
      for (const [k, json] of Object.entries(before)) assert.equal(db.prepare(`SELECT json FROM ${NPC.view} WHERE key = ?`).get(k).json, json, `${k} is wholly old`);
      integrity(db);
    } finally { db.close(); }
  } finally { t.done(); }
});

function readersOfNodeId(root) {
  const hits = [];
  const walk = dir => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (entry.name !== "node_modules") walk(full); continue; }
      if (!entry.name.endsWith(".js")) continue;
      const text = fs.readFileSync(full, "utf8");
      if (/npc_state_values/.test(text)) hits.push({ file: path.relative(root, full), nodeId: /node_id/.test(text) });
    }
  };
  walk(root);
  return hits;
}

test("C1 nothing but the typed view reads npc_state_values.node_id (the saved ids may differ from the stock ids)", () => {
  const hits = readersOfNodeId(path.join(__dirname, "../src")).concat(readersOfNodeId(path.join(__dirname, "../../tools")));
  // The only file that names the table is the schema declaration; none of them reads node_id. The view is generated
  // from the names it declares, in typedStateDocumentSql.js (the walk joins node_id / parent_node_id of the same rows).
  assert.deepEqual(hits.map(h => h.file).sort().map(f => f.replace(/\\/g, "/")), ["gameStore/shared-schema/npcRuntimeSchemas.js"]);
  assert.deepEqual(hits.filter(h => h.nodeId), [], "no file naming npc_state_values mentions node_id");
  // bite: a planted reader is found
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "w5-c1-"));
  try {
    fs.writeFileSync(path.join(root, "reader.js"), "db.prepare('SELECT node_id FROM npc_state_values')");
    assert.deepEqual(readersOfNodeId(root), [{ file: "reader.js", nodeId: true }]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
  // the saved id of an in-place document is not the stock id: that is the documented difference, read-back is the contract
  const t = tempFile("c1");
  const db = open(t.file);
  try {
    twin(db);
    const doc = pilot(5, 1);
    writeBoth(db, [["k", doc]]);
    const longer = clone(doc); longer.name = `${longer.name} ${"x".repeat(300)}`;
    writeBoth(db, [["k", longer]]);
    const ids = table => db.prepare(`SELECT node_id FROM ${table} WHERE document_id = (SELECT row_id FROM ${table.replace("_values", "_documents")} WHERE legacy_key = 'k') ORDER BY visit_order`).pluck().all();
    const idsProduct = ids(NPC.values);
    assert.equal(mismatches(db, [["k", longer]]).bad, 0);
    assert.equal(idsProduct.length, ids(REF.values).length);
  } finally { db.close(); t.done(); }
});

test("C2 rollback: EVEJS_NPC_TYPED_INPLACE=0 swaps an in-place store back to the stock trigger and a normal start swaps it forward", () => {
  const { upgradeStateDocumentWriteTriggers } = require(path.join(SRC, "upgrades"));
  const t = tempFile("c2");
  const db = open(t.file);
  const previous = process.env.EVEJS_NPC_TYPED_INPLACE;
  try {
    twin(db);
    const w = writer(db, NPC.view, false);
    const doc = pilot(3, 1);
    db.transaction(() => w("k", doc))();
    const trigger = () => db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(`${NPC.table}_write`).sql;
    const inPlace = trigger();
    assert.match(inPlace, /npc in-place values/, "the product trigger is the in-place form");
    process.env.EVEJS_NPC_TYPED_INPLACE = "0";
    assert.equal(upgradeStateDocumentWriteTriggers(db), true, "the switch swaps the trigger back");
    assert.equal(`${trigger()};`, triggerOf(stockSchema(NPC)), "the trigger is the stock trigger text, byte for byte");
    assert.equal(upgradeStateDocumentWriteTriggers(db), false);
    const next = tick(doc);
    db.transaction(() => w("k", next))();
    assert.equal(db.prepare(`SELECT json FROM ${NPC.view} WHERE key = 'k'`).get().json, db.prepare("SELECT json(?) AS json").get(JSON.stringify(next)).json);
    delete process.env.EVEJS_NPC_TYPED_INPLACE;
    assert.equal(upgradeStateDocumentWriteTriggers(db), true, "without the switch the in-place trigger comes back");
    assert.equal(trigger(), inPlace);
    // a fresh install under the switch generates the stock trigger
    process.env.EVEJS_NPC_TYPED_INPLACE = "0";
    assert.equal(triggerOf(generator.typedStateDocumentSchema(productNpc())), triggerOf(stockSchema(NPC)));
  } finally {
    if (previous === undefined) delete process.env.EVEJS_NPC_TYPED_INPLACE; else process.env.EVEJS_NPC_TYPED_INPLACE = previous;
    db.close(); t.done();
  }
});

test("C3 fastPath / stockPath / created counters count the npc documents of each path (diag runs, TEMP triggers, nothing stored)", () => {
  const counters = require(path.join(SRC, "npcInPlaceCounters"));
  const t = tempFile("c3");
  const db = open(t.file);
  try {
    db.exec(generator.typedStateDocumentSchema(productNpc()));
    assert.equal(counters.installNpcInPlaceCounters(db), true);
    assert.equal(counters.installNpcInPlaceCounters(db), true, "idempotent");
    const w = writer(db, NPC.view, false);
    const docs = [0, 1, 2].map(i => pilot(i, 1));
    db.transaction(() => docs.forEach((d, i) => w(`k${i}`, d)))();
    assert.deepEqual(counters.readNpcInPlaceCounters(db), { docs: 3, stock: 0, created: 3, deleted: 0, fastPath: 0, stockPath: 0 });
    db.transaction(() => docs.forEach((d, i) => w(`k${i}`, tick(d))))();
    assert.deepEqual(counters.readNpcInPlaceCounters(db), { docs: 6, stock: 0, created: 3, deleted: 0, fastPath: 3, stockPath: 0 });
    const changed = clone(docs[1]); changed.extra = { shape: 1 };
    db.transaction(() => { w("k0", tick(docs[0])); w("k1", changed); })();
    assert.deepEqual(counters.readNpcInPlaceCounters(db), { docs: 8, stock: 1, created: 3, deleted: 0, fastPath: 4, stockPath: 1 });
    // nothing was added to the main schema
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE name LIKE 'npc_inplace%'").get().n, 0);
    assert.equal(counters.npcInPlaceCountersEnabled({}), false);
    assert.equal(counters.npcInPlaceCountersEnabled({ EVEJS_NPC_INPLACE_COUNTERS: "1" }), true);
  } finally { db.close(); t.done(); }
});

test("C4 default OFF in stock terms, only npcExtension opts in, and the opt-in is a listed schema seam", () => {
  // without the option the generator is the stock trigger, byte for byte
  assert.equal(triggerOf(generator.typedStateDocumentSchema(NPC)), triggerOf(stockSchema(NPC)));
  assert.equal(triggerOf(generator.typedStateDocumentSchema({ ...NPC, filetimeMembers: ["issuedAt"] })), triggerOf(stockSchema({ ...NPC, filetimeMembers: ["issuedAt"] })));
  // the option is set by the npc fragment and nowhere else
  const owners = fs.readdirSync(SRC).filter(f => f.endsWith(".js") && /inPlaceValues\s*:\s*true/.test(fs.readFileSync(path.join(SRC, f), "utf8")));
  assert.deepEqual(owners, ["npcRuntimeSchemas.js"]);
  const ext = productNpc();
  assert.equal(ext.inPlaceValues, true, "npcExtension opts in");
  assert.match(triggerOf(generator.typedStateDocumentSchema(ext)), /npc in-place values/);
  // the schema-vs-stock pin lists the seam: npcEntities installs the npc fragment and is on the listed seam tables
  const pin = fs.readFileSync(path.join(__dirname, "portConversionMiningDigestMutants.test.js"), "utf8");
  assert.match(pin, /"npcEntities"/);
  assert.match(pin, /npc in-place values/, "the pin file names the in-place trigger as the reason npcEntities differs");
  const { installRuntimeTable } = require(path.join(SRC, "install"));
  const { TYPED_TABLES } = require(path.join(SRC, "version"));
  const db = new Database(":memory:");
  installRuntimeTable(db, "npcEntities", TYPED_TABLES.get("npcEntities"));
  assert.match(db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = 'npc_state_documents_write'").get().sql, /npc in-place values/);
});
