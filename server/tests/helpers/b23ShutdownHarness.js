"use strict";

// Shared by the b23 L6 shutdown files. Each of them stops the real store once,
// and a store stops once per process, so each scenario is its own file.

const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const Database = require("better-sqlite3");

const STORE_ROOT = process.env.EVEJS_TEST_STORE_ROOT;
const DB_PATH = path.join(STORE_ROOT, "gamestore.sqlite");
const TRIGGER = "b23_l6_fail";

function open() {
  const db = new Database(DB_PATH);
  db.pragma("busy_timeout = 5000");
  return db;
}

// Every insert into `table` aborts, as a stand-in for storage that refuses the save.
function refuseSaves(table) {
  const db = open();
  db.exec(`CREATE TRIGGER ${TRIGGER} BEFORE INSERT ON "${table}" BEGIN SELECT RAISE(ABORT, 'injected failure'); END`);
  db.close();
}

function allowSaves() {
  const db = open();
  db.exec(`DROP TRIGGER IF EXISTS ${TRIGGER}`);
  db.close();
}

// The shutdown retry blocks this thread, so the storage has to recover from
// another process, as a released lock would.
function allowSavesFromAnotherProcessAfter(ms) {
  const script =
    `const D=require(${JSON.stringify(require.resolve("better-sqlite3"))});` +
    `setTimeout(()=>{const db=new D(${JSON.stringify(DB_PATH)});db.pragma("busy_timeout=5000");` +
    `db.exec("DROP TRIGGER IF EXISTS ${TRIGGER}");db.close();},${ms});`;
  const child = spawn(process.execPath, ["-e", script], { stdio: "inherit" });
  return new Promise((resolve) => child.once("exit", resolve));
}

// A real "database is locked": another process takes the write lock with
// BEGIN IMMEDIATE and keeps it for `ms`, as a backup tool or a stuck peer would.
// Resolves `ready` once the lock is held and `released` when the process is gone.
function holdWriteLockFromAnotherProcess(ms) {
  const script =
    `const D=require(${JSON.stringify(require.resolve("better-sqlite3"))});` +
    `const db=new D(${JSON.stringify(DB_PATH)});db.pragma("busy_timeout=5000");` +
    `db.exec("BEGIN IMMEDIATE");process.stdout.write("locked\\n");` +
    `setTimeout(()=>{db.exec("COMMIT");db.close();},${ms});`;
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] });
  const ready = new Promise((resolve, reject) => {
    child.stdout.on("data", (chunk) => { if (String(chunk).includes("locked")) resolve(); });
    child.once("exit", (code) => reject(new Error(`lock holder exited early (${code})`)));
  });
  const released = new Promise((resolve) => child.once("exit", resolve));
  return { ready, released };
}

function savedRowCount(table, like) {
  const db = open();
  try {
    return db.prepare(`SELECT count(*) AS n FROM "${table}" WHERE key LIKE ?`).get(like).n;
  } finally {
    db.close();
  }
}

// Every store diagnostic also goes to the server log; capture that lane.
function captureStoreLog(t) {
  const log = require("../../src/utils/logger");
  const lines = [];
  t.mock.method(log, "writeServerLog", (level, message) => { lines.push({ level, message: String(message) }); });
  t.mock.method(log, "print", () => {});
  t.mock.method(log, "printError", () => {});
  return {
    lines,
    matching: (pattern, level) => lines.filter((line) =>
      pattern.test(line.message) && (!level || line.level === level)),
  };
}

function markerFiles() {
  return fs.readdirSync(STORE_ROOT).filter((name) => name.startsWith("unclean-shutdown."));
}

// The unreported marker of `role` as it is on disk now, or null.
function readMarker(role) {
  try {
    return JSON.parse(fs.readFileSync(path.join(STORE_ROOT, `unclean-shutdown.${role}.json`), "utf8"));
  } catch (error) {
    return null;
  }
}

module.exports = {
  STORE_ROOT,
  allowSaves,
  allowSavesFromAnotherProcessAfter,
  captureStoreLog,
  holdWriteLockFromAnotherProcess,
  markerFiles,
  readMarker,
  refuseSaves,
  savedRowCount,
};
