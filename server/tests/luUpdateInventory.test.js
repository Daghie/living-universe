"use strict";

// tools/lu-update/inventory.js (b23 O3 package P1): what a backup takes, what it leaves out, and
// the checks that refuse before anything is touched. Every case builds a tiny fake install in a
// temp folder with its own node:sqlite files. No real world or market file is opened or copied,
// and no server is started; the "running server" is a bare loopback listener.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const inventory = require(path.join(REPO_ROOT, "tools", "lu-update", "inventory.js"));
const {
  buildInventory,
  detectInstallShape,
  checkServersStopped,
  checkDiskSpace,
  runPreflight,
} = inventory;

const REAL_POLICY = path.join(REPO_ROOT, "tools", "Updater", "update-policy.json");
const FULL_INSTALL_RECEIPT = {
  schema: "lu.full-install.v1", createdAt: "2026-11-21T00:00:00.000Z",
  sourceCommit: "a".repeat(40), luRelease: "261121.1", bundle: 27, evejsVersion: "261115.2",
};

function write(root, rel, content = "x") {
  const file = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function link(target, root, rel) {
  const at = path.join(root, ...rel.split("/"));
  fs.mkdirSync(path.dirname(at), { recursive: true });
  fs.symlinkSync(target, at, process.platform === "win32" ? "junction" : "dir");
  return at;
}

function makeSqlite(file, { lease = null } = {}) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE characters (key TEXT PRIMARY KEY, json TEXT)");
  db.exec("INSERT INTO characters VALUES ('1', '{}')");
  db.exec(`CREATE TABLE _persistence_owners (
    owner_role TEXT PRIMARY KEY, epoch INTEGER NOT NULL, instance_id TEXT NOT NULL,
    active INTEGER NOT NULL, exclusive INTEGER NOT NULL DEFAULT 0,
    lease_expires_at INTEGER NOT NULL, acquired_at TEXT NOT NULL, released_at TEXT)`);
  if (lease) {
    db.prepare("INSERT INTO _persistence_owners VALUES (?, 1, ?, ?, ?, ?, ?, NULL)").run(
      lease.role, lease.instance || "test", lease.active ? 1 : 0, lease.exclusive ? 1 : 0,
      lease.expiresAt, new Date().toISOString(),
    );
  }
  db.close();
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

async function listen(port) {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", resolve);
  });
  return server;
}

const tempRoots = [];
test.after(() => {
  for (const root of tempRoots) fs.rmSync(root, { recursive: true, force: true });
});

