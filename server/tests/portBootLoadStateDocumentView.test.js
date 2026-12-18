"use strict";

// Port 261126.2 stock seam (boot load): typedStateDocumentSql restores a state document in ONE tree walk instead of one
// jsonb_set per node. The stock restore copied the whole document per node (quadratic): the converted 10k world needed
// 389 s to read npcRuntimeState back and 61 s for miningRuntimeState (TO 393817a0, R7-pre3 4f2bf3b89). Rows:
//  (a) the one-pass view returns the SAME TEXT as the stock view for documents with every value kind, odd keys, empties;
//  (b) speed: a ~1 MB document reads at least 5x faster than through the stock view (ratio, slots share the disk);
//  (c) a save made with the stock view is upgraded in place (rows untouched, views swapped, second run a no-op);
//  (d) the hash normalisation reads the one-pass view as the stock one and nothing else;
//  (e) bite: with the product view patched back to the stock text the ratio row is red.

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const test = require("node:test");
const path = require("node:path");

const stockSchema = require("./fixtures/stockTypedStateDocumentSql").typedStateDocumentSchema;
const NAMES = { table: "bl_documents", values: "bl_values", view: "blDocumentJson", filetimeMembers: ["issuedAt"] };

function bigDoc(pilots) {
  const out = {};
  for (let i = 0; i < pilots; i += 1) out[String(i)] = { id: i, name: `Pilot ${i}`, hull: 587, system: 30000142, phase: "idle", stock: [1, 2, 3, 4] };
  return { pilots: out, version: 1 };
}

function edgeDocs() {
  const deep = {}; let at = deep;
  for (let i = 0; i < 40; i += 1) { at.a = i % 2 ? [{}] : {}; at = i % 2 ? at.a[0] : at.a; }
  return {
    empty: {},
    emptyKids: { a: {}, b: [], c: [[]], d: [{}] },
    kinds: { n: null, t: true, f: false, i: 7, neg: -3, z: 0, r: 0.1, big: 1e21, small: 5e-324, s: "x", e: "", u: "žλ😀 \"q\" \\ \n\t" },
    outside: { huge: 12345678901234567890, alsoHuge: -98765432109876543210 },
    odd: { "a.b": 1, 'q"uote': 2, "br[0]": 3, "": 4, "$": 5, "a b": { "c.d": [1, { "e'f": 2 }] }, "日本": 6 },
    ft: { issuedAt: "132000000000000000", other: "132000000000000000", inner: { issuedAt: "0" } },
    arrays: { m: [[1, [2, [3, []]]], [], [{}], "s", null, 1.5], order: ["z", "a", "m"] },
    deep,
    keysOrder: { z: 1, a: 2, m: { y: 1, b: 2 } },
  };
}

