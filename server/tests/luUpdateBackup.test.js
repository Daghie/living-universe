"use strict";

// b23 O3 package P2: `node tools/lu-update.js backup | list | verify`.
// Spec: docs/specs/b23-update-backup-restore-SPEC.md sections 4.3, 4.4 and 10 (P2 row).
//
// Every test builds a tiny fake install in a temp folder with node:sqlite: a world with two
// dummy tables and a fake `_persistence_owners`, and a fake market file. No real world or market
// is opened or copied, and no server is booted. P1's inventory and safety checks are injected as
// stubs that return exactly the frozen P1 shapes (.internal-tools/scratch/O3-P1-interface.md), so this
// file does not depend on P1's code.

const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { linkDir } = require("./helpers/luUpdateFakeInstall");
const { DatabaseSync } = require("node:sqlite");

const repoRoot = path.join(__dirname, "..", "..");
const backup = require(path.join(repoRoot, "tools", "lu-update", "backup.js"));

const WORLD = "_local/gameStore/gamestore.sqlite";
const MARKET = "externalservices/market-server/data/generated/market.sqlite";

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function abs(root, rel) {
  return path.join(root, ...rel.split("/"));
}

function writeFile(root, rel, content) {
  const file = abs(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

// The server's own schema for the lease table (sqliteStore.js ensurePersistenceSchema).
const OWNERS_DDL = `CREATE TABLE _persistence_owners (
  owner_role TEXT PRIMARY KEY,
  epoch INTEGER NOT NULL CHECK (epoch > 0),
  instance_id TEXT NOT NULL,
  active INTEGER NOT NULL CHECK (active IN (0, 1)),
  exclusive INTEGER NOT NULL DEFAULT 0 CHECK (exclusive IN (0, 1)),
  lease_expires_at INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  released_at TEXT
)`;

function makeWorld(file, { ownerRows = [] } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE characters (key TEXT PRIMARY KEY, json TEXT)");
  db.exec("CREATE TABLE items (key TEXT PRIMARY KEY, json TEXT)");
  db.exec(OWNERS_DDL);
  db.prepare("INSERT INTO characters VALUES (?, ?)").run("140000001", JSON.stringify({ name: "Pilot" }));
  for (const row of ownerRows) {
    db.prepare(
      `INSERT INTO _persistence_owners VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(row.role, row.epoch || 1, row.instance || "x", row.active, row.exclusive || 0,
      row.expires, new Date().toISOString(), row.released || null);
  }
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

function makeMarket(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, price REAL)");
  db.exec("CREATE TABLE wallets (id INTEGER PRIMARY KEY, balance REAL)");
  db.prepare("INSERT INTO orders VALUES (1, 12.5)").run();
  db.close();
}

// A fake full-tree LU install. `_local/sde` is a link to a donor folder, as on dev and owner trees.
function makeInstall(t, options = {}) {
  const root = tempDir(t, "lu-p2-install-");
  const donor = tempDir(t, "lu-p2-donor-");
  writeFile(donor, "sde/types.json", "{}");
  makeWorld(abs(root, WORLD), options);
  makeMarket(abs(root, MARKET));
  writeFile(root, "config/server.json", JSON.stringify({ network: { serverPort: 26000 } }));
  writeFile(root, "config/version.json", JSON.stringify({ evejsVersion: "261108.1", configSchemaVersion: 1 }));
  writeFile(root, "config/lu-version.json", JSON.stringify({ format: 1, bundle: 23, worldDataLevel: 0 }));
  writeFile(root, "_local/certs/server.pem", "-----BEGIN FAKE-----\n");
  writeFile(root, "_local/gameStore/manifest.json", "{\"ok\":true}");
  writeFile(root, "_local/evejs-linux-integrated-lu/install.json", "{}");
  fs.mkdirSync(abs(root, "_local"), { recursive: true });
  linkDir(path.join(donor, "sde"), abs(root, "_local/sde")); // a junction on Windows (#487)
  return { root, donor };
}

function entryFor(root, rel, category, extra = {}) {
  const file = abs(root, rel);
  const st = fs.lstatSync(file);
  const isLink = st.isSymbolicLink();
  return {
    path: rel,
    absPath: file,
    type: isLink ? "link" : "file",
    linkTarget: isLink ? fs.readlinkSync(file) : null,
    size: st.size,
    category,
    sqlite: null,
    sqliteMain: null,
    copyMethod: "copy",
    ...extra,
  };
}

// Builds a P1-shaped Inventory for the fake install by looking at what is on disk.
function stubInventory(root, opts = {}) {
  const entries = [];
  const add = (rel, category, extra) => {
    if (fs.existsSync(abs(root, rel)) || isLink(abs(root, rel))) entries.push(entryFor(root, rel, category, extra));
  };
  for (const db of [WORLD, MARKET]) {
    const category = db === WORLD ? "world" : "market";
    add(db, category, { sqlite: "main", copyMethod: "vacuum-into" });
    add(`${db}-wal`, category, { sqlite: "wal", sqliteMain: db, copyMethod: "skip-sidecar" });
    add(`${db}-shm`, category, { sqlite: "shm", sqliteMain: db, copyMethod: "skip-sidecar" });
  }
  add("config/server.json", "settings");
  add("_local/certs/server.pem", "certs");
  add("_local/gameStore/manifest.json", "store-marker");
  add("_local/evejs-linux-integrated-lu/install.json", "lu-records");
  if (opts.withLogs) add("_local/logs/server.log", "logs");
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const bytes = entries.reduce((sum, e) => sum + e.size, 0);
  return {
    installRoot: root,
    policyPath: abs(root, "tools/Updater/update-policy.json"),
    withLogs: Boolean(opts.withLogs),
    entries,
    excluded: [{ path: "node_modules", type: "dir", linkTarget: null, reason: "generated" }],
    reference: {
      entries: [{ path: "_local/sde", type: "link", linkTarget: fs.readlinkSync(abs(root, "_local/sde")) }],
      fingerprint: "ab".repeat(32),
      tables: 0,
    },
    marketDatabase: MARKET,
    worldDatabase: WORLD,
    totals: {
      files: entries.filter((e) => e.type === "file").length,
      links: entries.filter((e) => e.type === "link").length,
      bytes,
      sqliteBytes: bytes,
      estimateBytes: bytes,
      neededBytes: Math.ceil(bytes * 1.1),
    },
    warnings: [],
  };
}

function isLink(file) {
  try {
    return fs.lstatSync(file).isSymbolicLink();
  } catch {
    return false;
  }
}

function okShape() {
  return {
    shape: "integrated-lu", adapter: "full-tree", isGit: false, records: [],
    backupAllowed: true, updateAllowed: true, refusal: null,
  };
}

function deps(overrides = {}) {
  return {
    detectInstallShape: () => okShape(),
    buildInventory: (root, opts) => stubInventory(root, opts),
    checkServersStopped: async () => ({ ok: true, ports: [], leases: [], worldChecked: true, refusals: [] }),
    checkDiskSpace: (args) => ({
      ok: true,
      backup: { path: args.backupRoot, measuredAt: args.backupRoot, freeBytes: 1e12, neededBytes: args.neededBytes, ok: true },
      install: { path: args.installRoot, freeBytes: 1e12, neededBytes: 0, ok: true },
      sameDrive: true,
      refusals: [],
    }),
    ...overrides,
  };
}

function sha256(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

let clock = Date.UTC(2026, 10, 14, 8, 0, 0);
function nextNow() {
  clock += 60 * 1000;
  return new Date(clock);
}

async function take(root, options = {}) {
  return backup.createBackup(root, { now: nextNow(), deps: deps(options.depsOverrides), ...options });
}

function rows(file, sql) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

test("round trip: every copied file hashes equal to its manifest entry and verify passes", async (t) => {
  const { root } = makeInstall(t);
  const result = await take(root, { label: "before patch" });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  const dir = result.backup.path;
  assert.equal(path.dirname(dir), path.join(root, "_backup", "lu-data"));
  assert.match(path.basename(dir), /^\d{4}-\d{2}-\d{2}_\d{6}-manual$/);

  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  assert.equal(manifest.format, 1);
  assert.equal(manifest.kind, "manual");
  assert.equal(manifest.label, "before patch");
  assert.equal(manifest.pinned, false);
  assert.equal(manifest.installShape.shape, "integrated-lu");
  assert.equal(manifest.evejsVersion, "261108.1");
  assert.equal(manifest.configSchemaVersion, 1);
  assert.equal(manifest.luStamp.bundle, 23);
  assert.equal(manifest.referenceData.fingerprint, "ab".repeat(32));

  const files = manifest.entries.filter((e) => e.type === "file");
  assert.ok(files.length >= 6, "expected: files.length >= 6");
  for (const entry of files) {
    const copy = path.join(dir, "data", ...entry.path.split("/"));
    assert.equal(sha256(copy), entry.sha256, entry.path);
    assert.equal(fs.statSync(copy).size, entry.size, entry.path);
  }
  // Plain files are byte-equal to the install.
  for (const rel of ["config/server.json", "_local/certs/server.pem", "_local/gameStore/manifest.json"]) {
    assert.equal(sha256(path.join(dir, "data", ...rel.split("/"))), sha256(abs(root, rel)), rel);
  }
  // SQLite files are consistent copies with the same rows, made by VACUUM INTO.
  const worldEntry = manifest.entries.find((e) => e.path === WORLD);
  assert.equal(worldEntry.copyMethod, "vacuum-into");
  assert.deepEqual(worldEntry.sqlite.tables, ["_persistence_owners", "characters", "items"]);
  assert.deepEqual(rows(path.join(dir, "data", ...WORLD.split("/")), "SELECT key FROM characters"), [{ key: "140000001" }]);
  assert.deepEqual(rows(path.join(dir, "data", ...MARKET.split("/")), "SELECT price FROM orders"), [{ price: 12.5 }]);

  const verified = await backup.verifyBackup(dir);
  assert.equal(verified.ok, true, JSON.stringify(verified.problems));
  assert.equal(verified.problems.length, 0);
  assert.equal(verified.checked, files.length);
});

test("links are recorded with their target and never followed or copied", async (t) => {
  const { root, donor } = makeInstall(t);
  const result = await take(root);
  assert.equal(result.ok, true);
  const manifest = result.backup.manifest;
  const sde = manifest.referenceData.entries.find((e) => e.path === "_local/sde");
  assert.equal(sde.type, "link");
  assert.equal(sde.linkTarget, path.join(donor, "sde"));
  assert.equal(fs.existsSync(path.join(result.backup.path, "data", "_local", "sde")), false);
});

test("a corrupted file in the backup is caught by verify and named", async (t) => {
  const { root } = makeInstall(t);
  const result = await take(root);
  const dir = result.backup.path;
  const pem = path.join(dir, "data", "_local", "certs", "server.pem");
  fs.writeFileSync(pem, "tampered\n");
  const world = path.join(dir, "data", ...WORLD.split("/"));
  const bytes = fs.readFileSync(world);
  bytes[bytes.length - 10] ^= 0xff;
  fs.writeFileSync(world, bytes);

  const verified = await backup.verifyBackup(dir);
  assert.equal(verified.ok, false);
  const bad = verified.problems.map((p) => p.path).sort();
  assert.deepEqual(bad, ["_local/certs/server.pem", WORLD].sort());
  // The failure is recorded, so list shows the backup as not verified.
  const listed = backup.listBackups(root).find((b) => b.name === path.basename(dir));
  assert.equal(listed.verified, false);
});

test("a missing file in the backup is caught by verify", async (t) => {
  const { root } = makeInstall(t);
  const result = await take(root);
  fs.rmSync(path.join(result.backup.path, "data", "config", "server.json"));
  const verified = await backup.verifyBackup(result.backup.path);
  assert.equal(verified.ok, false);
  assert.equal(verified.problems[0].path, "config/server.json");
  assert.match(verified.problems[0].problem, /missing/i);
});

test("a folder without a finished manifest is refused by verify and readManifest, and listed as incomplete", async (t) => {
  const { root } = makeInstall(t);
  const result = await take(root);
  fs.rmSync(path.join(result.backup.path, "manifest.json"));

  const read = backup.readManifest(result.backup.path);
  assert.equal(read.ok, false);
  assert.equal(read.refusals[0].code, "NO_MANIFEST");
  assert.equal(read.refusals[0].nothingChanged, true);
  assert.ok(read.refusals[0].next, "expected: read.refusals[0].next");

  const verified = await backup.verifyBackup(result.backup.path);
  assert.equal(verified.ok, false);
  assert.equal(verified.refusals[0].code, "NO_MANIFEST");

  const listed = backup.listBackups(root).find((b) => b.name === path.basename(result.backup.path));
  assert.equal(listed.complete, false);

  // A half-written manifest is no better than none.
  fs.writeFileSync(path.join(result.backup.path, "manifest.json"), "{\"format\":1,");
  assert.equal(backup.readManifest(result.backup.path).refusals[0].code, "MANIFEST_UNREADABLE");
});

test("the manifest is written last: a failure while copying leaves no backup behind", async (t) => {
  const { root } = makeInstall(t);
  const failing = deps({
    buildInventory: (r, o) => {
      const inv = stubInventory(r, o);
      // A file that vanishes between the inventory and the copy.
      inv.entries.push({ ...inv.entries.find((e) => e.path === "config/server.json"), path: "config/gone.json", absPath: abs(r, "config/gone.json") });
      return inv;
    },
  });
  const result = await backup.createBackup(root, { now: nextNow(), deps: failing });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "BACKUP_FAILED");
  assert.equal(result.refusals[0].nothingChanged, true);
  // No backup folder left. Since real-machine test #2 a run that made _backup/lu-data itself removes
  // it again when empty, so a missing folder is the same "nothing left" this checks.
  const dir = path.join(root, "_backup", "lu-data");
  const left = fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.startsWith(".")) : [];
  assert.deepEqual(left, []);
  // The run released its lease on the world even though it failed.
  const lease = rows(abs(root, WORLD), "SELECT active FROM _persistence_owners WHERE owner_role = 'maintenance'");
  assert.deepEqual(lease, [{ active: 0 }]);
});

test("the tool's own maintenance lease is held during the copy, inactive in the copy, and released after", async (t) => {
  const { root } = makeInstall(t);
  let seenDuringRun = null;
  const result = await take(root, {
    onStep: (step) => {
      if (step === "copied" && seenDuringRun === null) {
        seenDuringRun = rows(abs(root, WORLD), "SELECT active, exclusive FROM _persistence_owners WHERE owner_role = 'maintenance'");
      }
    },
  });
  assert.equal(result.ok, true);
  assert.deepEqual(seenDuringRun, [{ active: 1, exclusive: 1 }]);

  const copy = path.join(result.backup.path, "data", ...WORLD.split("/"));
  const inCopy = rows(copy, "SELECT active, lease_expires_at, released_at FROM _persistence_owners WHERE owner_role = 'maintenance'");
  assert.equal(inCopy.length, 1);
  assert.equal(inCopy[0].active, 0);
  assert.equal(inCopy[0].lease_expires_at, 0);
  assert.ok(inCopy[0].released_at, "expected: inCopy[0].released_at");
  assert.equal(result.backup.manifest.entries.find((e) => e.path === WORLD).leaseReleasedInCopy, true);

  const inWorld = rows(abs(root, WORLD), "SELECT active, lease_expires_at FROM _persistence_owners WHERE owner_role = 'maintenance'");
  assert.deepEqual(inWorld, [{ active: 0, lease_expires_at: 0 }]);
});

test("a live lease that appears after the port check refuses the run and changes nothing", async (t) => {
  const { root } = makeInstall(t, {
    ownerRows: [{ role: "standalone", active: 1, expires: Date.now() + 120000 }],
  });
  const result = await take(root);
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "LEASE_ACTIVE");
  assert.ok(result.refusals[0].details.waitMs > 0, "expected: result.refusals[0].details.waitMs > 0");
  // Nothing left: no backup folder in _backup/lu-data, or (since real-machine test #2) no
  // _backup/lu-data at all when this run made it.
  const dir = path.join(root, "_backup", "lu-data");
  assert.equal(fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.startsWith(".")).length : 0, 0, "no backup folder left");
  const lease = rows(abs(root, WORLD), "SELECT owner_role FROM _persistence_owners ORDER BY owner_role");
  assert.deepEqual(lease, [{ owner_role: "standalone" }]);
});

test("an expired lease does not block the run", async (t) => {
  const { root } = makeInstall(t, {
    ownerRows: [{ role: "standalone", active: 1, expires: Date.now() - 1000 }],
  });
  const result = await take(root);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
});

test("a backup cannot revive its expired lease after a world writer takes over", async (t) => {
  const { root } = makeInstall(t);
  const world = abs(root, WORLD);
  let now = Date.now();
  const lease = backup.acquireMaintenanceLease(world, { leaseMs: 1_000, now: () => now });
  assert.equal(lease.ok, true);
  try {
    now += 1_000;
    const db = new DatabaseSync(world);
    try {
      db.prepare("INSERT INTO _persistence_owners VALUES ('world', 1, 'new-world-writer', 1, 0, ?, ?, NULL)")
        .run(now + 60_000, new Date(now).toISOString());
    } finally {
      db.close();
    }
    const select = "SELECT owner_role, instance_id, active, lease_expires_at FROM _persistence_owners ORDER BY owner_role";
    const owners = rows(world, select);
    const result = await take(root, { lease });
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "BACKUP_FAILED");
    assert.equal(result.refusals[0].details.errorCode, "PERSISTENCE_OWNER_STALE");
    assert.deepEqual(rows(world, select), owners, "the expired lease was not revived and the new owner was untouched");
    assert.equal(fs.existsSync(abs(root, "_backup/lu-data")), false);
  } finally {
    lease.release();
  }
});

test("a changed maintenance owner after SQLite copies refuses to publish the backup", async (t) => {
  const { root } = makeInstall(t);
  const world = abs(root, WORLD);
  let successor;
  try {
    const result = await take(root, {
      onStep(step) {
        if (step !== "copied") return;
        const db = new DatabaseSync(world);
        try {
          db.exec("UPDATE _persistence_owners SET lease_expires_at = 0 WHERE owner_role = 'maintenance'");
        } finally {
          db.close();
        }
        successor = backup.acquireMaintenanceLease(world);
        assert.equal(successor.ok, true);
      },
    });
    assert.ok(successor?.ok);
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "BACKUP_FAILED");
    assert.equal(result.refusals[0].details.errorCode, "PERSISTENCE_OWNER_STALE");
    const owners = rows(world, "SELECT instance_id, active FROM _persistence_owners WHERE owner_role = 'maintenance'");
    assert.deepEqual(owners, [{ instance_id: successor.instanceId, active: 1 }]);
    assert.equal(fs.existsSync(abs(root, "_backup/lu-data")), false);
  } finally {
    if (successor?.ok) successor.release();
  }
});

function competingMarketWriter(file) {
  const script = `
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(process.argv[1]);
    try {
      db.exec('BEGIN IMMEDIATE; UPDATE orders SET price=99 WHERE id=1; COMMIT');
      console.log('committed');
    } catch (error) {
      if (error.errcode !== 5) throw error;
      console.log('busy');
    } finally { db.close(); }`;
  const run = spawnSync(process.execPath, ["-e", script, file], { encoding: "utf8", windowsHide: true, timeout: 10_000 });
  assert.equal(run.status, 0, run.error?.message || run.stderr);
  return run.stdout.trim();
}

for (const mode of ["WAL", "DELETE"]) {
  test(`holds the ${mode} Market writer fence from before copying through the manifest`, async (t) => {
    const { root } = makeInstall(t);
    const file = abs(root, MARKET);
    const db = new DatabaseSync(file);
    const observed = [];
    try {
      db.exec(`PRAGMA journal_mode=${mode}; PRAGMA wal_autocheckpoint=0; UPDATE orders SET price=21 WHERE id=1`);
      if (mode === "WAL") assert.ok(fs.statSync(`${file}-wal`).size > 0);
      const before = fs.statSync(file, { bigint: true });
      const result = await take(root, { onStep(step, info) {
        if (!["leased", "copied", "manifest"].includes(step)) return;
        assert.equal(competingMarketWriter(file), "busy");
        if (step === "manifest") assert.ok(fs.existsSync(path.join(info.path, backup.MANIFEST_FILE)));
        observed.push(step);
      } });
      assert.equal(result.ok, true, JSON.stringify(result.refusals));
      assert.deepEqual(observed, ["leased", "copied", "manifest"]);
      const copy = abs(path.join(result.backup.path, "data"), MARKET);
      assert.equal(competingMarketWriter(file), "committed");
      assert.deepEqual(rows(copy, "SELECT price FROM orders WHERE id=1"), [{ price: 21 }]);
      assert.deepEqual(rows(file, "SELECT price FROM orders WHERE id=1"), [{ price: 99 }]);
      assert.equal(db.prepare("PRAGMA journal_mode").get().journal_mode, mode.toLowerCase());
      assert.equal(fs.statSync(file, { bigint: true }).ino, before.ino);
    } finally { db.close(); }
  });
}

test("a busy Market refuses before any copy and a copy error releases the Market writer", async (t) => {
  const { root } = makeInstall(t);
  const file = abs(root, MARKET);
  const db = new DatabaseSync(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    const steps = [];
    const result = await take(root, { onStep: step => steps.push(step) });
    assert.equal(result.refusals[0].code, "MARKET_DATABASE_BUSY");
    assert.deepEqual(steps, ["checked"]);
    assert.deepEqual(backup.listBackups(root), []);
  } finally { db.exec("ROLLBACK"); db.close(); }

  const failed = await take(root, { onStep(step) {
    if (step === "copied") throw new Error("injected failure before the manifest");
  } });
  assert.equal(failed.refusals[0].code, "BACKUP_FAILED");
  assert.deepEqual(backup.listBackups(root), []);
  assert.equal(competingMarketWriter(file), "committed");
});

test("the configured custom Market path is used and a missing one never creates a file", async (t) => {
  const F = require("./helpers/luUpdateP5Fakes");
  const inventory = require(path.join(repoRoot, "tools", "lu-update", "inventory.js"));
  const root = F.makeInstall(t);
  const market = "externalservices/market-server/data/custom market.db";
  const realDeps = { ...inventory, checkServersStopped: async () => ({ ok: true }) };
  fs.unlinkSync(abs(root, MARKET));
  const withoutMarket = await take(root, { deps: realDeps });
  assert.equal(withoutMarket.ok, true, JSON.stringify(withoutMarket.refusals));
  assert.equal(withoutMarket.backup.manifest.marketDatabase, null);

  writeFile(root, "externalservices/market-server/config/market-server.local.toml", '[storage]\ndatabase_path = "data/custom market.db"\n');
  const missing = await take(root, { deps: realDeps });
  assert.equal(missing.refusals[0].code, "MARKET_DATABASE_PATH");
  assert.equal(fs.existsSync(abs(root, market)), false);
  assert.equal(backup.listBackups(root).length, 1);

  makeMarket(abs(root, market));
  const db = new DatabaseSync(abs(root, market));
  try {
    db.exec("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; UPDATE orders SET price=21 WHERE id=1");
    const result = await take(root, { deps: realDeps });
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    assert.equal(result.backup.manifest.marketDatabase, market);
    const copy = abs(path.join(result.backup.path, "data"), market);
    assert.deepEqual(rows(copy, "SELECT price FROM orders WHERE id=1"), [{ price: 21 }]);
    assert.equal(fs.existsSync(`${copy}-wal`), false);
    assert.equal(fs.existsSync(`${copy}-shm`), false);
  } finally { db.close(); }
});

test("a configured Market path through a junction is refused before writing the donor database", async (t) => {
  const F = require("./helpers/luUpdateP5Fakes");
  const inventory = require(path.join(repoRoot, "tools", "lu-update", "inventory.js"));
  const root = F.makeInstall(t);
  const donor = tempDir(t, "lu-p2-market-donor-");
  const file = path.join(donor, "market.sqlite");
  makeMarket(file);
  linkDir(donor, abs(root, "externalservices/market-server/linked-market"));
  writeFile(root, "externalservices/market-server/config/market-server.local.toml", '[storage]\ndatabase_path = "linked-market/market.sqlite"\n');
  const before = sha256(file);
  const result = await take(root, { deps: { ...inventory, checkServersStopped: async () => ({ ok: true }) } });
  assert.equal(result.refusals[0].code, "MARKET_DATABASE_PATH");
  assert.equal(sha256(file), before);
  assert.deepEqual(fs.readdirSync(donor), ["market.sqlite"]);
  assert.deepEqual(backup.listBackups(root), []);
});

test("a change that lives only in the -wal file is present in the copy", async (t) => {
  const { root } = makeInstall(t);
  const writer = new DatabaseSync(abs(root, WORLD));
  // Close before tempDir's earlier after hook removes the Windows fixture.
  try {
    writer.exec("PRAGMA wal_autocheckpoint = 0");
    writer.prepare("INSERT INTO characters VALUES (?, ?)").run("140000002", JSON.stringify({ name: "WalOnly" }));
    assert.ok(fs.statSync(abs(root, `${WORLD}-wal`)).size > 0, "the change must still be in the -wal file");

    const result = await take(root);
    assert.equal(result.ok, true, JSON.stringify(result.refusals));
    const copy = path.join(result.backup.path, "data", ...WORLD.split("/"));
    const keys = rows(copy, "SELECT key FROM characters ORDER BY key").map((r) => r.key);
    assert.deepEqual(keys, ["140000001", "140000002"]);
    // The sidecars are never copied alone.
    assert.equal(fs.existsSync(`${copy}-wal`), false);
    assert.equal(fs.existsSync(`${copy}-shm`), false);
    const excluded = result.backup.manifest.excluded.find((e) => e.path === `${WORLD}-wal`);
    assert.equal(excluded.reason, "sqlite-sidecar");
  } finally {
    writer.close();
  }
});

// Owner rule (14 Nov 2026): keep the 2 newest pre-update and the 2 newest pre-restore backups;
// manual and pinned backups are never removed; every removal is named with its size and logged.
test("pruning keeps the 2 newest pre-update and 2 newest pre-restore; manual and pinned stay", async (t) => {
  const { root } = makeInstall(t);
  const manual = [];
  for (let i = 0; i < 3; i += 1) manual.push((await take(root, { kind: "manual" })).backup.name);
  const pinned = (await take(root, { kind: "pre-update", pinned: true })).backup.name;
  const pre = { "pre-update": [], "pre-restore": [] };
  const removed = [];
  for (let i = 0; i < 8; i += 1) {
    const kind = i % 2 ? "pre-restore" : "pre-update";
    const r = await take(root, { kind });
    assert.equal(r.ok, true);
    pre[kind].push(r.backup.name);
    removed.push(...r.pruned.removedItems);
  }
  const names = backup.listBackups(root).map((b) => b.name);
  for (const m of manual) assert.ok(names.includes(m), `manual ${m} kept`);
  assert.ok(names.includes(pinned), "pinned pre-update kept");
  for (const kind of Object.keys(pre)) {
    for (const old of pre[kind].slice(0, -2)) assert.ok(!names.includes(old), `${old} pruned`);
    for (const kept of pre[kind].slice(-2)) assert.ok(names.includes(kept), `${kept} kept`);
  }
  assert.equal(names.length, 3 + 1 + 2 + 2);
  // Every removal is named with its size, on screen and in update.log.
  assert.deepEqual(removed.map((r) => r.name).sort(), [...pre["pre-update"].slice(0, -2), ...pre["pre-restore"].slice(0, -2)].sort());
  for (const r of removed) assert.ok(r.sizeBytes > 0, `${r.name} has a size`);
  const log = fs.readFileSync(path.join(root, "_backup", "lu-data", "update.log"), "utf8");
  for (const r of removed) {
    const line = backup.removalLines({ removedItems: [r] })[0];
    assert.match(line, new RegExp(`${r.name} \\(\\d+\\.\\d MB\\)`));
    assert.ok(log.includes(line), `update.log names ${r.name}`);
  }
});

test("a removed backup's size is its whole folder, program/ and modules/ included", async (t) => {
  const { root } = makeInstall(t);
  const first = (await take(root, { kind: "pre-update", prune: false })).backup;
  writeFile(first.path, "program/big.bin", "z".repeat(3 * 1024 * 1024));
  for (let i = 0; i < 2; i += 1) await take(root, { kind: "pre-update", prune: false });
  const result = backup.pruneBackups(path.join(root, "_backup", "lu-data"));
  const gone = result.removedItems.find((r) => r.name === first.name);
  assert.ok(gone && gone.sizeBytes >= 3 * 1024 * 1024, JSON.stringify(result.removedItems));
});

test("the second folder is only pruned after a copy reached it", async (t) => {
  const { root } = makeInstall(t);
  const second = tempDir(t, "lu-p2-second-only-copy-");
  assert.equal(backup.writeSettings(root, { secondBackupFolder: second }).ok, true);
  for (let i = 0; i < 3; i += 1) await take(root, { kind: "pre-update", prune: false });
  const before = fs.readdirSync(second).filter((n) => !n.startsWith(".")).sort();
  backup.pruneInstall(root, {});
  assert.deepEqual(fs.readdirSync(second).filter((n) => !n.startsWith(".")).sort(), before, "no copy this run: second folder untouched");
});

test("the keep rule counts only unpinned backups: a pinned pre-update never uses one of the 2 places", async (t) => {
  const { root } = makeInstall(t);
  const pinned = (await take(root, { kind: "pre-update", pinned: true })).backup.name;
  const later = [];
  for (let i = 0; i < 3; i += 1) later.push((await take(root, { kind: "pre-update" })).backup.name);
  const names = backup.listBackups(root).map((b) => b.name);
  assert.deepEqual(names.sort(), [pinned, ...later.slice(1)].sort());
});

test("the second backup folder follows the same keep rule, and its removals are named too", async (t) => {
  const { root } = makeInstall(t);
  const second = tempDir(t, "lu-p2-second-keep-");
  assert.equal(backup.writeSettings(root, { secondBackupFolder: second }).ok, true);
  const manual = (await take(root, { kind: "manual" })).backup.name;
  const made = [];
  const removed = [];
  for (let i = 0; i < 4; i += 1) {
    const r = await take(root, { kind: "pre-update" });
    assert.equal(r.secondCopy.ok, true);
    made.push(r.backup.name);
    removed.push(...r.pruned.removedItems);
  }
  const inSecond = fs.readdirSync(second).filter((n) => !n.startsWith(".") && n !== "update.log").sort();
  assert.deepEqual(inSecond, [manual, ...made.slice(-2)].sort());
  const fromSecond = removed.filter((r) => r.location === "second").map((r) => r.name).sort();
  assert.deepEqual(fromSecond, made.slice(0, 2).sort());
  assert.ok(backup.removalLines({ removedItems: removed.filter((r) => r.location === "second") })
    .every((l) => l.includes("second folder")));
});

test("pruning never removes the newest verified backup and names what it removed", async (t) => {
  const { root } = makeInstall(t);
  const made = [];
  for (let i = 0; i < 3; i += 1) made.push((await take(root, { kind: "pre-update", prune: false })).backup);
  // The two newest fail verify; the oldest one is the newest verified backup.
  for (const b of made.slice(1)) {
    fs.writeFileSync(path.join(b.path, "data", "config", "server.json"), "bad");
    await backup.verifyBackup(b.path);
  }
  const result = backup.pruneBackups(path.join(root, "_backup", "lu-data"), { keep: { "pre-update": 1, "pre-restore": 1 } });
  assert.deepEqual(result.removed, [made[1].name]);
  assert.ok(fs.existsSync(made[0].path), "newest verified kept");
  assert.ok(fs.existsSync(made[2].path), "newest automatic kept");
});

test("pruning leaves unfinished folders alone", async (t) => {
  const { root } = makeInstall(t);
  const half = path.join(root, "_backup", "lu-data", "2020-01-01_000000-pre-update");
  fs.mkdirSync(path.join(half, "data"), { recursive: true });
  for (let i = 0; i < 6; i += 1) await take(root, { kind: "pre-update" });
  assert.ok(fs.existsSync(half), "expected: fs.existsSync(half)");
});

test("a second folder shared by two installs: each install prunes only its own backups there", async (t) => {
  const a = makeInstall(t).root;
  const b = makeInstall(t).root;
  const second = tempDir(t, "lu-p2-second-shared-");
  for (const root of [a, b]) assert.equal(backup.writeSettings(root, { secondBackupFolder: second }).ok, true);
  const fromB = [];
  for (let i = 0; i < 2; i += 1) fromB.push((await take(b, { kind: "pre-update" })).backup.name);
  const fromA = [];
  for (let i = 0; i < 4; i += 1) fromA.push((await take(a, { kind: "pre-update" })).backup.name);
  const inSecond = fs.readdirSync(second).filter((n) => !n.startsWith(".") && n !== "update.log");
  for (const n of fromB) assert.ok(inSecond.includes(n), `install B's ${n} is not install A's to prune`);
  for (const n of fromA.slice(0, 2)) assert.ok(!inSecond.includes(n), `${n} pruned`);
  for (const n of fromA.slice(2)) assert.ok(inSecond.includes(n), `${n} kept`);
});

test("prune --unfinished names each unfinished folder with its size, asks, and removes only on yes", async (t) => {
  const { root } = makeInstall(t);
  const second = tempDir(t, "lu-p2-second-unf-");
  assert.equal(backup.writeSettings(root, { secondBackupFolder: second }).ok, true);
  const good = (await take(root, { kind: "manual" })).backup.name;
  const half = path.join(root, "_backup", "lu-data", "2020-01-01_000000-pre-update");
  writeFile(half, "data/config/server.json", "x".repeat(2048));
  const halfSecond = path.join(second, "2020-01-02_000000-manual");
  writeFile(halfSecond, "data/a.bin", "y".repeat(1024));
  const cli = require(path.join(repoRoot, "tools", "lu-update.js"));

  let asked = null;
  const out = [];
  assert.equal(await cli.main(["prune", "--unfinished", "--install", root],
    { write: (s) => out.push(s), interactive: true, ask: async (q) => { asked = q; return "n"; } }), 2);
  let text = out.join("");
  assert.match(text, /2020-01-01_000000-pre-update \(0\.0 MB\)/, "named with size");
  assert.match(text, /Left alone: 2020-01-02_000000-manual \(0\.0 MB\) in the second folder; it may belong to another install/);
  assert.match(asked, /y\/n/);
  assert.match(text, /Nothing was changed\./);
  assert.ok(fs.existsSync(half) && fs.existsSync(halfSecond), "n removes nothing");

  out.length = 0;
  assert.equal(await cli.main(["prune", "--unfinished", "--install", root],
    { write: (s) => out.push(s), interactive: true, ask: async () => "y" }), 0);
  text = out.join("");
  assert.equal(fs.existsSync(half), false);
  assert.equal(fs.existsSync(halfSecond), true, "a second-folder leftover is only named: another install may be writing it");
  assert.ok(backup.listBackups(root).some((b) => b.name === good), "finished backups untouched");
  assert.match(text, /Removed unfinished backup 2020-01-01_000000-pre-update \(0\.0 MB\)/);
  const log = fs.readFileSync(path.join(root, "_backup", "lu-data", "update.log"), "utf8");
  assert.match(log, /Removed unfinished backup 2020-01-01_000000-pre-update/);
  assert.doesNotMatch(log, /Removed unfinished backup 2020-01-02_000000-manual/);

  out.length = 0;
  assert.equal(await cli.main(["prune", "--unfinished", "--install", root], { write: (s) => out.push(s), interactive: false }), 0);
  assert.match(out.join(""), /No unfinished backup folders to remove in this install/);
  assert.match(out.join(""), /Left alone: 2020-01-02_000000-manual/);
});

test("prune --unfinished without a terminal needs --yes, and plain prune is refused", async (t) => {
  const { root } = makeInstall(t);
  const half = path.join(root, "_backup", "lu-data", "2020-01-01_000000-pre-update");
  writeFile(half, "data/x", "x");
  const cli = require(path.join(repoRoot, "tools", "lu-update.js"));
  const out = [];
  assert.equal(await cli.main(["prune", "--unfinished", "--install", root], { write: (s) => out.push(s), interactive: false }), 2);
  assert.ok(fs.existsSync(half), "expected: fs.existsSync(half)");
  assert.equal(await cli.main(["prune", "--install", root], { write: (s) => out.push(s), interactive: false }), 2);
  assert.ok(fs.existsSync(half), "expected: fs.existsSync(half)");
  assert.equal(await cli.main(["prune", "--unfinished", "--yes", "--install", root], { write: (s) => out.push(s), interactive: false }), 0);
  assert.equal(fs.existsSync(half), false);
});

test("the space report gives the backup folder size and free space, and warns above half of it with the names that would go", async (t) => {
  const { root } = makeInstall(t);
  const made = [];
  for (let i = 0; i < 3; i += 1) made.push((await take(root, { kind: "pre-update", prune: false })).backup);
  const plenty = backup.spaceReport(root, { freeBytes: () => 1e12 });
  assert.ok(plenty.backupBytes > 0, "expected: plenty.backupBytes > 0");
  assert.equal(plenty.freeBytes, 1e12);
  assert.equal(plenty.warn, false);
  assert.match(plenty.lines[0], /Backup folder: \d+\.\d MB/);
  assert.match(plenty.lines[0], /free disk space: 953674\.3 MB/);
  const tight = backup.spaceReport(root, { freeBytes: () => plenty.backupBytes });
  assert.equal(tight.warn, true);
  const text = tight.lines.join("\n");
  assert.match(text, /more than half of the free disk space/);
  assert.ok(text.includes(made[0].name), "names the backup the keep rule removes next");
  assert.ok(!text.includes(made[2].name), "expected: !text.includes(made[2].name)");
  // With a new pre-update coming (the update plan), one more would go after confirm-update.
  const plan = backup.spaceReport(root, { freeBytes: () => plenty.backupBytes, comingKind: "pre-update" });
  assert.ok(plan.wouldGo.map((b) => b.name).includes(made[1].name), "expected: plan.wouldGo.map((b) => b.name).includes(made[1].name)");
  assert.ok(fs.existsSync(made[0].path), "a report removes nothing");
});

test("backup and status print removals and the space lines", async (t) => {
  const { root } = makeInstall(t);
  const cli = require(path.join(repoRoot, "tools", "lu-update.js"));
  for (let i = 0; i < 3; i += 1) await take(root, { kind: "pre-update", prune: false });
  const oldest = backup.listBackups(root).at(-1);
  const said = [];
  assert.equal(await cli.main(["backup", "--install", root], { write: (s) => said.push(s), updateDeps: undefined, backupDeps: deps() }), 0, said.join(""));
  assert.equal(fs.existsSync(oldest.path), false);
  assert.match(said.join(""), new RegExp(`Removed old backup ${oldest.name} \\(\\d+\\.\\d MB\\)`));
  const out = [];
  assert.equal(await cli.main(["status", "--install", root], { write: (s) => out.push(s) }), 0);
  assert.match(out.join(""), /Backup folder: \d+\.\d MB .*free disk space/);
  const json = [];
  assert.equal(await cli.main(["status", "--json", "--install", root], { write: (s) => json.push(s) }), 0);
  const parsed = JSON.parse(json.join(""));
  assert.ok(parsed.space && parsed.space.backupBytes > 0, "expected: parsed.space && parsed.space.backupBytes > 0");
});

test("setPinned pins and unpins a backup", async (t) => {
  const { root } = makeInstall(t);
  const r = await take(root, { kind: "pre-update", pinned: true });
  assert.equal(backup.listBackups(root)[0].pinned, true);
  assert.equal(backup.setPinned(r.backup.path, false).ok, true);
  assert.equal(backup.listBackups(root)[0].pinned, false);
  assert.equal((await backup.verifyBackup(r.backup.path)).ok, true);
});

test("list shows date, kind, versions, size, verified and pinned, newest first", async (t) => {
  const { root } = makeInstall(t);
  await take(root, { kind: "manual", label: "a" });
  await take(root, { kind: "pre-update", pinned: true });
  const list = backup.listBackups(root);
  assert.equal(list.length, 2);
  assert.equal(list[0].kind, "pre-update");
  assert.equal(list[1].kind, "manual");
  assert.equal(list[1].label, "a");
  for (const item of list) {
    assert.equal(item.complete, true);
    assert.equal(item.verified, true);
    assert.equal(item.location, "primary");
    assert.equal(item.evejsVersion, "261108.1");
    assert.equal(item.luBundle, 23);
    assert.ok(item.sizeBytes > 0, "expected: item.sizeBytes > 0");
    assert.ok(item.createdAt, "expected: item.createdAt");
  }
  assert.equal(list[0].pinned, true);
});

test("backups go inside the install by default and are also copied to the second folder when set (D3)", async (t) => {
  const { root } = makeInstall(t);
  const second = tempDir(t, "lu-p2-second-");
  assert.equal(backup.writeSettings(root, { secondBackupFolder: second }).ok, true);
  assert.equal(backup.readSettings(root).secondBackupFolder, second);

  const result = await take(root);
  assert.equal(result.ok, true);
  assert.equal(result.secondCopy.ok, true);
  const copy = path.join(second, result.backup.name);
  assert.equal(result.secondCopy.path, copy);
  assert.equal((await backup.verifyBackup(copy)).ok, true);

  const list = backup.listBackups(root);
  assert.deepEqual(list.map((b) => b.location).sort(), ["primary", "second"]);
});

test("an unreachable second folder does not lose the main backup but is reported", async (t) => {
  const { root } = makeInstall(t);
  const blocker = writeFile(tempDir(t, "lu-p2-block-"), "file", "x");
  const result = await take(root, { secondFolder: path.join(blocker, "sub") });
  assert.equal(result.ok, true);
  assert.equal(result.secondCopy.ok, false);
  assert.ok(result.warnings.some((w) => /second/i.test(w)), "expected: result.warnings.some((w) => /second/i.test(w))");
  assert.equal((await backup.verifyBackup(result.backup.path)).ok, true);
});

test("refusals from the shape, server and disk checks stop the run before anything is written", async (t) => {
  const { root } = makeInstall(t);
  const refusal = (code) => ({ code, message: code, nothingChanged: true, next: "x", details: {} });
  const cases = [
    { detectInstallShape: () => ({ ...okShape(), shape: "unknown", backupAllowed: false, refusal: refusal("UNKNOWN_SHAPE") }) },
    { checkServersStopped: async () => ({ ok: false, ports: [], leases: [], worldChecked: true, refusals: [refusal("MARKET_PORT_OPEN")] }) },
    { checkDiskSpace: () => ({ ok: false, refusals: [refusal("LOW_DISK_BACKUP")] }) },
  ];
  const codes = [];
  for (const override of cases) {
    const result = await backup.createBackup(root, { now: nextNow(), deps: deps(override) });
    assert.equal(result.ok, false);
    codes.push(result.refusals[0].code);
  }
  assert.deepEqual(codes, ["UNKNOWN_SHAPE", "MARKET_PORT_OPEN", "LOW_DISK_BACKUP"]);
  const dir = path.join(root, "_backup", "lu-data");
  assert.deepEqual(fs.existsSync(dir) ? fs.readdirSync(dir).filter((n) => !n.startsWith(".")) : [], []);
  assert.deepEqual(rows(abs(root, WORLD), "SELECT owner_role FROM _persistence_owners"), []);
});

test("one run at a time: a held run lock refuses, a stale one from a dead process is cleared", async (t) => {
  const { root } = makeInstall(t);
  const lock = backup.acquireRunLock(root, { command: "test" });
  assert.equal(lock.ok, true);
  const refused = await take(root);
  assert.equal(refused.ok, false);
  assert.equal(refused.refusals[0].code, "RUN_IN_PROGRESS");
  lock.release();

  const lockFile = backup.runLockPath(root);
  fs.mkdirSync(path.dirname(lockFile), { recursive: true }); // release() removed the empty folder it made (#2)
  fs.writeFileSync(lockFile, JSON.stringify({ pid: 2 ** 22 + 12345, host: os.hostname(), startedAt: new Date().toISOString() }));
  const result = await take(root);
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(fs.existsSync(lockFile), false);
});

test("stale run-lock recovery rereads the owner before removing the marker", (t) => {
  const root = tempDir(t, "lu-lock-race-");
  const lock = backup.runLockPath(root);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const host = os.hostname();
  fs.writeFileSync(lock, JSON.stringify({ host, pid: 2 ** 22 + 12345 }));
  const replacement = JSON.stringify({ host, pid: process.pid, command: "second update" });
  const read = fs.readFileSync;
  let replaced = false;
  t.mock.method(fs, "readFileSync", (file, ...args) => {
    const bytes = read(file, ...args);
    if (file === lock && !replaced) {
      replaced = true;
      fs.unlinkSync(lock);
      fs.writeFileSync(lock, replacement, { flag: "wx" });
    }
    return bytes;
  });
  const refused = backup.acquireRunLock(root);
  assert(replaced);
  assert.equal(refused.refusals[0].code, "RUN_IN_PROGRESS");
  assert.equal(read(lock, "utf8"), replacement);
});

test("only one native caller may reclaim a stale run lock at a time", (t) => {
  const root = tempDir(t, "lu-reclaim-busy-");
  const lock = backup.runLockPath(root);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const stale = JSON.stringify({ host: os.hostname(), pid: 2 ** 22 + 12345 });
  fs.writeFileSync(lock, stale);
  const guard = new DatabaseSync(`${lock}.reclaim.sqlite`);
  try {
    guard.exec("PRAGMA journal_mode=MEMORY; BEGIN IMMEDIATE");
    const refused = backup.acquireRunLock(root);
    assert.equal(refused.refusals[0].code, "RUN_IN_PROGRESS");
    assert.equal(fs.readFileSync(lock, "utf8"), stale);
  } finally { guard.close(); }
  const acquired = backup.acquireRunLock(root);
  assert.equal(acquired.ok, true);
  acquired.release();
  assert.equal(fs.existsSync(lock), false);
  assert.equal(fs.statSync(`${lock}.reclaim.sqlite`).size, 0);
});

test("logs are copied only with --with-logs", async (t) => {
  const { root } = makeInstall(t);
  writeFile(root, "_local/logs/server.log", "log line\n");
  const without = await take(root);
  assert.ok(!without.backup.manifest.entries.some((e) => e.path === "_local/logs/server.log"), "expected: !without.backup.manifest.entries.some((e) => e.path === \"_local/logs/server.log\")");
  const withLogs = await take(root, { withLogs: true });
  assert.equal(withLogs.backup.manifest.withLogs, true);
  assert.ok(withLogs.backup.manifest.entries.some((e) => e.path === "_local/logs/server.log"), "expected: withLogs.backup.manifest.entries.some((e) => e.path === \"_local/logs/server.log\")");
});

test("an inventory path that escapes the install is refused", async (t) => {
  const { root } = makeInstall(t);
  const result = await backup.createBackup(root, {
    now: nextNow(),
    deps: deps({
      buildInventory: (r, o) => {
        const inv = stubInventory(r, o);
        inv.entries.push({ ...inv.entries[0], path: "../outside.json", copyMethod: "copy", sqlite: null });
        return inv;
      },
    }),
  });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "BACKUP_FAILED");
});

test("the CLI prints plain refusals with 'Nothing was changed' and one next step", async (t) => {
  const { root } = makeInstall(t);
  const half = path.join(root, "_backup", "lu-data", "2020-01-01_000000-manual");
  fs.mkdirSync(half, { recursive: true });
  const out = [];
  const code = await require(path.join(repoRoot, "tools", "lu-update.js")).main(
    ["verify", "2020-01-01_000000-manual", "--install", root],
    { write: (s) => out.push(s) },
  );
  assert.equal(code, 2);
  const text = out.join("");
  assert.match(text, /Nothing was changed\./);
  assert.match(text, /Next:/);
});

// Review fixes for PR #468 (VERDICT-b23-PR468-P2): a failed prune must never cost the new backup.

test("a prune that cannot remove an old backup keeps the new one and only warns", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) {
    t.skip("needs POSIX permissions as a normal user");
    return;
  }
  const { root } = makeInstall(t);
  const first = await take(root, { kind: "pre-update" });
  for (let i = 0; i < 1; i += 1) await take(root, { kind: "pre-update" });
  // The oldest one cannot be removed completely (like a file locked on Windows).
  const stuck = path.join(first.backup.path, "data", "config");
  fs.chmodSync(stuck, 0o555);
  let result;
  try {
    result = await take(root, { kind: "pre-update" });
  } finally {
    // Restored here: the temp folder cleanup runs before later t.after hooks.
    fs.chmodSync(stuck, 0o755);
  }
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.ok(fs.existsSync(path.join(result.backup.path, "manifest.json")), "the new backup is kept");
  assert.equal((await backup.verifyBackup(result.backup.path)).ok, true);
  assert.deepEqual(result.pruned.failed.map((f) => f.name), [first.backup.name]);
  assert.ok(result.warnings.some((w) => w.includes(first.backup.name)), "expected: result.warnings.some((w) => w.includes(first.backup.name))");
  // The half-removed folder lost its manifest first, so it is never trusted.
  const listed = backup.listBackups(root).find((b) => b.name === first.backup.name);
  assert.equal(listed.complete, false);
});

test("an error after the manifest is written does not delete the finished backup", async (t) => {
  const { root } = makeInstall(t);
  const result = await take(root, {
    onStep: (step) => {
      if (step === "manifest") throw new Error("injected");
    },
  });
  assert.equal(result.ok, true);
  assert.ok(result.warnings.some((w) => /injected/.test(w)), "expected: result.warnings.some((w) => /injected/.test(w))");
  assert.equal((await backup.verifyBackup(result.backup.path)).ok, true);
});

test("the manifest records the world's own data level (P4) from the copy, and the stamp's separately", async (t) => {
  const { root } = makeInstall(t);
  const seen = [];
  const result = await take(root, {
    depsOverrides: {
      readWorldLevel: (file) => {
        seen.push(file);
        return { exists: true, level: 4, appliedSteps: [] };
      },
    },
  });
  assert.equal(result.ok, true);
  const m = result.backup.manifest;
  assert.equal(m.worldDataLevel, 4);
  assert.equal(m.worldDataLevelSource, "world");
  assert.equal(m.stampWorldDataLevel, 0);
  assert.equal(seen.length, 1);
  assert.ok(seen[0].startsWith(result.backup.path), "read from the copy, not the live world");
});

test("setPinned changes the second-folder copy too", async (t) => {
  const { root } = makeInstall(t);
  const second = tempDir(t, "lu-p2-second-pin-");
  backup.writeSettings(root, { secondBackupFolder: second });
  const r = await take(root, { kind: "pre-update", pinned: true });
  const result = backup.setPinned(r.backup.path, false, { installRoot: root });
  assert.equal(result.second, path.join(second, r.backup.name));
  assert.deepEqual(backup.listBackups(root).map((b) => b.pinned), [false, false]);
});

test("#487: on Windows the fixtures link folders with a junction, which needs no symlink rights", (t) => {
  const calls = [];
  t.mock.method(fs, "symlinkSync", (...args) => calls.push(args));
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    linkDir(path.join(os.tmpdir(), "donor-sde"), path.join(os.tmpdir(), `lu-487-${process.pid}`, "_local", "sde"));
  } finally {
    Object.defineProperty(process, "platform", platform);
    fs.rmSync(path.join(os.tmpdir(), `lu-487-${process.pid}`), { recursive: true, force: true });
  }
  assert.equal(calls.length, 1, "one link made");
  assert.equal(calls[0][2], "junction", "a junction, not a symlink that needs Developer Mode or admin");
  assert.ok(path.isAbsolute(calls[0][0]), "a junction needs an absolute target");
});
