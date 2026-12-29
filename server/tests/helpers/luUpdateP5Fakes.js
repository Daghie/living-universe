"use strict";

// Fixtures for the b23 O3 P5 update tests (server/tests/luUpdateUpdate.test.js).
//
// makeInstall() builds a tiny full LU install in a temp folder (direct-deploy receipts, policy,
// settings files, a world and a market SQLite file, node_modules markers); makePackage() builds
// the next release beside it. Inventory/backup/process behavior is modeled in
// miniature; ordered migration hashes and durable fences use real LU components.
// No real world, market or install is opened; modeled readiness does not boot LU.

const crypto = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

const repoRoot = path.join(__dirname, "..", "..", "..");
const WORLD = "_local/gameStore/gamestore.sqlite";
const MARKET = "externalservices/market-server/data/generated/market.sqlite";
const POLICY = "tools/Updater/update-policy.json";
const STATE_REL = "_backup/lu-data/.lu-update-state.json";
const CONTRACT_REL = "server/src/space/npc/ambientTraffic/livingUniverseCompatibility.json";
const CONTRACT = Object.freeze({ populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 6,
  legacyStorageSchemaVersions: [2, 3, 4, 5], rowSplitRevision: 2 });

function abs(root, rel) {
  return path.join(root, ...rel.split("/"));
}

function writeFile(root, rel, content) {
  const file = abs(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function readText(root, rel) {
  return fs.readFileSync(abs(root, rel), "utf8");
}

let tempCounter = 0;
function tempDir(t, name = "lu-p5") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `${name}-${process.pid}-${(tempCounter += 1)}-`));
  if (t && t.after) t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

let clock = Date.parse("2026-11-14T10:00:00Z");
function nextNow() {
  clock += 61_000;
  return new Date(clock);
}

function sha(file) {
  return crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

// Every file under root except the backup folder, with its hash; SQLite files by their rows.
function snapshot(root) {
  const out = {};
  const walk = (dir) => {
    for (const name of fs.readdirSync(abs(root, dir || "."))) {
      const rel = dir ? `${dir}/${name}` : name;
      if (rel === "_backup") continue;
      const st = fs.lstatSync(abs(root, rel));
      if (st.isDirectory()) walk(rel);
      else if (rel.endsWith(".sqlite") && !rel.includes("/standard-market/")) out[rel] = `rows:${JSON.stringify(dbRows(abs(root, rel)))}`;
      else if (/\.sqlite-(wal|shm)$/.test(rel)) continue;
      else out[rel] = sha(abs(root, rel));
    }
  };
  walk("");
  return out;
}

function dbRows(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    // Per-update challenge history is operational metadata; its exact append-
    // only rules have dedicated audit/readiness tests. Compare played state here.
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '_persistence%' AND name <> '_lu_world_upgrades' ORDER BY name").all().map((r) => r.name);
    const out = {};
    for (const t of tables) out[t] = db.prepare(`SELECT * FROM "${t}" ORDER BY 1`).all().map((r) => ({ ...r }));
    return out;
  } finally {
    db.close();
  }
}

function writeFixturePopulation(db) {
  // A supported, already persisted population. These are orchestration tests,
  // not NPC boot tests, and must not substitute version stamps for real data.
  const codec = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingUniverseStorage"));
  const population = require(path.join(repoRoot, "tools/lu-update/populationCompatibility"));
  const state = { ...codec.buildDefaultState(), populationRevision: 21, populationSize: 1,
    createdAtMs: 5, updatedAtMs: 10, corporateTerritories: { version: 1, rules: {}, corporations: [] },
    actors: { a: { actorID: "a", characterID: 2120000001, flightID: "f", currentSystemID: 300,
      trainedSkills: { 3380: 3 }, unknownProgress: { completed: 17 } } },
    flights: { f: { flightID: "f", actorIDs: ["a"], currentSystemID: 300, phase: "virtual_transit" } } };
  db.exec("CREATE TABLE npcRuntimeState (key TEXT PRIMARY KEY,json TEXT NOT NULL)");
  db.prepare("INSERT INTO npcRuntimeState VALUES ('livingUniverse',?)").run(JSON.stringify(state));
  population.writePopulationSnapshot({ db, state: population.readPopulationSnapshot({ db }).state });
}

function makeWorld(file, rows = [["140000001", "{\"name\":\"Pilot\"}"]]) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("CREATE TABLE characters (key TEXT PRIMARY KEY, json TEXT)");
  db.exec(`CREATE TABLE _persistence_owners (owner_role TEXT PRIMARY KEY, epoch INTEGER NOT NULL, instance_id TEXT NOT NULL,
    active INTEGER NOT NULL, exclusive INTEGER NOT NULL DEFAULT 0, lease_expires_at INTEGER NOT NULL, acquired_at TEXT NOT NULL, released_at TEXT)`);
  for (const [k, v] of rows) db.prepare("INSERT INTO characters VALUES (?, ?)").run(k, v);
  writeFixturePopulation(db);
  db.exec("CREATE TABLE _lu_world_identity (id INTEGER PRIMARY KEY CHECK(id=1),world_id TEXT NOT NULL,created_at TEXT NOT NULL)");
  db.prepare("INSERT INTO _lu_world_identity VALUES (1,?,?)").run(crypto.randomUUID(), "2026-11-14T10:00:00.000Z");
  db.close();
}

function completeFixtureGenesis(root) {
  const db = new DatabaseSync(abs(root, WORLD));
  try { writeFixturePopulation(db); } finally { db.close(); }
}