// A full LU install as the installer lays it down, with linked reference data (as dev and owner
// trees have), legacy source-tree data, every settings file, and generated trees.
async function makeInstall({ lease = null, record = "integrated-lu", realDataDir = false } = {}) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "lu-update-inv-"));
  tempRoots.push(base);
  const root = path.join(base, "install");
  const donor = path.join(base, "donor");
  const outside = path.join(base, "outside");

  const ports = {
    game: await freePort(), gateway: await freePort(), images: await freePort(),
    marketHttp: await freePort(), marketRpc: await freePort(),
  };

  fs.mkdirSync(path.join(root, "tools", "Updater"), { recursive: true });
  fs.copyFileSync(REAL_POLICY, path.join(root, "tools", "Updater", "update-policy.json"));
  write(root, "server/index.js", "// program");
  write(root, "StartServer.bat", "@echo off");
  write(root, "server/src/services/foo.js", "// program file");
  write(root, "package.json", "{}");

  // Settings (spec 4.5) and keep files.
  write(root, "config/server.json", JSON.stringify({
    network: { serverPort: ports.game },
    gateway: { microservicesPort: ports.gateway },
    images: { imageServerUrl: `http://127.0.0.1:${ports.images}/` },
  }));
  for (const name of ["gameplay", "world", "mining", "npc", "economy", "xeve", "pos-legacy-production"]) {
    write(root, `config/${name}.json`, "{}");
  }
  write(root, "config/version.json", "{\"evejsVersion\":\"261108.1\"}");
  write(root, "evejs.config.x-eve.json", "{}");
  write(root, "evejs.config.x-eve.local.json", "{}");
  write(root, "evejs.config.json", "{}");
  write(root, "evejs.config.local.json", "{}");
  write(root, ".env", "A=1");
  write(root, ".env.local", "B=2");
  write(root, "tools/ClientSETUP/scripts/EvEJSConfig.bat", "set X=1");
  write(root, "externalservices/market-server/config/market-server.local.toml", [
    "[network]", `port = ${ports.marketHttp}`, "", "[rpc]", "enabled = true", `port = ${ports.marketRpc}`,
    "", "[storage]", "database_path = \"data/generated/market.sqlite\"", "",
  ].join("\n"));

  // World, market, store marker, images, chat, certs, LU records, logs.
  makeSqlite(path.join(root, "_local", "gameStore", "gamestore.sqlite"), { lease });
  makeSqlite(path.join(root, "externalservices", "market-server", "data", "generated", "market.sqlite"));
  write(root, "externalservices/market-server/data/generated/market.sqlite-wal", Buffer.alloc(4096));
  write(root, "_local/gameStore/manifest.json", "{}");
  write(root, "_local/gameStore/content-packs/installed.json", "{}");
  write(root, "_local/gameStore/images/Character/1.jpg", "img");
  write(root, "_local/chat/state.json", "{}");
  write(root, "_local/certs/server.pem", "pem");
  write(root, "_local/logs/server.log", "log");
  write(root, "_local/luMonitor/bridge.json", "{\"token\":\"t\"}");
  write(root, "_local/luMonitor/prefs.json", "{}");
  write(root, "_local/world-reset/state.json", "{}");
  if (record) write(root, recordPath(record), record === "lu-install" ? JSON.stringify(FULL_INSTALL_RECEIPT) : "{}");

  // Legacy source-tree data the one-time data-root move can leave behind.
  makeSqlite(path.join(root, "server", "src", "gameStore", "newdatabase.sqlite"));
  write(root, "server/src/gameStore/data/newEdenStore/data.json", "{}");
  write(root, "server/src/gameStore/images/Alliance/1.png", "img");
  write(root, "server/src/_secondary/data/chat/backlog.json", "{}");
  write(root, "server/src/_secondary/image/generated/Character/2.jpg", "img");
  write(root, "server/certs/old.pem", "pem");
  write(root, "server/src/_secondary/express/certs/old.key", "key");

  // Linked reference data, plus a link inside an included tree pointing at a big outside file.
  write(donor, "sde/types.yaml", "x".repeat(1000));
  write(donor, "data/itemTypes/data.json", "{}");
  link(path.join(donor, "sde"), root, "_local/sde");
  if (realDataDir) {
    write(root, "_local/gameStore/data/itemTypes/data.json", "{\"engine\":1}");
    write(root, "_local/gameStore/data/newEdenStore/data.json", "{\"operator\":1}");
    write(root, "_local/gameStore/data/mysteryTable/data.json", "{\"unknown\":1}");
  } else {
    link(path.join(donor, "data"), root, "_local/gameStore/data");
  }
  write(outside, "big/huge.bin", Buffer.alloc(1024 * 1024));
  link(path.join(outside, "big"), root, "_local/chat/linked");

  // Generated and never-touch trees.
  write(root, "node_modules/pkg/index.js", "x");
  write(root, "node_modules/pkg/fixture.sqlite", "not a world");
  write(root, "server/node_modules/pkg/index.js", "x");
  write(root, "externalservices/market-server/target/release/market", "bin");
  write(root, "tools/market-seederv3/cache/c.bin", "cache");
  write(root, "lu-backups/old/gamestore.sqlite", "old");
  write(root, "_backup/pre-update-1/manifest.json", "{}");

  return { base, root, donor, outside, ports };
}

function recordPath(record) {
  return {
    "linux-setup-release": "_local/evejs-linux-setup/release.json",
    "integrated-lu": "_local/evejs-linux-integrated-lu/install.json",
    "xeve-patch": "_local/x-eve-patch/install.json",
    "direct-deploy": "_local/living-universe-direct-deploy/install.json",
    "direct-deploy-managed": "_local/living-universe-direct-deploy/managed-install.json",
    "lu-install": "_local/lu-install/install.json",
  }[record];
}

function assertRefusal(refusal, code) {
  assert.ok(refusal, `expected a ${code} refusal`);
  assert.equal(refusal.code, code);
  assert.equal(refusal.nothingChanged, true);
  assert.equal(typeof refusal.message, "string");
  assert.ok(refusal.message.length > 0, "expected: refusal.message.length > 0");
  assert.equal(typeof refusal.next, "string");
  assert.ok(refusal.next.length > 0, "expected: refusal.next.length > 0");
}

const byPath = (list) => new Map(list.map((entry) => [entry.path, entry]));

