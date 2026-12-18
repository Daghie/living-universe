"use strict";

// Port 261126.2, W5 S-4 (W6 DESIGN sec 11.4e, R32 S4-1..S4-6): the in-place npc write trigger's shape guard moved INTO the document-id lookup of its DELETE,
// so it is evaluated once per write instead of once per saved node (n x O(n): 3.6 s per same-shape save of a 77k-node document, linear now).
// Rows (writes through jsonb(?) like the product):
//  R-a   a big same-shape document: <= 10 WAL frames per save (always); CPU does NOT grow faster than linear (77k-node save / 19k-node save <= 8,
//        linear 4, the old form ~15: always, RED on 3034493c8); CPU <= stock + 10% (alone only: LU_TIMING_ROWS=1, else NOT MEASURED);
//  R-b   pilot-sized documents keep the fast path (counters: fast N, stock 0);
//  R-c   a shape change on a big document (key added, array grown) takes the stock body (counter stock 1) and reads back equal;
//  R-d   read-back == json(input) == the stock trigger's read-back at 1k / 5k / 19k / 77k nodes, both directions of a shape change;
//  R-e   bites: guard forced TRUE rewrites every save (R-a frames red), guard forced FALSE leaves a stale document on a shape change (R-c red);
//  R-f   a store built with the 3034493c8 trigger text is swapped at boot, documents byte-identical, second call a no-op; env=0 keeps the stock text.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");

const SRC = path.join(__dirname, "../src/gameStore/shared-schema");
const stockSchema = require("./fixtures/stockTypedStateDocumentSql").typedStateDocumentSchema;
const generator = require(path.join(SRC, "typedStateDocumentSql"));
const counters = require(path.join(SRC, "npcInPlaceCounters"));
const NPC = { table: "npc_state_documents", values: "npc_state_values", view: "npcStateDocumentJson" };
const REF = { table: "ref_documents", values: "ref_values", view: "refDocumentJson" };
const productNpc = () => require(path.join(SRC, "npcRuntimeSchemas")).npcExtension;
const TIMING_ON = process.env.LU_TIMING_ROWS === "1";

function tempFile(tag) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), `w5s4-${tag}-`));
  return { dir, file: path.join(dir, "s4.sqlite"), done: () => fs.rmSync(dir, { recursive: true, force: true }) };
}
function open(file) {
  const db = new Database(file);
  db.pragma("journal_mode = WAL"); db.pragma("synchronous = NORMAL"); db.pragma("foreign_keys = ON");
  db.pragma("cache_size = -65536"); db.pragma("wal_autocheckpoint = 0");
  return db;
}
const triggerOf = sql => /CREATE TRIGGER[\s\S]*END;/.exec(sql)[0];
function twin(db, triggerSql) {
  db.exec(generator.typedStateDocumentSchema(productNpc()));
  if (triggerSql) { db.exec(`DROP TRIGGER ${NPC.table}_write`); db.exec(triggerSql); }
  db.exec(stockSchema(REF));
}

let seed = 7771;
const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
const real = () => Math.round(rnd() * 1e8) / 100;
// ~nodes nodes: a pilot-like head plus a list of {i, v, s} objects (4 nodes each).
function bigDoc(nodes) {
  const d = { id: 900000001, phase: "mine", pos: { x: real(), y: real(), z: real() }, vel: [real(), real(), real()], flags: { f1: true }, list: [] };
  for (let k = 0; k < Math.max(1, Math.floor((nodes - 20) / 4)); k += 1) d.list.push({ i: k, v: real(), s: `s${k}` });
  return d;
}
const clone = d => JSON.parse(JSON.stringify(d));
const tick = d => { const n = clone(d); n.pos.x = real(); n.vel[0] = real(); n.list[3].v = real(); n.list[7].i += 1; n.flags.f1 = !n.flags.f1; return n; };
const nodeCount = (db, doc) => db.prepare("SELECT count(*) AS n FROM json_tree(?)").get(JSON.stringify(doc)).n;

