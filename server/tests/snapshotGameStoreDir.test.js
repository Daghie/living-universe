"use strict";

// Risk #2: snapshotGameStore must never default to os.tmpdir() (a ~200 MB copy of the live store).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const { ensureSnapshot } = require("../scripts/snapshotGameStore");

function withEnv(value, fn) {
  const prior = process.env.EVEJS_SNAPSHOT_DIR;
  if (value === undefined) delete process.env.EVEJS_SNAPSHOT_DIR; else process.env.EVEJS_SNAPSHOT_DIR = value;
  try { return fn(); } finally {
    if (prior === undefined) delete process.env.EVEJS_SNAPSHOT_DIR; else process.env.EVEJS_SNAPSHOT_DIR = prior;
  }
}

test("snapshot: no targetDir and no EVEJS_SNAPSHOT_DIR fails with a clear message and writes nothing in tmpdir", () => {
  const label = `lu-risk2-nodir-${process.pid}`;
  const result = withEnv(undefined, () => ensureSnapshot({ label }));
  assert.equal(result.success, false);
  assert.match(result.errorMsg, /SNAPSHOT_DIR_NOT_CONFIGURED/);
  assert.match(result.errorMsg, /EVEJS_SNAPSHOT_DIR/);
  assert.equal(fs.existsSync(path.join(os.tmpdir(), label)), false);
});

test("snapshot: an explicit targetDir is not refused for lack of a directory (fails later only on a missing source)", () => {
  const result = withEnv(undefined, () => ensureSnapshot({
    label: "x", targetDir: path.join(os.tmpdir(), "lu-risk2-unused"), sourcePath: "/nonexistent/gamestore.sqlite",
  }));
  assert.match(result.errorMsg, /SOURCE_NOT_FOUND/);
});

test("snapshot: EVEJS_SNAPSHOT_DIR is the parent of the real snapshot; nothing lands under tmpdir/<label>", (t) => {
  const Database = require("better-sqlite3");
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "lu-risk2-env-"));
  t.after(() => fs.rmSync(work, { recursive: true, force: true }));
  const sourcePath = path.join(work, "src.sqlite");
  const db = new Database(sourcePath);
  db.exec("CREATE TABLE t (a INTEGER); INSERT INTO t VALUES (1);");
  db.close();
  const parent = path.join(work, "snap-parent");
  const label = `lu-risk2-label-${process.pid}`;
  const result = withEnv(parent, () => ensureSnapshot({ label, sourcePath, maxAgeMs: 0 }));
  assert.equal(result.success, true, result.errorMsg);
  assert.ok(result.path.startsWith(parent + path.sep), `${result.path} is under ${parent}`);
  assert.equal(result.path, path.join(parent, label, "gamestore.sqlite"));
  assert.ok(fs.existsSync(result.path));
  assert.equal(fs.existsSync(path.join(os.tmpdir(), label)), false);
});