test("include list: world, market, settings, certs, images, chat, LU records and legacy source-tree data", async () => {
  const { root } = await makeInstall();
  const inv = buildInventory(root);
  const entries = byPath(inv.entries);
  const expected = {
    "_local/gameStore/gamestore.sqlite": "world",
    "externalservices/market-server/data/generated/market.sqlite": "market",
    "server/src/gameStore/newdatabase.sqlite": "world",
    "_local/gameStore/manifest.json": "store-marker",
    "_local/gameStore/content-packs/installed.json": "content-packs",
    "_local/gameStore/images/Character/1.jpg": "images",
    "_local/chat/state.json": "chat",
    "_local/certs/server.pem": "certs",
    "_local/luMonitor/prefs.json": "lu-records",
    "_local/world-reset/state.json": "lu-records",
    "_local/evejs-linux-integrated-lu/install.json": "lu-records",
    "server/src/gameStore/data/newEdenStore/data.json": "legacy-tables",
    "server/src/gameStore/images/Alliance/1.png": "images",
    "server/src/_secondary/data/chat/backlog.json": "chat",
    "server/src/_secondary/image/generated/Character/2.jpg": "images",
    "server/certs/old.pem": "certs",
    "server/src/_secondary/express/certs/old.key": "certs",
    "config/server.json": "settings",
    "config/mining.json": "settings",
    "config/xeve.json": "settings",
    "config/pos-legacy-production.json": "settings",
    "evejs.config.x-eve.json": "settings",
    "evejs.config.x-eve.local.json": "settings",
    "evejs.config.json": "settings",
    "evejs.config.local.json": "settings",
    ".env": "settings",
    ".env.local": "settings",
    "tools/ClientSETUP/scripts/EvEJSConfig.bat": "settings",
    "externalservices/market-server/config/market-server.local.toml": "settings",
  };
  for (const [rel, category] of Object.entries(expected)) {
    const entry = entries.get(rel);
    assert.ok(entry, `missing from include list: ${rel}`);
    assert.equal(entry.category, category, rel);
    assert.equal(entry.absPath, path.join(root, ...rel.split("/")));
  }
  assert.equal(entries.get("_local/gameStore/gamestore.sqlite").sqlite, "main");
  assert.equal(entries.get("_local/gameStore/gamestore.sqlite").copyMethod, "vacuum-into");
  const wal = entries.get("externalservices/market-server/data/generated/market.sqlite-wal");
  assert.equal(wal.sqlite, "wal");
  assert.equal(wal.sqliteMain, "externalservices/market-server/data/generated/market.sqlite");
  assert.equal(wal.copyMethod, "skip-sidecar");
  assert.equal(entries.get("config/server.json").copyMethod, "copy");
  assert.equal(inv.worldDatabase, "_local/gameStore/gamestore.sqlite");
  assert.equal(inv.marketDatabase, "externalservices/market-server/data/generated/market.sqlite");
  for (let i = 1; i < inv.entries.length; i += 1) {
    assert.ok(inv.entries[i - 1].path < inv.entries[i].path, "entries sorted by path");
  }
});

test("exclude list: program files, generated trees, logs, bridge token, never-touch and backup roots", async () => {
  const { root } = await makeInstall();
  const inv = buildInventory(root);
  const paths = inv.entries.map((entry) => entry.path);
  const forbidden = [
    "server/src/services/foo.js", "server/index.js", "config/version.json", "package.json",
    "tools/Updater/update-policy.json", "_local/logs/server.log", "_local/luMonitor/bridge.json",
  ];
  for (const rel of forbidden) assert.ok(!paths.includes(rel), `must not be backed up: ${rel}`);
  for (const prefix of ["node_modules/", "server/node_modules/", "externalservices/market-server/target/",
    "tools/market-seederv3/cache/", "lu-backups/", "_backup/", "_local/sde/", "_local/gameStore/data/"]) {
    assert.ok(!paths.some((p) => p.startsWith(prefix)), `nothing under ${prefix}`);
  }
  const excluded = byPath(inv.excluded);
  assert.equal(excluded.get("node_modules").reason, "generated");
  assert.equal(excluded.get("node_modules").type, "dir");
  assert.equal(excluded.get("server/node_modules").reason, "generated");
  assert.equal(excluded.get("externalservices/market-server/target").reason, "generated");
  assert.equal(excluded.get("tools/market-seederv3/cache").reason, "generated");
  assert.equal(excluded.get("_local/luMonitor/bridge.json").reason, "generated");
  assert.equal(excluded.get("_local/logs").reason, "logs");
  assert.equal(excluded.get("lu-backups").reason, "never-touch");
  assert.equal(excluded.get("_backup").reason, "backup-root");
  // Generated trees are pruned before the walk: nothing inside them is listed one by one.
  assert.ok(!inv.excluded.some((entry) => entry.path.startsWith("node_modules/")), "expected: !inv.excluded.some((entry) => entry.path.startsWith(\"node_modules/\"))");
});

test("#514: the moon composition pack is backed up (world-tied); its index cache is not (the server rebuilds it)", async () => {
  // moonCompositionRuntime.js loadFromDisk: a missing or stale index.bin (pack size/mtime differ, as
  // for any restored copy) is ignored, the pack is parsed and the index written again.
  const { root } = await makeInstall();
  write(root, "_local/gameStore/moon-compositions.json", "{\"moons\":{}}");
  write(root, "_local/gameStore/moon-compositions.json.manifest.json", "{}");
  write(root, "_local/gameStore/moon-compositions.index.bin", Buffer.alloc(64));
  const inv = buildInventory(root);
  const entries = byPath(inv.entries);
  assert.equal(entries.get("_local/gameStore/moon-compositions.json").category, "data");
  assert.equal(entries.get("_local/gameStore/moon-compositions.json.manifest.json").category, "data");
  assert.equal(entries.has("_local/gameStore/moon-compositions.index.bin"), false, "the cache is not backed up");
  assert.equal(byPath(inv.excluded).get("_local/gameStore/moon-compositions.index.bin").reason, "generated");
});

