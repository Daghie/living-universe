"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const upgrade = require("../../tools/lu-update/worldUpgrade");
const { renameWithRetry } = require("../../tools/lu-update/atomicFile");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "lu-migration-boundary-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

test("legacy world writers without journal-aware ownership cannot enter a preserving upgrade", t => {
  const result = upgrade.checkWriterBaseline(fixture(t));
  assert.equal(result.code, "LU_WORLD_WRITER_BASELINE_UNSUPPORTED");
  assert.match(result.next, /StartServer\.bat/);
  assert.equal(upgrade.checkWriterBaseline(path.resolve(__dirname, "../..")).ok, true);
});

test("a transient replacement lock retries without removing the last durable journal", t => {
  const root = fixture(t), old = path.join(root, "state.json"), staged = old + ".tmp";
  fs.writeFileSync(old, "last durable state"); fs.writeFileSync(staged, "next durable state");
  let calls = 0;
  renameWithRetry(staged, old, { wait() {}, rename(from, to) {
    assert.equal(fs.readFileSync(to, "utf8"), "last durable state");
    if (calls++ < 2) throw Object.assign(new Error("scanner holds file"), { code: "EPERM" });
    fs.renameSync(from, to);
  } });
  assert.equal(calls, 3);
  assert.equal(fs.readFileSync(old, "utf8"), "next durable state");
});

test("a persistent replacement error retains both the old journal and staged data", t => {
  const root = fixture(t), old = path.join(root, "state.json"), staged = old + ".tmp";
  fs.writeFileSync(old, "old"); fs.writeFileSync(staged, "new");
  let calls = 0;
  assert.throws(() => renameWithRetry(staged, old, { wait() {}, rename() { calls++; throw Object.assign(new Error("locked"), { code: "EACCES" }); } }), /locked/);
  assert.equal(calls, 6);
  assert.equal(fs.readFileSync(old, "utf8"), "old");
  assert.equal(fs.readFileSync(staged, "utf8"), "new");
  calls = 0;
  assert.throws(() => renameWithRetry(staged, old, { wait() {}, rename() { calls++; throw Object.assign(new Error("bad path"), { code: "EINVAL" }); } }), /bad path/);
  assert.equal(calls, 1);
});

for (const command of ["COMMIT", "ROLLBACK", "BEGIN IMMEDIATE"]) test(`a step cannot escape its audited transaction with ${command}`, t => {
  const file = path.join(fixture(t), "world.sqlite");
  let db = new DatabaseSync(file);
  db.exec("CREATE TABLE characters(key TEXT PRIMARY KEY,json TEXT); INSERT INTO characters VALUES ('player','{\"training\":87}')"); db.close();
  const step = { id: "0001-bad-transaction", level: 1, contentHash: "a".repeat(64), description: "invalid boundary",
    check() { return true; }, apply(connection) { connection.exec(command); connection.exec("DELETE FROM characters"); } };
  assert.throws(() => upgrade.migrate({ dbPath: file, codeRoot: path.resolve(__dirname, "../.."), steps: [step] }), /not authorized/);
  db = new DatabaseSync(file);
  try {
    assert.equal(JSON.parse(db.prepare("SELECT json FROM characters").get().json).training, 87);
    assert.equal(db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='_lu_world_steps'").get().n, 0);
  } finally { db.close(); }
});
