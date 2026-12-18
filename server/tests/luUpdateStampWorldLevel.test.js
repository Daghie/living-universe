"use strict";
// b23 update framework P4: the LU version stamp (config/lu-version.json), version comparison,
// the world-data level kept inside the world, and the ordered migration runner with its dry run.
// Every world here is a tiny SQLite file this test builds in a temp folder with node:sqlite.
// No real world or market database is opened or copied, and no server is started.
const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const stamp = require("../../tools/lu-update/stamp");
const worldLevel = require("../../tools/lu-update/worldLevel");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-p4-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeWorld(dir, { level = null } = {}) {
  const dbPath = path.join(dir, "gamestore.sqlite");
  const db = new DatabaseSync(dbPath);
  db.exec(`CREATE TABLE characters (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
  db.exec(`CREATE TABLE _persistence_owners (owner_id TEXT PRIMARY KEY, active INTEGER, lease_expires_at INTEGER)`);
  db.prepare("INSERT INTO characters (key, json) VALUES (?, ?)").run("90000001", JSON.stringify({ name: "Pilot" }));
  if (level !== null) {
    db.exec(`CREATE TABLE ${worldLevel.WORLD_LEVEL_TABLE} (id INTEGER PRIMARY KEY CHECK (id = 1), level INTEGER NOT NULL, updated_at TEXT NOT NULL)`);
    db.prepare(`INSERT INTO ${worldLevel.WORLD_LEVEL_TABLE} (id, level, updated_at) VALUES (1, ?, ?)`).run(level, "2026-11-14T00:00:00Z");
  }
  db.close();
  return dbPath;
}

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// Writes migration step files that log their own id into a `step_log` table when applied.
function writeSteps(dir, specs) {
  const stepsDir = path.join(dir, "migrations");
  fs.mkdirSync(stepsDir, { recursive: true });
  for (const { file, level, failCheck = false, throwInApply = false } of specs) {
    fs.writeFileSync(path.join(stepsDir, file), `"use strict";
module.exports = {
  level: ${level},
  description: "test step ${file}",
  check(db) {
    ${failCheck ? `return { ok: false, reason: "precondition missing" };` : "return { ok: true };"}
  },
  apply(db) {
    db.exec("CREATE TABLE IF NOT EXISTS step_log (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL)");
    db.prepare("INSERT INTO step_log (id) VALUES (?)").run(${JSON.stringify(file)});
    ${throwInApply ? `throw new Error("apply blew up");` : ""}
  },
};
`);
  }
  return stepsDir;
}

function stepLog(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const has = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'step_log'").get();
    return has ? db.prepare("SELECT id FROM step_log ORDER BY seq").all().map((r) => r.id) : [];
  } finally {
    db.close();
  }
}

// ---------------------------------------------------------------------------------------------
// Version comparison (spec s4.2)

test("compareVersions: YYMMDD.N compares the date number, then N", () => {
  assert.equal(stamp.compareVersions("261108.1", "261108.1"), 0);
  assert.equal(stamp.compareVersions("261108.1", "261108.2"), -1);
  assert.equal(stamp.compareVersions("261108.10", "261108.9"), 1);
  assert.equal(stamp.compareVersions("261114.1", "261108.9"), 1);
  assert.equal(stamp.compareVersions("251231.5", "260101.1"), -1);
});

test("compareVersions: x.y.z compares each part as a number", () => {
  assert.equal(stamp.compareVersions("0.3.0", "0.3.0"), 0);
  assert.equal(stamp.compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(stamp.compareVersions("0.12.6", "1.0.0"), -1);
  assert.equal(stamp.compareVersions("2.0.1", "2.0.0"), 1);
});

test("compareVersions: different or unknown formats are not compared", () => {
  assert.equal(stamp.compareVersions("261108.1", "0.3.0"), null);
  assert.equal(stamp.compareVersions("0.3.0", "261108.1"), null);
  assert.equal(stamp.compareVersions("banana", "0.3.0"), null);
  assert.equal(stamp.compareVersions(undefined, "0.3.0"), null);
  assert.equal(stamp.parseVersion("261108.1").format, "date");
  assert.equal(stamp.parseVersion("0.3.0").format, "semver");
  assert.equal(stamp.parseVersion("1.2"), null);
});

test("compareStamps: same format uses luRelease, mixed formats fall back to bundle", () => {
  const a = { format: 1, luRelease: "261108.1", bundle: 21, evejsVersion: "261108.1", worldDataLevel: 0 };
  const b = { format: 1, luRelease: "261114.1", bundle: 23, evejsVersion: "261108.1", worldDataLevel: 0 };
  assert.deepEqual(stamp.compareStamps(a, b), { order: -1, by: "luRelease" });
  const mixed = { ...b, luRelease: "0.3.0", bundle: 23 };
  assert.deepEqual(stamp.compareStamps(a, mixed), { order: -1, by: "bundle" });
  const mixedOlder = { ...b, luRelease: "0.3.0", bundle: 20 };
  assert.deepEqual(stamp.compareStamps(a, mixedOlder), { order: 1, by: "bundle" });
});

test("no stamp counts as bundle 0: updatable, and the update writes the stamp", (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config", "version.json"), JSON.stringify({ evejsVersion: "261108.1", configSchemaVersion: 1 }));
  const installed = stamp.readStamp(root);
  assert.equal(installed.present, false);
  assert.equal(installed.stamp.bundle, 0);
  assert.equal(installed.stamp.worldDataLevel, 0);
  assert.equal(installed.stamp.evejsVersion, "261108.1");

  const pkg = { format: 1, luRelease: "261114.1", bundle: 23, commit: "abc1234", evejsVersion: "261108.1", worldDataLevel: 0 };
  const verdict = stamp.checkUpdateCompatibility({ installed, pkg, worldLevel: 0 });
  assert.equal(verdict.ok, true, verdict.reasons.join("; "));
  assert.equal(verdict.action, "update");
  assert.equal(verdict.writesStamp, true);
  assert.deepEqual(stamp.compareStamps(installed.stamp, pkg), { order: -1, by: "bundle" });
});

test("update compatibility: older package, other EveJS, missing package stamp, newer world are refused", () => {
  const installed = { present: true, stamp: { format: 1, luRelease: "261114.1", bundle: 23, evejsVersion: "261108.1", worldDataLevel: 2 } };
  const base = { format: 1, luRelease: "261114.1", bundle: 23, commit: "abc", evejsVersion: "261108.1", worldDataLevel: 2 };

  const same = stamp.checkUpdateCompatibility({ installed, pkg: base, worldLevel: 2 });
  assert.equal(same.ok, true);
  assert.equal(same.action, "repair");

  const older = stamp.checkUpdateCompatibility({ installed, pkg: { ...base, luRelease: "261108.1", bundle: 21 }, worldLevel: 2 });
  assert.equal(older.ok, false);
  assert.match(older.reasons.join(" "), /older/i);

  const otherEvejs = stamp.checkUpdateCompatibility({ installed, pkg: { ...base, luRelease: "261120.1", evejsVersion: "261120.1" }, worldLevel: 2 });
  assert.equal(otherEvejs.ok, false);
  assert.match(otherEvejs.reasons.join(" "), /EveJS/);

  const noPkgStamp = stamp.checkUpdateCompatibility({ installed, pkg: null, worldLevel: 2 });
  assert.equal(noPkgStamp.ok, false);
  assert.match(noPkgStamp.reasons.join(" "), /stamp/i);

  // Newer level refused at update: the world is at level 3, the package only understands 2.
  const newerWorld = stamp.checkUpdateCompatibility({ installed, pkg: { ...base, luRelease: "261120.1", bundle: 24 }, worldLevel: 3 });
  assert.equal(newerWorld.ok, false);
  assert.match(newerWorld.reasons.join(" "), /world-data level 3/);
});

test("the live config/version.json, not the stamp, is the installed EveJS version", (t) => {
  // A stock EveJS update replaces config/version.json but leaves the LU stamp naming the old one.
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config", "version.json"), JSON.stringify({ evejsVersion: "261120.1" }));
  const old = { format: 1, luRelease: "261114.1", bundle: 23, commit: "abc", evejsVersion: "261108.1", worldDataLevel: 0 };
  stamp.writeStamp(root, old);
  const installed = stamp.readStamp(root);
  assert.equal(installed.liveEvejsVersion, "261120.1");

  const pkgForOld = { ...old, luRelease: "261118.1", bundle: 24 };
  const refused = stamp.checkUpdateCompatibility({ installed, pkg: pkgForOld, worldLevel: 0 });
  assert.equal(refused.ok, false);
  assert.match(refused.reasons.join(" "), /EveJS 261120\.1/);
  assert.equal(refused.stampMismatch, true);
  assert.match(refused.notes.join(" "), /261108\.1.*261120\.1/);

  const pkgForLive = { ...pkgForOld, evejsVersion: "261120.1" };
  const allowed = stamp.checkUpdateCompatibility({ installed, pkg: pkgForLive, worldLevel: 0 });
  assert.equal(allowed.ok, true, allowed.reasons.join("; "));
  assert.equal(allowed.stampMismatch, true);

  // An explicit live value wins over what was read.
  const explicit = stamp.checkUpdateCompatibility({ installed, pkg: pkgForOld, worldLevel: 0, liveEvejsVersion: "261108.1" });
  assert.equal(explicit.ok, true, explicit.reasons.join("; "));
  assert.equal(explicit.stampMismatch, false);
});

test("an unstamped install is never the target of a downgrade", () => {
  const installed = { present: true, stamp: { format: 1, luRelease: "261114.1", bundle: 23, evejsVersion: "261108.1", worldDataLevel: 0 } };
  const unstampedPkg = stamp.missingStamp("261108.1");
  const verdict = stamp.checkUpdateCompatibility({ installed, pkg: unstampedPkg, worldLevel: 0 });
  assert.equal(verdict.ok, false);
});

// ---------------------------------------------------------------------------------------------
// The stamp file

test("writeStamp/readStamp round trip; bad stamps are refused and leave no file", (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config", "version.json"), JSON.stringify({ evejsVersion: "261108.1" }));
  const built = stamp.buildStamp({ installRoot: root, luRelease: "261114.1", bundle: 23, commit: "850d9205", worldDataLevel: 0 });
  assert.deepEqual(built, { format: 1, luRelease: "261114.1", bundle: 23, commit: "850d9205", evejsVersion: "261108.1", worldDataLevel: 0 });
  const written = stamp.writeStamp(root, built);
  assert.equal(written, path.join(root, "config", "lu-version.json"));
  const back = stamp.readStamp(root);
  assert.equal(back.present, true);
  assert.deepEqual(back.stamp, built);
  assert.deepEqual(fs.readdirSync(path.join(root, "config")).sort(), ["lu-version.json", "version.json"]);

  const other = tempDir(t);
  fs.mkdirSync(path.join(other, "config"));
  assert.throws(() => stamp.writeStamp(other, { ...built, bundle: -1 }), /bundle/);
  assert.throws(() => stamp.writeStamp(other, { ...built, luRelease: "soon" }), /luRelease/);
  assert.throws(() => stamp.writeStamp(other, { ...built, worldDataLevel: 1.5 }), /worldDataLevel/);
  assert.deepEqual(fs.readdirSync(path.join(other, "config")), []);
});

test("readStamp names a broken stamp file instead of treating it as missing", (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config", "lu-version.json"), "{not json");
  assert.throws(() => stamp.readStamp(root), /lu-version\.json/);
});

test("the stamp CLI writes a stamp whose worldDataLevel is the code's level", (t) => {
  const root = tempDir(t);
  fs.mkdirSync(path.join(root, "config"));
  fs.writeFileSync(path.join(root, "config", "version.json"), JSON.stringify({ evejsVersion: "261108.1" }));
  const { spawnSync } = require("node:child_process");
  const cli = path.join(__dirname, "..", "..", "tools", "lu-update", "stamp.js");
  const run = spawnSync(process.execPath, [cli, "write", "--root", root, "--release", "261114.1", "--bundle", "23", "--commit", "deadbeef"], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const back = stamp.readStamp(root).stamp;
  assert.equal(back.bundle, 23);
  assert.equal(back.worldDataLevel, worldLevel.codeWorldDataLevel());
  const bad = spawnSync(process.execPath, [cli, "write", "--root", root, "--release", "261114.1"], { encoding: "utf8" });
  assert.notEqual(bad.status, 0);
  assert.match(bad.stderr, /bundle/);
});

// ---------------------------------------------------------------------------------------------
// World-data level and the server-start check (P3's guard calls checkWorldLevel)

test("readWorldLevel: missing world, missing table and stored level", (t) => {
  const dir = tempDir(t);
  assert.deepEqual(worldLevel.readWorldLevel(path.join(dir, "none.sqlite")), { exists: false, level: 0, appliedSteps: [] });
  const plain = makeWorld(dir);
  assert.deepEqual(worldLevel.readWorldLevel(plain), { exists: true, level: 0, appliedSteps: [] });
  const other = tempDir(t);
  const leveled = makeWorld(other, { level: 4 });
  assert.equal(worldLevel.readWorldLevel(leveled).level, 4);
});

test("checkWorldLevel: a world newer than the code is refused at start; others pass", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir, { level: 3 });
  const before = sha(dbPath);

  const newer = worldLevel.checkWorldLevel({ dbPath, codeLevel: 2 });
  assert.equal(newer.ok, false);
  assert.equal(newer.worldLevel, 3);
  assert.equal(newer.codeLevel, 2);
  assert.match(newer.message, /level 3/);
  assert.match(newer.message, /nothing was changed/i);

  assert.equal(worldLevel.checkWorldLevel({ dbPath, codeLevel: 3 }).ok, true);
  assert.equal(worldLevel.checkWorldLevel({ dbPath, codeLevel: 5 }).ok, true);
  const fresh = worldLevel.checkWorldLevel({ dbPath: path.join(dir, "missing.sqlite"), codeLevel: 0 });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.exists, false);
  // The check is read-only.
  assert.equal(sha(dbPath), before);
  // Default code level is the migration registry's highest level.
  assert.equal(worldLevel.checkWorldLevel({ dbPath }).codeLevel, worldLevel.codeWorldDataLevel());
});

test("checkWorldLevel reads a WAL-mode world (as the server leaves it) without changing it", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir, { level: 2 });
  const db = new DatabaseSync(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.close();
  const before = sha(dbPath);
  const out = worldLevel.checkWorldLevel({ dbPath, codeLevel: 1 });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "world-newer");
  assert.equal(worldLevel.checkWorldLevel({ dbPath, codeLevel: 2 }).ok, true);
  assert.equal(sha(dbPath), before);
});

test("checkWorldLevel reports an unreadable world rather than throwing", (t) => {
  const dir = tempDir(t);
  const bogus = path.join(dir, "gamestore.sqlite");
  fs.writeFileSync(bogus, "this is not a database at all, just text that is long enough");
  const out = worldLevel.checkWorldLevel({ dbPath: bogus, codeLevel: 0 });
  assert.equal(out.ok, false);
  assert.equal(out.reason, "unreadable");
});

// ---------------------------------------------------------------------------------------------
// Migration steps

test("loadSteps: ordered by number; bad names, duplicates and falling levels refused", (t) => {
  const dir = tempDir(t);
  const stepsDir = writeSteps(dir, [
    { file: "0002-second.js", level: 1 },
    { file: "0001-first.js", level: 1 },
    { file: "0010-third.js", level: 2 },
  ]);
  fs.writeFileSync(path.join(stepsDir, "README.md"), "not a step");
  const steps = worldLevel.loadSteps(stepsDir);
  assert.deepEqual(steps.map((s) => s.id), ["0001-first", "0002-second", "0010-third"]);
  assert.equal(worldLevel.codeWorldDataLevel(steps), 2);
  assert.equal(worldLevel.codeWorldDataLevel([]), 0);
  assert.deepEqual(worldLevel.loadSteps(path.join(dir, "nothing-here")), []);

  const bad = tempDir(t);
  writeSteps(bad, [{ file: "1-short.js", level: 1 }]);
  assert.throws(() => worldLevel.loadSteps(path.join(bad, "migrations")), /NNNN-name/);
  const dup = tempDir(t);
  writeSteps(dup, [{ file: "0001-a.js", level: 1 }, { file: "0001-b.js", level: 1 }]);
  assert.throws(() => worldLevel.loadSteps(path.join(dup, "migrations")), /0001/);
  const falling = tempDir(t);
  writeSteps(falling, [{ file: "0001-a.js", level: 2 }, { file: "0002-b.js", level: 1 }]);
  assert.throws(() => worldLevel.loadSteps(path.join(falling, "migrations")), /level/);
});

test("the shipped registry contains the hashed preserving baseline and reports its highest level", () => {
  const steps = worldLevel.loadSteps();
  assert.ok(Array.isArray(steps), "expected: Array.isArray(steps)");
  assert.equal(worldLevel.codeWorldDataLevel(steps), steps.length ? steps[steps.length - 1].level : 0);
  const baseline = steps.find((step) => step.id === "0001-world-continuity-baseline");
  assert.ok(baseline, "the first preserving migration is shipped with LU itself");
  assert.equal(baseline.level, 1);
  assert.match(baseline.contentHash, /^[0-9a-f]{64}$/);
  assert.equal(baseline.contract.target.populationRevision, 21);
  assert.equal(baseline.contract.target.storageSchemaVersion, 6);
});

test("steps run in order, once; the world records its new level", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir);
  const steps = worldLevel.loadSteps(writeSteps(dir, [
    { file: "0001-a.js", level: 1 },
    { file: "0002-b.js", level: 1 },
    { file: "0003-c.js", level: 2 },
  ]));
  const first = worldLevel.runMigrations({ dbPath, steps });
  assert.equal(first.fromLevel, 0);
  assert.equal(first.toLevel, 2);
  assert.deepEqual(first.ran.map((s) => s.id), ["0001-a", "0002-b", "0003-c"]);
  assert.deepEqual(stepLog(dbPath), ["0001-a.js", "0002-b.js", "0003-c.js"]);
  const after = worldLevel.readWorldLevel(dbPath);
  assert.equal(after.level, 2);
  assert.deepEqual(after.appliedSteps, ["0001-a", "0002-b", "0003-c"]);

  const second = worldLevel.runMigrations({ dbPath, steps });
  assert.deepEqual(second.ran, []);
  assert.deepEqual(stepLog(dbPath), ["0001-a.js", "0002-b.js", "0003-c.js"]);
  // The world's own data is untouched by the runner.
  const db = new DatabaseSync(dbPath, { readOnly: true });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM characters").get().n, 1);
  db.close();
});

test("runMigrations stops at the target level and runs the rest later", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir);
  const steps = worldLevel.loadSteps(writeSteps(dir, [
    { file: "0001-a.js", level: 1 },
    { file: "0002-b.js", level: 2 },
  ]));
  const partial = worldLevel.runMigrations({ dbPath, steps, targetLevel: 1 });
  assert.deepEqual(partial.ran.map((s) => s.id), ["0001-a"]);
  assert.equal(worldLevel.readWorldLevel(dbPath).level, 1);
  const rest = worldLevel.runMigrations({ dbPath, steps });
  assert.deepEqual(rest.ran.map((s) => s.id), ["0002-b"]);
  assert.equal(worldLevel.readWorldLevel(dbPath).level, 2);
  assert.throws(() => worldLevel.runMigrations({ dbPath, steps, targetLevel: 3 }), /level 3/);
});

test("dry run checks and rehearses every step on a scratch copy; the world file is unchanged", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir);
  const steps = worldLevel.loadSteps(writeSteps(dir, [
    { file: "0001-a.js", level: 1 },
    { file: "0002-b.js", level: 2 },
  ]));
  const before = sha(dbPath);
  const filesBefore = fs.readdirSync(dir).sort();
  const scratchDir = path.join(dir, "scratch");
  const report = worldLevel.runMigrations({ dbPath, steps, dryRun: true, scratchDir });
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.ran.map((s) => s.id), ["0001-a", "0002-b"]);
  assert.equal(report.toLevel, 2);
  assert.equal(sha(dbPath), before);
  assert.deepEqual(fs.readdirSync(dir).sort(), filesBefore.concat("scratch").sort());
  assert.deepEqual(fs.readdirSync(scratchDir), []);
  assert.equal(worldLevel.readWorldLevel(dbPath).level, 0);
  assert.deepEqual(stepLog(dbPath), []);
});

test("dry run reports a failing check without touching the world", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir);
  const before = sha(dbPath);
  const steps = worldLevel.loadSteps(writeSteps(dir, [
    { file: "0001-a.js", level: 1 },
    { file: "0002-b.js", level: 1, failCheck: true },
  ]));
  assert.throws(
    () => worldLevel.runMigrations({ dbPath, steps, dryRun: true, scratchDir: path.join(dir, "s") }),
    (err) => err.code === "LU_MIGRATION_CHECK" && /0002-b/.test(err.message) && /precondition missing/.test(err.message),
  );
  assert.equal(sha(dbPath), before);
});

test("a failing check or apply stops the run; the failing step leaves no trace", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir);
  const steps = worldLevel.loadSteps(writeSteps(dir, [
    { file: "0001-a.js", level: 1 },
    { file: "0002-b.js", level: 2, throwInApply: true },
    { file: "0003-c.js", level: 3 },
  ]));
  assert.throws(() => worldLevel.runMigrations({ dbPath, steps }), (err) => err.code === "LU_MIGRATION_APPLY" && /0002-b/.test(err.message));
  // Step 1 committed in its own transaction; step 2 rolled back whole; step 3 never ran.
  assert.deepEqual(stepLog(dbPath), ["0001-a.js"]);
  const after = worldLevel.readWorldLevel(dbPath);
  assert.equal(after.level, 1);
  assert.deepEqual(after.appliedSteps, ["0001-a"]);

  const checkDir = tempDir(t);
  const checkDb = makeWorld(checkDir);
  const checkSteps = worldLevel.loadSteps(writeSteps(checkDir, [{ file: "0001-x.js", level: 1, failCheck: true }]));
  assert.throws(() => worldLevel.runMigrations({ dbPath: checkDb, steps: checkSteps }), (err) => err.code === "LU_MIGRATION_CHECK");
  assert.equal(worldLevel.readWorldLevel(checkDb).level, 0);
  assert.deepEqual(stepLog(checkDb), []);
});

test("newer level refused at update: the runner will not migrate a world above its target", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir, { level: 3 });
  const before = sha(dbPath);
  const steps = worldLevel.loadSteps(writeSteps(dir, [{ file: "0001-a.js", level: 1 }]));
  assert.throws(() => worldLevel.runMigrations({ dbPath, steps }), (err) => err.code === "LU_WORLD_NEWER" && /level 3/.test(err.message));
  assert.throws(() => worldLevel.runMigrations({ dbPath, steps, dryRun: true, scratchDir: path.join(dir, "s") }), (err) => err.code === "LU_WORLD_NEWER");
  assert.equal(sha(dbPath), before);
});

test("runMigrations with nothing to do leaves the file untouched", (t) => {
  const dir = tempDir(t);
  const dbPath = makeWorld(dir);
  const before = sha(dbPath);
  const report = worldLevel.runMigrations({ dbPath, steps: [] });
  assert.deepEqual(report.ran, []);
  assert.equal(report.toLevel, 0);
  assert.equal(sha(dbPath), before);
  const missing = worldLevel.runMigrations({ dbPath: path.join(dir, "absent.sqlite"), steps: [] });
  assert.equal(missing.exists, false);
});

// ---------------------------------------------------------------------------------------------
// World FORMAT (EveJS 261126.2 shared schema): a tree that does not know the world's schema
// version must refuse it (older builds reset such a save quietly instead of refusing it).

function markSharedWorld(dbPath, version = 35, applicationId = 0x45564744) {
  const db = new DatabaseSync(dbPath);
  db.exec(`PRAGMA application_id = ${applicationId}; PRAGMA user_version = ${version};`);
  db.close();
}

function makeTree(dir, version) {
  const file = path.join(dir, "tree", "server", "src", "gameStore", "shared-schema", "version.js");
  if (version !== null) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `"use strict";\nconst APPLICATION_ID = 0x45564744;\nconst SCHEMA_VERSION = ${version};\nmodule.exports = { APPLICATION_ID, SCHEMA_VERSION };\n`);
  }
  return path.join(dir, "tree");
}

test("sharedSchemaOf reads the version a tree writes; a legacy tree is version 0; a broken file throws", (t) => {
  const dir = tempDir(t);
  assert.deepEqual(worldLevel.sharedSchemaOf(makeTree(dir, 35)), { applicationId: 0x45564744, schemaVersion: 35 });
  assert.deepEqual(worldLevel.sharedSchemaOf(path.join(dir, "no-such-tree")), { applicationId: null, schemaVersion: 0 });
  const broken = makeTree(tempDir(t), 35);
  fs.writeFileSync(path.join(broken, "server/src/gameStore/shared-schema/version.js"), "module.exports = {};\n");
  assert.throws(() => worldLevel.sharedSchemaOf(broken), { code: "LU_SHARED_SCHEMA_UNREADABLE" });
});

test("checkWorldFormat: shared worlds need a tree that knows their schema; legacy worlds pass", (t) => {
  const dir = tempDir(t);
  const legacyWorld = makeWorld(dir);
  const shared = makeWorld(tempDir(t));
  markSharedWorld(shared);
  assert.equal(worldLevel.checkWorldFormat({ dbPath: legacyWorld, tree: makeTree(dir, null) }), null, "legacy world, legacy tree");
  assert.equal(worldLevel.checkWorldFormat({ dbPath: legacyWorld, tree: makeTree(dir, 35) }), null, "legacy world, shared tree: a conversion notice, not a refusal");
  assert.equal(worldLevel.checkWorldFormat({ dbPath: shared, tree: makeTree(dir, 35) }), null, "same schema");
  assert.equal(worldLevel.checkWorldFormat({ dbPath: shared, tree: makeTree(dir, 36) }), null, "newer tree");
  const none = worldLevel.checkWorldFormat({ dbPath: shared, tree: path.join(dir, "no-such-tree") });
  assert.equal(none.code, "WORLD_FORMAT_NEWER");
  assert.match(none.message, /only knows the older save format/);
  const older = worldLevel.checkWorldFormat({ dbPath: shared, tree: makeTree(tempDir(t), 34) });
  assert.equal(older.code, "WORLD_FORMAT_NEWER");
  assert.match(older.message, /up to schema 34/);
  assert.equal(worldLevel.checkWorldFormat({ dbPath: path.join(dir, "missing.sqlite"), tree: makeTree(dir, null) }), null, "no world");
  // an unrelated application id is not the shared schema
  const foreign = makeWorld(tempDir(t));
  markSharedWorld(foreign, 99, 12345);
  assert.equal(worldLevel.checkWorldFormat({ dbPath: foreign, tree: makeTree(dir, null) }), null);
});

test("checkWorldLevel (the server-start guard's check) refuses a shared-schema world this code does not know", (t) => {
  const dir = tempDir(t);
  const shared = makeWorld(dir);
  markSharedWorld(shared);
  const refused = worldLevel.checkWorldLevel({ dbPath: shared, codeLevel: 1, codeTree: makeTree(tempDir(t), null) });
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "world-newer", "the guard and restore already refuse on this reason");
  assert.equal(refused.formatCode, "WORLD_FORMAT_NEWER");
  assert.equal(worldLevel.checkWorldLevel({ dbPath: shared, codeLevel: 1, codeTree: makeTree(tempDir(t), 35) }).ok, true);
});