test("fw5 F r3: a prebuilt/ package folder (release server packages) is never backed up", async () => {
  // A release package carries prebuilt/node_modules/<dir>/ + manifest.json (hundreds of MB in
  // total). If one ever sits in an install it is the package's copy, rebuilt by make-prebuilt:
  // a backup must not carry it, like node_modules.
  const { root } = await makeInstall();
  write(root, "prebuilt/manifest.json", "{}");
  write(root, "prebuilt/node_modules/x/index.js", "module.exports = 1;\n");
  write(root, "prebuilt/node_modules/server/y/index.js", "module.exports = 2;\n");
  const inv = buildInventory(root);
  const entries = byPath(inv.entries);
  assert.deepEqual([...entries.keys()].filter((p) => p.startsWith("prebuilt/node_modules")), [], "no prebuilt package file is in the backup list");
  assert.equal(byPath(inv.excluded).get("prebuilt/node_modules").reason, "generated", "the packages folder is left out as generated");
});

test("links are recorded as links and never followed", async () => {
  const { root, donor, outside } = await makeInstall();
  const inv = buildInventory(root);
  const reference = byPath(inv.reference.entries);
  assert.deepEqual(
    { type: reference.get("_local/sde").type, target: reference.get("_local/sde").linkTarget },
    { type: "link", target: path.join(donor, "sde") },
  );
  assert.equal(reference.get("_local/gameStore/data").type, "link");
  assert.equal(reference.get("_local/gameStore/data").linkTarget, path.join(donor, "data"));
  assert.equal(byPath(inv.excluded).get("_local/sde").reason, "reference");

  const linked = byPath(inv.entries).get("_local/chat/linked");
  assert.ok(linked, "a link inside an included tree is itself an entry");
  assert.equal(linked.type, "link");
  assert.equal(linked.linkTarget, path.join(outside, "big"));
  assert.ok(linked.size < 1024 * 1024, "link size is the link, not its target");
  assert.ok(!inv.entries.some((entry) => entry.path.startsWith("_local/chat/linked/")), "expected: !inv.entries.some((entry) => entry.path.startsWith(\"_local/chat/linked/\"))");
  assert.ok(inv.totals.bytes < 1024 * 1024, "the outside 1 MB file is not counted");
  assert.equal(inv.totals.links, 1);
  assert.equal(inv.totals.files, inv.entries.length - 1);
});

test("--with-logs takes the logs", async () => {
  const { root } = await makeInstall();
  const inv = buildInventory(root, { withLogs: true });
  const entry = byPath(inv.entries).get("_local/logs/server.log");
  assert.ok(entry, "expected: entry");
  assert.equal(entry.category, "logs");
  assert.equal(inv.withLogs, true);
});

test("a real gameStore/data folder: operator and unknown tables backed up, engine tables fingerprinted", async () => {
  const { root } = await makeInstall({ realDataDir: true });
  const inv = buildInventory(root);
  const entries = byPath(inv.entries);
  assert.equal(entries.get("_local/gameStore/data/newEdenStore/data.json").category, "data");
  assert.equal(entries.get("_local/gameStore/data/mysteryTable/data.json").category, "data");
  assert.ok(!entries.has("_local/gameStore/data/itemTypes/data.json"), "expected: !entries.has(\"_local/gameStore/data/itemTypes/data.json\")");
  assert.equal(inv.reference.tables, 1);
  assert.match(inv.reference.fingerprint, /^[0-9a-f]{64}$/);
  const again = buildInventory(root);
  assert.equal(again.reference.fingerprint, inv.reference.fingerprint);
  fs.appendFileSync(path.join(root, "_local", "gameStore", "data", "itemTypes", "data.json"), " ");
  assert.notEqual(buildInventory(root).reference.fingerprint, inv.reference.fingerprint);
});

test("size totals: lstat sum, SQLite main + wal upper bound, needed = estimate x 1.1", async () => {
  const { root } = await makeInstall();
  const inv = buildInventory(root);
  const sum = inv.entries.reduce((total, entry) => total + entry.size, 0);
  assert.equal(inv.totals.bytes, sum);
  const sqliteSum = inv.entries
    .filter((entry) => entry.sqlite === "main" || entry.sqlite === "wal")
    .reduce((total, entry) => total + entry.size, 0);
  assert.equal(inv.totals.sqliteBytes, sqliteSum);
  assert.ok(inv.totals.estimateBytes >= sqliteSum, "expected: inv.totals.estimateBytes >= sqliteSum");
  assert.equal(inv.totals.neededBytes, Math.ceil(inv.totals.estimateBytes * 1.1));
});

test("a very deep path is walked", async () => {
  const { root } = await makeInstall();
  const segments = Array.from({ length: 30 }, (_, i) => `deep-folder-${String(i).padStart(2, "0")}`);
  const rel = ["_local", "chat", ...segments, "leaf.json"].join("/");
  assert.ok(path.join(root, rel).length > 300);
  write(root, rel, "{}");
  assert.ok(byPath(buildInventory(root).entries).has(rel), "expected: byPath(buildInventory(root).entries).has(rel)");
});

