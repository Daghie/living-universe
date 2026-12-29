"use strict";

// Two small made-up LU folders for the move-world tests (luMoveWorld.test.js): an OLD one with a world as LU 1.0.2 leaves
// it, and a NEW one as Setup of this release leaves it. Real typed stores, real copy, restore, migration, guard and
// journal. Only what a small folder cannot have is modelled: the built market program, node_modules, game tables, processes.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const Database = require("better-sqlite3");

const { installSharedSchema } = require("../../src/gameStore/shared-schema/install");
const { TYPED_TABLES } = require("../../src/gameStore/shared-schema/version");
require("../../src/gameStore/shared-schema/upgrades"); // before installOldLayout() swaps the module cache
const codec = require("../../src/space/npc/ambientTraffic/livingUniverseStorage");
const contracts = require("../../../tools/lu-update/worldContract");
const inventory = require("../../../tools/lu-update/inventory");
const levels = require("../../../tools/lu-update/worldLevel");
const population = require("../../../tools/lu-update/populationCompatibility");
const readiness = require("../../../tools/lu-update/worldReadiness");
const upgrade = require("../../../tools/lu-update/worldUpgrade");

const ROOT = path.resolve(__dirname, "../../..");
const SCHEMA = path.join(ROOT, "server/src/gameStore/shared-schema");
const WORLD = "_local/gameStore/gamestore.sqlite";
const MARKET = "externalservices/market-server/data/generated/market.sqlite";
const SEP = "\u001f";
const CONTROLS = new Set(["_persistence_owners", "_lu_world_level", "_lu_world_steps", "_lu_market_steps",
  "_lu_world_identity", "_lu_world_upgrades"]);