if (process.env.PORT_BL_CHILD === "2") {
  // Every typed table's view must compile: SQLite refuses a view chain nested too deep (the one-pass form with a window
  // function and two more subquery levels broke characters, corporationRuntime, sovereignty and newEdenStoreRuntime).
  const out = { failing: [] };
  try {
    const Database = require("better-sqlite3");
    const mod = require("../src/gameStore/shared-schema/typedStateDocumentSql");
    if (process.env.PORT_BL_MUTANT === "windowed") mod.typedStateDocumentSchema = require("./fixtures/windowedTypedStateDocumentSql").typedStateDocumentSchema;
    if (process.env.PORT_BL_MUTANT === "stock") mod.typedStateDocumentSchema = stockSchema;
    const { installSharedSchema } = require("../src/gameStore/shared-schema/install");
    const { TYPED_TABLES } = require("../src/gameStore/shared-schema/version");
    const db = new Database(":memory:");
    installSharedSchema(db);
    out.tables = TYPED_TABLES.size;
    for (const table of TYPED_TABLES.keys()) {
      try { db.prepare(`SELECT key, json FROM "${table}" LIMIT 1`).get(); } catch (error) { out.failing.push(table + ": " + error.message.slice(0, 60)); }
    }
  } catch (error) { out.error = error.message.slice(0, 200); }
  console.log(JSON.stringify(out));
} else if (process.env.PORT_BL_CHILD === "1") {
  const out = {};
  try {
    const Database = require("better-sqlite3");
    const mod = require("../src/gameStore/shared-schema/typedStateDocumentSql");
    if (process.env.PORT_BL_MUTANT === "stock") mod.typedStateDocumentSchema = stockSchema;
    const db = new Database(":memory:");
    db.exec(mod.typedStateDocumentSchema(NAMES));
    const json = JSON.stringify(bigDoc(5000));
    out.bytes = json.length;
    db.prepare(`INSERT INTO ${NAMES.view}(key, json) VALUES ('k', jsonb(?))`).run(json);
    const t = process.hrtime.bigint();
    const back = db.prepare(`SELECT json FROM ${NAMES.view} WHERE key = 'k'`).get().json;
    out.ms = Number(process.hrtime.bigint() - t) / 1e6;
    out.ok = JSON.stringify(JSON.parse(back)) === json;
  } catch (error) { out.error = error.message.slice(0, 200); }
  console.log(JSON.stringify(out));
} else {
  const Database = require("better-sqlite3");
  const current = require("../src/gameStore/shared-schema/typedStateDocumentSql").typedStateDocumentSchema;
  const run = mutant => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_BL_CHILD: "1", PORT_BL_MUTANT: mutant }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  test("(a) the one-pass view returns the stock view's text for every value kind, odd key and empty container", () => {
    const stock = new Database(":memory:");
    const next = new Database(":memory:");
    stock.exec(stockSchema(NAMES));
    next.exec(current(NAMES));
    let compared = 0;
    for (const [name, doc] of Object.entries(edgeDocs())) {
      const text = JSON.stringify(doc);
      for (const db of [stock, next]) db.prepare(`INSERT INTO ${NAMES.view}(key, json) VALUES (?, jsonb(?))`).run(name, text);
      const a = stock.prepare(`SELECT json FROM ${NAMES.view} WHERE key = ?`).get(name).json;
      const b = next.prepare(`SELECT json FROM ${NAMES.view} WHERE key = ?`).get(name).json;
      assert.equal(b, a, `${name}: text differs from the stock restore`);
      assert.deepEqual(JSON.parse(b), JSON.parse(text), `${name}: parsed document differs from what was saved`);
      compared += 1;
    }
    assert.equal(compared, Object.keys(edgeDocs()).length);
    assert.ok(compared >= 9, "pinned: nine document shapes compared");
    assert.equal(next.prepare(`SELECT count(*) AS n FROM ${NAMES.view}`).get().n, compared, "every document read back");
  });

  test("(f) every typed table's view compiles (nesting depth); the windowed one-pass form does not; stock does", () => {
    const compile = mutant => JSON.parse(spawnSync(process.execPath, [__filename], {
      env: { ...process.env, PORT_BL_CHILD: "2", PORT_BL_MUTANT: mutant }, encoding: "utf8",
    }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");
    const product = compile("");
    const stock = compile("stock");
    const windowed = compile("windowed");
    console.log("BOOTLOAD-VIEW-DEPTH " + JSON.stringify({ tables: product.tables, product: product.failing, stock: stock.failing, windowed: windowed.failing }));
    assert.equal(product.error, undefined, product.error);
    assert.ok(product.tables > 100, `pinned: ${product.tables} typed tables checked`);
    assert.deepEqual(stock.failing, [], "stock compiles every table");
    assert.deepEqual(product.failing, [], "the product view compiles every table");
    // The windowed form's failing tables in a FRESH schema, by name. characters also failed on the real converted store
    // (bootload-prep, 15:35) but compiles in a fresh install: INFERRED - the converted store's characters chain is deeper
    // than a fresh one (older generated objects); not measured.
    assert.deepEqual(windowed.failing.map(entry => entry.split(":")[0]).sort(), ["corporationRuntime", "newEdenStoreRuntime", "sovereignty"],
      `bite: the windowed form must fail exactly these tables: ${windowed.failing.join("; ")}`);
  });

  test("(b) a ~1 MB document reads at least 5x faster than through the stock view and reads back equal", () => {
    const control = run("");
    const stock = run("stock");
    console.log("BOOTLOAD-VIEW-RATIO " + JSON.stringify({ controlMs: control.ms, stockMs: stock.ms, bytes: control.bytes }));
    assert.equal(control.error, undefined, control.error);
    assert.equal(stock.error, undefined, stock.error);
    assert.equal(control.ok, true);
    assert.equal(stock.ok, true);
    assert.ok(control.bytes > 400000, `pinned size: ${control.bytes}`);
    assert.ok(stock.ms > control.ms * 5, `stock must be >= 5x slower: one-pass ${control.ms} ms vs stock ${stock.ms} ms`);
    assert.ok(control.ms < 1500, `sanity bound: ${control.ms} ms`);
  });

  test("(c) a save made with the stock view is upgraded in place: rows untouched, text equal, second run a no-op", () => {
    const { upgradeStateDocumentViews } = require("../src/gameStore/shared-schema/upgrades");
    const db = new Database(":memory:");
    db.exec(stockSchema(NAMES));
    for (const [name, doc] of Object.entries(edgeDocs())) db.prepare(`INSERT INTO ${NAMES.view}(key, json) VALUES (?, jsonb(?))`).run(name, JSON.stringify(doc));
    const read = () => db.prepare(`SELECT key, json FROM ${NAMES.view} ORDER BY key`).all();
    const before = read();
    const nodes = db.prepare(`SELECT count(*) AS n FROM ${NAMES.values}`).get().n;
    assert.ok(nodes > 100, "pinned: the fixture stores many nodes");
    const objects = () => db.prepare("SELECT type, name, sql FROM sqlite_schema WHERE type IN ('trigger', 'view') ORDER BY type, name").all();
    const triggersBefore = objects().filter(o => o.type === "trigger");
    assert.ok(triggersBefore.length >= 1, "pinned: the write trigger exists before the swap");
    assert.equal(upgradeStateDocumentViews(db), true);
    assert.deepEqual(objects().filter(o => o.type === "trigger"), triggersBefore, "every trigger on the view is recreated unchanged");
    assert.deepEqual(objects().filter(o => o.type === "view").map(o => o.name), [NAMES.view], "the swap recreates exactly the one state-document view");
    assert.match(db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(NAMES.view).sql, /boot load/);
    assert.deepEqual(read(), before);
    assert.equal(db.prepare(`SELECT count(*) AS n FROM ${NAMES.values}`).get().n, nodes, "node rows untouched");
    assert.equal(upgradeStateDocumentViews(db), false, "second run changes nothing");
    // The write trigger still works after the swap.
    db.prepare(`INSERT INTO ${NAMES.view}(key, json) VALUES ('after', jsonb(?))`).run('{"a":[1,{"b":2}]}');
    assert.equal(db.prepare(`SELECT json FROM ${NAMES.view} WHERE key = 'after'`).get().json, '{"a":[1,{"b":2}]}');
  });

  test("(c2) a view of the earlier windowed one-pass form is swapped too (stores that already opened on 6f33ccd1b)", () => {
    const { upgradeStateDocumentViews } = require("../src/gameStore/shared-schema/upgrades");
    const windowed = require("./fixtures/windowedTypedStateDocumentSql").typedStateDocumentSchema;
    const db = new Database(":memory:");
    db.exec(windowed(NAMES));
    for (const [name, doc] of Object.entries(edgeDocs())) db.prepare(`INSERT INTO ${NAMES.view}(key, json) VALUES (?, jsonb(?))`).run(name, JSON.stringify(doc));
    const read = () => db.prepare(`SELECT key, json FROM ${NAMES.view} ORDER BY key`).all();
    const before = read();
    assert.equal(upgradeStateDocumentViews(db), true);
    assert.equal(db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(NAMES.view).sql, normalizeCurrent());
    assert.deepEqual(read(), before);
    assert.equal(upgradeStateDocumentViews(db), false);
    function normalizeCurrent() { const d = new Database(":memory:"); d.exec(current(NAMES)); return d.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(NAMES.view).sql; }
  });

  test("(d) hash normalisation: the one-pass view reads as the stock view; an unmarked view is untouched", () => {
    const { normalizeFragmentView } = require("../../tools/xeve-port/schema-sql-hashes");
    const sqlOf = (schema) => { const db = new Database(":memory:"); db.exec(schema(NAMES));
      return db.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").get(NAMES.view).sql; };
    const stockSql = sqlOf(stockSchema);
    assert.equal(normalizeFragmentView(sqlOf(current)), stockSql);
    assert.equal(normalizeFragmentView(stockSql), stockSql);
    const edited = stockSql.replace("jsonb('{}')", "jsonb('[]')");
    assert.notEqual(edited, stockSql);
    assert.equal(normalizeFragmentView(edited), edited, "an edited stock view is not rewritten");
  });

  test("(e) bite: with the product view patched back to the stock text the 1 MB read misses the bar row (b) holds the product to", () => {
    const patched = run("stock");
    assert.equal(patched.error, undefined, patched.error);
    console.log("BOOTLOAD-VIEW-BITE " + JSON.stringify({ patchedMs: patched.ms, bytes: patched.bytes }));
    // Row (b) requires the product read < 1500 ms; the stock text needs seconds for the same document (more under load).
    assert.ok(patched.ms >= 1500, `the stock-patched product must miss the 1500 ms bar: ${patched.ms} ms`);
  });
}