test("buildInventory refuses without an install folder or a policy file", async () => {
  const { root, base } = await makeInstall();
  assert.throws(() => buildInventory(path.join(base, "nope")), (error) => {
    assertRefusal(error.refusal, "INSTALL_ROOT_MISSING");
    return true;
  });
  fs.rmSync(path.join(root, "tools", "Updater", "update-policy.json"));
  assert.throws(() => buildInventory(root), (error) => {
    assertRefusal(error.refusal, "POLICY_MISSING");
    return true;
  });
});

test("install shape from the recognized records", async () => {
  const cases = [
    ["integrated-lu", "integrated-lu", "full-tree", true],
    ["direct-deploy", "direct-deploy", "full-tree", true],
    ["direct-deploy-managed", "direct-deploy", "full-tree", true],
    ["xeve-patch", "xeve-patch", "xeve-patch", true],
    ["lu-install", "full-install", "full-tree", true],
  ];
  for (const [record, shape, adapter, updateAllowed] of cases) {
    const { root } = await makeInstall({ record });
    const result = detectInstallShape(root);
    assert.equal(result.shape, shape, record);
    assert.equal(result.adapter, adapter, record);
    assert.equal(result.updateAllowed, updateAllowed, record);
    assert.equal(result.backupAllowed, true, record);
    assert.equal(result.refusal, null, record);
    assert.equal(result.records.length, 6);
    assert.equal(result.records.find((r) => r.path === recordPath(record)).present, true);
  }
  const { root: stock } = await makeInstall({ record: "linux-setup-release" });
  const stockShape = detectInstallShape(stock);
  assert.equal(stockShape.shape, "stock");
  assert.equal(stockShape.updateAllowed, false);
  assertRefusal(stockShape.refusal, "NO_LU_INSTALLED");
});

test("a completed full-install receipt is included in backups", async () => {
  const { root } = await makeInstall({ record: "lu-install" });
  assert.equal(byPath(buildInventory(root).entries).get(recordPath("lu-install")).category, "lu-records");
});

test("a malformed or incomplete receipt does not identify a full install", async () => {
  const { root } = await makeInstall({ record: null });
  const relative = recordPath("lu-install");
  const malformed = [
    "not JSON",
    "null",
    JSON.stringify({ ...FULL_INSTALL_RECEIPT, schema: "lu.full-install.v2" }),
    JSON.stringify({ ...FULL_INSTALL_RECEIPT, sourceCommit: "abcd1234" }),
    JSON.stringify({ ...FULL_INSTALL_RECEIPT, sourceCommit: "z".repeat(40) }),
    JSON.stringify({ ...FULL_INSTALL_RECEIPT, bundle: 0 }),
    JSON.stringify({ ...FULL_INSTALL_RECEIPT, bundle: -1 }),
    JSON.stringify({ ...FULL_INSTALL_RECEIPT, bundle: 1.5 }),
    JSON.stringify({ ...FULL_INSTALL_RECEIPT, bundle: "27" }),
    JSON.stringify({ ...FULL_INSTALL_RECEIPT, bundle: Number.MAX_SAFE_INTEGER + 1 }),
  ];
  for (const content of malformed) {
    write(root, relative, content);
    const result = detectInstallShape(root);
    assert.equal(result.shape, "unknown", content);
    assert.equal(result.updateAllowed, false, content);
    assert.equal(result.records.find((record) => record.name === "lu-install").present, false, content);
    assertRefusal(result.refusal, "UNKNOWN_SHAPE");
  }
});

test("links in the receipt path cannot identify a full install", async () => {
  const { base, donor } = await makeInstall({ record: null });
  const relative = recordPath("lu-install");
  write(donor, relative, JSON.stringify(FULL_INSTALL_RECEIPT));
  const installedWithLinkedLocal = path.join(base, "linked-local-install");
  link(path.join(donor, "_local"), installedWithLinkedLocal, "_local");
  const installedWithLinkedReceiptDir = path.join(base, "linked-receipt-dir-install");
  link(path.join(donor, "_local", "lu-install"), installedWithLinkedReceiptDir, "_local/lu-install");
  const installedWithLinkedReceipt = path.join(base, "linked-receipt-install");
  link(path.join(donor, "_local", "lu-install"), installedWithLinkedReceipt, relative);
  for (const root of [installedWithLinkedLocal, installedWithLinkedReceiptDir, installedWithLinkedReceipt]) {
    const result = detectInstallShape(root);
    assert.equal(result.updateAllowed, false);
    assert.equal(result.records.find((record) => record.name === "lu-install").present, false);
  }
});