const jsonbWriter = (db, view) => {
  const stmt = db.prepare(`INSERT INTO ${view} (key, json) VALUES (?, jsonb(?))`);
  return (key, doc) => stmt.run(key, JSON.stringify(doc));
};
const walFrames = file => (fs.existsSync(`${file}-wal`) ? Math.max(0, fs.statSync(`${file}-wal`).size - 32) / 4120 : 0);
// One save inside its own transaction after a TRUNCATE checkpoint: { cpuMs, frames }.
function measureSave(db, file, write, key, doc) {
  db.pragma("wal_checkpoint(TRUNCATE)");
  const c0 = process.cpuUsage();
  db.transaction(() => write(key, doc)).immediate();
  const cpu = process.cpuUsage(c0);
  return { cpuMs: (cpu.user + cpu.system) / 1000, frames: walFrames(file) };
}
const best = (list, field) => Math.min(...list.map(m => m[field]));
function readback(db, key, doc) {
  const canon = db.prepare("SELECT json(?) AS json").get(JSON.stringify(doc)).json;
  return { canon, product: db.prepare(`SELECT json FROM ${NPC.view} WHERE key = ?`).get(key)?.json, ref: db.prepare(`SELECT json FROM ${REF.view} WHERE key = ?`).get(key)?.json };
}
function integrity(db) {
  assert.deepEqual(db.pragma("foreign_key_check"), [], "foreign_key_check");
  assert.equal(db.pragma("integrity_check", { simple: true }), "ok");
}

// The product trigger with its shape guard forced to a constant (bite rows).
function forcedGuardTrigger(value) {
  const text = triggerOf(generator.typedStateDocumentSchema(productNpc()));
  const forced = text.replace(/AND \(SELECT json_group_array\(document_path[\s\S]*?FROM json_tree\(NEW\.json\)\)\);/, `AND ${value});`);
  assert.notEqual(forced, text, "the guard was found and forced");
  return forced;
}

test("R-a1 a big same-shape document (~41k nodes) is saved with <= 10 WAL frames, and its CPU is linear in the size (77k-node save / 19k-node save <= 8)", () => {
  const t = tempFile("ra");
  const db = open(t.file);
  try {
    db.exec(generator.typedStateDocumentSchema(productNpc()));
    const write = jsonbWriter(db, NPC.view);
    const sizes = { small: bigDoc(19200), mid: bigDoc(41000), big: bigDoc(76800) };
    const state = {};
    for (const [name, doc] of Object.entries(sizes)) { state[name] = doc; db.transaction(() => write(name, doc)).immediate(); }
    const samples = { small: [], mid: [], big: [] };
    for (let round = 0; round < 3; round += 1) {
      for (const name of ["small", "mid", "big"]) { state[name] = tick(state[name]); samples[name].push(measureSave(db, t.file, write, name, state[name])); }
    }
    assert.ok(best(samples.mid, "frames") <= 10, `big same-shape save: ${best(samples.mid, "frames")} frames (the stock rewrite is ~${Math.round(nodeCount(db, state.mid) / 12)}+)`);
    assert.ok(best(samples.big, "frames") <= 10, `77k-node save: ${best(samples.big, "frames")} frames`);
    const ratio = best(samples.big, "cpuMs") / Math.max(0.01, best(samples.small, "cpuMs"));
    assert.ok(ratio <= 8, `CPU of a 77k-node same-shape save is ${ratio.toFixed(1)}x a 19k-node save (linear = 4; the guard re-evaluated per node = ~15); 19k ${best(samples.small, "cpuMs").toFixed(1)} ms, 77k ${best(samples.big, "cpuMs").toFixed(1)} ms`);
    integrity(db);
  } finally { db.close(); t.done(); }
});

test("R-a2 (timing window) the same big same-shape save costs <= stock + 10% CPU", { skip: TIMING_ON ? false : "NOT MEASURED: needs the exclusive timing window (LU_TIMING_ROWS=1)" }, () => {
  const t = tempFile("ra2");
  const db = open(t.file);
  try {
    twin(db);
    const toP = jsonbWriter(db, NPC.view), toR = jsonbWriter(db, REF.view);
    let doc = bigDoc(41000);
    db.transaction(() => { toP("k", doc); toR("k", doc); }).immediate();
    const p = [], r = [];
    for (let round = 0; round < 3; round += 1) { doc = tick(doc); p.push(measureSave(db, t.file, toP, "k", doc)); r.push(measureSave(db, t.file, toR, "k", doc)); }
    assert.ok(best(p, "cpuMs") <= best(r, "cpuMs") * 1.1, `product ${best(p, "cpuMs").toFixed(1)} ms vs stock ${best(r, "cpuMs").toFixed(1)} ms`);
  } finally { db.close(); t.done(); }
});
if (!TIMING_ON) console.log("INPLACE-BIGDOC-CPU-VS-STOCK NOT MEASURED: needs the exclusive timing window (LU_TIMING_ROWS=1, both slot locks, nothing else running)");

