"use strict";

// The backup folder the wizard keeps for itself.
//
// Before this existed, an operator was asked to produce "a consistent SQLite
// file, not a live copy" and left to work out what that meant; pointing the
// wizard at a folder, which is the obvious reading of "where are your backups",
// was refused four steps later with BACKUP_MISSING. So the tool takes the backup
// itself, and having taken it, can also put it back.
//
// These tests run against scratch worlds. A restore drill pointed at the world
// being played is not a drill.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const store = require(path.join(repoRoot, "tools/living-universe/reset-npc-world"));
const Database = require(path.join(repoRoot, "server/node_modules/better-sqlite3"));

// The three tables the backup verifies it can read back. A file that opens but
// holds none of them is a backup of something else, and is refused.
function seedWorld(worldPath, name) {
  const db = new Database(worldPath);
  db.exec("CREATE TABLE npcRuntimeState (key TEXT PRIMARY KEY, json TEXT)");
  db.exec("CREATE TABLE characters (key TEXT PRIMARY KEY, json TEXT)");
  db.exec("CREATE TABLE items (key TEXT PRIMARY KEY, json TEXT)");
  db.prepare("INSERT INTO characters VALUES (?, ?)").run("140000001", JSON.stringify({ name }));
  db.close();
}

function readName(worldPath) {
  const db = new Database(worldPath, { readonly: true });
  try {
    const row = db.prepare("SELECT json FROM characters WHERE key = '140000001'").get();
    return JSON.parse(row.json).name;
  } finally {
    db.close();
  }
}

function writeName(worldPath, name) {
  const db = new Database(worldPath);
  db.prepare("UPDATE characters SET json = ? WHERE key = '140000001'")
    .run(JSON.stringify({ name }));
  db.close();
}

function withScratch(run) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "lu-backup-store-"));
  const world = path.join(scratch, "gamestore.sqlite");
  const into = path.join(scratch, "lu-backups");
  try {
    return run({ scratch, world, into });
  } finally {
    try {
      fs.rmSync(scratch, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    } catch (error) {
      if (!error || error.code !== "EPERM") throw error;
    }
  }
}

test("a backup is written, verified and listed with what it came from", () => {
  withScratch(({ world, into }) => {
    seedWorld(world, "before");
    const made = store.writeBackup(world, { into });

    assert.ok(fs.existsSync(made.path), "the backup file is where it says it is");
    assert.ok(made.sizeBytes > 0);

    const listed = store.listBackups(into);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].path, made.path);
    assert.equal(listed[0].source, world, "the sidecar names the world it came from");
    assert.equal(listed[0].kind, "backup");
  });
});

// VACUUM INTO is the whole reason the tool takes the backup rather than telling
// an operator how to: it is a consistent snapshot, so a file copy's torn pages
// are not a failure mode that has to be explained to anyone.
test("the backup opens as a database holding the tables the reset clears", () => {
  withScratch(({ world, into }) => {
    seedWorld(world, "before");
    const made = store.writeBackup(world, { into });
    const db = new Database(made.path, { readonly: true });
    try {
      const names = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all().map((row) => String(row.name));
      for (const table of ["npcRuntimeState", "characters", "items"]) {
        assert.ok(names.includes(table), `${table} is in the backup`);
      }
    } finally {
      db.close();
    }
  });
});

test("restoring puts the old world back and keeps a copy of the one it replaced", () => {
  withScratch(({ world, into }) => {
    seedWorld(world, "before");
    store.writeBackup(world, { into });
    writeName(world, "after");
    assert.equal(readName(world), "after");

    const code = store.runRestore({ database: world, into, from: "", yes: true, keep: 5 });
    assert.equal(code, 0);
    assert.equal(readName(world), "before", "the backup is back");

    const safety = store.listBackups(into).filter((row) => row.kind === "before-restore");
    assert.equal(safety.length, 1, "the world that was replaced is still recoverable");
  });
});

test("a restore without --yes changes nothing", () => {
  withScratch(({ world, into }) => {
    seedWorld(world, "before");
    store.writeBackup(world, { into });
    writeName(world, "after");

    const code = store.runRestore({ database: world, into, from: "", yes: false, keep: 5 });
    assert.equal(code, 1);
    assert.equal(readName(world), "after", "the live world is untouched");
  });
});

test("a file that is not a backup of this world is refused", () => {
  withScratch(({ scratch, world, into }) => {
    seedWorld(world, "before");
    const impostor = path.join(scratch, "not-a-world.sqlite");
    const db = new Database(impostor);
    db.exec("CREATE TABLE somethingElse (key TEXT PRIMARY KEY)");
    db.close();

    const code = store.runRestore({ database: world, into, from: impostor, yes: true, keep: 5 });
    assert.equal(code, 1);
    assert.equal(readName(world), "before");
  });
});

// Retention is per kind. Five deliberate backups and one restore should leave
// five deliberate backups, not four and a safety copy.
test("the newest few are kept, and safety copies do not crowd out real backups", () => {
  withScratch(({ world, into }) => {
    seedWorld(world, "before");
    for (let index = 0; index < 7; index += 1) {
      store.writeBackup(world, { into, keep: 5 });
    }
    const backups = store.listBackups(into).filter((row) => row.kind === "backup");
    assert.equal(backups.length, 5, "two of the seven were pruned");

    store.writeBackup(world, { into, kind: "before-restore", keep: 5 });
    const after = store.listBackups(into);
    assert.equal(after.filter((row) => row.kind === "backup").length, 5);
    assert.equal(after.filter((row) => row.kind === "before-restore").length, 1);
  });
});

test("keeping zero keeps everything", () => {
  withScratch(({ world, into }) => {
    seedWorld(world, "before");
    for (let index = 0; index < 3; index += 1) {
      store.writeBackup(world, { into, keep: 0 });
    }
    assert.equal(store.listBackups(into).length, 3);
  });
});

// The .bat reads this number back to the operator, and "0 MB" for a backup that
// exists reads as a backup that failed.
test("sizes below a megabyte are reported in KB rather than as 0 MB", () => {
  assert.equal(store.describeSize(2048), "2 KB");
  assert.equal(store.describeSize(5 * 1024 * 1024), "5 MB");
  assert.match(store.describeSize(3 * 1024 * 1024 * 1024), /GB$/);
});