test("unknown shape and a Git checkout refuse update", async () => {
  const { root: unknown } = await makeInstall({ record: null });
  // No record and no stock install markers either: nothing to go on.
  fs.rmSync(path.join(unknown, "server", "index.js"));
  fs.rmSync(path.join(unknown, "StartServer.bat"));
  const shape = detectInstallShape(unknown);
  assert.equal(shape.shape, "unknown");
  assert.equal(shape.adapter, null);
  assert.equal(shape.backupAllowed, false);
  assert.equal(shape.updateAllowed, false);
  assertRefusal(shape.refusal, "UNKNOWN_SHAPE");

  for (const kind of ["dir", "file"]) {
    const { root } = await makeInstall();
    if (kind === "dir") fs.mkdirSync(path.join(root, ".git"));
    else fs.writeFileSync(path.join(root, ".git"), "gitdir: /elsewhere/.git/worktrees/x\n");
    const git = detectInstallShape(root);
    assert.equal(git.shape, "git-checkout", kind);
    assert.equal(git.isGit, true);
    assert.equal(git.backupAllowed, true);
    assert.equal(git.updateAllowed, false);
    assertRefusal(git.refusal, "GIT_CHECKOUT_NO_UPDATE");
    assert.ok(byPath(buildInventory(root).excluded).get(".git"), ".git is never backed up");
  }

  const refused = await runPreflight(unknown, { forUpdate: true });
  assert.equal(refused.ok, false);
  assert.ok(refused.refusals.some((r) => r.code === "UNKNOWN_SHAPE"), "expected: refused.refusals.some((r) => r.code === \"UNKNOWN_SHAPE\")");
});

test("stopped servers and no lease pass", async () => {
  const { root, ports } = await makeInstall();
  const result = await checkServersStopped(root);
  assert.equal(result.ok, true);
  assert.deepEqual(result.refusals, []);
  assert.equal(result.worldChecked, true);
  const named = Object.fromEntries(result.ports.map((p) => [p.name, p.port]));
  assert.deepEqual(named, {
    game: ports.game, gateway: ports.gateway, images: ports.images,
    "market-http": ports.marketHttp, "market-rpc": ports.marketRpc,
  });
  assert.ok(result.ports.every((p) => p.open === false), "expected: result.ports.every((p) => p.open === false)");
});

test("an open listener on a market port refuses; one on the game port refuses", async () => {
  const { root, ports } = await makeInstall();
  const market = await listen(ports.marketRpc);
  try {
    const result = await checkServersStopped(root);
    assert.equal(result.ok, false);
    assert.equal(result.ports.find((p) => p.name === "market-rpc").open, true);
    assertRefusal(result.refusals.find((r) => r.code === "MARKET_PORT_OPEN"), "MARKET_PORT_OPEN");
    assert.ok(!result.refusals.some((r) => r.code === "SERVER_PORT_OPEN"), "expected: !result.refusals.some((r) => r.code === \"SERVER_PORT_OPEN\")");
  } finally {
    await new Promise((resolve) => market.close(resolve));
  }
  const game = await listen(ports.game);
  try {
    const result = await checkServersStopped(root);
    assert.equal(result.ok, false);
    assertRefusal(result.refusals.find((r) => r.code === "SERVER_PORT_OPEN"), "SERVER_PORT_OPEN");
  } finally {
    await new Promise((resolve) => game.close(resolve));
  }
});

test("an active lease refuses and names the wait; expired or released leases pass", async () => {
  const now = Date.now();
  const { root: active } = await makeInstall({
    lease: { role: "maintenance", active: true, exclusive: true, expiresAt: now + 90_000 },
  });
  const refused = await checkServersStopped(active, { now });
  assert.equal(refused.ok, false);
  const refusal = refused.refusals.find((r) => r.code === "LEASE_ACTIVE");
  assertRefusal(refusal, "LEASE_ACTIVE");
  assert.match(refusal.message + refusal.next, /2 minutes|90 seconds|1 minute/);
  assert.equal(refused.leases[0].live, true);
  assert.equal(refused.leases[0].waitMs, 90_000);

  const { root: expired } = await makeInstall({
    lease: { role: "gameServer", active: true, expiresAt: now - 1 },
  });
  const passed = await checkServersStopped(expired, { now });
  assert.equal(passed.ok, true);
  assert.equal(passed.leases[0].live, false);

  const { root: released } = await makeInstall({
    lease: { role: "gameServer", active: false, expiresAt: now + 90_000 },
  });
  assert.equal((await checkServersStopped(released, { now })).ok, true);
});

test("the lease check opens the world read-only and leaves it byte-identical", async () => {
  const now = Date.now();
  const { root } = await makeInstall({
    lease: { role: "maintenance", active: true, expiresAt: now + 5_000 },
  });
  const world = path.join(root, "_local", "gameStore", "gamestore.sqlite");
  const before = fs.readFileSync(world);
  await checkServersStopped(root, { now });
  assert.ok(before.equals(fs.readFileSync(world)), "expected: before.equals(fs.readFileSync(world))");
  assert.ok(!fs.existsSync(`${world}-wal`), "expected: !fs.existsSync(`${world}-wal`)");
});

test("no world file: ports still checked, lease check skipped", async () => {
  const { root } = await makeInstall();
  fs.rmSync(path.join(root, "_local", "gameStore", "gamestore.sqlite"));
  const result = await checkServersStopped(root);
  assert.equal(result.ok, true);
  assert.equal(result.worldChecked, false);
});

test("a broken world file refuses rather than passes", async () => {
  const { root } = await makeInstall();
  fs.writeFileSync(path.join(root, "_local", "gameStore", "gamestore.sqlite"), "not sqlite at all");
  const result = await checkServersStopped(root);
  assert.equal(result.ok, false);
  assertRefusal(result.refusals.find((r) => r.code === "WORLD_UNREADABLE"), "WORLD_UNREADABLE");
});