const abs = (root, rel) => path.join(root, ...rel.split("/"));
function write(root, rel, contents) {
  const file = abs(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}
const ship = (root, rel) => write(root, rel, fs.readFileSync(abs(ROOT, rel)));

// The empty store stock 261130.2 made: the same generator without the medal award tables of 261223.2.
function installOldLayout(db, install = (schema) => schema.installSharedSchema(db)) {
  const loaded = () => Object.keys(require.cache).filter((file) => file.startsWith(SCHEMA + path.sep));
  const before = new Map(loaded().map((file) => [file, require.cache[file]]));
  for (const file of before.keys()) delete require.cache[file];
  try {
    require(path.join(SCHEMA, "corporationRuntimeSchema")).pendingMedalAwardChildren.length = 0;
    install(require(path.join(SCHEMA, "install")));
  } finally {
    for (const file of loaded()) delete require.cache[file];
    for (const [file, module] of before) require.cache[file] = module;
  }
}
// The whole schema is 47 MB of definitions and takes minutes to make. LU's code asks only for the tables a world has, so
// most rows use a store with the tables they fill; "a good move" uses the whole one.
function installSmall(db, schema = require("../../src/gameStore/shared-schema/install")) {
  const wanted = new Set([...SAVED.map(([table]) => table), "npcEntities", "npcRuntimeControllers", "npcRuntimeState"]);
  db.transaction(() => {
    db.exec("CREATE TABLE _migrations (table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)");
    for (const [table, file] of TYPED_TABLES) if (wanted.delete(table)) schema.installRuntimeTable(db, table, file);
    assert.equal(wanted.size, 0, [...wanted].join());
    schema.markSharedSchema(db);
  }).immediate();
}
const LAYOUTS = { full: installSharedSchema, small: installSmall,
  "old full": installOldLayout, "old small": (db) => installOldLayout(db, (schema) => installSmall(db, schema)) };
// Each kind of store is made once per process and then copied.
const made = new Map();
function fromTemplate(target, key, make) {
  if (!made.has(key)) {
    const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lu-move-store-"));
    process.on("exit", () => fs.rmSync(dir, { recursive: true, force: true }));
    make(path.join(dir, "store.sqlite"));
    made.set(key, path.join(dir, "store.sqlite")); // only a store that was made whole is copied
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  for (const suffix of ["", "-wal"]) if (fs.existsSync(made.get(key) + suffix)) fs.copyFileSync(made.get(key) + suffix, target + suffix);
}
function newStore(file, install) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  try { db.pragma("foreign_keys = ON"); install(db); } finally { db.close(); }
}

const PILOT = 140000001, MATE = 140000002, CORP = 98000001;
const rock = (id, left) => ({ version: 1, revision: 3, entityID: id, visualTypeID: 17428, beltID: 40000001,
  fieldStyleID: "empire_highsec_standard", siteInstanceID: 0, resourceSource: "anomaly", resourceGeneration: 2, resourcePolicyRevision: 1,
  yieldTypeID: 1230, yieldKind: "ore", unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: left, originalRadius: 120.5,
  updatedAtMs: 1764300000000, lastCargoCommit: "cmd-1" });
// What a player would miss: [table, key, value]. Every one is compared before and after the move.
const SAVED = Object.freeze([
  ["characters", String(PILOT), { characterID: PILOT, characterName: "Ärger O'Neil", corporationID: CORP }],
  ["characters", String(MATE), { characterID: MATE, characterName: "Mate", corporationID: CORP }],
  ["items", "9000000001", { itemID: 9000000001, typeID: 34, ownerID: PILOT, locationID: 60003760, flagID: 4, quantity: 777, stacksize: 777, singleton: 0 }],
  ["walletAuthorityState", `character:${PILOT}`, { characterID: PILOT, balance: 5000000.75, aurBalance: 0, plexBalance: 3, balanceChange: 12.5,
    walletJournal: [], marketTransactions: [], plexVaultTransactions: [], walletOperationReceipts: [], walletAuthorityReceipts: [] }],
  ["corporationRuntime", `corporations${SEP}${CORP}`, { version: 1, medals: {
    medals: { 7: { medalID: 7, ownerID: CORP, creatorID: PILOT, title: "Ore", description: "first haul", status: 1, createDateTime: "134000000000000000", graphics: [] } },
    recipientsByMedalID: { 7: [{ medalID: 7, characterID: MATE, issuerID: PILOT, reason: "haul", date: "134000000000000000" }] } } }],
  ["miningRuntimeState", "systems", {}],
  ["miningRuntimeState", `systems${SEP}30000142`, { entities: { 900000: rock(900000, 4200), 900001: rock(900001, 1) }, belts: {} }],
  ["missionRuntimeState", "charactersByID", {}],
  ["missionRuntimeState", `charactersByID${SEP}${PILOT}`, { characterID: PILOT, lastUpdatedAtMs: 1764300000000,
    missionsByAgentID: { 3010137: { agentID: 3010137, contentID: 910401842, missionTemplateID: "lu-mining", runtimeStatus: "accepted" } },
    luMissionChainProgressByAgentID: { 3010137: { version: 1, closedStatus: null, lastUpdatedAtMs: 1764300000000, completedMissionIDs: [910401742] } } }],
  ["marketEscrow", "9000000002", { orderId: "9000000002", escrowType: "buy", escrowState: "active", ownerId: PILOT, isCorp: false,
    typeId: 34, stationId: 60003760, remainingQuantity: 100, price: 5.5, escrowAmount: 550, updatedAt: "2026-12-20T00:00:00.000Z" }],
]);
const asSaved = (file) => sql(file, (db) => SAVED.map(([table, key]) => [table, key,
  JSON.parse(db.prepare(`SELECT json FROM "${table}" WHERE key=?`).get(key)?.json ?? "null")]));

function npcWorld() {
  return { ...codec.buildDefaultState(), populationRevision: 21, populationSize: 1, createdAtMs: 5, updatedAtMs: 10,
    corporateTerritories: { version: 1, rules: {}, corporations: [] },
    actors: { a: { actorID: "a", characterID: 2120000001, flightID: "f", currentSystemID: 300, pilotSkills: { 3380: 3 } } },
    flights: { f: { flightID: "f", actorIDs: ["a"], currentSystemID: 300, phase: "virtual_transit", dynamicRouteSpec: { routeID: "freight", systemIDs: [300, 301] } } } };
}

function sql(file, run) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return run(db); } finally { db.close(); }
}
function change(file, statement) {
  const db = new DatabaseSync(file);
  try { return typeof statement === "function" ? statement(db) : db.exec(statement); } finally { db.close(); }
}
// Every table definition and row except LU's own bookkeeping. Opens the file: only for a folder the test owns by now.
function contents(file) {
  return sql(file, (db) => db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .filter(({ name }) => !CONTROLS.has(name) && !name.startsWith("sqlite_"))
    .map(({ name, sql: definition }) => {
      const query = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
      query.setReadBigInts(true);
      return { name, definition, rows: query.all().map((row) => JSON.stringify(row, (_key, value) => typeof value === "bigint" ? `${value}n` : value)).sort() };
    }));
}

