"use strict";

// A tiny fake LU install for the lu-update tests (b23 O3 P3). Built with node:sqlite in a temp
// folder: a world with two dummy tables and a fake `_persistence_owners`, a fake market, a few
// settings and certificate files, and `_local/sde` linked to a donor folder. No real world or
// market is ever opened or copied.
//
// stubDeps() stands in for P1 (tools/lu-update/inventory.js) and P4 (worldLevel.js) with their
// frozen return shapes, so the tests do not depend on those branches.

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const WORLD = "_local/gameStore/gamestore.sqlite";
const MARKET = "externalservices/market-server/data/generated/market.sqlite";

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

function makeWorld(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE characters (key TEXT PRIMARY KEY, json TEXT)");
  db.exec("CREATE TABLE items (key TEXT PRIMARY KEY, json TEXT)");
  db.exec(OWNERS_DDL);
  db.prepare("INSERT INTO characters VALUES (?, ?)").run("140000001", JSON.stringify({ name: "Pilot" }));
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  db.close();
}

function makeMarket(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, price REAL)");
  db.exec(OWNERS_DDL); // A current market writer initializes the shared fence metadata too.
  db.prepare("INSERT INTO orders VALUES (1, 12.5)").run();
  db.close();
}

function makeInstall(t) {
  const root = tempDir(t, "lu-p3-install-");
  const donor = tempDir(t, "lu-p3-donor-");
  writeFile(donor, "sde/types.json", "{}");
  makeWorld(abs(root, WORLD));
  makeMarket(abs(root, MARKET));
  writeFile(root, "config/server.json", JSON.stringify({ network: { serverPort: 26000 } }));
  writeFile(root, "config/version.json", JSON.stringify({ evejsVersion: "261108.1", configSchemaVersion: 1 }));
  writeFile(root, "config/lu-version.json", JSON.stringify({ format: 1, bundle: 23, worldDataLevel: 0 }));
  writeFile(root, "_local/certs/server.pem", "-----BEGIN FAKE-----\n");
  writeFile(root, "_local/gameStore/manifest.json", "{\"ok\":true}");
  writeFile(root, "_local/evejs-linux-integrated-lu/install.json", "{}");
  linkDir(path.join(donor, "sde"), abs(root, "_local/sde"));
  return { root, donor };
}

// Files a backup takes: everything except `_backup/`, `config/version.json`,
// `config/lu-version.json` (program files) and anything behind a link.
const PROGRAM_FILES = new Set(["config/version.json", "config/lu-version.json"]);

function walk(root, rel = "", out = []) {
  const dir = rel ? abs(root, rel) : root;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const child = rel ? `${rel}/${entry.name}` : entry.name;
    if (child === "_backup") continue;
    if (entry.isSymbolicLink()) out.push({ rel: child, link: true });
    else if (entry.isDirectory()) walk(root, child, out);
    else out.push({ rel: child, link: false });
  }
  return out;
}

