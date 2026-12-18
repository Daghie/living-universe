"use strict";

// A table as the rows SQLite holds: { "group\u001fentity": json, ... } -- for the row-split tests.
//
//   readOldLayout()            the rows an OLDER build wrote (tests/fixtures/rowSplitOldLayout.json.gz)
//   diskRows(dbPath)           what a read-only process finds on disk right now
//   changedBytes(before, after, prefix)   bytes of rows that are new or differ, per row-key prefix
//   fakeDatabase(rows)         a read-only gameStore stand-in over such an image, for loading from a crash point
//   installRows(database, rows)  put an image into the real (isolated) store

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./childTimeout");

const SEP = "\u001f";

function readOldLayout() {
  const file = path.join(__dirname, "..", "fixtures", "rowSplitOldLayout.json.gz");
  return JSON.parse(zlib.gunzipSync(fs.readFileSync(file)).toString("utf8")).rows;
}

// Read in a child process. node:sqlite and better-sqlite3 are two copies of SQLite: a second
// connection to the same file inside this process shares no lock bookkeeping with the store's, and
// closing it drops the store's POSIX locks -- which killed the persistence worker with SIGBUS on the
// wal-index. The other persistence tests read cold rows from a child for the same reason.
function diskRows(dbPath, table = "npcRuntimeState") {
  const script = `
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(process.argv[1], { readOnly: true });
    db.exec("PRAGMA query_only=ON; PRAGMA mmap_size=0;");
    const rows = {};
    for (const row of db.prepare("SELECT key, json FROM " + process.argv[2] + " ORDER BY key").all()) rows[row.key] = row.json;
    db.close();
    process.stdout.write(JSON.stringify(rows));
  `;
  const child = spawnSync(process.execPath, ["-e", script, dbPath, table],
    { encoding: "utf8", timeout: CHILD_TIMEOUT_MS, maxBuffer: 512 * 1024 * 1024 });
  if (child.status !== 0) throw new Error(`diskRows: ${child.stderr || child.error}`);
  return JSON.parse(child.stdout);
}

function changedBytes(before, after, prefix = "") {
  const out = { bytes: 0, rows: 0, keys: [] };
  for (const [key, json] of Object.entries(after)) {
    if (!key.startsWith(prefix) || before[key] === json) continue;
    out.bytes += Buffer.byteLength(key) + Buffer.byteLength(json);
    out.rows += 1;
    out.keys.push(key);
  }
  return out;
}

// The nested table object sqliteStore.assembleFromRows would build.
function tableFromRows(rows) {
  const table = {};
  for (const [key, json] of Object.entries(rows)) {
    const value = JSON.parse(json);
    const at = key.indexOf(SEP);
    if (at < 0) {
      if (!(key in table) || Object.keys(value).length > 0) table[key] = value;
      continue;
    }
    const group = key.slice(0, at);
    if (!table[group] || typeof table[group] !== "object") table[group] = {};
    table[group][key.slice(at + 1)] = value;
  }
  return table;
}

function fakeDatabase(rows) {
  const table = tableFromRows(rows);
  return {
    read(name, pth) {
      let current = table;
      for (const segment of String(pth).split("/").filter(Boolean)) {
        if (current === null || typeof current !== "object" || !(segment in current)) {
          return { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
        }
        current = current[segment];
      }
      return { success: true, errorMsg: null, data: current };
    },
    write() { throw new Error("fakeDatabase is read-only"); },
    remove() { throw new Error("fakeDatabase is read-only"); },
  };
}

function installRows(database, rows, table = "npcRuntimeState") {
  // Sorted, so a group's skeleton row (its bare name) lands before its entities and cannot replace them.
  for (const [key, json] of Object.entries(rows).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    const result = database.write(table, "/" + key.split(SEP).join("/"), JSON.parse(json), { force: true });
    if (!result.success) throw new Error(`install ${key}: ${result.errorMsg}`);
  }
}

module.exports = { SEP, readOldLayout, diskRows, changedBytes, tableFromRows, fakeDatabase, installRows };