// Every file, folder and link of a tree with size, time and hash. `skip`: path prefixes to leave out.
function treeOf(root, { skip = [], times = true } = {}) {
  const out = {};
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), rel = path.relative(root, file).split(path.sep).join("/");
      if (skip.some((prefix) => rel === prefix || rel.startsWith(`${prefix}/`))) continue;
      const st = fs.lstatSync(file, { bigint: true });
      if (entry.isDirectory()) { out[`${rel}/`] = "folder"; walk(file); }
      else if (entry.isSymbolicLink()) out[rel] = `link ${fs.readlinkSync(file)}`;
      else out[rel] = `${st.size} ${times ? st.mtimeNs : ""} ${crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex")}`;
    }
  })(root);
  return out;
}

function programFiles(root, evejsVersion) {
  write(root, "StartServer.bat", "@echo off\r\n");
  for (const rel of new Set([...readiness.PACKAGE_FILES, contracts.CONTRACT_REL, "server/index.js", "tools/Updater/update-policy.json",
    "server/src/gameStore/shared-schema/version.js"])) ship(root, rel);
  for (const name of fs.readdirSync(abs(ROOT, "tools/lu-update/migrations"))) ship(root, `tools/lu-update/migrations/${name}`);
  for (const name of fs.readdirSync(abs(ROOT, "config"))) if (name.endsWith(".json") && name !== "lu-version.json") ship(root, `config/${name}`);
  write(root, "config/version.json", `${JSON.stringify({ evejsVersion, configSchemaVersion: 1 }, null, 2)}\n`);
  // Ports nothing listens on: the machine's own servers must not answer for these folders.
  setPorts(root, [3, 4, 5]);
  write(root, "externalservices/market-server/config/market-server.local.toml", "[network]\nport = 6\n\n[rpc]\nport = 7\n");
}
function setPorts(root, [game, gateway, images]) {
  const file = abs(root, "config/server.json"), value = JSON.parse(fs.readFileSync(file, "utf8"));
  value.network.serverPort = game;
  value.gateway = { ...value.gateway, microservicesPort: gateway };
  value.images = { ...value.images, imageServerUrl: `http://127.0.0.1:${images}/` };
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
}

const OLD_ONLY = Object.freeze({
  "_local/gameStore/manifest.json": '{"build":1}', "_local/gameStore/data/itemTypes/data.json": '{"old":true}',
  "_local/gameStore/content-packs/installed.json": '{"old":true}', "_local/gameStore/moon-compositions.json": "{}",
  "_local/certs/server.pem": "old certificate", "_local/logs/server.log": "old log",
});
const NEW_OWN = Object.freeze({
  "_local/gameStore/manifest.json": '{"build":2}', "_local/gameStore/data/itemTypes/data.json": '{"new":true}',
  "_local/gameStore/content-packs/installed.json": '{"new":true}', "_local/certs/server.pem": "new certificate",
});
const TRAVELS = Object.freeze({
  "_local/gameStore/images/Character/140000001_512.jpg": "portrait", "_local/chat/state.json": '{"channels":{}}',
  "_local/skinr/design ä.json": "{}",
  // The older places of the same files (config/dataRoot.js).
  "_local/images/Alliance/99000001_128.png": "alliance logo",
  "server/src/_secondary/image/generated/Character/140000002_512.jpg": "older portrait",
  // Odd spacing on purpose: the LU settings go over byte for byte.
  "evejs.config.x-eve.json": `${fs.readFileSync(abs(ROOT, "evejs.config.x-eve.json"), "utf8")}\r\n \n`,
  "evejs.config.x-eve.local.json": '{\r\n  "livingUniversePopulationSize":   5000\r\n}\r\n',
});