test("disk space: low backup drive refuses, low install drive refuses, enough passes", async () => {
  const { root, base } = await makeInstall();
  const GB = 1024 ** 3;
  const backupRoot = path.join(base, "elsewhere", "lu-data");
  fs.mkdirSync(path.join(base, "elsewhere"));
  const stub = (free) => (target) => ({
    type: target.startsWith(path.join(base, "elsewhere")) ? 2 : 1,
    bsize: 4096,
    blocks: 1_000_000,
    bavail: Math.floor(free(target) / 4096),
    bfree: Math.floor(free(target) / 4096),
  });

  const low = checkDiskSpace({
    installRoot: root, backupRoot, neededBytes: 5 * GB, installNeededBytes: GB,
    statfs: stub((target) => (target.startsWith(path.join(base, "elsewhere")) ? GB : 10 * GB)),
  });
  assert.equal(low.ok, false);
  assertRefusal(low.refusals.find((r) => r.code === "LOW_DISK_BACKUP"), "LOW_DISK_BACKUP");
  assert.equal(low.backup.measuredAt, path.join(base, "elsewhere"), "missing folder measured at its parent");
  assert.equal(low.backup.neededBytes, 5 * GB);

  const lowInstall = checkDiskSpace({
    installRoot: root, backupRoot, neededBytes: GB, installNeededBytes: 4 * GB,
    statfs: stub((target) => (target.startsWith(path.join(base, "elsewhere")) ? 10 * GB : 2 * GB)),
  });
  assert.equal(lowInstall.ok, false);
  assertRefusal(lowInstall.refusals.find((r) => r.code === "LOW_DISK_INSTALL"), "LOW_DISK_INSTALL");
  assert.ok(!lowInstall.refusals.some((r) => r.code === "LOW_DISK_BACKUP"), "expected: !lowInstall.refusals.some((r) => r.code === \"LOW_DISK_BACKUP\")");

  const fine = checkDiskSpace({
    installRoot: root, backupRoot, neededBytes: GB, installNeededBytes: GB,
    statfs: stub(() => 10 * GB),
  });
  assert.equal(fine.ok, true);
  assert.deepEqual(fine.refusals, []);

  // Default backup root: _backup/lu-data inside the install; same drive, so the needs add up.
  const sameDrive = checkDiskSpace({
    installRoot: root, neededBytes: 3 * GB, installNeededBytes: 3 * GB,
    statfs: stub(() => 5 * GB),
  });
  assert.equal(sameDrive.backup.path, path.join(root, "_backup", "lu-data"));
  assert.equal(sameDrive.sameDrive, true);
  assert.equal(sameDrive.ok, false);
});

test("runPreflight on a healthy full LU install passes and carries every part", async () => {
  const { root } = await makeInstall();
  const result = await runPreflight(root, {
    forUpdate: true,
    statfs: () => ({ type: 1, bsize: 4096, blocks: 1e9, bavail: 1e9, bfree: 1e9 }),
  });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.equal(result.shape.shape, "integrated-lu");
  assert.ok(result.inventory.entries.length > 20, "expected: result.inventory.entries.length > 20");
  assert.equal(result.servers.ok, true);
  assert.equal(result.disk.backup.neededBytes, result.inventory.totals.neededBytes);

  const low = await runPreflight(root, {
    statfs: () => ({ type: 1, bsize: 4096, blocks: 1e9, bavail: 0, bfree: 0 }),
  });
  assert.equal(low.ok, false);
  assert.ok(low.refusals.some((r) => r.code === "LOW_DISK_BACKUP"), "expected: low.refusals.some((r) => r.code === \"LOW_DISK_BACKUP\")");

  fs.rmSync(path.join(root, "tools", "Updater", "update-policy.json"));
  const noPolicy = await runPreflight(root);
  assert.equal(noPolicy.ok, false);
  assert.ok(noPolicy.refusals.some((r) => r.code === "POLICY_MISSING"), "expected: noPolicy.refusals.some((r) => r.code === \"POLICY_MISSING\")");
});

// Review fixes on PR #467 (14 Nov).

test("fix 1: runtime telemetry, the download cache and old world copies in _local are never backed up", async () => {
  const { root } = await makeInstall();
  write(root, "_local/runtime-performance/2026-11-14.jsonl", "x".repeat(2048));
  write(root, "_local/downloads/package.zip", "zip");
  write(root, "_local/backups/sov-reset-1/gamestore.sqlite", "old world");
  const inv = buildInventory(root);
  for (const prefix of ["_local/runtime-performance/", "_local/downloads/", "_local/backups/"]) {
    assert.ok(!inv.entries.some((entry) => entry.path.startsWith(prefix)), `nothing under ${prefix}`);
  }
  const excluded = byPath(inv.excluded);
  assert.equal(excluded.get("_local/runtime-performance").reason, "generated");
  assert.equal(excluded.get("_local/downloads").reason, "generated");
  assert.equal(excluded.get("_local/backups").reason, "never-touch");
});

