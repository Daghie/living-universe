"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const test = require("node:test");
const { DatabaseSync } = require("node:sqlite");
const { abs, WORLD, fakeDeps, makeInstall, makePackage, nextNow, sha } = require("./helpers/luUpdateP5Fakes");
const { stubDeps } = require("./helpers/luUpdateFakeInstall");
const { APPLICATION_ID, SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");
const { createBackup } = require("../../tools/lu-update/backup");
const { checkServersStopped } = require("../../tools/lu-update/inventory");
const { restoreBackup } = require("../../tools/lu-update/restore");
const { updateInstall } = require("../../tools/lu-update/update");

function treeBytes(root) {
  const hashes = {};
  function walk(dir, relative) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === "_backup" && relative === "") continue; // Restore verifies its selected backup separately.
      const file = path.join(dir, entry.name);
      const rel = path.join(relative, entry.name);
      if (entry.isDirectory()) walk(file, rel);
      else hashes[rel] = sha(file);
    }
  }
  walk(root, "");
  return hashes;
}

function cutSetupSwap(root, mode) {
  const world = abs(root, WORLD);
  const store = path.dirname(world);
  const staged = path.join(store, "gamestore.shared.sqlite");
  const backup = path.join(store, "backup-2026-12-01-pre-shared-schema");
  const old = path.join(backup, "gamestore.sqlite");
  fs.copyFileSync(world, staged, fs.constants.COPYFILE_EXCL);
  const typed = new DatabaseSync(staged);
  try { typed.exec(`PRAGMA application_id=${APPLICATION_ID}; PRAGMA user_version=${SCHEMA_VERSION}`); }
  finally { typed.close(); }
  fs.mkdirSync(backup);
  fs.renameSync(world, old);
  fs.writeFileSync(old + "-wal", "original WAL witness");
  fs.writeFileSync(old + "-shm", "original SHM witness");
  if (mode === "marked") {
    const proof = file => ({ size: fs.statSync(file).size, sha256: sha(file) });
    fs.writeFileSync(path.join(store, "gamestore.setup-swap.json"), JSON.stringify({
      format: 1, staged: path.basename(staged), backup: path.basename(backup), converted: proof(staged),
      original: { "": proof(old), "-wal": proof(old + "-wal"), "-shm": proof(old + "-shm") },
    }));
  }
}

for (const mode of ["marked", "unmarked"]) {
  test(`update and restore refuse the ${mode} Setup swap with the active Game file missing`, async t => {
    const root = makeInstall(t);
    const release = makePackage(t);
    const made = await createBackup(root, { deps: stubDeps(), now: nextNow() });
    assert.equal(made.ok, true, JSON.stringify(made.refusals));
    cutSetupSwap(root, mode);
    const original = treeBytes(root);
    const list = path.dirname(made.backup.path);
    const backups = fs.readdirSync(list).sort();
    t.mock.method(net, "connect", () => assert.fail("pending Setup must refuse before probing any ports"));

    const deps = fakeDeps();
    deps.inventory.checkServersStopped = checkServersStopped;
    const update = await updateInstall(root, release, { deps, yes: true, env: {} });
    const restore = await restoreBackup(root, made.backup.path, { deps: stubDeps({ checkServersStopped }), yes: true });
    for (const result of [update, restore]) {
      assert.equal(result.ok, false);
      assert.equal(result.refusals[0].code, "SETUP_SAVE_SWAP_PENDING");
      assert.equal(result.refusals[0].details.pending, mode);
      assert.equal(result.refusals[0].nothingChanged, true);
    }
    assert.deepEqual(treeBytes(root), original);
    assert.deepEqual(fs.readdirSync(list).sort(), backups);
    assert.equal(fs.existsSync(abs(root, WORLD)), false);
  });
}
