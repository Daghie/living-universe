#!/usr/bin/env node
"use strict";

// Port 261126.2 pre-conversion step (legacy COPY only): join LU's row-split miningRuntimeState rows
// (server/src/gameStore/rowSubsplit.js) back into the older one-row-per-system layout the stock
// converter (db:migrate-shared) reads. A split system row holds {"__rowSplit":1} in place of its
// rocks/receipts; the typed v35 mining tables already store one row per rock, so the split layout
// has no job there and the stock converter would refuse the markers and the chunk rows.
//
//   node tools/xeve-port/unsplit-mining-rows.js <legacy gamestore.sqlite COPY> [--check]
//
// Idempotent. Asserts per system that the set of rock/receipt ids after the join equals the set
// held by its chunk rows, and that no chunk row is left without its system row (torn = abort, no
// change). One SQLite transaction; --check reports counts and writes nothing.
// Output: counts only (systems joined, chunk rows folded, ids moved).

const fs = require("node:fs");
const path = require("node:path");

const treeRoot = path.resolve(__dirname, "../..");
const Database = require(path.join(treeRoot, "server/node_modules/better-sqlite3"));
const { joinLegacyMining: unsplit } = require("../../server/src/gameStore/legacySharedLayout");

// Same list as P2d linuxConf.PROTECTED_FOLDERS: the owner's play folders are never a target.
const PROTECTED_FOLDERS = [
  "/srv/drive3/EveJS LU",
  "/srv/evejs-update-test",
];

function insideProtected(target) {
  const resolved = path.resolve(target);
  return PROTECTED_FOLDERS.some(folder => resolved === folder || resolved.startsWith(folder + path.sep));
}

// Lexical check first (no filesystem access at all for a protected path), then the realpath
// of the file so a symlink cannot lead into a protected folder.
function refuseProtected(target) {
  if (insideProtected(target)) return true;
  try { return insideProtected(fs.realpathSync(target)); } catch { return false; }
}

const TABLE = "miningRuntimeState";

function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file) { console.error("usage: unsplit-mining-rows.js <legacy gamestore.sqlite COPY> [--check]"); process.exit(2); }
  if (refuseProtected(file)) { console.error("refused: target is inside a protected owner folder"); process.exit(2); }
  const db = new Database(file, { fileMustExist: true, readonly: flag === "--check" });
  try {
    const result = unsplit(db, { write: flag !== "--check" });
    console.log(JSON.stringify({ table: TABLE, mode: flag === "--check" ? "check" : "write", ...result }));
  } finally { db.close(); }
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exit(1); }
}

module.exports = { unsplit, insideProtected, refuseProtected, PROTECTED_FOLDERS };
