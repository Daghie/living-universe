#!/usr/bin/env node
"use strict";

// Port 261126.2 pre-conversion step (legacy COPY only): fold LU's per-entity `structures` rows back into the
// one `structures` array row the stock converter (and stock structureSchema.js) reads.
// LU declares structures as a legacyArray root store (gameStore/runtimeStoreDeclarations.js:10): after its first
// save the group row `structures` holds {} and each structure sits in `structures<SEP><structureID>`.
// Stock typed `structures` has no row groups: `structures` must be an ARRAY.
//
//   node tools/xeve-port/join-structure-rows.js <legacy gamestore.sqlite COPY> [--check]
//
// Idempotent (a zero-structure `{}` group row becomes `[]`). Aborts (nothing changed) on: a `_splitStorage` manifest whose status is not "complete", a row whose structureID differs from its key, an entity row beside a
// non-empty array row (half-converted), a non-array/non-object `structures` row. Order = ascending numeric id
// (what LU's own normalize() yields). One SQLite transaction. Output: counts only.

const fs = require("node:fs");
const path = require("node:path");

const treeRoot = path.resolve(__dirname, "../..");
const Database = require(path.join(treeRoot, "server/node_modules/better-sqlite3"));
const { joinLegacyStructures: join } = require("../../server/src/gameStore/legacySharedLayout");

// Same list as unsplit-mining-rows.js / P2d linuxConf.PROTECTED_FOLDERS: the owner's play folders are never a target.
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

const TABLE = "structures";

function main() {
  const [file, flag] = process.argv.slice(2);
  if (!file) { console.error("usage: join-structure-rows.js <legacy gamestore.sqlite COPY> [--check]"); process.exit(2); }
  if (refuseProtected(file)) { console.error("refused: target is inside a protected owner folder"); process.exit(2); }
  const db = new Database(file, { fileMustExist: true, readonly: flag === "--check" });
  try {
    const result = join(db, { write: flag !== "--check" });
    console.log(JSON.stringify({ table: TABLE, mode: flag === "--check" ? "check" : "write", ...result }));
  } finally { db.close(); }
}

if (require.main === module) {
  try { main(); } catch (error) { console.error(error.message); process.exit(1); }
}

module.exports = { join, refuseProtected };
