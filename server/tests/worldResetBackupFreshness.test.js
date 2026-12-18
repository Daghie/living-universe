"use strict";

// Which files decide whether a backup is fresh.
//
// The reset compares the backup's timestamp against the world's, and gets the
// world's from the database files on disk. Getting that set wrong is not a
// near-miss in either direction:
//
//   too narrow  a backup taken before the last checkpoint passes, and the WAL's
//               committed writes are not in it.
//   too wide    `-shm` is touched by merely opening the database, read-only
//               included -- so taking the backup stamps the world newer than the
//               backup, and every run refuses BACKUP_STALE on a file seconds old.
//
// The second one shipped and was caught by the gate firing on a real world with
// a 136 MB backup one second older than an `-shm` the backup script had just
// touched. These cases hold the set at .sqlite plus -wal.
//
// No database is opened here; `createBackups` only stats paths.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createBackups } = require(path.join(repoRoot, "tools/living-universe/reset-npc-world"));

function withScratch(run) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lu-backup-freshness-"));
  try {
    return run(scratch);
  } finally {
    try {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      if (!error || error.code !== "EPERM") throw error;
    }
  }
}

// Plain files with controlled mtimes. Nothing here has to be a real database:
// the code under test stats paths and compares numbers.
function writeWorld(scratch, mtimes) {
  const databasePath = path.join(scratch, "gamestore.sqlite");
  for (const [suffix, atMs] of Object.entries(mtimes)) {
    const file = `${databasePath}${suffix === "main" ? "" : suffix}`;
    fs.writeFileSync(file, "x");
    const when = new Date(atMs);
    fs.utimesSync(file, when, when);
  }
  return databasePath;
}

const BASE = 1_700_000_000_000;

test("the main file and the WAL both count towards the world's age", () => withScratch((scratch) => {
  const databasePath = writeWorld(scratch, { main: BASE, "-wal": BASE + 60_000 });
  const backups = createBackups(databasePath);
  assert.equal(backups.statDatabase().modifiedAtMs, BASE + 60_000,
    "a WAL newer than the main file is what makes an older backup stale");
}));

test("a checkpointed world with no WAL is dated by its main file", () => withScratch((scratch) => {
  const databasePath = writeWorld(scratch, { main: BASE });
  assert.equal(createBackups(databasePath).statDatabase().modifiedAtMs, BASE);
}));

test("-shm does not count, because opening the world touches it", () => withScratch((scratch) => {
  // The shape of the real failure: data files from yesterday, an -shm stamped a
  // second ago by the read-only open the backup itself performed.
  const databasePath = writeWorld(scratch, {
    main: BASE,
    "-wal": BASE + 60_000,
    "-shm": BASE + 86_400_000,
  });
  assert.equal(createBackups(databasePath).statDatabase().modifiedAtMs, BASE + 60_000,
    "-shm is a rebuildable index and must not age the world");
}));

test("a backup newer than the data files is fresh even beside a just-touched -shm", () => withScratch((scratch) => {
  const databasePath = writeWorld(scratch, {
    main: BASE,
    "-wal": BASE + 60_000,
    "-shm": BASE + 86_400_000,
  });
  const backupPath = path.join(scratch, "backup.sqlite");
  fs.writeFileSync(backupPath, "backup");
  const takenAt = new Date(BASE + 120_000);
  fs.utimesSync(backupPath, takenAt, takenAt);

  const backups = createBackups(databasePath);
  const backup = backups.statBackup(backupPath);
  assert.ok(backup.exists);
  assert.ok(backup.modifiedAtMs >= backups.statDatabase().modifiedAtMs,
    "this is the comparison BACKUP_STALE makes, and it must pass here");
}));

test("a backup older than the WAL is still stale", () => withScratch((scratch) => {
  const databasePath = writeWorld(scratch, { main: BASE, "-wal": BASE + 60_000 });
  const backupPath = path.join(scratch, "backup.sqlite");
  fs.writeFileSync(backupPath, "backup");
  const takenAt = new Date(BASE + 30_000);
  fs.utimesSync(backupPath, takenAt, takenAt);

  const backups = createBackups(databasePath);
  assert.ok(backups.statBackup(backupPath).modifiedAtMs < backups.statDatabase().modifiedAtMs,
    "narrowing the file set must not let a pre-checkpoint backup through");
}));

test("a missing backup reports absent rather than throwing", () => withScratch((scratch) => {
  const databasePath = writeWorld(scratch, { main: BASE });
  const backup = createBackups(databasePath).statBackup(path.join(scratch, "nope.sqlite"));
  assert.equal(backup.exists, false);
}));