test("fix 2: a linked gameStore/data with operator or unknown tables warns that they are not backed up", async () => {
  const { root, donor } = await makeInstall();
  write(donor, "data/newEdenStore/data.json", "{}");
  write(donor, "data/mysteryTable/data.json", "{}");
  const inv = buildInventory(root);
  assert.deepEqual(inv.reference.unsavedTables, ["mysteryTable", "newEdenStore"]);
  const warning = inv.warnings.find((line) => line.includes("_local/gameStore/data"));
  assert.ok(warning, "a warning names the linked folder");
  assert.match(warning, /mysteryTable, newEdenStore/);
  assert.match(warning, /not backed up/);
  assert.ok(!inv.entries.some((entry) => entry.path.startsWith("_local/gameStore/data/")), "expected: !inv.entries.some((entry) => entry.path.startsWith(\"_local/gameStore/data/\"))");

  // Only engine tables behind the link: nothing to warn about.
  const { root: clean } = await makeInstall();
  const quiet = buildInventory(clean);
  assert.deepEqual(quiet.reference.unsavedTables, []);
  assert.ok(!quiet.warnings.some((line) => line.includes("_local/gameStore/data")), "expected: !quiet.warnings.some((line) => line.includes(\"_local/gameStore/data\"))");
});

test("fix 3: EVEJS_DATA_ROOT or EVEJS_GAMESTORE_DATA_DIR set refuses instead of checking the wrong world", async () => {
  const { root } = await makeInstall();
  for (const name of ["EVEJS_DATA_ROOT", "EVEJS_GAMESTORE_DATA_DIR"]) {
    const env = { [name]: path.join(root, "elsewhere") };
    const inv = buildInventory(root, { env });
    assert.deepEqual(inv.dataRootOverride, { [name]: env[name] }, name);
    const servers = await checkServersStopped(root, { env });
    assert.equal(servers.ok, false, name);
    assertRefusal(servers.refusals.find((r) => r.code === "DATA_ROOT_OVERRIDE"), "DATA_ROOT_OVERRIDE");
    assert.match(servers.refusals.find((r) => r.code === "DATA_ROOT_OVERRIDE").message, new RegExp(name));
    const preflight = await runPreflight(root, { env });
    assert.equal(preflight.ok, false, name);
    assert.ok(preflight.refusals.some((r) => r.code === "DATA_ROOT_OVERRIDE"), name);
  }
  // Blank values are the default data root, as the server reads them.
  const blank = { EVEJS_DATA_ROOT: "  ", EVEJS_GAMESTORE_DATA_DIR: "" };
  assert.equal(buildInventory(root, { env: blank }).dataRootOverride, null);
  assert.equal((await checkServersStopped(root, { env: blank })).ok, true);
});

test("fix 4: no install record but stock install markers: backup allowed, update refused", async () => {
  const { root } = await makeInstall({ record: null });
  const shape = detectInstallShape(root);
  assert.equal(shape.shape, "unknown");
  assert.equal(shape.stockMarkers, true);
  assert.equal(shape.backupAllowed, true);
  assert.equal(shape.updateAllowed, false);
  assertRefusal(shape.refusal, "UNKNOWN_SHAPE");
  assert.equal((await runPreflight(root, { env: {} })).ok, true, "backup preflight passes");
  const update = await runPreflight(root, { forUpdate: true, env: {} });
  assert.equal(update.ok, false);
  assert.ok(update.refusals.some((r) => r.code === "UNKNOWN_SHAPE"), "expected: update.refusals.some((r) => r.code === \"UNKNOWN_SHAPE\")");
  // One marker alone is not enough.
  fs.rmSync(path.join(root, "StartServer.bat"));
  assert.equal(detectInstallShape(root).backupAllowed, false);
  assert.equal(detectInstallShape(root).stockMarkers, false);
});

// Sandbox pilot count (19 Nov 2026): the card writes livingUniversePopulationSize to evejs.config.x-eve.local.json, because the install's own
// x-eve profile keeps its 5,000 pin through an update. That only works if an update keeps the local profile too, and carries the profile itself.
test("the local x-eve profile, where the Sandbox writes the pilot count, is a settings file the update keeps and the backup takes", () => {
  const { LU_SETTINGS_FILES } = require("../../tools/lu-update/inventory");
  const { LU_KEEP_PLAYER, LU_CARRY } = require("../../tools/lu-update/fullTree");
  assert.ok(LU_SETTINGS_FILES.includes("evejs.config.x-eve.local.json"), "the backup treats it as data");
  assert.ok(LU_KEEP_PLAYER.includes("evejs.config.x-eve.local.json"), "an update keeps the player's copy");
  assert.ok(!(("evejs.config.x-eve.local.json") in LU_CARRY), "kept whole, not merged: the player's own choice is never rewritten");
  assert.equal(LU_CARRY["evejs.config.x-eve.json"], "json", "the profile itself is carried (the player's file stays)");
});