async function publishFixtureReady(root) {
  // Model the completed boot in these orchestration tests, with a real local
  // listener and a real persisted population/identity. This does not boot LU.
  const readiness = require(path.join(repoRoot, "tools/lu-update/worldReadiness"));
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  try {
    const observation = { worldPath: abs(root, WORLD), listenerBound: server.listening,
      bootOutcome: { ran: true, done: true, persistenceSettled: true }, bootStartedAt: new Date().toISOString() };
    // fw5 join j2: a fast-class update's pending receipt carries a fingerprint lineage, whose boot
    // needs the start guard's attempt record of THIS boot (piece B); a full-path receipt has none.
    let pending = null;
    try { pending = JSON.parse(fs.readFileSync(abs(root, readiness.PENDING_REL), "utf8")); } catch { /* no pending receipt */ }
    if (pending && pending.lineage) {
      require(path.join(repoRoot, "tools/lu-update/firstStart")).writeAttemptRecord(root,
        { nonce: pending.nonce, pid: process.pid, bootStartedAt: observation.bootStartedAt });
    }
    const prepared = readiness.prepareReady(root, observation);
    if (!prepared.ok) throw new Error(prepared.message);
    const db = new DatabaseSync(abs(root, WORLD));
    try {
      const key = readiness.BOOT_WITNESS_ROOT.slice(1), row = db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(key);
      const witnesses = row ? JSON.parse(row.json) : {};
      witnesses[prepared.witness.nonce] = prepared.witness;
      // Model the runtime owner's already-acknowledged write; runtime ownership
      // and real LU boots are exercised by separate integration/world tests.
      db.prepare("INSERT INTO npcRuntimeState VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json").run(key, JSON.stringify(witnesses));
    } finally { db.close(); }
    const result = readiness.publishReady(root, { ...observation, witness: prepared.witness });
    if (!result.ok || result.skipped) throw new Error(`Fixture readiness refused: ${result.message || result.reason}`);
    const checked = readiness.checkReady(root, { worldPath: abs(root, WORLD) });
    if (!checked.ok) throw new Error(checked.message);
    return result;
  } finally { await new Promise((resolve) => server.close(resolve)); }
}

function makeMarket(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec("CREATE TABLE orders (id INTEGER PRIMARY KEY, type_id INTEGER, price REAL, qty INTEGER)");
  db.exec("CREATE TABLE wallets (owner TEXT PRIMARY KEY, isk REAL)");
  db.prepare("INSERT INTO orders VALUES (1, 34, 5.5, 1000)").run();
  db.prepare("INSERT INTO orders VALUES (2, 35, 9.25, 400)").run();
  db.prepare("INSERT INTO wallets VALUES ('140000001', 1234567.5)").run();
  db.close();
}

const BASE_XEVE = { livingUniverseEnabled: true, livingUniversePopulationSize: 5000, retiredSetting: 3, nested: { a: 1, b: 2 } };
const NEW_XEVE = { livingUniverseEnabled: true, livingUniversePopulationSize: 5000, brandNewSetting: true, nested: { a: 1, b: 2, c: 3 } };

// The settings the release's code knows (its server/src/config/schema), by key. Not every one is in
// the release's evejs.config.x-eve.json: like the real profile, that file lists only some of them.
const KNOWN_KEYS = ["livingUniverseEnabled", "livingUniversePopulationSize", "brandNewSetting", "nested",
  "phantomBidsEnabled", "livingEconomyStationTradingEnabled", "livingEconomyNpcRestockEnabled"];
function schemaSource(keys) {
  return `"use strict";\nmodule.exports = ${JSON.stringify(keys.map((key) => ({ domain: "xeve", key })))};\n`;
}