function oldStore(world, { wal, level, layout }) {
  newStore(world, LAYOUTS[layout]);
  upgrade.migrate({ dbPath: world, codeRoot: ROOT, steps: levels.loadSteps().filter((step) => step.level <= level), targetLevel: level });
  const fill = (db) => {
    for (const [table, key, value] of SAVED) db.prepare(`INSERT INTO "${table}"(key, json) VALUES (?, ?)`).run(key, JSON.stringify(value));
    // The writer converts a saved population only, so the pilots are saved in the first format and converted.
    db.prepare("INSERT INTO npcRuntimeState (key, json) VALUES ('livingUniverse', ?)").run(JSON.stringify(npcWorld()));
    const pilots = population.readPopulationSnapshot({ db });
    assert.equal(pilots.ok, true, pilots.reason);
    assert.equal(population.writePopulationSnapshot({ db, state: pilots.state }).contract.storageSchemaVersion, 6);
  };
  // A played save is always in WAL mode, also when it was closed cleanly and has no -wal: an ordinary open, even a
  // read-only one, would then make files beside it.
  change(world, "PRAGMA journal_mode=WAL");
  if (!wal) {
    change(world, fill);
    assert.deepEqual(["-wal", "-shm"].filter((suffix) => fs.existsSync(world + suffix)), [], "closed cleanly");
    return;
  }
  const db = new DatabaseSync(world);
  db.exec("PRAGMA wal_autocheckpoint=0");
  fill(db);
  for (const suffix of ["", "-wal"]) fs.copyFileSync(world + suffix, `${world}${suffix}.keep`);
  db.close();
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(world + suffix, { force: true });
  for (const suffix of ["", "-wal"]) fs.renameSync(`${world}${suffix}.keep`, world + suffix);
  assert.ok(fs.statSync(`${world}-wal`).size > 0, "the fixture has saves in the -wal");
}

/** The folder LU 1.0.2 left. wal: the newest rows are still in the -wal, as after a killed or an ordinary large save. */
function oldFolder(root, { wal = false, level = 1, version = "261130.2", released = true, layout = "old small" } = {}) {
  programFiles(root, version);
  if (released) write(root, "config/lu-version.json", `${JSON.stringify({ format: 1, luRelease: "1.0.2", bundle: 102, commit: null, evejsVersion: version, worldDataLevel: level })}\n`);
  const world = abs(root, WORLD), market = abs(root, MARKET);
  fromTemplate(world, `${layout} ${level} ${wal}`, (file) => oldStore(file, { wal, level, layout }));
  newStore(market, (db) => db.exec("CREATE TABLE market_orders(order_id INTEGER PRIMARY KEY,owner_id TEXT,vol_remaining INTEGER,escrow TEXT);" +
    "INSERT INTO market_orders VALUES(9000000002,'140000001',100,'550.00'),(9000000003,'98000001',5,'0')"));
  for (const [rel, text] of Object.entries({ ...OLD_ONLY, ...TRAVELS })) write(root, rel, text);
  // A changed LU setting, and one this old release did not have yet; one changed EveJS setting.
  const file = abs(root, "config/xeve.json"), xeve = JSON.parse(fs.readFileSync(file, "utf8"));
  xeve.livingUniverse.livingUniverseEnabled = false;
  delete xeve.miningCrews[Object.keys(xeve.miningCrews)[0]];
  fs.writeFileSync(file, JSON.stringify(xeve, null, 1));
  const server = abs(root, "config/server.json"), value = JSON.parse(fs.readFileSync(server, "utf8"));
  value.logging.logRetentionHours = 99;
  fs.writeFileSync(server, JSON.stringify(value));
  return root;
}

