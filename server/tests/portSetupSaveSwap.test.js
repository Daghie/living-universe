"use strict";
require("./helpers/isolatedGameStore");

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const Database = require("better-sqlite3");
const { APPLICATION_ID, SCHEMA_VERSION, TYPED_TABLES } = require("../src/gameStore/shared-schema/version");
const { prepareSharedStore, assertSharedStore } = require("../src/gameStore/startupSharedStore");
const { beginSaveSwap, finishSaveSwap, pendingSaveSwap } = require("../src/gameStore/sharedSaveSwap");
const { upgradeLegacySave } = require("../../tools/Maintenance/upgrade-legacy-save");
const { acquireRunLock, runLockPath } = require("../../tools/lu-update/backup");
const { writeState, clearState } = require("../../tools/lu-update/state");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "setup-save-swap-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, "gamestore.sqlite");
  const staged = path.join(root, "gamestore.shared.sqlite");
  const backup = path.join(root, "backup-2026-12-01-pre-shared-schema");
  const marker = path.join(root, "gamestore.setup-swap.json");
  const original = { "": "old Game", "-wal": "original WAL", "-shm": "original SHM", "-journal": "original journal" };
  for (const [suffix, bytes] of Object.entries(original)) fs.writeFileSync(file + suffix, bytes);

  // The format guard needs a shared marker and the expected compatibility
  // views. Row conversion itself has separate tests.
  const db = new Database(staged);
  try {
    db.pragma(`application_id=${APPLICATION_ID}`);
    db.pragma(`user_version=${SCHEMA_VERSION}`);
    db.exec("CREATE TABLE _migrations(table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)");
    for (const name of TYPED_TABLES.keys()) db.exec(`CREATE VIEW "${name}" AS SELECT 'key' AS key,'{}' AS json`);
  } finally { db.close(); }
  return { root, file, staged, backup, marker, original };
}

function assertBackedUp(state) {
  for (const [suffix, bytes] of Object.entries(state.original)) {
    assert.equal(fs.readFileSync(path.join(state.backup, path.basename(state.file) + suffix), "utf8"), bytes);
    if (suffix) assert.equal(fs.existsSync(state.file + suffix), false);
  }
  assert.equal(fs.existsSync(state.staged), false);
  assert.equal(fs.existsSync(state.marker), false);
  prepareSharedStore(state.file, { checkOnly: true });
}

test("startup blocks before publication and ordinary Setup retries the same staged save and sidecars", async t => {
  const state = fixture(t);
  const { file, staged, backup, root } = state;
  const converted = fs.readFileSync(staged);
  beginSaveSwap(file, staged, backup);
  const link = fs.linkSync;
  let cutting = true;
  t.mock.method(fs, "linkSync", (from, to) => {
    if (cutting && from === staged && to === file) throw new Error("interrupted before publication");
    return link(from, to);
  });
  assert.throws(() => finishSaveSwap(file, assertSharedStore), /interrupted before publication/);
  cutting = false;
  assert.equal(fs.existsSync(file), false);
  assert.throws(() => prepareSharedStore(file), { code: "GAMESTORE_PENDING_SAVE_SWAP" });
  assert.equal(fs.existsSync(file), false);
  assert.equal((await upgradeLegacySave(root, { log() {} })).status, "recovered");
  assert.deepEqual(fs.readFileSync(file), converted);
  assertBackedUp(state);
  assert.equal((await upgradeLegacySave(root, { log() {} })).status, "current");
});

test("a cut after publication keeps the converted link and clears it on a proven retry", async t => {
  const state = fixture(t);
  const { file, staged, backup, root } = state;
  const converted = fs.readFileSync(staged);
  beginSaveSwap(file, staged, backup);
  const unlink = fs.unlinkSync;
  let cutting = true;
  t.mock.method(fs, "unlinkSync", target => {
    if (cutting && target === staged) throw new Error("interrupted after publication");
    return unlink(target);
  });
  assert.throws(() => finishSaveSwap(file, assertSharedStore), /interrupted after publication/);
  cutting = false;
  assert.deepEqual(fs.readFileSync(file), converted);
  assert.throws(() => prepareSharedStore(file), { code: "GAMESTORE_PENDING_SAVE_SWAP" });
  assert.equal((await upgradeLegacySave(root, { log() {} })).status, "recovered");
  assertBackedUp(state);
  assert.deepEqual(fs.readFileSync(file), converted);
});