// Free loopback ports for the install's game/gateway/images/market config, so a real
// checkServersStopped never sees an owner server running on 26000/41110.
async function freePort() {
  const net = require("node:net");
  return new Promise((resolve) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}
async function usePorts(root) {
  const [game, gateway, images, http, rpc] = [await freePort(), await freePort(), await freePort(), await freePort(), await freePort()];
  writeFile(root, "config/server.json", JSON.stringify({ network: { serverPort: game }, gateway: { microservicesPort: gateway },
    images: { imageServerUrl: `http://127.0.0.1:${images}/` }, mine: "player" }, null, 2));
  const toml = "externalservices/market-server/config/market-server.local.toml";
  writeFile(root, toml, readText(root, toml).replace("port = 41110", `port = ${http}`).replace("port = 41111", `port = ${rpc}`));
}

const TOML = (port, rpc, extra = "") => `# market config\r\n[network]\r\nport = ${port}\r\n\r\n[rpc]\r\nenabled = true\r\nport = ${rpc}\r\n\r\n[storage]\r\ndatabase_path = "data/generated/market.sqlite"\r\n${extra}`;

function popFile(rev) {
  return `"use strict";\nfunction x() {\n  const POPULATION_REVISION = ${rev};\n  return POPULATION_REVISION;\n}\nmodule.exports = { x };\n`;
}

// The program files every release carries.
function releaseFiles({ evejs, version, a = "a1", extraFiles = {}, popRev = 21, xeve = BASE_XEVE, toml = TOML(40110, 40111), deps = { x: "1.0.0" } }) {
  return {
    "server/index.js": "// server\n",
    "StartServer.bat": "@echo off\r\n",
    "package.json": JSON.stringify({ name: "evejs", version: evejs }, null, 2),
    "package-lock.json": JSON.stringify({ packages: { "": { version: evejs } } }, null, 2),
    "server/package.json": JSON.stringify({ name: "server", dependencies: deps }, null, 2),
    "server/package-lock.json": JSON.stringify({ packages: { "": { version }, "node_modules/x": deps } }, null, 2),
    "config/version.json": JSON.stringify({ evejsVersion: evejs, configSchemaVersion: 3 }, null, 2),
    [POLICY]: fs.readFileSync(abs(repoRoot, POLICY)),
    "config/server.json": JSON.stringify({ network: { serverPort: 26000 } }, null, 2),
    "config/xeve.json": JSON.stringify({ fromRelease: version }, null, 2),
    "evejs.config.x-eve.json": JSON.stringify(xeve, null, 2),
    "externalservices/market-server/config/market-server.local.toml": toml,
    "externalservices/market-server/src/main.rs": "fn main() {}\n",
    "externalservices/market-server/crates/market-common/src/store_fence.rs": fs.readFileSync(abs(repoRoot, "externalservices/market-server/crates/market-common/src/store_fence.rs")),
    "tools/ServerStack/EnsureMarketServer.ps1": fs.readFileSync(abs(repoRoot, "tools/ServerStack/EnsureMarketServer.ps1")),
    "server/src/a.js": `module.exports = "${a}";\n`,
    "server/src/space/npc/ambientTraffic/livingUniverseRuntime.js": popFile(popRev),
    [CONTRACT_REL]: JSON.stringify({ ...CONTRACT, populationRevision: popRev }),
    ...extraFiles,
  };
}

/**
 * makeInstall(t, opts) -> root. A full LU install made by the direct-deploy installer: receipts,
 * stamp (unless stamp: false), installed-files list, world, market, node_modules markers, the
 * player's edited settings, and a community tool no release owns.
 */
function makeInstall(t, opts = {}) {
  const root = tempDir(t, "lu-p5-install");
  const evejs = opts.evejs || "261108.1";
  const files = releaseFiles({ evejs, version: "261110.1", extraFiles: { "server/src/dropped.js": "old\n", "server/src/unchanged.js": "same\n" }, ...(opts.release || {}) });
  for (const [rel, content] of Object.entries(files)) writeFile(root, rel, content);
  writeFile(root, ".evejs-installed-files.json", JSON.stringify({ schema: "evejs.installed-files.v1", files: Object.keys(files).sort() }, null, 2));
  if (opts.stamp !== false) {
    writeFile(root, "config/lu-version.json", JSON.stringify({ format: 1, luRelease: "261110.1", bundle: 22, commit: "a".repeat(40), evejsVersion: evejs, worldDataLevel: 0 }, null, 2));
  }
  // The player's edits.
  writeFile(root, "config/server.json", JSON.stringify({ network: { serverPort: 26000 }, mine: "player" }, null, 2));
  writeFile(root, "config/xeve.json", JSON.stringify({ playerXeve: 1 }, null, 2));
  writeFile(root, "evejs.config.x-eve.json", JSON.stringify({ ...BASE_XEVE, livingUniversePopulationSize: 7777, nested: { a: 9, b: 2 } }, null, 2));
  writeFile(root, "externalservices/market-server/config/market-server.local.toml", TOML(41110, 41111));
  writeFile(root, ".env", "PLAYER=1\n");
  writeFile(root, "evejs.config.local.json", "{\"local\":true}\n");
  writeFile(root, "tools/community/killboard.js", "// operator's own tool\n");
  writeFile(root, "_local/certs/server.pem", "CERT\n");
  writeFile(root, "node_modules/marker.txt", "old root modules\n");
  writeFile(root, "server/node_modules/marker.txt", "old server modules\n");
  if (opts.world !== false) makeWorld(abs(root, WORLD));
  makeMarket(abs(root, MARKET));
  if (opts.shape === "git") fs.mkdirSync(path.join(root, ".git"));
  if (opts.shape !== "git" && opts.shape !== "none") writeReceipts(root, Object.keys(files));
  return root;
}

function writeReceipts(root, ship) {
  // Like the owner's b22 receipt: LU files managed, config/*.json and the LU profile seeded.
  const listed = ship.filter((rel) => rel.startsWith("server/src/") || rel.startsWith("config/") || rel === "evejs.config.x-eve.json");
  const files = listed.sort().map((rel) => {
    if ((rel.startsWith("config/") && rel.endsWith(".json")) || rel === "evejs.config.x-eve.json") return { path: rel, kind: "seeded-operator-config" };
    return { path: rel, kind: "managed", size: fs.statSync(abs(root, rel)).size, sha256: sha(abs(root, rel)).toUpperCase() };
  });
  writeFile(root, "_local/living-universe-direct-deploy/install.json", JSON.stringify({
    schema: "living-universe-direct-deployment/2", playableRoot: root, evejsVersion: "261108.1",
    source: { repository: "Clogs/living-universe-legacy", candidateCommit: "a".repeat(40), baselineTag: "stock-261018.1" },
  }, null, 2));
  writeFile(root, "_local/living-universe-direct-deploy/managed-install.json", JSON.stringify({
    schema: "living-universe-direct-managed-install/2", sourceCommit: "a".repeat(40), sourceTreeSha256: "X", fileCount: files.length, files,
  }, null, 2));
}

/**
 * makePackage(t, opts) -> root of the next release: a.js changed, dropped.js gone, b.js new, new
 * settings keys, a stamp. opts.steps: { "0001-name.js": source } world steps; opts.marketSteps;
 * opts.deps changes server dependencies (npm ci); opts.marketSource changes the market sources.
 */
function makePackage(t, opts = {}) {
  const root = tempDir(t, "lu-p5-package");
  const evejs = opts.evejs || "261108.1";
  // FW5 piece A: b.js must be valid JavaScript - the fast class compiles every changed .js.
  const extra = { "server/src/b.js": "module.exports = 2;\n", "server/src/unchanged.js": "same\n", ...(opts.extraFiles || {}) };
  if (opts.marketSource) extra["externalservices/market-server/src/main.rs"] = "fn main() { println!(\"v2\"); }\n";
  const files = releaseFiles({
    evejs, version: opts.release || "261114.1", a: "a2", extraFiles: extra, popRev: opts.popRev || 21,
    xeve: NEW_XEVE, toml: TOML(40110, 40111, "[logging]\r\nlog_level = \"info\"\r\n"), deps: opts.deps || { x: "1.0.0" },
  });
  for (const [rel, content] of Object.entries(files)) writeFile(root, rel, content);
  if (opts.standardMarket !== false) {
    // The real policy requires the LU Standard Market carry file (a small fixture + its own SHA, never the seal).
    const bytes = Buffer.from("fixture standard market\n");
    writeFile(root, "externalservices/market-server/standard-market/market.sqlite", bytes);
    writeFile(root, "externalservices/market-server/standard-market/SHA256SUMS", `${require("node:crypto").createHash("sha256").update(bytes).digest("hex")}  market.sqlite\n`);
  }
  if (opts.schema !== false) writeFile(root, "server/src/config/schema/index.js", schemaSource(opts.schema || KNOWN_KEYS));
  if (opts.guard) {
    // The real server-start guard, recover tool and hook, and a server/index.js that calls the
    // hook first the way the real one does, then says it started.
    for (const name of fs.readdirSync(abs(repoRoot, "tools/lu-update"))) {
      if (name.endsWith(".js")) writeFile(root, `tools/lu-update/${name}`, fs.readFileSync(abs(repoRoot, `tools/lu-update/${name}`)));
    }
    for (const rel of ["tools/lu-update.js", "server/src/_secondary/luUpdateGuard.js", "server/src/config/dataRoot.js",
      "server/src/gameStore/storeRoot.js", "server/src/gameStore/splitStorage.js",
      "server/src/gameStore/sharedSaveSwap.js",
      "server/src/space/npc/ambientTraffic/livingUniverseStorage.js",
      // The installed tool loads this one for backup, restore and undo (a world kept elsewhere).
      "server/src/_secondary/luWorldLevelGate.js"]) {
      writeFile(root, rel, fs.readFileSync(abs(repoRoot, rel)));
    }
    writeFile(root, "server/index.js", "\"use strict\";\nconst path = require(\"path\");\n" +
      "const luUpdateGuard = require(path.join(__dirname, \"./src/_secondary/luUpdateGuard\"));\n" +
      "luUpdateGuard.enforceAtStart(null, { journalOnly: true });\n" +
      "luUpdateGuard.enforceAtStart(\n" +
      "  require(path.join(__dirname, \"./src/gameStore/storeRoot\")).resolveStoreRoot());\nconsole.log(\"SERVER STARTED\");\n");
  }
  if (opts.stamp !== false) {
    writeFile(root, "config/lu-version.json", JSON.stringify({
      format: 1, luRelease: opts.release || "261114.1", bundle: opts.bundle ?? 23, commit: opts.commit || "b".repeat(40),
      evejsVersion: opts.stampEvejs || evejs, worldDataLevel: opts.worldDataLevel ?? 0,
    }, null, 2));
  }
  for (const [name, src] of Object.entries(opts.steps || {})) writeFile(root, `tools/lu-update/migrations/${name}`, src);
  for (const [name, src] of Object.entries(opts.marketSteps || {})) writeFile(root, `tools/lu-update/market-steps/${name}`, src);
  return root;
}

// ---------------------------------------------------------------------------------------------
// Fake P1-P4 in their real shapes.

function refusal(code, message, next = "Fix it and run again.", details) {
  const r = { code, message, nothingChanged: true, next };
  if (details !== undefined) r.details = details;
  return r;
}

const DATA_PREFIXES = ["_local/", "config/server.json", "config/xeve.json", "evejs.config.x-eve.json", "evejs.config.local.json",
  ".env", ".evejs-installed-files.json", "externalservices/market-server/config/market-server.local.toml", "externalservices/market-server/data/"];

function listFiles(root, rel = "") {
  const out = [];
  let names;
  try {
    names = fs.readdirSync(rel ? abs(root, rel) : root);
  } catch {
    return out;
  }
  for (const name of names) {
    const r = rel ? `${rel}/${name}` : name;
    const st = fs.lstatSync(abs(root, r));
    if (st.isDirectory()) out.push(...listFiles(root, r));
    else out.push(r);
  }
  return out;
}

function fakeInventory(control = {}) {
  return {
    detectInstallShape(root) {
      const isGit = fs.existsSync(path.join(root, ".git"));
      const dd = fs.existsSync(abs(root, "_local/living-universe-direct-deploy/install.json"));
      const shape = isGit ? "git-checkout" : dd ? "direct-deploy" : "unknown";
      return {
        shape, adapter: dd && !isGit ? "full-tree" : null, isGit, records: [], stockMarkers: true,
        backupAllowed: true, updateAllowed: dd && !isGit,
        refusal: isGit ? refusal("GIT_CHECKOUT_NO_UPDATE", "This folder is a Git checkout. Backup and restore work here; update does not.", "Update a Git checkout with Git.")
          : dd ? null : refusal("UNKNOWN_SHAPE", "Unknown install.", "Use the LU installer."),
      };
    },
    buildInventory(root) {
      const entries = listFiles(root).filter((rel) => DATA_PREFIXES.some((p) => rel === p || (p.endsWith("/") && rel.startsWith(p))))
        .filter((rel) => !rel.startsWith("_local/sde"))
        .sort()
        .map((rel) => {
          const isMain = rel.endsWith(".sqlite");
          const side = /\.sqlite-(wal|shm)$/.exec(rel);
          return {
            path: rel, absPath: abs(root, rel), type: "file", linkTarget: null, size: fs.statSync(abs(root, rel)).size,
            category: rel === WORLD ? "world" : rel === MARKET ? "market" : "settings",
            sqlite: isMain ? "main" : side ? side[1] : null, sqliteMain: side ? rel.replace(/-(wal|shm)$/, "") : null,
            copyMethod: isMain ? "vacuum-into" : side ? "skip-sidecar" : "copy",
          };
        });
      return {
        installRoot: root, policyPath: abs(root, POLICY), withLogs: false, entries, excluded: [],
        reference: { entries: [], fingerprint: null, tables: 0, unsavedTables: [] },
        dataRootOverride: control.dataRootOverride || null,
        marketDatabase: fs.existsSync(abs(root, MARKET)) ? MARKET : null,
        worldDatabase: fs.existsSync(abs(root, WORLD)) ? WORLD : null,
        totals: { files: entries.length, links: 0, bytes: 1000, sqliteBytes: 0, estimateBytes: 1000, neededBytes: 1100 },
        warnings: [],
      };
    },
    async checkServersStopped(root, options = {}) {
      // Like P1: a live lease row in the world refuses (the caller's own included). Like the real one, a dry run
      // passes readFile and the rows come from its private copy.
      const world = abs(root, WORLD);
      const leases = options.skipWorld ? [] : liveLeases(options.readFile ? options.readFile(world) : world);
      if (leases.length) {
        return { ok: false, ports: [], leases, worldChecked: true,
          refusals: [refusal("LEASE_ACTIVE", "The world is still marked in use by maintenance.", "Wait 10 minutes.", { leases })] };
      }
      if (control.serverRunning) {
        return { ok: false, ports: [{ name: "game", source: "config/server.json", port: 26000, open: true }], leases: [], worldChecked: true,
          refusals: [refusal("SERVER_PORT_OPEN", "The game server is still running (port 26000 answers).", "Stop the server, then run the command again.")] };
      }
      return { ok: true, ports: [], leases: [], worldChecked: true, refusals: [] };
    },
    checkDiskSpace({ installRoot, backupRoot, neededBytes, installNeededBytes = 0 }) {
      const low = control.lowDisk;
      const r = low ? [refusal("LOW_DISK_BACKUP", "Not enough space.", "Free space.")] : [];
      return { ok: !low, backup: { path: backupRoot, measuredAt: backupRoot, freeBytes: 1e12, neededBytes, ok: !low },
        install: { path: installRoot, freeBytes: 1e12, neededBytes: installNeededBytes, ok: true }, sameDrive: true, refusals: r };
    },
  };
}

function liveLeases(worldFile) {
  if (!fs.existsSync(worldFile)) return [];
  const db = new DatabaseSync(worldFile, { readOnly: true });
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE name = '_persistence_owners'").get()) return [];
    return db.prepare("SELECT owner_role, instance_id, lease_expires_at FROM _persistence_owners WHERE active = 1 AND lease_expires_at > ?")
      .all(Date.now()).map((r) => ({ ownerRole: r.owner_role, instanceId: r.instance_id, active: true, exclusive: true, leaseExpiresAt: r.lease_expires_at, live: true, waitMs: r.lease_expires_at - Date.now() }));
  } finally {
    db.close();
  }
}

