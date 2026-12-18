"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const test = require("node:test");
const backup = require("../../tools/lu-update/backup");
const inventory = require("../../tools/lu-update/inventory");
const restore = require("../../tools/lu-update/restore");
const { nextNow, rows, stubDeps } = require("./helpers/luUpdateFakeInstall");
const { MARKET, abs, makeInstall, writeFile } = require("./helpers/luUpdateP5Fakes");

const LOCK = "_local/gameStore/gamestore.setup-lock.sqlite";
const LOCK_PATHS = [LOCK, LOCK + "-wal", LOCK + "-shm", LOCK + "-journal"];

function lockSnapshot(root) {
  return LOCK_PATHS.map((relative) => {
    const file = abs(root, relative);
    const { dev, ino } = fs.statSync(file, { bigint: true });
    return { dev, ino, data: fs.readFileSync(file) };
  });
}

async function takeBackup(root, deps) {
  const result = await backup.createBackup(root, { deps, now: nextNow() });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  return result.backup;
}

test("live inventory and a new backup leave the stable Setup lock and its sidecars out", async (t) => {
  const root = makeInstall(t);
  for (const relative of LOCK_PATHS) writeFile(root, relative, relative === LOCK ? "" : relative);
  const unrelated = "_local/other/gamestore.setup-lock.sqlite";
  writeFile(root, unrelated, "");
  const before = lockSnapshot(root);
  const current = inventory.buildInventory(root);
  assert.deepEqual(current.excluded.filter(entry => entry.reason === "setup-lock").map(entry => entry.path),
    [...LOCK_PATHS].sort());
  assert(current.entries.some(entry => entry.path === unrelated));
  const saved = await takeBackup(root, stubDeps({ buildInventory: inventory.buildInventory }));
  assert(saved.manifest.entries.some(entry => entry.path === MARKET));
  assert(!saved.manifest.entries.some(entry => LOCK_PATHS.includes(entry.path)));
  assert.deepEqual(lockSnapshot(root), before);
});

test("restoring old or clean backups never replaces or removes the live Setup lock family", async (t) => {
  const root = makeInstall(t);
  writeFile(root, LOCK, "");

  // Recreate what an older backup wrote before lock files were excluded.
  const older = await takeBackup(root, stubDeps({ buildInventory: inventory.buildInventory }));
  const lockCopy = abs(older.path, "data/" + LOCK);
  const { tables } = backup.copySqlite(abs(root, LOCK), lockCopy);
  const oldLock = { path: LOCK, type: "file", category: "world", copyMethod: "vacuum-into",
    size: fs.statSync(lockCopy).size, sha256: await backup.sha256File(lockCopy), sqlite: { tables, quickCheck: "ok" } };
  assert(oldLock.size > 0);
  assert.equal(fs.statSync(abs(root, LOCK)).size, 0);
  const journal = abs(older.path, "data/" + LOCK + "-journal");
  fs.writeFileSync(journal, "");
  older.manifest.entries.push(oldLock, { path: LOCK + "-journal", type: "file", category: "world", copyMethod: "copy",
    size: 0, sha256: await backup.sha256File(journal) });
  older.manifest.totals.files += 2;
  older.manifest.totals.bytes += oldLock.size;
  const manifestPath = abs(older.path, "manifest.json");
  fs.writeFileSync(manifestPath, JSON.stringify(older.manifest));

  for (const relative of LOCK_PATHS.slice(1)) writeFile(root, relative, `live ${relative}`);
  const before = lockSnapshot(root);
  const clean = await takeBackup(root, stubDeps({ buildInventory: inventory.buildInventory }));
  for (const saved of [older, clean]) {
    const market = new DatabaseSync(abs(root, MARKET));
    try {
      market.exec("UPDATE orders SET price = 999 WHERE id = 1");
    } finally {
      market.close();
    }
    // Keep the legacy inventory here to exercise removal of entries absent from the clean backup.
    const result = await restore.restoreBackup(root, saved.path, {
      yes: true, safetyBackup: false, deps: stubDeps(), now: nextNow(),
    });
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    assert.deepEqual(rows(abs(root, MARKET), "SELECT price FROM orders WHERE id = 1"), [{ price: 5.5 }]);
    assert.deepEqual(lockSnapshot(root), before);
  }

  fs.writeFileSync(manifestPath, JSON.stringify({ ...older.manifest, worldDatabase: LOCK }));
  const refused = await restore.restoreBackup(root, older.path, {
    yes: true, safetyBackup: false, deps: stubDeps(), now: nextNow(),
  });
  assert.equal(refused.refusals[0]?.code, "BACKUP_WORLD_PATH");
  assert.deepEqual(lockSnapshot(root), before);
});