/** The folder Setup of this release left, never started. checkout: a Git checkout instead of an unpacked release. */
function newFolder(root, { checkout = false, crlf = false, layout = "small" } = {}) {
  programFiles(root, JSON.parse(fs.readFileSync(abs(ROOT, "config/version.json"), "utf8")).evejsVersion);
  fromTemplate(abs(root, WORLD), layout, (file) => newStore(file, LAYOUTS[layout]));
  for (const [rel, text] of Object.entries(NEW_OWN)) write(root, rel, text);
  ship(root, "evejs.config.x-eve.json");
  if (checkout) write(root, ".git/HEAD", "ref: refs/heads/dev\n");
  else write(root, "config/lu-version.json", `${JSON.stringify({ format: 1, luRelease: "1.0.3", bundle: 103, commit: null, evejsVersion: "261223.2", worldDataLevel: 2 })}\n`);
  if (crlf) for (const rel of fs.readdirSync(abs(root, "config")).map((name) => `config/${name}`).concat("tools/Updater/update-policy.json",
    "externalservices/market-server/config/market-server.local.toml")) {
    const file = abs(root, rel);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(/\r?\n/g, "\r\n"));
  }
  return root;
}

const fine = () => ({ ok: true, protocol: 1 });
// The test process keeps its own store out of the way with this variable; a player's command does not have it.
const playersEnv = (env = process.env) => { const { EVEJS_GAMESTORE_DATA_DIR: _own, ...rest } = env; return rest; };
const asPlayer = (check) => (root, options = {}) => check(root, { ...options, env: playersEnv(options.env) });
const buildInventory = asPlayer(inventory.buildInventory), checkServersStopped = asPlayer(inventory.checkServersStopped);
const deps = (extra = {}) => ({
  inspectStaticData: () => ({ status: "current", message: "" }), hasModules: () => true, clientRunning: () => false, launcherRunning: () => false,
  checkWriterBaseline: fine, updateDeps: { checkWriterBaseline: fine, inventory: { ...inventory, buildInventory, checkServersStopped } }, buildInventory, checkServersStopped, ...extra,
});

// Names with everything a player's path may hold. Both folders are beside each other, as the guide says.
function pair(t, { old = {}, next = {} } = {}) {
  const parent = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lu-move-"));
  t?.after(() => fs.rmSync(parent, { recursive: true, force: true }));
  const names = process.platform === "win32" ? ["old LU Ärger #1 100%", "new LU 日本 it's"] : ["old LU Ärger #1 100% ?", "new LU 日本 it's"];
  const [oldRoot, newRoot] = names.map((name) => path.join(parent, name));
  for (const folder of [oldRoot, newRoot]) fs.mkdirSync(folder);
  oldFolder(oldRoot, old);
  newFolder(newRoot, next);
  return { parent, oldRoot, newRoot, oldWorld: abs(oldRoot, WORLD), newWorld: abs(newRoot, WORLD), newMarket: abs(newRoot, MARKET) };
}

module.exports = { ROOT, WORLD, MARKET, SAVED, TRAVELS, NEW_OWN, OLD_ONLY, abs, write, sql, change, contents, asSaved, treeOf, setPorts, pair, deps, playersEnv, newStore,
  oldFolder, newFolder };

// A real kill: `node luMoveWorldFixture.js <old> <new> <step> <nth>` runs the move and ends itself without any cleanup there.
if (require.main === module) {
  const [oldRoot, newRoot, wanted, nth] = process.argv.slice(2);
  let seen = 0;
  require("../../../tools/lu-update/moveWorld").moveWorld(newRoot, oldRoot, { yes: true, codeRoot: ROOT, env: playersEnv(), deps: deps(),
    simulateCrashAt(step) {
      if (step === wanted && (seen += 1) === Number(nth)) process.kill(process.pid, "SIGKILL");
      return false;
    } }).then((result) => { process.stdout.write(JSON.stringify(result)); });
}