function setLeaseRow(worldFile, instanceId, active) {
  const db = new DatabaseSync(worldFile);
  try {
    if (active) {
      db.prepare(`INSERT INTO _persistence_owners VALUES ('maintenance', 1, ?, 1, 1, ?, 'now', NULL)
        ON CONFLICT(owner_role) DO UPDATE SET instance_id = excluded.instance_id, active = 1, lease_expires_at = excluded.lease_expires_at`).run(instanceId, Date.now() + 600_000);
    } else {
      db.prepare("UPDATE _persistence_owners SET active = 0, lease_expires_at = 0 WHERE instance_id = ?").run(instanceId);
    }
  } finally {
    db.close();
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${JSON.stringify(value, null, 2)}\n`);
  require(path.join(repoRoot, "tools/lu-update/atomicFile")).renameWithRetry(`${file}.tmp`, file);
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function backupRootOf(root) {
  return abs(root, "_backup/lu-data");
}

function fakeState() {
  const statePath = (root) => abs(root, STATE_REL);
  return {
    statePath,
    readState(root) {
      if (!fs.existsSync(statePath(root))) return null;
      return readJson(statePath(root)) || { format: null, unreadable: true };
    },
    writeState(root, state) {
      const value = { format: 1, pid: process.pid, ...state, updatedAt: new Date().toISOString() };
      writeJsonAtomic(statePath(root), value);
      return value;
    },
    clearState(root) {
      fs.rmSync(statePath(root), { force: true });
    },
  };
}

function fakeBackup(inventory, state, control = {}) {
  let n = 0;
  const api = {
    acquireRunLock(root) {
      const file = abs(root, "_backup/lu-data/.run.lock");
      fs.mkdirSync(path.dirname(file), { recursive: true });
      try {
        fs.writeFileSync(file, String(process.pid), { flag: "wx" });
      } catch {
        return { ok: false, refusals: [refusal("RUN_IN_PROGRESS", "Another run is going on.", "Wait.")] };
      }
      let released = false;
      return { ok: true, path: file, release() { if (!released) { released = true; fs.rmSync(file, { force: true }); } } };
    },
    acquireMaintenanceLease(worldFile) {
      // Exercise real renewal/token checks; a no-op lease cannot prove that
      // rehearsal and live apply were fenced continuously.
      return require(path.join(repoRoot, "tools/lu-update/storeFence")).acquireStoreFence(worldFile,
        { ownerRole: "maintenance", exclusive: true });
    },
    releaseLeaseRow(worldFile, instanceId) {
      setLeaseRow(worldFile, instanceId, false);
      return 1;
    },
    defaultBackupRoot: backupRootOf,
    async createBackup(root, options = {}) {
      if (control.failBackup) return { ok: false, refusals: [refusal("BACKUP_FAILED", "The backup failed.", "Free space.")], warnings: [] };
      if (!options.ignoreState && state.readState(root)) return { ok: false, refusals: [refusal("RUN_UNFINISHED", "unfinished", "recover")], warnings: [] };
      if (!options.skipChecks) {
        const servers = await inventory.checkServersStopped(root);
        if (!servers.ok) return { ok: false, refusals: servers.refusals, warnings: [] };
      }
      const inv = inventory.buildInventory(root);
      if (inv.dataRootOverride) return { ok: false, refusals: [refusal("DATA_ROOT_OVERRIDE", "override", "unset")], warnings: [] };
      const date = options.now || nextNow();
      const name = `${date.toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 15)}-${options.kind || "manual"}-${(n += 1)}`;
      const dir = path.join(options.backupRoot || backupRootOf(root), name);
      const entries = [];
      for (const e of inv.entries) {
        if (e.copyMethod === "skip-sidecar") continue;
        const to = abs(path.join(dir, "data"), e.path);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        if (e.copyMethod === "vacuum-into") {
          const db = new DatabaseSync(e.absPath, { readOnly: true });
          db.exec(`VACUUM INTO '${to.replace(/'/g, "''")}'`);
          db.close();
          // P2: the run's own lease is marked released inside the copy.
          const held = (options.leases || []).find(lease => path.resolve(lease.path || lease.worldFile) === path.resolve(e.absPath)) ||
            (e.path === WORLD ? options.lease : null);
          if (held) setLeaseRow(to, held.instanceId, false);
        } else fs.copyFileSync(e.absPath, to);
        entries.push({ path: e.path, type: "file", size: fs.statSync(to).size, sha256: sha(to), sqlite: e.sqlite === "main" ? { tables: [] } : null, copyMethod: e.copyMethod });
      }
      const manifest = { format: 1, name, createdAt: date.toISOString(), kind: options.kind || "manual", label: options.label || null,
        pinned: Boolean(options.pinned), entries, worldDatabase: inv.worldDatabase, marketDatabase: inv.marketDatabase, totals: { bytes: 1 } };
      writeJsonAtomic(path.join(dir, "manifest.json"), manifest);
      let pruned = { removed: [], kept: [], failed: [] };
      if (options.prune !== false) pruned = api.pruneBackups(backupRootOf(root), { protect: options.protect || [] });
      return { ok: true, backup: { name, path: dir, manifest }, secondCopy: null, pruned, warnings: [], refusals: [] };
    },
    readManifest(dir) {
      const m = readJson(path.join(dir, "manifest.json"));
      if (!m) return { ok: false, refusals: [refusal("NO_MANIFEST", "unfinished backup", "use another")] };
      return { ok: true, manifest: m, path: dir };
    },
    async verifyBackup(dir) {
      const read = api.readManifest(dir);
      if (!read.ok) return { ...read, problems: [], checked: 0 };
      const problems = read.manifest.entries.filter((e) => !fs.existsSync(abs(path.join(dir, "data"), e.path)) || sha(abs(path.join(dir, "data"), e.path)) !== e.sha256)
        .map((e) => ({ path: e.path, problem: "hash" }));
      return { ok: problems.length === 0, name: path.basename(dir), path: dir, manifest: read.manifest, checked: read.manifest.entries.length, problems, refusals: [] };
    },
    listBackups(root) {
      const base = backupRootOf(root);
      let names = [];
      try {
        names = fs.readdirSync(base).filter((x) => !x.startsWith("."));
      } catch {
        return [];
      }
      return names.map((name) => {
        const dir = path.join(base, name);
        const m = readJson(path.join(dir, "manifest.json"));
        return m ? { name, path: dir, location: "primary", complete: true, kind: m.kind, label: m.label, createdAt: m.createdAt, verified: true, pinned: m.pinned === true }
          : { name, path: dir, location: "primary", complete: false, kind: null, createdAt: null, verified: false, pinned: false };
      }).sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
    },
    // Same rules as P2: keep the 2 newest unpinned of each automatic kind; never manual, pinned,
    // the newest verified one; each removal named with its size in update.log.
    pruneBackups(base, { keep = { "pre-update": 2, "pre-restore": 2 }, protect = [] } = {}) {
      const items = api.listBackups(path.dirname(path.dirname(base))).filter((b) => b.complete);
      const newestVerified = items.find((b) => b.verified);
      const removedItems = [];
      for (const kind of ["pre-update", "pre-restore"]) {
        items.filter((b) => b.kind === kind && !b.pinned).slice(keep[kind]).forEach((b) => {
          if (newestVerified && b.name === newestVerified.name) return;
          if (protect.includes(b.name)) return;
          const sizeBytes = realBackup().folderBytes(b.path);
          fs.rmSync(b.path, { recursive: true, force: true });
          removedItems.push({ name: b.name, sizeBytes, location: "primary", path: b.path });
        });
      }
      const lines = realBackup().removalLines({ removedItems });
      if (lines.length) fs.appendFileSync(path.join(base, "update.log"), lines.map((l) => `${l}\n`).join(""));
      const removed = removedItems.map((r) => r.name);
      return { removed, removedItems, failed: [], kept: items.map((b) => b.name).filter((x) => !removed.includes(x)) };
    },
    pruneInstall(root, options = {}) {
      return api.pruneBackups(options.backupRoot || backupRootOf(root), options);
    },
    removalLines: (pruned) => realBackup().removalLines(pruned),
    folderBytes: (dir) => realBackup().folderBytes(dir),
    spaceReport: (root, options) => realBackup().spaceReport(root, options),
    setPinned(dir, pinned) {
      const read = api.readManifest(dir);
      if (!read.ok) return read;
      writeJsonAtomic(path.join(dir, "manifest.json"), { ...read.manifest, pinned: Boolean(pinned) });
      return { ok: true, path: dir, pinned: Boolean(pinned), second: null };
    },
    resolveBackup(root, nameOrPath) {
      if (!nameOrPath) return null;
      if (path.isAbsolute(nameOrPath)) return nameOrPath;
      return path.join(backupRootOf(root), nameOrPath);
    },
  };
  return api;
}

