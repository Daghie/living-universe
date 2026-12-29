"use strict";

// World-data level 2 (tools/lu-update/migrations/0002-evejs-261223-store.js). The first open by EveJS 261223.2 adds the
// medal award tables and moves the property bits of every saved medal book, while the save format number stays 36. The
// level is what makes LU 1.0.2 refuse such a world. The step itself changes no data. Real typed stores, the real
// migrate command, backup, recover, start guard and game store; only the inventory of the small folder is modelled.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const Database = require("better-sqlite3");

const sqliteStore = require("../src/gameStore/sqliteStore");
const { assertSharedStore, prepareSharedStore } = require("../src/gameStore/startupSharedStore");
const { installSharedSchema } = require("../src/gameStore/shared-schema/install");
// Loaded before installOldLayout() swaps the module cache, so that nothing outside the folder keeps the old layout.
require("../src/gameStore/shared-schema/upgrades");
const codec = require("../src/space/npc/ambientTraffic/livingUniverseStorage");
const backup = require("../../tools/lu-update/backup");
const hotBackup = require("../../tools/lu-update/hotBackup");
const restore = require("../../tools/lu-update/restore");
const contracts = require("../../tools/lu-update/worldContract");
const fences = require("../../tools/lu-update/storeFence");
const guard = require("../../tools/lu-update/guard");
const levels = require("../../tools/lu-update/worldLevel");
const population = require("../../tools/lu-update/populationCompatibility");
const readiness = require("../../tools/lu-update/worldReadiness");
const state = require("../../tools/lu-update/state");
const update = require("../../tools/lu-update/update");
const upgrade = require("../../tools/lu-update/worldUpgrade");
const P5 = require("./helpers/luUpdateP5Fakes");

const ROOT = path.resolve(__dirname, "../..");
const SCHEMA = path.join(__dirname, "../src/gameStore/shared-schema");
const WORLD = "_local/gameStore/gamestore.sqlite";
const MARKET = "externalservices/market-server/data/generated/market.sqlite";
const STEP1 = "0001-world-continuity-baseline";
const STEP2 = "0002-evejs-261223-store";
// The receipt LU 1.0.2 (commit 83c2a0a6b) wrote into every world: the sha256 of its step file.
const STEP1_HASH_IN_102 = "33606665f54cd9b79f172694ff15ffd1a012c0bbcc49a9f377a7698a7a545ede";
const REFUSAL_IN_102 = "The world is at world-data level 2, but this LU version understands only up to level 1. " +
  "Nothing was changed. Install the LU release the world came from, or restore a backup made with this version.";
const PENDING_TABLES = ["corp_runtime_pending_medal_awards", "corp_runtime_pending_medal_recipients"];
const CONTROLS = new Set(["_persistence_owners", "_lu_world_level", "_lu_world_steps", "_lu_market_steps",
  "_lu_world_identity", "_lu_world_upgrades"]);

const CORPORATION_KEY = "corporations\u001f98000001";
const CORPORATION = { version: 1, medals: {
  medals: { 7: { medalID: 7, ownerID: 98000001, creatorID: 140000001, title: "Ore", description: "first haul", status: 1,
    createDateTime: "134000000000000000", graphics: [] } },
  recipientsByMedalID: { 7: [{ medalID: 7, characterID: 140000002, issuerID: 140000001, reason: "haul",
    date: "134000000000000000" }] },
} };

function npcWorld() {
  return { ...codec.buildDefaultState(), populationRevision: 21, populationSize: 1, createdAtMs: 5, updatedAtMs: 10,
    corporateTerritories: { version: 1, rules: {}, corporations: [] },
    actors: { a: { actorID: "a", characterID: 2120000001, flightID: "f", currentSystemID: 300, pilotSkills: { 3380: 3 } } },
    flights: { f: { flightID: "f", actorIDs: ["a"], currentSystemID: 300, phase: "virtual_transit",
      dynamicRouteSpec: { routeID: "freight", systemIDs: [300, 301] } } } };
}

// The empty store LU 1.0.2 (stock 261130.2) made: the same generator without the pending-award children.
function installOldLayout(db) {
  const loaded = () => Object.keys(require.cache).filter(file => file.startsWith(SCHEMA + path.sep));
  const before = new Map(loaded().map(file => [file, require.cache[file]]));
  for (const file of before.keys()) delete require.cache[file];
  try {
    require(path.join(SCHEMA, "corporationRuntimeSchema")).pendingMedalAwardChildren.length = 0;
    require(path.join(SCHEMA, "install")).installSharedSchema(db);
  } finally {
    for (const file of loaded()) delete require.cache[file];
    for (const [file, module] of before) require.cache[file] = module;
  }
}

function scratch(t) {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lu-world-level2-"));
  t.after(() => { sqliteStore.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return root;
}
function write(root, rel, contents) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}
function newStore(file, install) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new Database(file);
  try { db.pragma("foreign_keys = ON"); install(db); } finally { db.close(); }
}
function sql(file, run) {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return run(db); } finally { db.close(); }
}
const fileHash = file => crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const filesOf = root => fs.readdirSync(root, { recursive: true, withFileTypes: true }).filter(entry => !entry.isDirectory())
  .map(entry => path.join(entry.parentPath, entry.name)).filter(file => !/-(?:wal|shm)$/.test(file)).sort()
  .map(file => [path.relative(root, file), fileHash(file)]);
