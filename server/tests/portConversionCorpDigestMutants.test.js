"use strict";

// Port 261126.2: the performance fix of the corporationRuntime member-digest plan must bite.
// Mutant: the receipt/extension joins use a plain JOIN (SQLite then scans json_each of the 400 KB division once per
// receipt row: ~3 s for 2000 receipts, the owner-felt lag). Control: the generated SQL stays under 250 ms.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

if (process.env.PORT_CD_CHILD === "1") {
  const out = {};
  try {
    const nested = require("../src/gameStore/shared-schema/nestedRecordSql");
    const original = nested.nestedRecordSchema;
    nested.nestedRecordSchema = (view, roots, options) => {
      let sql = original(view, roots, options);
      if (view === "corporationRuntime" && process.env.PORT_CD_MUTANT === "plain-join") {
        sql = sql.replaceAll("CROSS JOIN corp_runtime_wallet_adjustments AS child", "JOIN corp_runtime_wallet_adjustments AS child")
          .replaceAll("CROSS JOIN corp_runtime_wallet_graph_rewards AS child", "JOIN corp_runtime_wallet_graph_rewards AS child");
      }
      return sql;
    };
    const Database = require("better-sqlite3");
    const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
    const { subtreeDigests } = require("../src/gameStore/shared-schema/subtreeDigests");
    const { receiptMap } = require("./helpers/corpWalletReceipts");
    const KEY = "corporations\u001f98000001";
    const db = new Database(path.join(fs.mkdtempSync(path.join(process.env.PORT_CD_TMP, "m-")), "s.sqlite"));
    db.pragma("foreign_keys = ON");
    installRuntimeTable(db, "corporationRuntime", "corporationRuntimeSchema.js");
    const doc = { version: 1, wallet: { divisions: { 1000: { key: 1000, balance: 1, journal: [], transactions: [],
      adjustmentReceipts: receiptMap(2000, 1764300000000) } } } };
    const save = () => {
      const json = JSON.stringify(doc);
      db.prepare('INSERT INTO "corporationRuntime"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))')
        .run(KEY, json, subtreeDigests("corporationRuntime", KEY, json));
    };
    save();
    doc.wallet.divisions["1000"].adjustmentReceipts.k5.fingerprint = "changed";
    const start = process.hrtime.bigint();
    save();
    out.ms = Number(process.hrtime.bigint() - start) / 1e6;
    out.ok = JSON.stringify(JSON.parse(db.prepare('SELECT json FROM "corporationRuntime" WHERE key = ?').get(KEY).json)) === JSON.stringify(doc);
  } catch (error) { out.error = error.message.slice(0, 200); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "cdmut-"));
  const run = mutant => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_CD_CHILD: "1", PORT_CD_MUTANT: mutant, PORT_CD_TMP: tmp }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  // Load-proof: one slice shares the disk/CPU with other jobs, so the verdict is the RATIO of the two forms measured back to
  // back; the absolute 250 ms target is measured on a quiet slot (typed-corp-bench, cd5 log), here only a loose sanity bound.
  test("control + bite: the CROSS form saves a one-receipt change of 2000 receipts at least 5x faster than the plain-JOIN form, reads back equal", () => {
    const control = run("");
    const mutant = run("plain-join");
    console.log("CORP-JOIN-RATIO " + JSON.stringify({ controlMs: control.ms, plainJoinMs: mutant.ms }));
    assert.equal(control.error, undefined, control.error);
    assert.equal(mutant.error, undefined, mutant.error);
    assert.equal(control.ok, true, "the unmutated SQL reads back what was saved");
    assert.equal(mutant.ok, true, "the plain-join SQL reads back what was saved (same rows, slower)");
    assert.ok(control.ms < 1500, `control sanity bound: ${control.ms} ms`);
    assert.ok(mutant.ms > control.ms * 5, `plain JOIN must be at least 5x slower: control ${control.ms} ms vs plain ${mutant.ms} ms`);
  });
}