function realBackup() {
  return require(path.join(__dirname, "..", "..", "..", "tools", "lu-update", "backup.js"));
}

function fakeRestore(backupApi, inventory, state) {
  return {
    async restoreBackup(root, ref, options = {}) {
      if (state.readState(root)) return { ok: false, refusals: [refusal("RUN_UNFINISHED", "unfinished", "recover")], warnings: [] };
      const dir = backupApi.resolveBackup(root, ref);
      const v = await backupApi.verifyBackup(dir);
      if (!v.ok) return { ok: false, refusals: [refusal("BACKUP_DAMAGED", "damaged", "another")], warnings: [] };
      const servers = await inventory.checkServersStopped(root);
      if (!servers.ok) return { ok: false, refusals: servers.refusals, warnings: [] };
      const inBackup = new Set(v.manifest.entries.map((e) => e.path));
      for (const e of inventory.buildInventory(root).entries) {
        if (!inBackup.has(e.path)) fs.rmSync(e.absPath, { force: true });
      }
      for (const e of v.manifest.entries) {
        const to = abs(root, e.path);
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(abs(path.join(dir, "data"), e.path), to);
        if (e.copyMethod === "vacuum-into") for (const s of ["-wal", "-shm"]) fs.rmSync(`${to}${s}`, { force: true });
      }
      // Like P3's finishCommitted: prune by the keep rule, keeping the backup restored from.
      if (options.afterRestore) state.writeState(root, options.afterRestore);
      const pruned = backupApi.pruneInstall(root, { protect: [path.basename(dir)] });
      return { ok: true, restored: { name: path.basename(dir), path: dir, manifest: v.manifest }, safetyBackup: null, pruned, warnings: [], refusals: [] };
    },
    async recoverInterruptedRun(root) {
      const s = state.readState(root);
      if (!s) return { ok: true, action: "none", warnings: [], refusals: [] };
      if (s.op !== "restore") return { ok: false, warnings: [], refusals: [refusal("STATE_UNKNOWN", `The unfinished run is an ${s.op} run, which this command cannot finish.`, "Look.")] };
      state.clearState(root);
      return { ok: true, action: "cleaned-up", warnings: [], refusals: [] };
    },
    getStatus(root) {
      const s = state.readState(root);
      return s ? { unfinished: true, op: s.op, phase: s.phase, running: false, message: `An LU ${s.op} did not finish.`, state: s }
        : { unfinished: false, op: null, phase: null, running: false, message: "No restore or update is unfinished.", state: null };
    },
  };
}

