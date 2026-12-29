#!/usr/bin/env node
"use strict";

// Port 261126.2 post-converter install step (step 4c, R26 owner-lag finding 1): the converter writes change-aware rows with NULL
// subtree digests, so the first in-game save of every mining system / corporation / wallet / dungeon row would rewrite the whole row
// (a lag spike for the owner). This step saves each change-aware row once, OFFLINE, with its digests through the store's own
// statement shape, so the first in-game save is already incremental.
//   node tools/xeve-port/fill-subtree-digests.js <converted gamestore.sqlite> [--check]
// --check: counts rows per table that would be saved, writes nothing. The document text digested is JSON.stringify(JSON.parse(view
// json)), the text the store saves after loading the row. Idempotent (a save of an unchanged row is a no-op in content).
// SAFE DIRECTION: the digests are computed from the rows actually stored, so a digest that differs from what the store later computes
// can only cause one extra rewrite of that row, never a skipped write. Install position (step 4c): after the converter, before the
// first start, on the converted store only (never the owner's play folder; the tool refuses it, exit 2). Output: counts only.

const fs = require("node:fs");
const path = require("node:path");

const treeRoot = path.resolve(__dirname, "../..");
const Database = require(path.join(treeRoot, "server/node_modules/better-sqlite3"));
const { TYPED_TABLES } = require(path.join(treeRoot, "server/src/gameStore/shared-schema/version.js"));
const { hasSubtreeDigests, subtreeDigests } = require(path.join(treeRoot, "server/src/gameStore/shared-schema/subtreeDigests.js"));

const PROTECTED_FOLDERS = [
  "/srv/drive3/EveJS LU",
  "/srv/evejs-update-test",
];
function insideProtected(target) {
  const resolved = path.resolve(target);
  return PROTECTED_FOLDERS.some(folder => resolved === folder || resolved.startsWith(folder + path.sep));
}
function refuseProtected(target) {
  if (insideProtected(target)) return true;
  try { return insideProtected(fs.realpathSync(target)); } catch { return false; }
}

function fill(db, { write }) {
  const result = {};
  for (const [table] of TYPED_TABLES) {
    if (!hasSubtreeDigests(table)) continue;
    const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE name = ? AND type IN ('table','view')").get(table);
    const counts = result[table] = { rows: 0, saved: 0, skipped: 0 };
    if (!exists) continue;
    // a store converted by a tree without this table's digest seam has no subtree_digests column: nothing to fill (reported)
    if (!db.prepare(`SELECT 1 FROM pragma_table_info('${table}') WHERE name = 'subtree_digests'`).get()) { counts.noDigestColumn = true; continue; }
    const keys = db.prepare(`SELECT key FROM "${table}"`).pluck().all();
    const read = db.prepare(`SELECT json FROM "${table}" WHERE key = ?`).pluck();
    const save = db.prepare(`INSERT INTO "${table}"(key, json, subtree_digests) VALUES (?, jsonb(?), jsonb(?))`);
    const batch = [];
    const flush = () => { if (batch.length && write) db.transaction(rows => { for (const row of rows) save.run(row[0], row[1], row[2]); }).immediate(batch); batch.length = 0; };
    for (const key of keys) {
      counts.rows += 1;
      const text = read.get(key);
      if (typeof text !== "string") { counts.skipped += 1; continue; }
      const json = JSON.stringify(JSON.parse(text));
      const digests = subtreeDigests(table, key, json);
      if (digests === null) { counts.skipped += 1; continue; }
      counts.saved += 1;
      batch.push([key, json, digests]);
      if (batch.length >= 25) flush();
    }
    flush();
  }
  return result;
}

function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file) { console.error("usage: fill-subtree-digests.js <converted gamestore.sqlite> [--check]"); process.exit(2); }
  if (refuseProtected(file)) { console.error("refused: target is inside a protected owner folder"); process.exit(2); }
  const db = new Database(file, { fileMustExist: true, readonly: flag === "--check" });
  if (flag !== "--check") require(path.join(treeRoot, "server/src/_secondary/luWorldLevelGate.js")).assertWorldLevelBeforeUpgrade(db);
  db.pragma("foreign_keys = ON");
  try { console.log(JSON.stringify({ mode: flag === "--check" ? "check" : "write", tables: fill(db, { write: flag !== "--check" }) })); } finally { db.close(); }
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exit(1); }
}

module.exports = { fill, insideProtected, refuseProtected };
