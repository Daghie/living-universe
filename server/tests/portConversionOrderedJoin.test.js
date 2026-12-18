"use strict";

// Port 261126.2 stock seam: nestedRecordSql insertChild joins CROSS JOIN (source, entry, child) instead of the stock
// inner JOIN. Same rows, fixed loop order: with the plain JOIN SQLite may scan json_each of a big member once per
// child row (quadratic). Rows:
//  (a) readback equal through BOTH join forms for corporationRuntime, walletAuthorityState, miningRuntimeState, characters
//      (the plain form is the generated SQL with the seam token turned back into the stock JOIN);
//      and every typed table outside the LU seam list generates stock SQL byte for byte once the token is read as JOIN
//      (portConversionMiningDigestMutants opt-in row, which hashes with the same normalisation);
//  (b) timing before (plain) / after (CROSS) per table, none slower (50% + 30 ms tolerance);
//  (c) bite: the plain form of the corporation save is red against the 250 ms bound.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const KEY = { corporationRuntime: "corporations\u001f98000001", walletAuthorityState: "corporation:98000001",
  miningRuntimeState: "systems\u001f30000142", characters: "90000001", npcRuntimeState: "livingUniverseScope" };
const FILE = { corporationRuntime: "corporationRuntimeSchema.js", walletAuthorityState: "walletSchema.js",
  miningRuntimeState: "miningSchemas.js", characters: "characterSchema.js", npcRuntimeState: "npcRuntimeSchemas.js" };

function docFor(table) {
  const { receiptMap } = require("./helpers/corpWalletReceipts");
  const NOW = 1764300000000;
  if (table === "corporationRuntime") {
    return { version: 1, wallet: { divisions: { 1000: { key: 1000, balance: 1, journal: [], transactions: [],
      adjustmentReceipts: receiptMap(2000, NOW) } } } };
  }
  if (table === "walletAuthorityState") {
    return { corporationID: 98000001, wallet: { billBalance: 0, lpBalance: 0, divisions: { 1000: { key: 1000, balance: 1,
      journal: [], transactions: [], marketTransactions: [], adjustmentReceipts: receiptMap(2000, NOW), nodeGraphRewardReceipts: {} } } } };
  }
  if (table === "miningRuntimeState") {
    const entities = {};
    for (let i = 0; i < 500; i += 1) {
      entities[String(900000 + i)] = { version: 1, revision: 0, entityID: 900000 + i, visualTypeID: 17428, beltID: 40000001,
        fieldStyleID: "s", siteInstanceID: 0, resourceSource: "belt", resourceGeneration: 1, resourcePolicyRevision: 1,
        yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: 5000, originalRadius: 10,
        updatedAtMs: NOW };
    }
    return { entities, belts: {}, moonBelts: { 1: { deposits: [] } } };
  }
  if (table === "npcRuntimeState") {
    // A scope row is one fragment document (no child-row join); a population-sized synthetic scope (~1 MB).
    const pilots = {};
    for (let i = 0; i < 5000; i += 1) pilots[String(i)] = { id: i, name: `Pilot ${i}`, hull: 587, system: 30000142, phase: "idle", stock: [1, 2, 3, 4] };
    return { pilots, version: 1 };
  }
  const receipts = [];
  for (let i = 0; i < 512; i += 1) receipts.push({ idempotencyKey: `op-${i}`, fingerprint: `fp-${i}`, result: { success: true, n: i } });
  return { characterID: 90000001, characterName: "Bench Pilot", walletOperationReceipts: receipts };
}

function change(table, doc) {
  if (table === "corporationRuntime" || table === "walletAuthorityState") doc.wallet.divisions["1000"].adjustmentReceipts.k5.fingerprint = "changed";
  else if (table === "miningRuntimeState") doc.entities["900123"].remainingQuantity = 4200;
  else if (table === "npcRuntimeState") doc.pilots["77"].phase = "busy";
  else doc.walletOperationReceipts[7].fingerprint = "changed";
}