function fakeStamp() {
  const DATE = /^(\d{6})\.(\d+)$/;
  const parse = (v) => {
    const m = DATE.exec(String(v || ""));
    return m ? [Number(m[1]), Number(m[2])] : null;
  };
  const compareVersions = (a, b) => {
    const l = parse(a);
    const r = parse(b);
    if (!l || !r) return null;
    for (let i = 0; i < 2; i += 1) if (l[i] !== r[i]) return l[i] < r[i] ? -1 : 1;
    return 0;
  };
  const live = (root) => (readJson(abs(root, "config/version.json")) || {}).evejsVersion || null;
  return {
    STAMP_RELATIVE_PATH: path.join("config", "lu-version.json"),
    compareVersions,
    readStamp(root) {
      const s = readJson(abs(root, "config/lu-version.json"));
      if (!s) return { present: false, path: abs(root, "config/lu-version.json"), stamp: { format: 1, luRelease: null, bundle: 0, commit: null, evejsVersion: live(root), worldDataLevel: 0 }, liveEvejsVersion: live(root) };
      return { present: true, path: abs(root, "config/lu-version.json"), stamp: s, liveEvejsVersion: live(root) };
    },
    writeStamp(root, s) {
      writeJsonAtomic(abs(root, "config/lu-version.json"), s);
      return abs(root, "config/lu-version.json");
    },
    checkUpdateCompatibility({ installed, pkg, worldLevel = 0, liveEvejsVersion }) {
      const current = installed.stamp;
      const evejs = liveEvejsVersion !== undefined ? liveEvejsVersion : installed.liveEvejsVersion || current.evejsVersion;
      if (!pkg) return { ok: false, action: null, writesStamp: false, order: null, reasons: ["The package cannot be used: it has no LU version stamp."], notes: [], stampMismatch: false };
      const reasons = [];
      if (evejs && pkg.evejsVersion !== evejs) reasons.push(`The package is for EveJS ${pkg.evejsVersion}, this install runs EveJS ${evejs}.`);
      const c = compareVersions(current.luRelease, pkg.luRelease);
      const order = c !== null ? { order: c, by: "luRelease" } : { order: Math.sign((current.bundle || 0) - pkg.bundle), by: "bundle" };
      if (installed.present && order.order > 0) reasons.push("The package is older than this install. Use undo-update or restore to go back.");
      if (worldLevel > pkg.worldDataLevel) reasons.push(`The world is at world-data level ${worldLevel}; the package understands only up to level ${pkg.worldDataLevel}.`);
      const ok = reasons.length === 0;
      return { ok, action: ok ? (installed.present && order.order === 0 ? "repair" : "update") : null, writesStamp: ok, order, reasons, notes: [], stampMismatch: false };
    },
  };
}