test("a malformed marker or mismatched backup refuses before removing anything", async t => {
  const { file, staged, backup, marker, original, root } = fixture(t);
  const converted = fs.readFileSync(staged);
  beginSaveSwap(file, staged, backup);
  const proof = fs.readFileSync(marker);
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(proof), staged: "../gamestore.shared.sqlite" }));
  await assert.rejects(upgradeLegacySave(root), /invalid paths or file proofs/);
  fs.writeFileSync(marker, proof);
  const unexpected = path.join(backup, "gamestore.sqlite");
  fs.writeFileSync(unexpected, "unknown save");
  await assert.rejects(upgradeLegacySave(root), /cannot prove the original gamestore.sqlite/);
  assert.equal(fs.readFileSync(unexpected, "utf8"), "unknown save");
  for (const [suffix, bytes] of Object.entries(original)) assert.equal(fs.readFileSync(file + suffix, "utf8"), bytes);
  assert.deepEqual(fs.readFileSync(staged), converted);
  assert.deepEqual(fs.readFileSync(marker), proof);
});

test("an unmarked historical cut refuses both startup and Setup without guessing", async t => {
  const { file, backup, staged, root, original } = fixture(t);
  fs.mkdirSync(backup);
  for (const suffix of Object.keys(original)) fs.renameSync(file + suffix, path.join(backup, path.basename(file) + suffix));
  assert.equal(pendingSaveSwap(file), "unmarked");
  assert.throws(() => prepareSharedStore(file), /without a recovery marker/);
  await assert.rejects(upgradeLegacySave(root), /without a recovery marker/);
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(staged), true);
  for (const [suffix, bytes] of Object.entries(original)) {
    assert.equal(fs.readFileSync(path.join(backup, path.basename(file) + suffix), "utf8"), bytes);
  }
});

test("the native database initializer cannot publish a fresh world during an LU restore", t => {
  const { root } = fixture(t);
  const file = path.join(root, "_local", "gameStore", "gamestore.sqlite");
  const owner = acquireRunLock(root, { command: "restore" });
  assert(owner.ok);
  try {
    // The operation may own the lock before it writes a recovery journal.
    assert.throws(() => prepareSharedStore(file), { code: "RUN_IN_PROGRESS" });
    assert.equal(fs.existsSync(path.dirname(file)), false);
    writeState(root, { op: "restore", phase: "swapping" });
    assert.throws(() => prepareSharedStore(file, { checkOnly: true }), { code: "RUN_UNFINISHED" });
  } finally { owner.release(); }
  assert.throws(() => prepareSharedStore(file), { code: "RUN_UNFINISHED" });
  assert.equal(fs.existsSync(file), false);
  assert.equal(fs.existsSync(runLockPath(root)), false);
  clearState(root);
  prepareSharedStore(file);
  assertSharedStore(file);
  assert.equal(fs.existsSync(runLockPath(root)), false);
});

test("an overlapping recovery cannot unlink a typed save published by the lock owner", async t => {
  const state = fixture(t);
  const { file, staged, backup, root } = state;
  const converted = fs.readFileSync(staged);
  beginSaveSwap(file, staged, backup);
  const link = fs.linkSync;
  const target = path.join(backup, path.basename(file));
  let blocked;
  t.mock.method(fs, "linkSync", (from, to) => {
    link(from, to);
    if (from === file && to === target) {
      // Both original links exist at this exact boundary. A competing retry
      // must refuse before it sees either link as its own pending unlink.
      blocked = assert.rejects(upgradeLegacySave(root), /another Setup owns the save upgrade lock/);
    }
  });
  assert.equal((await upgradeLegacySave(root, { log() {} })).status, "recovered");
  assert(blocked);
  await blocked;
  assert.deepEqual(fs.readFileSync(file), converted);
  assertBackedUp(state);
  assert.equal(fs.statSync(path.join(root, "gamestore.setup-lock.sqlite")).size, 0);
});

test("an unexpected file at the Setup lock path is left unchanged", async t => {
  const { file, staged, backup, root } = fixture(t);
  const lock = path.join(root, "gamestore.setup-lock.sqlite");
  beginSaveSwap(file, staged, backup);
  fs.writeFileSync(lock, "unknown file");
  await assert.rejects(upgradeLegacySave(root), /unexpected file or sidecar/);
  assert.equal(fs.readFileSync(lock, "utf8"), "unknown file");
  assert.equal(fs.readFileSync(file, "utf8"), "old Game");
});