test("R-b pilot-sized documents keep the fast path (counters: every same-shape save fast, stock 0)", () => {
  const t = tempFile("rb");
  const db = open(t.file);
  try {
    db.exec(generator.typedStateDocumentSchema(productNpc()));
    assert.equal(counters.installNpcInPlaceCounters(db), true);
    const write = jsonbWriter(db, NPC.view);
    const docs = Array.from({ length: 30 }, (_, i) => bigDoc(150 + i));
    db.transaction(() => docs.forEach((d, i) => write(`p${i}`, d))).immediate();
    db.transaction(() => docs.forEach((d, i) => write(`p${i}`, tick(d)))).immediate();
    const c = counters.readNpcInPlaceCounters(db);
    assert.deepEqual([c.created, c.fastPath, c.stockPath], [30, 30, 0]);
    integrity(db);
  } finally { db.close(); t.done(); }
});

test("R-c a shape change on a big document (key added, array grown, array shrunk) takes the stock body and reads back equal to the stock trigger", () => {
  const t = tempFile("rc");
  const db = open(t.file);
  try {
    twin(db);
    assert.equal(counters.installNpcInPlaceCounters(db), true);
    const toP = jsonbWriter(db, NPC.view), toR = jsonbWriter(db, REF.view);
    let doc = bigDoc(19200);
    const put = d => db.transaction(() => { toP("k", d); toR("k", d); }).immediate();
    put(doc);
    const stage = (label, next, expectStock) => {
      const before = counters.readNpcInPlaceCounters(db);
      put(next);
      const after = counters.readNpcInPlaceCounters(db);
      assert.equal(after.stockPath - before.stockPath, expectStock ? 1 : 0, `${label}: stock path count`);
      assert.equal(after.fastPath - before.fastPath, expectStock ? 0 : 1, `${label}: fast path count`);
      const read = readback(db, "k", next);
      assert.equal(read.product, read.canon, `${label}: read-back equals json(input)`);
      assert.equal(read.product, read.ref, `${label}: read-back equals the stock trigger's`);
      return next;
    };
    doc = stage("same shape", tick(doc), false);
    const added = clone(doc); added.extra = { n: 1 };
    doc = stage("key added", added, true);
    const grown = clone(doc); grown.list.push({ i: 99999, v: 1.5, s: "tail" });
    doc = stage("array grown", grown, true);
    const shrunk = clone(doc); shrunk.list.length -= 40;
    doc = stage("array shrunk", shrunk, true);
    doc = stage("same shape again", tick(doc), false);
    integrity(db);
  } finally { db.close(); t.done(); }
});

test("R-d read-back is equal at 1k / 5k / 19k nodes (every step) and at 77k nodes (same shape, one shape change), both directions", () => {
  for (const nodes of [1200, 4800, 19200, 76800]) {
    const t = tempFile(`rd${nodes}`);
    const db = open(t.file);
    try {
      twin(db);
      const toP = jsonbWriter(db, NPC.view), toR = jsonbWriter(db, REF.view);
      let doc = bigDoc(nodes);
      const put = d => { db.transaction(() => { toP("k", d); toR("k", d); }).immediate(); db.pragma("wal_checkpoint(TRUNCATE)"); };
      const same = d => { const read = readback(db, "k", d); assert.equal(read.product, read.canon, `${nodes}: equals json(input)`); assert.equal(read.product, read.ref, `${nodes}: equals the stock trigger`); };
      put(doc); same(doc);
      doc = tick(doc); put(doc); same(doc);
      const big = nodes > 20000;
      if (!big) {
        const swapped = clone(doc); swapped.list[2] = { i: "now text", v: null, s: 5 };       // leaf kinds change, shape does not
        put(swapped); same(swapped);
        const renamed = clone(swapped); renamed.vel = renamed.vel.slice(0, 2); renamed.velo = 1;   // a different shape
        put(renamed); same(renamed);
        const back = clone(renamed); delete back.velo; back.vel = [1, 2, 3];
        put(back); same(back);                                                                    // and back to the first shape
        doc = tick(back); put(doc); same(doc);
      } else {
        const grown = clone(doc); grown.list.push({ i: 1, v: 2.5, s: "x" });                      // one shape change at 77k, then back
        put(grown); same(grown);
        const back = clone(grown); back.list.pop();
        put(back); same(back);
      }
      integrity(db);
    } finally { db.close(); t.done(); }
  }
});