function fakeWorldLevel() {
  // Use the production ordered runner/hash metadata. A fake check(null) cannot
  // stand in for same-transaction continuity validation or immutable receipts.
  return require(path.join(repoRoot, "tools/lu-update/worldLevel.js"));
}

function fakeNpm(control = {}) {
  const calls = [];
  const run = ({ cwd }) => {
    calls.push(cwd);
    if (control.failNpm) return { ok: false, code: 1, output: "npm ERR! simulated" };
    fs.mkdirSync(path.join(cwd, "node_modules"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "node_modules", "marker.txt"), "new modules\n");
    return { ok: true, code: 0, output: "" };
  };
  run.calls = calls;
  return run;
}

// Stands in for `node tools/Maintenance/reset-sovereignty.js`: like the real one it writes the
// world (a marker row) under its own maintenance lease; control.failSovereignty makes it fail
// after writing, as a crash half-way would.
function fakeRunNode(control = {}) {
  const calls = [];
  const run = ({ cwd, script }) => {
    calls.push({ cwd, script });
    const world = abs(cwd, WORLD);
    if (liveLeases(world).length) return { ok: false, code: 1, output: "store in use" };
    const db = new DatabaseSync(world);
    db.exec("CREATE TABLE IF NOT EXISTS sov_reset_marker (done INTEGER)");
    db.exec("INSERT INTO sov_reset_marker VALUES (1)");
    db.close();
    return control.failSovereignty ? { ok: false, code: 3, output: "reset exploded" } : { ok: true, code: 0, output: "" };
  };
  run.calls = calls;
  return run;
}