const step = id => {
  const found = levels.loadSteps().find(entry => entry.id === id);
  assert.ok(found, `step ${id} is shipped`);
  return found;
};

// Every row and table definition except LU's own bookkeeping.
function contents(file) {
  return sql(file, db => db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all()
    .filter(({ name }) => !CONTROLS.has(name) && !name.startsWith("sqlite_"))
    .map(({ name, sql: definition }) => {
      const query = db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`);
      query.setReadBigInts(true);
      const rows = query.all().map(row => JSON.stringify(row, (_key, value) => typeof value === "bigint" ? `${value}n` : value));
      return { name, definition, rows: rows.sort() };
    }));
}
const medalRows = file => contents(file).filter(({ name }) => name.startsWith("corp_runtime_medal"));
const masks = file => sql(file, db => db.prepare("SELECT property_mask FROM corp_runtime_medal_books").all().map(row => row.property_mask));
const corporation = file => sql(file, db => JSON.parse(db.prepare("SELECT json FROM corporationRuntime WHERE key=?").get(CORPORATION_KEY).json));
const pendingTables = file => sql(file, db => db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()
  .map(row => row.name).filter(name => PENDING_TABLES.includes(name)));
const receipts = file => sql(file, db => db.prepare("SELECT id,level,content_hash FROM _lu_world_steps ORDER BY id").all().map(row => ({ ...row })));
const RECEIPT1 = { id: STEP1, level: 1, content_hash: STEP1_HASH_IN_102 };
const receipt2 = () => ({ id: STEP2, level: 2, content_hash: step(STEP2).contentHash });
const start = (file, deps) => guard.checkServerStart({ installRoot: ROOT, worldPath: file, ...(deps ? { deps } : {}) });

function assertLevel2(file) {
  assert.equal(levels.readWorldLevel(file).level, 2);
  assert.deepEqual(receipts(file), [RECEIPT1, receipt2()]);
}
function assertLevel1(file) {
  assert.equal(levels.readWorldLevel(file).level, 1);
  assert.deepEqual(receipts(file), [RECEIPT1]);
}

function inventoryOf(root) {
  const entries = [];
  (function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), rel = path.relative(root, file).split(path.sep).join("/");
      if (rel === "_backup" || /-(?:wal|shm|journal)$/.test(rel)) continue;
      if (entry.isDirectory()) { walk(file); continue; }
      const store = rel === WORLD || rel === MARKET;
      entries.push({ path: rel, absPath: file, type: "file", linkTarget: null, size: fs.statSync(file).size,
        category: rel === WORLD ? "world" : rel === MARKET ? "market" : "settings",
        sqlite: store ? "main" : null, sqliteMain: null, copyMethod: store ? "vacuum-into" : "copy" });
    }
  })(root);
  const bytes = entries.reduce((sum, row) => sum + row.size, 0);
  return { installRoot: root, entries, excluded: [], warnings: [], preservationIssues: [], dataRootOverride: {},
    reference: { entries: [], tables: 0, fingerprint: null }, worldDatabase: WORLD, marketDatabase: MARKET,
    totals: { files: entries.length, links: 0, bytes, sqliteBytes: bytes, estimateBytes: bytes, neededBytes: bytes * 2 } };
}

// One raise of a world takes half a minute and more (its audits read the whole layout several times), so each start state
// is made once per run, by the real code, and every row gets a copy of its own.
const BUILT = {};
test.after(() => { for (const { root } of Object.values(BUILT)) fs.rmSync(root, { recursive: true, force: true }); });
function built(name) {
  if (BUILT[name]?.files) return BUILT[name];
  if (BUILT[name]) fs.rmSync(BUILT[name].root, { recursive: true, force: true }); // left by a row that failed while making it
  return BUILT[name] = { root: fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "lu-world-level2-made-")), files: null };
}
function copyOf(t, from) {
  const root = scratch(t);
  fs.cpSync(from.root, root, { recursive: true });
  assert.deepEqual(filesOf(root), from.files, "no row changed the made state");
  return root;
}

// A folder with a world as LU 1.0.2 leaves it: level 1 with 1.0.2's receipt, the old medal layout, one medal book.
function makeOldWorld(root) {
  const world = path.join(root, WORLD), market = path.join(root, MARKET);
  newStore(world, installOldLayout);
  assert.equal(step(STEP1).contentHash, STEP1_HASH_IN_102, "the step 1.0.2 shipped is unchanged");
  upgrade.migrate({ dbPath: world, codeRoot: ROOT, steps: [step(STEP1)], targetLevel: 1 });
  const db = new DatabaseSync(world);
  try {
    db.prepare("INSERT INTO corporationRuntime (key, json) VALUES (?, jsonb(?))").run(CORPORATION_KEY, JSON.stringify(CORPORATION));
    // The writer converts a saved population only, so the pilots are saved in the first format and converted.
    db.prepare("INSERT INTO npcRuntimeState (key, json) VALUES ('livingUniverse', ?)").run(JSON.stringify(npcWorld()));
    const pilots = population.readPopulationSnapshot({ db });
    assert.equal(pilots.ok, true, pilots.reason);
    assert.equal(population.writePopulationSnapshot({ db, state: pilots.state }).contract.storageSchemaVersion, 6);
  } finally { db.close(); }
  newStore(market, store => store.exec(
    "CREATE TABLE market_orders(order_id INTEGER PRIMARY KEY,owner_id TEXT,escrow TEXT); INSERT INTO market_orders VALUES(1,'140000001','1500.625')"));
  write(root, "config/version.json", '{"evejsVersion":"261223.2","configSchemaVersion":1}\n');
  for (const rel of new Set([...readiness.PACKAGE_FILES, contracts.CONTRACT_REL])) write(root, rel, fs.readFileSync(path.join(ROOT, rel)));
}
function oldWorld(t) {
  const made = built("old");
  if (!made.files) { makeOldWorld(made.root); made.files = filesOf(made.root); }
  const root = copyOf(t, made), world = path.join(root, WORLD), market = path.join(root, MARKET);
  assertLevel1(world);
  assert.deepEqual(pendingTables(world), []);
  assert.deepEqual(corporation(world), CORPORATION);
  assert.equal(masks(world).length, 1);
  assert.ok(masks(world)[0] > 0, "the book was saved with property bits");
  const inventory = { buildInventory: inventoryOf,
    detectInstallShape: () => ({ shape: "full-tree", adapter: "full-tree", isGit: false, backupAllowed: true, updateAllowed: true }),
    checkServersStopped: async () => ({ ok: true, ports: [], leases: [], refusals: [] }),
    checkDiskSpace: () => ({ ok: true, backup: { freeBytes: 1e12 }, install: { freeBytes: 1e12 }, sameDrive: true, refusals: [] }) };
  const deps = { inventory, checkWriterBaseline: () => ({ ok: true, protocol: 1 }), checkWorldWriterBaseline: () => ({ ok: true, protocol: 1 }) };
  return { root, world, market, deps };
}
// The command `node tools/lu-update.js migrate`, with this tree as the new code.
const migrate = (f, extra = {}) => update.migrateSavedWorld(f.root, { codeRoot: ROOT, yes: true, deps: f.deps, ...extra });
async function migrated(t) {
  const f = oldWorld(t), result = await migrate(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assertLevel2(f.world);
  return { ...f, result };
}
// The world file alone, as that command left it, for the rows that look at nothing else.
async function migratedFile(t) {
  const made = built("migrated");
  if (!made.files) {
    const world = path.join(made.root, WORLD);
    fs.mkdirSync(path.dirname(world), { recursive: true });
    fs.copyFileSync((await migrated(t)).world, world);
    made.files = filesOf(made.root);
  }
  const world = path.join(copyOf(t, made), WORLD);
  assertLevel2(world);
  return { world };
}
// What the server does to the save at its start: the store opens it for writing and runs the schema upgrades.
function openThroughGameStore(file) {
  sqliteStore.init(file);
  sqliteStore.close();
}
function withFence(file, run) {
  const lease = fences.acquireStoreFence(file);
  assert.equal(lease.ok, true);
  try { return run(lease); } finally { lease.release(); }
}

test("1. a new world starts at level 2 with both receipts, and the start guard lets it start", t => {
  const world = path.join(scratch(t), WORLD);
  newStore(world, installSharedSchema);
  const fresh = upgrade.initializeFreshWorld({ dbPath: world, codeRoot: ROOT });
  assert.equal(fresh.ok, true);
  assert.deepEqual(fresh.ran.map(entry => entry.id), [STEP1, STEP2]);
  assertLevel2(world);
  const started = start(world);
  assert.equal(started.ok, true, started.message);
  assert.equal(started.fresh, undefined, "an existing world from now on");
});

test("2. a 1.0.2 world does not start without migrate, and stays byte for byte as it was", t => {
  const f = oldWorld(t), before = fileHash(f.world);
  const refused = start(f.world);
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, "migration-required");
  assert.match(refused.message, /node tools\/lu-update\.js migrate/);
  assert.equal(fileHash(f.world), before);
});

test("3. migrate brings a 1.0.2 world to level 2, runs step 0002 only and leaves every saved row alone", async t => {
  const f = oldWorld(t), before = contents(f.world), medals = medalRows(f.world), mask = masks(f.world), market = contents(f.market);
  assert.ok(medals.some(table => table.rows.length), "the comparison covers saved medals");
  const result = await migrate(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.migration.ran.map(entry => entry.id), [STEP2]);
  assertLevel2(f.world);
  assert.deepEqual(medalRows(f.world), medals);
  assert.deepEqual(masks(f.world), mask, "the bit move is not migrate's work");
  assert.deepEqual(pendingTables(f.world), [], "migrate did not open the save through the game store");
  assert.deepEqual(contents(f.world), before);
  assert.deepEqual(contents(f.market), market);
  const started = start(f.world);
  assert.equal(started.ok, true, started.message);
});

test("4. the first open after migrate adds the medal award tables and moves the bits once", async t => {
  const f = await migratedFile(t), [mask] = masks(f.world);
  const pilots = population.readPopulationSnapshot({ dbPath: f.world }).preservationHash;
  openThroughGameStore(f.world);
  assert.deepEqual(pendingTables(f.world), PENDING_TABLES);
  assert.deepEqual(masks(f.world), [mask << 1]);
  assert.deepEqual(corporation(f.world), CORPORATION, "same medals, same recipients");
  assert.equal(population.readPopulationSnapshot({ dbPath: f.world }).preservationHash, pilots);
  assertLevel2(f.world);
});

test("5. a second migrate and a second open change nothing", async t => {
  const f = await migrated(t), [mask] = masks(f.world);
  openThroughGameStore(f.world);
  const once = contents(f.world);
  // The command itself waits for the first good start to be confirmed; the step runner behind it finds nothing to do.
  const again = await migrate(f);
  assert.equal(again.ok, false);
  assert.equal(again.refusals[0].code, "PREVIOUS_UPDATE_UNCONFIRMED");
  assert.deepEqual(contents(f.world), once);
  withFence(f.world, lease => assert.deepEqual(upgrade.migrate({ dbPath: f.world, codeRoot: ROOT, lease }).ran, []));
  assert.deepEqual(contents(f.world), once);
  openThroughGameStore(f.world);
  assert.deepEqual(contents(f.world), once);
  assert.deepEqual(masks(f.world), [mask << 1], "not moved a second time");
  assertLevel2(f.world);
});

for (const boundary of ["backed-up", "program-saved", "migrated-world", "verified"]) {
  test(`6. a kill at ${boundary}: no start before recover, then the old world is whole and a new migrate succeeds`, async t => {
    const f = oldWorld(t), before = contents(f.world), market = contents(f.market);
    const stopped = await migrate(f, { simulateCrashAt: at => at === boundary });
    assert.equal(stopped.crashed, true, JSON.stringify(stopped));
    assert.equal(guard.checkServerStart({ installRoot: f.root, worldPath: f.world }).reason, "run-unfinished");
    const recovered = await update.recover(f.root, { deps: f.deps });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.equal(state.readState(f.root), null);
    // None of the four points is past the commit, so the only whole result is the old world.
    assertLevel1(f.world);
    assert.deepEqual(contents(f.world), before);
    assert.deepEqual(contents(f.market), market);
    const retried = await migrate(f);
    assert.equal(retried.ok, true, JSON.stringify(retried));
    assertLevel2(f.world);
    assert.deepEqual(contents(f.world), before);
    assert.equal((await backup.verifyBackup(retried.backup.path)).ok, true);
  });
}

test("6. a kill at committed: no start before recover, then level 2 is whole and stays", async t => {
  const f = oldWorld(t), before = contents(f.world), market = contents(f.market);
  const stopped = await migrate(f, { simulateCrashAt: at => at === "committed" });
  assert.equal(stopped.crashed, true, JSON.stringify(stopped));
  assert.equal(guard.checkServerStart({ installRoot: f.root, worldPath: f.world }).reason, "run-unfinished");
  const recovered = await update.recover(f.root, { deps: f.deps });
  assert.equal(recovered.ok, true, JSON.stringify(recovered));
  assert.equal(recovered.action, "finished");
  assert.equal(state.readState(f.root), null);
  assertLevel2(f.world);
  assert.deepEqual(contents(f.world), before);
  assert.deepEqual(contents(f.market), market);
  const started = start(f.world);
  assert.equal(started.ok, true, started.message);
  openThroughGameStore(f.world); // the killed run's own lease no longer blocks the first start
});

test("7. a kill inside step 0002 is rolled back: level 1, no receipt, no changed row", t => {
  const f = oldWorld(t), before = contents(f.world);
  const killed = { ...step(STEP2), apply(db) {
    db.exec("UPDATE corp_runtime_medal_books SET property_mask = property_mask << 1");
    throw new Error("killed inside the step");
  } };
  withFence(f.world, lease => {
    assert.throws(() => upgrade.migrate({ dbPath: f.world, codeRoot: ROOT, steps: [step(STEP1), killed], lease }),
      error => error.code === "LU_MIGRATION_APPLY" && /killed inside the step/.test(error.message));
    assertLevel1(f.world);
    assert.deepEqual(contents(f.world), before);
    assert.deepEqual(upgrade.migrate({ dbPath: f.world, codeRoot: ROOT, lease }).ran.map(entry => entry.id), [STEP2]);
  });
  assertLevel2(f.world);
});

// 1.0.2's worldLevel.js and guard.js are the files of this tree with code level 1 (same sha256 at an earlier commit).
for (const opened of [false, true]) {
  test(`8. LU 1.0.2 refuses the moved world ${opened ? "after" : "before"} its first start, in its own words, and changes nothing`, async t => {
    const f = await migratedFile(t);
    if (opened) openThroughGameStore(f.world);
    const before = fileHash(f.world), rows = contents(f.world);
    const old = args => levels.checkWorldLevel({ ...args, codeLevel: 1 });
    const checked = old({ dbPath: f.world });
    assert.equal(checked.ok, false);
    assert.equal(checked.reason, "world-newer");
    assert.equal(checked.message, REFUSAL_IN_102);
    const refused = start(f.world, { checkWorldLevel: old });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, "world-newer");
    assert.equal(refused.message, `${REFUSAL_IN_102} This start changed nothing.`);
    assert.equal(fileHash(f.world), before);
    assert.deepEqual(contents(f.world), rows);
  });
}

test("9. an update that brings step 0002 is never a fast update", async t => {
  const first = 'module.exports = { level: 1, description: "first level", check() { return true; }, apply() {} };\n';
  const install = P5.makeInstall(t), lines = [];
  const db = new DatabaseSync(P5.abs(install, P5.WORLD));
  try {
    db.exec(`CREATE TABLE _lu_world_level (id INTEGER PRIMARY KEY CHECK (id = 1), level INTEGER NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE _lu_world_steps (id TEXT PRIMARY KEY, level INTEGER NOT NULL, applied_at TEXT NOT NULL, content_hash TEXT);
      INSERT INTO _lu_world_level VALUES (1, 1, '2026-12-23T00:00:00.000Z');
      INSERT INTO _lu_world_steps VALUES ('0001-first', 1, '2026-12-23T00:00:00.000Z', NULL);`);
  } finally { db.close(); }
  const release = P5.makePackage(t, { worldDataLevel: 2, steps: { "0001-first.js": first,
    [`${STEP2}.js`]: fs.readFileSync(path.join(levels.MIGRATIONS_DIR, `${STEP2}.js`), "utf8") } });
  const result = await update.updateInstall(install, release, { yes: true, deps: P5.fakeDeps(), now: P5.nextNow(), log: line => lines.push(line) });
  assert.equal(result.ok, true, JSON.stringify(result.refusals));
  assert.notEqual(result.fast, true);
  const said = [...lines, ...(result.lines || [])];
  assert.ok(said.some(line => /Update class: full, because .*the world data level changes \(1 -> 2\)/.test(line)), said.join("\n"));
  assert.equal(levels.readWorldLevel(P5.abs(install, P5.WORLD)).level, 2);
});

// ---- F1 (review 1): no program of this release changes a 1.0.2 world before migrate. Rows 10-14.
const WAITS = { code: "LU_WORLD_MIGRATION_REQUIRED", message: /node tools\/lu-update\.js migrate.*lu-maintenance migrate --yes.*The save was not changed\./ };
const checkStart = file => prepareSharedStore(file, { checkOnly: true });

test("10. the game store refuses a 1.0.2 world before its first write; after migrate it opens", async t => {
  const f = oldWorld(t), before = fileHash(f.world), rows = contents(f.world);
  assert.throws(() => sqliteStore.init(f.world), WAITS);
  assert.equal(sqliteStore.getDatabasePath(), null, "the refused store is closed again");
  assert.equal(fileHash(f.world), before);
  assert.deepEqual(contents(f.world), rows);
  assert.deepEqual(pendingTables(f.world), []);
  assertLevel1(f.world);
  const result = await migrate(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  openThroughGameStore(f.world);
  assert.deepEqual(pendingTables(f.world), PENDING_TABLES);
});

test("11. the check before the start, Setup and CreateDatabase says migrate for a 1.0.2 world; after migrate it passes", async t => {
  const f = oldWorld(t), before = fileHash(f.world);
  assert.throws(() => checkStart(f.world), WAITS);
  assert.throws(() => prepareSharedStore(f.world), WAITS);
  assert.equal(fileHash(f.world), before);
  // A save still lying in a folder of an older release must first be moved: migrate would not find it there.
  assert.doesNotThrow(() => assertSharedStore(f.world, path.join(f.root, "elsewhere", "gamestore.sqlite")));
  const result = await migrate(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.doesNotThrow(() => checkStart(f.world));
});

const levelOne = file => { upgrade.migrate({ dbPath: file, codeRoot: ROOT, steps: [step(STEP1)], targetLevel: 1 }); assertLevel1(file); };
const OPENS = {
  "a new store": file => newStore(file, installSharedSchema),
  "a new store stopped between the two steps of its first start": file => { newStore(file, installSharedSchema); levelOne(file); },
  "a level-1 world this release opened before the gate existed": file => {
    newStore(file, installOldLayout);
    openThroughGameStore(file);
    levelOne(file);
  },
  "a stock 261130.2 store without a level": file => newStore(file, installOldLayout),
};
for (const [name, make] of Object.entries(OPENS)) {
  test(`12. still opens: ${name}`, t => {
    const world = path.join(scratch(t), WORLD);
    make(world);
    assert.doesNotThrow(() => checkStart(world));
    openThroughGameStore(world);
    assert.deepEqual(pendingTables(world), PENDING_TABLES);
  });
}
test("12. still opens: a missing file and a store that is not in the shared format", t => {
  const root = scratch(t), missing = path.join(root, "a", "gamestore.sqlite"), legacy = path.join(root, "b", "gamestore.sqlite");
  openThroughGameStore(missing);
  newStore(legacy, db => db.exec("CREATE TABLE _migrations (table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)"));
  openThroughGameStore(legacy);
  assert.throws(() => checkStart(legacy), { code: "GAMESTORE_LEGACY_SCHEMA" }, "the older format keeps its own text");
});

// A program run by hand on the old world: no test-store settings, the data folder of the made-up install.
function runProgram(f, args) {
  const env = { ...process.env, EVEJS_GAMESTORE_DATA_DIR: path.join(path.dirname(f.world), "data"), EVEJS_GAMESTORE_OWNER_ROLE: "maintenance",
    EVEJS_DATA_ROOT: path.join(f.root, "_local") }; // its log goes there too, not into this tree
  for (const key of Object.keys(env)) if (/^(?:EVEJS_TEST_STORE_|NODE_TEST_)/.test(key)) delete env[key];
  fs.mkdirSync(env.EVEJS_GAMESTORE_DATA_DIR, { recursive: true });
  const run = spawnSync(process.execPath, args, { cwd: path.join(ROOT, "server"), env, encoding: "utf8", timeout: 120_000 });
  return { status: run.status, output: `${run.stdout}${run.stderr}` };
}
const tool = (...parts) => path.join(ROOT, "tools", ...parts);
const PROGRAMS = {
  "startupSharedStore --check": f => [path.join(ROOT, "server/src/gameStore/startupSharedStore.js"), "--check", f.world],
  "upgrade-legacy-save --check": f => [tool("Maintenance", "upgrade-legacy-save.js"), "--check", "--store-root", path.dirname(f.world)],
  "upgrade-legacy-save": f => [tool("Maintenance", "upgrade-legacy-save.js"), "--store-root", path.dirname(f.world)],
  "vacuum-gamestore": f => [tool("Maintenance", "vacuum-gamestore.js"), "--store-root", path.dirname(f.world)],
  "prune-xeve-receipts --vacuum": () => [tool("Maintenance", "prune-xeve-receipts.js"), "--vacuum"],
  "reset-character-missions": () => [tool("Maintenance", "reset-character-missions.js"), "--active-only"],
  "reset-npc-world execute": f => [tool("living-universe", "reset-npc-world.js"), "execute", "--no-backup", "--database", f.world],
  "reset-npc-world settle": f => [tool("living-universe", "reset-npc-world.js"), "settle", "--database", f.world],
  "fill-subtree-digests": f => [tool("xeve-port", "fill-subtree-digests.js"), f.world],
  // The first write of refresh-static-data, prune-xeve-receipts and the Config Editor.
  "a maintenance lease": () => ["-e", `require(${JSON.stringify(path.join(ROOT, "server/src/gameStore"))}).acquirePersistenceOwnerLease({ recover: true })`],
};
for (const [name, args] of Object.entries(PROGRAMS)) {
  test(`13. ${name} leaves a 1.0.2 world alone and names migrate`, t => {
    const f = oldWorld(t), before = fileHash(f.world), rows = contents(f.world);
    const run = runProgram(f, args(f));
    assert.ok(run.status > 0, `status ${run.status}: ${run.output}`);
    assert.match(run.output, WAITS.message);
    assert.equal(fileHash(f.world), before);
    assert.deepEqual(contents(f.world), rows);
  });
}

test("14. Docker gives one order: upgrade-save is not offered to a world that waits for migrate", async t => {
  const gate = path.join(ROOT, "server/src/_secondary/luWorldLevelGate.js"), f = oldWorld(t);
  assert.deepEqual(runProgram(f, [gate, f.world]), { status: 1, output: "" });
  const entrypoint = fs.readFileSync(path.join(ROOT, "docker/entrypoint.sh"), "utf8");
  const asked = entrypoint.indexOf('luWorldLevelGate.js "${GAMESTORE_ROOT}/gamestore.sqlite" || return 1');
  assert.ok(asked > 0 && asked < entrypoint.indexOf("To upgrade a saved game from an older release"));
  const result = await migrate(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(runProgram(f, [gate, f.world]), { status: 0, output: "" });
  assert.deepEqual(runProgram(f, [gate, path.join(f.root, "none.sqlite")]), { status: 0, output: "" });
});

// ---- F4 (review 2): a world kept outside _local/gameStore gets an order that works. Rows 15-19.
const { enforceAtStart } = require("../src/_secondary/luUpdateGuard");
const { assertWorldLevelBeforeUpgrade, worldElsewhere } = require("../src/_secondary/luWorldLevelGate");
const POINTER = "_local/gameStore.root";
// The mark of the played world: another date in the receipt of step 1, which migrate leaves alone.
const PLAYED = "2026-12-01T01:02:03.000Z";
const isPlayed = file => sql(file, db => db.prepare("SELECT applied_at FROM _lu_world_steps WHERE id = ?").get(STEP1).applied_at) === PLAYED;
// An old copy in _local/gameStore, the played world in `folder`.
function movedWorld(t, folder) {
  const f = oldWorld(t), away = path.resolve(f.root, folder), file = path.join(away, "gamestore.sqlite");
  fs.mkdirSync(away, { recursive: true });
  fs.copyFileSync(f.world, file);
  const db = new DatabaseSync(file);
  try { db.prepare("UPDATE _lu_world_steps SET applied_at = ? WHERE id = ?").run(PLAYED, STEP1); } finally { db.close(); }
  return { ...f, away, file };
}

// Red without refuseWorldElsewhere() in migrateSavedWorld: migrate raises the old copy and says ok.
test("15. migrate refuses while gameStore.root names another folder, changes nothing, and its steps work", async t => {
  const f = movedWorld(t, "far drive/my world");
  for (const line of [f.away, `${f.away}\r\n`, `  ${f.away}  \r\nsecond line`, `"${f.away}"\n`, "far drive/my world", "\uFEFFfar drive/my world\r\n"]) {
    write(f.root, POINTER, line);
    const before = filesOf(f.root);
    for (const extra of [{}, { dryRun: true }]) {
      const refused = await migrate(f, extra);
      assert.equal(refused.ok, false, line);
      assert.equal(refused.refusals[0].code, "WORLD_ELSEWHERE", JSON.stringify(refused));
      assert.ok(refused.refusals[0].message.includes(`"${f.away}"`), refused.refusals[0].message);
      assert.match(refused.refusals[0].next, /Stop the game.*Do not delete them.*Move gamestore\.sqlite from.*Delete _local\/gameStore\.root.*Run 'node tools\/lu-update\.js migrate' again\./);
    }
    assert.deepEqual(filesOf(f.root), before, line);
  }
  // The steps, one by one; a stop after any of them never lets migrate take a wrong or half world.
  const aside = scratch(t), code = async () => (await migrate(f)).refusals?.[0].code;
  fs.renameSync(f.world, path.join(aside, "gamestore.sqlite"));
  assert.equal(await code(), "WORLD_ELSEWHERE");
  assert.equal(fs.existsSync(f.world), false, "no empty world is made");
  fs.writeFileSync(`${f.file}-wal`, "");
  fs.renameSync(f.file, f.world);
  const half = await migrate(f);
  assert.match(half.refusals[0].message, /Its move is not finished/);
  fs.renameSync(`${f.file}-wal`, path.join(aside, "empty-wal")); // an empty one, made above
  const last = await migrate(f);
  assert.match(last.refusals[0].next, /delete _local\/gameStore\.root/);
  fs.rmSync(path.join(f.root, POINTER));
  const result = await migrate(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assertLevel2(f.world);
  assert.equal(isPlayed(f.world), true, "the played world was raised");
  assert.equal(isPlayed(path.join(aside, "gamestore.sqlite")), false, "the old copy is still there");
});

// Red when the own-folder check in worldElsewhere() goes: such a player could never migrate.
test("16. gameStore.root that names the own folder, or nothing, does not stop migrate", async t => {
  const f = oldWorld(t), own = path.dirname(f.world);
  for (const line of ["", "\r\n", "\r\nfar drive", own, `"${own}"\r\n`, "_local/gameStore", ` ${own}${path.sep} \r\n`]) {
    write(f.root, POINTER, line);
    assert.equal(worldElsewhere(f.root, null, "Again."), null, JSON.stringify(line));
  }
  const result = await migrate(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assertLevel2(f.world);
});

// Red without elsewhereSentence() in the gate ("elsewhere"), or when it compares paths, not files ("same").
test("17. the refusal says 'move it there first' only for a world outside the install's own folder", t => {
  const f = movedWorld(t, "far drive"), linked = path.join(f.root, "second mount");
  fs.symlinkSync(path.dirname(f.world), linked, "junction");
  const said = (file, root) => {
    const db = new Database(file, { readonly: true });
    try { assertWorldLevelBeforeUpgrade(db, root); } catch (error) {
      assert.equal(error.code, WAITS.code);
      assert.match(error.message, WAITS.message);
      return error.message;
    } finally { db.close(); }
    return assert.fail("not refused");
  };
  const today = said(f.world, f.root);
  assert.match(today, /The save was not changed\.$/);
  assert.equal(said(path.join(linked, "gamestore.sqlite"), f.root), today, "same file by a second path");
  for (const other of [said(f.file, f.root), said(f.file, path.join(f.root, "no world here"))]) {
    assert.ok(other.startsWith(`${today} This world is "${f.file}"`), other);
    assert.match(other, /Move it there first: .*Do not delete them.*Delete _local\/gameStore\.root.*unset EVEJS_GAMESTORE_DATA_DIR and EVEJS_DATA_ROOT/);
  }
});

// Red when the variables get the text of before ('resolve external data'), which names no move.
test("18. migrate with the data variables set names the move, or only the variable when it is the own folder", async t => {
  const f = movedWorld(t, "far/gameStore"), before = filesOf(f.root);
  const withSet = override => migrate(f, { deps: { ...f.deps, inventory: { ...f.deps.inventory,
    buildInventory: root => ({ ...inventoryOf(root), dataRootOverride: override }) } } });
  for (const override of [{ EVEJS_GAMESTORE_DATA_DIR: path.join(f.away, "data") }, { EVEJS_DATA_ROOT: path.join(f.root, "far") }]) {
    const { refusals: [found] } = await withSet(override);
    assert.equal(found.code, "DATA_ROOT_OVERRIDE");
    assert.ok(found.message.includes(`"${f.away}"`), found.message);
    assert.match(found.next, /Move gamestore\.sqlite from .*unset EVEJS_GAMESTORE_DATA_DIR and EVEJS_DATA_ROOT/);
  }
  const { refusals: [own] } = await withSet({ EVEJS_GAMESTORE_DATA_DIR: path.join(path.dirname(f.world), "data") });
  assert.match(own.next, /^Unset EVEJS_GAMESTORE_DATA_DIR, then: /);
  assert.deepEqual(filesOf(f.root), before);
});

// Red without refuseWorldElsewhere() in precheck: the update starts its run and only the backup step stops it.
test("19. an update refuses while gameStore.root names another folder, before any file is changed", async t => {
  const install = P5.makeInstall(t), away = scratch(t);
  fs.copyFileSync(P5.abs(install, P5.WORLD), path.join(away, "gamestore.sqlite"));
  write(install, POINTER, `${away}\r\n`);
  const before = filesOf(install), deps = P5.fakeDeps(), states = [], writeState = deps.state.writeState;
  deps.state.writeState = (...args) => { states.push(args[1]?.phase); return writeState(...args); };
  const result = await update.updateInstall(install, P5.makePackage(t), { yes: true, deps, now: P5.nextNow() });
  assert.equal(result.ok, false);
  assert.equal(result.refusals[0].code, "WORLD_ELSEWHERE", JSON.stringify(result.refusals));
  // The backup step refuses too, later and with the same code: only the words and the unwritten state tell them apart.
  assert.match(result.refusals[0].next, /Run the update again\.$/);
  assert.deepEqual(states, [], "refused before the update wrote its state");
  assert.deepEqual(filesOf(install), before);
});

// Red without worldElsewhere() in backup.js dataRootOverrideRefusal (all) or without its call in one of the four; restore
// also when it verifies the backup first, which writes verify.json.
test("20. backup, restore and undo refuse while gameStore.root names another folder", async t => {
  const f = await migrated(t), away = scratch(t), deps = f.deps.inventory;
  fs.copyFileSync(f.world, path.join(away, "gamestore.sqlite"));
  write(f.root, POINTER, away);
  const before = filesOf(f.root);
  for (const [name, run] of Object.entries({
    backup: () => backup.createBackup(f.root, { deps, skipChecks: true }),
    "backup while the server runs": () => hotBackup.createHotBackup(f.root, { deps }),
    "fast snapshot": () => hotBackup.createFastSnapshot(f.root, { deps }),
    restore: () => restore.restoreBackup(f.root, f.result.backup.path, { deps, allowProgramMismatch: true }),
    undo: () => update.undoUpdate(f.root, { deps: f.deps, yes: true, dataOnly: true }),
  })) {
    const refused = await run();
    assert.equal(refused.ok, false, name);
    assert.equal(refused.refusals[0].code, "WORLD_ELSEWHERE", `${name}: ${JSON.stringify(refused.refusals)}`);
    assert.ok(refused.refusals[0].message.includes(`"${away}"`), name);
    assert.deepEqual(filesOf(f.root), before, name);
  }
});

// What a 1.0.2 player with a sovereignty claim does: migrate, then start. The claim is in the typed tables, not in a JSON row.
test("21. a 1.0.2 world with a typed sovereignty claim starts after migrate, and the claim is whole", async t => {
  const f = oldWorld(t), key = "systems\u001f30000142";
  const claim = { solarSystemID: 30000142, allianceID: 99000001, corporationID: 98000001, claimStructureID: 1900000001 };
  const db = new DatabaseSync(f.world);
  try { db.prepare("INSERT INTO sovereignty (key,json) VALUES (?,?)").run(key, JSON.stringify(claim)); } finally { db.close(); }
  const claims = () => sql(f.world, open => {
    assert.equal(open.prepare("SELECT type FROM sqlite_schema WHERE name='sovereignty'").get().type, "view", "typed, not a JSON row");
    return open.prepare("SELECT json FROM sovereignty WHERE key=?").all(key).map(row => JSON.parse(row.json));
  });
  // The hook server/index.js calls, with this tree as the install: its guard, its steps.
  const hook = () => {
    const said = [], codes = [];
    const result = enforceAtStart(path.dirname(f.world), { installRoot: ROOT, exit: code => codes.push(code), write: text => said.push(text) });
    return { ok: result.ok, reason: result.reason, codes, said: said.join("") };
  };
  assert.deepEqual(claims(), [claim]);
  const refused = hook();
  assert.deepEqual([refused.ok, refused.reason, refused.codes], [false, "migration-required", [1]], refused.said);
  const result = await migrate(f);
  assert.equal(result.ok, true, JSON.stringify(result));
  assertLevel2(f.world);
  assert.deepEqual(claims(), [claim]);
  const before = fileHash(f.world), started = hook();
  assert.deepEqual([started.ok, started.codes], [true, []], started.said);
  assert.equal(fileHash(f.world), before);
  openThroughGameStore(f.world);
  assert.deepEqual(claims(), [claim]);
  assert.equal(hook().ok, true, "and the second start");
});