function stubInventory(root) {
  const entries = [];
  const reference = [];
  for (const { rel, link } of walk(root)) {
    const file = abs(root, rel);
    const st = fs.lstatSync(file);
    if (link) {
      reference.push({ path: rel, type: "link", linkTarget: fs.readlinkSync(file) });
      continue;
    }
    if (PROGRAM_FILES.has(rel)) continue;
    const base = { path: rel, absPath: file, type: "file", linkTarget: null, size: st.size,
      category: rel.endsWith(".pem") ? "certs" : "settings", sqlite: null, sqliteMain: null, copyMethod: "copy" };
    const side = /^(.*\.sqlite)-(wal|shm)$/.exec(rel);
    if (rel.endsWith(".sqlite")) entries.push({ ...base, category: rel === WORLD ? "world" : "market", sqlite: "main", copyMethod: "vacuum-into" });
    else if (side) entries.push({ ...base, category: side[1] === WORLD ? "world" : "market", sqlite: side[2], sqliteMain: side[1], copyMethod: "skip-sidecar" });
    else entries.push(base);
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const bytes = entries.reduce((sum, e) => sum + e.size, 0);
  return {
    installRoot: root, policyPath: abs(root, "tools/Updater/update-policy.json"), withLogs: false,
    entries,
    excluded: [{ path: "_backup", type: "dir", linkTarget: null, reason: "backup-root" }],
    reference: { entries: reference, fingerprint: null, tables: 0 },
    marketDatabase: MARKET, worldDatabase: WORLD,
    totals: { files: entries.length, links: 0, bytes, sqliteBytes: bytes, estimateBytes: bytes, neededBytes: Math.ceil(bytes * 1.1) },
    warnings: [],
  };
}

function okShape() {
  return { shape: "integrated-lu", adapter: "full-tree", isGit: false, records: [],
    backupAllowed: true, updateAllowed: true, refusal: null };
}

function stubDeps(overrides = {}) {
  return {
    detectInstallShape: () => okShape(),
    buildInventory: (root) => stubInventory(root),
    checkServersStopped: async () => ({ ok: true, ports: [], leases: [], worldChecked: true, refusals: [] }),
    checkDiskSpace: (args) => ({
      ok: true,
      backup: { path: args.backupRoot, measuredAt: args.backupRoot, freeBytes: 1e12, neededBytes: args.neededBytes, ok: true },
      install: { path: args.installRoot, freeBytes: 1e12, neededBytes: args.installNeededBytes || 0, ok: true },
      sameDrive: true, refusals: [],
    }),
    // P4 shape: checkWorldLevel({ dbPath, codeLevel }) never throws.
    checkWorldLevel: () => ({ ok: true, exists: true, worldLevel: 0, codeLevel: 0, reason: null, message: "World-data level 0, code level 0." }),
    ...overrides,
  };
}

function rows(file, sql) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return db.prepare(sql).all().map((row) => ({ ...row }));
  } finally {
    db.close();
  }
}

// What a player would call "my data": every file's bytes, and for SQLite every row of every
// table. The tool's own maintenance lease row is left out: taking and releasing it is the one
// write a run makes, by design. -wal/-shm are covered by the rows of their main file.
function snapshot(root) {
  const out = {};
  for (const { rel, link } of walk(root)) {
    const file = abs(root, rel);
    if (link) {
      out[rel] = `link:${fs.readlinkSync(file)}`;
      continue;
    }
    if (/\.sqlite-(wal|shm|journal)$/.test(rel)) continue;
    if (rel.endsWith(".sqlite")) {
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map((r) => r.name);
        out[rel] = tables.map((name) => {
          const where = name === "_persistence_owners" ? " WHERE owner_role <> 'maintenance'" : "";
          return [name, db.prepare(`SELECT * FROM "${name}"${where} ORDER BY 1`).all().map((r) => ({ ...r }))];
        });
      } finally {
        db.close();
      }
      out[rel] = JSON.stringify(out[rel]);
      continue;
    }
    out[rel] = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  }
  return out;
}

let clock = Date.UTC(2026, 10, 14, 9, 0, 0);
function nextNow() {
  clock += 60 * 1000;
  return new Date(clock);
}

// A link to a folder, as an install's _local/sde is (#487). Windows without symlink rights
// (Developer Mode off, no admin) refuses a symlink with EPERM; a directory junction needs no rights,
// and Node's lstat reports it as a link exactly as the tool sees an install's links. The LU update
// tool itself never creates a link (it records links and refuses to write through them), so only
// the fixtures need one.
function linkDir(target, at) {
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(path.resolve(target), at, process.platform === "win32" ? "junction" : "dir");
}

module.exports = {
  linkDir, WORLD, MARKET, tempDir, abs, writeFile, makeInstall, stubInventory, stubDeps, okShape, rows, snapshot, nextNow,
};