test("R-e1 bite: a guard forced TRUE rewrites every same-shape save - the R-a frame bar goes red (a mutant that deletes everything)", () => {
  const t = tempFile("re1");
  const db = open(t.file);
  try {
    twin(db, forcedGuardTrigger(1));
    const write = jsonbWriter(db, NPC.view);
    let doc = bigDoc(19200);
    db.transaction(() => write("k", doc)).immediate();
    doc = tick(doc);
    const frames = measureSave(db, t.file, write, "k", doc).frames;
    assert.ok(frames > 10, `the forced-true guard writes ${frames} frames: a '<= 10 frames' row discriminates it`);
  } finally { db.close(); t.done(); }
});

test("R-e2 bite: a guard forced FALSE never deletes on a shape change - the stale document fails the R-c read-back", () => {
  const t = tempFile("re2");
  const db = open(t.file);
  try {
    twin(db, forcedGuardTrigger(0));
    const write = jsonbWriter(db, NPC.view);
    let doc = bigDoc(1200);
    db.transaction(() => write("k", doc)).immediate();
    const grown = clone(doc); grown.list.push({ i: 5, v: 2.5, s: "x" }); grown.extra = 1;
    db.transaction(() => write("k", grown)).immediate();
    const read = readback(db, "k", grown);
    assert.notEqual(read.product, read.canon, "a forced-false guard leaves the old document: the read-back row discriminates it");
  } finally { db.close(); t.done(); }
});

test("R-f a store built with the 3034493c8 trigger text is swapped at boot: documents byte-identical, second call a no-op; env=0 keeps the stock text byte-identical", () => {
  const { upgradeStateDocumentWriteTriggers } = require(path.join(SRC, "upgrades"));
  const t = tempFile("rf");
  const db = open(t.file);
  const previous = process.env.EVEJS_NPC_TYPED_INPLACE;
  try {
    // the text r91 / 3034493c8 generated: the shape guard sat in the DELETE's own WHERE
    const current = triggerOf(generator.typedStateDocumentSchema(productNpc()));
    const lookup = /DELETE FROM npc_state_values WHERE document_id = \(SELECT row_id FROM npc_state_documents WHERE legacy_key = NEW\.key\n\s+AND \(SELECT json_group_array\(document_path ORDER BY visit_order\) FROM npc_state_values WHERE document_id = npc_state_documents\.row_id\)\n\s+IS NOT \(SELECT json_group_array\(fullkey ORDER BY id\) FROM json_tree\(NEW\.json\)\)\);/;
    assert.match(current, lookup, "the new trigger carries the guard inside the lookup");
    const old = current.replace(lookup, `DELETE FROM npc_state_values WHERE document_id = (SELECT row_id FROM npc_state_documents WHERE legacy_key = NEW.key)
    AND (SELECT json_group_array(document_path ORDER BY visit_order) FROM npc_state_values WHERE document_id = (SELECT row_id FROM npc_state_documents WHERE legacy_key = NEW.key))
      IS NOT (SELECT json_group_array(fullkey ORDER BY id) FROM json_tree(NEW.json));`);
    assert.notEqual(old, current);
    twin(db, old);
    const write = jsonbWriter(db, NPC.view);
    const docs = Array.from({ length: 12 }, (_, i) => bigDoc(300 + i));
    db.transaction(() => docs.forEach((d, i) => write(`k${i}`, d))).immediate();
    const triggerText = () => db.prepare(`SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = '${NPC.table}_write'`).get().sql;
    assert.equal(`${triggerText()};`, old, "the store carries the old text");
    const rows = () => db.prepare(`SELECT key, json FROM ${NPC.view} ORDER BY key`).all();
    const before = rows();
    assert.equal(upgradeStateDocumentWriteTriggers(db), true, "swapped to the generator's current text");
    assert.equal(`${triggerText()};`, current);
    assert.deepEqual(rows(), before, "documents byte-identical");
    assert.equal(upgradeStateDocumentWriteTriggers(db), false, "second call a no-op");
    db.transaction(() => docs.forEach((d, i) => write(`k${i}`, tick(d)))).immediate();
    integrity(db);
    // env=0: the generator gives the stock text, byte for byte
    process.env.EVEJS_NPC_TYPED_INPLACE = "0";
    assert.equal(triggerOf(generator.typedStateDocumentSchema(productNpc())), triggerOf(stockSchema(NPC)));
  } finally {
    if (previous === undefined) delete process.env.EVEJS_NPC_TYPED_INPLACE; else process.env.EVEJS_NPC_TYPED_INPLACE = previous;
    db.close(); t.done();
  }
});