/** fakeDeps(control) -> deps for update.js: { inventory, backup, restore, state, stamp, worldLevel, runNpmCi }. */
function fakeDeps(control = {}) {
  const inventory = fakeInventory(control);
  const state = fakeState();
  const backup = fakeBackup(inventory, state, control);
  return {
    inventory, state, backup, restore: fakeRestore(backup, inventory, state),
    stamp: fakeStamp(), worldLevel: fakeWorldLevel(), runNpmCi: fakeNpm(control), runNode: fakeRunNode(control),
    // The suites do not ship or execute a Rust binary. Model its protocol at
    // the explicit external-process seam; SQL fencing remains production code.
    checkWriterBaseline: () => ({ ok: true, protocol: 1 }),
    checkWorldWriterBaseline: () => ({ ok: true, protocol: 1 }),
  };
}

// The Linux launcher helper's direct-LU file check (lu-compat classify_direct_lu): every listed
// file must exist; a "seeded-operator-config" file is checked for presence only, every other one
// must match its size and hash. Returns null when it passes, else the launcher's error text.
function launcherCheck(root) {
  const managed = JSON.parse(readText(root, "_local/living-universe-direct-deploy/managed-install.json"));
  for (const record of managed.files || []) {
    const file = abs(root, record.path);
    if (!fs.existsSync(file) || !fs.statSync(file).isFile()) return `Direct Living Universe managed file is missing: ${record.path}`;
    if (record.kind === "seeded-operator-config") continue;
    if (fs.statSync(file).size !== Number(record.size) || sha(file).toUpperCase() !== String(record.sha256 || "").toUpperCase()) {
      return `Direct Living Universe managed file changed: ${record.path}`;
    }
  }
  return null;
}

// The LU Standard Market carry file as an installed release holds it: a small fixture + its own SHA (never the seal),
// listed in the installed-files manifest like any program file. Used by the hot-apply rows (the real policy requires it).
const CARRY_REL = "externalservices/market-server/standard-market/market.sqlite";
const CARRY_SUMS_REL = "externalservices/market-server/standard-market/SHA256SUMS";
const CARRY_BYTES = Buffer.from("fixture standard market\n");
function addStandardMarketCarry(root) {
  writeFile(root, CARRY_REL, CARRY_BYTES);
  writeFile(root, CARRY_SUMS_REL, `${require("node:crypto").createHash("sha256").update(CARRY_BYTES).digest("hex")}  market.sqlite\n`);
  const listed = JSON.parse(fs.readFileSync(abs(root, ".evejs-installed-files.json"), "utf8"));
  listed.files = [...new Set([...listed.files, CARRY_REL, CARRY_SUMS_REL])].sort();
  writeFile(root, ".evejs-installed-files.json", JSON.stringify(listed, null, 2));
  return root;
}

module.exports = {
  addStandardMarketCarry, CARRY_REL, CARRY_SUMS_REL,
  usePorts, WORLD, MARKET, STATE_REL, abs, writeFile, readText, tempDir, nextNow, snapshot, dbRows, sha,
  makeInstall, makePackage, makeWorld, completeFixtureGenesis, publishFixtureReady, fakeDeps, refusal, launcherCheck, KNOWN_KEYS, schemaSource,
};
