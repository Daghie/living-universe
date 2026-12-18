"use strict";
// Read-only access to a game store's SQLite file.
//
// Two functions, shared by every reader in this tool. readOnly means read-only
// is enforced by SQLite's pager rather than by this tool's good manners, and
// WAL means a running server neither blocks these reads nor is blocked by them.
//
// node:sqlite is the stdlib, which is the point: no install step, no
// node_modules, and no better-sqlite3 ABI rebuild when the host Node changes.

const { DatabaseSync } = require("node:sqlite");

// Open `dbPath` read-only. Throws if it cannot.
function openReadonly(dbPath) {
  return new DatabaseSync(dbPath, { readOnly: true });
}

// True when `table` is present. An absent table is a normal answer here: it is
// what a stock EveJS tree, or a switched-off module, looks like.
function tableExists(connection, table) {
  const row = connection
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=? LIMIT 1")
    .get(table);
  return row !== undefined;
}

module.exports = { openReadonly, tableExists };