if (process.env.PORT_OJ_CHILD === "1") {
  const out = {};
  try {
    const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
    const original = nested.nestedRecordSchema;
    nested.nestedRecordSchema = (view, roots, options) => {
      const sql = original(view, roots, options);
      return process.env.PORT_OJ_FORM === "plain" ? sql.replace(/ CROSS JOIN (\w+) AS child ON /g, " JOIN $1 AS child ON ") : sql;
    };
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const { subtreeDigests, hasSubtreeDigests } = require("../src/gameStore/shared-schema/subtreeDigests");
    const table = process.env.PORT_OJ_TABLE;
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_OJ_TMP, "oj-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    // npcRuntimeState shares the npc state-document tables/view that npcEntities creates first (stock install order).
    if (table === "npcRuntimeState") installRuntimeTable(db, "npcEntities", FILE[table]);
    installRuntimeTable(db, table, FILE[table]);
    const doc = docFor(table);
    const save = () => {
      const json = JSON.stringify(doc);
      if (hasSubtreeDigests(table)) {
        db.prepare(`INSERT INTO "${table}"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))`).run(KEY[table], json, subtreeDigests(table, KEY[table], json));
      } else db.prepare(`INSERT INTO "${table}"(key, json) VALUES (?, jsonb(?))`).run(KEY[table], json);
    };
    const time = () => { const t = process.hrtime.bigint(); save(); return Number(process.hrtime.bigint() - t) / 1e6; };
    out.firstMs = time();
    change(table, doc);
    out.changeMs = time();
    const back = JSON.parse(db.prepare(`SELECT json FROM "${table}" WHERE key = ?`).get(KEY[table]).json);
    out.ok = JSON.stringify(back) === JSON.stringify(doc);
  } catch (error) { out.error = error.message.slice(0, 200); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portoj-"));
  const run = (table, form) => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_OJ_CHILD: "1", PORT_OJ_TABLE: table, PORT_OJ_FORM: form, PORT_OJ_TMP: tmp }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");
  const results = {};
  // Timing rows (R31 + coord, 29 Nov): wall-clock comparisons of two child processes are invalid samples while other jobs share the
  // machine (red on f0fbc17e6 too, 3/3 green alone). They run ONLY in the exclusive timing window (LU_TIMING_ROWS=1: both slot locks,
  // nothing else running), once; anywhere else they are reported NOT MEASURED (skipped with the reason), never passed. The
  // readback-equal asserts stay always on.
  const TIMING_ON = process.env.LU_TIMING_ROWS === "1";
  if (!TIMING_ON) console.log("ORDERED-JOIN-TIMING NOT MEASURED: needs the exclusive timing window (LU_TIMING_ROWS=1, both slot locks, nothing else running)");
  const assertNotSlower = (table, before, after) => {
    for (const field of ["firstMs", "changeMs"]) {
      assert.ok(after[field] <= before[field] * 1.5 + 30, `${table} ${field}: after ${after[field]} vs before ${before[field]}`);
    }
  };
  for (const table of Object.keys(KEY)) {
    test(`${table}: readback equal through both join forms`, () => {
      const after = run(table, "cross");
      const before = run(table, "plain");
      results[table] = { before, after };
      console.log("ORDERED-JOIN " + JSON.stringify({ table, before, after }));
      assert.equal(after.error, undefined, after.error);
      assert.equal(before.error, undefined, before.error);
      assert.equal(after.ok, true, "CROSS form reads back what was saved");
      assert.equal(before.ok, true, "plain form reads back what was saved");
    });
    test(`${table}: the CROSS form is not slower (TIMING, exclusive window only)`,
      { skip: TIMING_ON ? false : "NOT MEASURED: timing rows run only in the exclusive timing window (LU_TIMING_ROWS=1)" }, () => {
      assert.ok(results[table], `${table}: the readback row ran first and left its timings`);
      assertNotSlower(table, results[table].before, results[table].after);
    });
  }
  test("bite: with the timing rows on, a slow CROSS form is red (forced 3x + 100 ms), a equal-or-faster one is green", () => {
    assert.throws(() => assertNotSlower("forced", { firstMs: 100, changeMs: 100 }, { firstMs: 400, changeMs: 400 }), /forced firstMs: after 400 vs before 100/);
    assert.doesNotThrow(() => assertNotSlower("same", { firstMs: 100, changeMs: 100 }, { firstMs: 100, changeMs: 90 }));
  });
  test("bite: the join-token normalisation is narrow - an unrelated SQL edit in a non-seam table still changes its hash, ' CROSS JOIN json_each(' is untouched", () => {
    const { hashes } = require("../../tools/xeve-port/schema-sql-hashes");
    const root = path.join(__dirname, "../..");
    const baseline = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures/stockSchemaSql.sha256.json"), "utf8"));
    // Keep in sync with LU_SEAM_TABLES in portConversionMiningDigestMutants.test.js (its opt-in row fails when stale).
    const seam = new Set(["walletAuthorityState", "corporations", "corporationRuntime", "mapTelemetry", "miningRuntimeState",
      "wormholeRuntimeState", "industryJobs", "industryBlueprintState", "industryRuntime", "structures", "planetRuntimeState", "sovereignty"]);
    const child = spawnSync(process.execPath, ["-e", `
      const nested = require(${JSON.stringify(path.join(__dirname, "../src/gameStore/shared-schema/nestedRecordSql"))});
      const original = nested.nestedRecordSchema;
      const seam = new Set(${JSON.stringify([...seam])});
      nested.nestedRecordSchema = (view, roots, options) => {
        const sql = original(view, roots, options);
        return seam.has(view) ? sql : sql.replace("ON DELETE CASCADE", "ON DELETE NO ACTION");
      };
      const { hashes } = require(${JSON.stringify(path.join(__dirname, "../../tools/xeve-port/schema-sql-hashes"))});
      console.log(JSON.stringify(hashes(${JSON.stringify(root)})));
    `], { encoding: "utf8" });
    const mutated = JSON.parse(child.stdout.trim().split("\n").pop());
    const drift = Object.keys(baseline).filter(table => !seam.has(table) && mutated[table] !== baseline[table]);
    assert.ok(drift.length > 0, "an unrelated edit in a non-seam table must change its hash");
    const sql = fs.readFileSync(path.join(__dirname, "../../tools/xeve-port/schema-sql-hashes.js"), "utf8");
    assert.match(sql, /CROSS JOIN \(\\w\+\) AS child ON /, "the normalisation names exactly the child-join token");
    assert.doesNotMatch(sql, /CROSS JOIN json_each/, "json_each joins are not normalised");
    assert.ok(hashes(root), "unmutated hashing still runs");
  });
  test("bite: the plain join form of the corporation save is at least 5x slower than the CROSS form", () => {
    const { before, after } = results.corporationRuntime || { before: run("corporationRuntime", "plain"), after: run("corporationRuntime", "cross") };
    // Ratio, not an absolute bound: slots share the disk and CPU with other jobs.
    assert.ok(before.changeMs > after.changeMs * 5, `plain must be >= 5x slower: CROSS ${after.changeMs} ms vs plain ${before.changeMs} ms`);
  });
}
