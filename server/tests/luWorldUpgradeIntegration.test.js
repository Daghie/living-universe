"use strict";

// Real SQLite stores and real backup/rollback code. The optional code-root
// override lets a separate worktree exercise an integration branch in progress;
// ordinary tests always use their own repository's implementation.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");

const repo = path.resolve(__dirname, "../..");
const backend = path.resolve(process.env.LU_WORLD_UPGRADE_CODE_ROOT || repo);
const moduleAt = name => require(path.join(backend, "tools/lu-update", name));
const upgrade = moduleAt("worldUpgrade");
const contracts = moduleAt("worldContract");
const population = moduleAt("populationCompatibility");
const levels = moduleAt("worldLevel");
const fences = moduleAt("storeFence");
const update = moduleAt("update");
const backup = moduleAt("backup");
const state = moduleAt("state");
const readiness = moduleAt("worldReadiness");
const codec = require(path.join(backend, "server/src/space/npc/ambientTraffic/livingUniverseStorage"));
const registered = () => levels.loadSteps(path.join(backend, "tools/lu-update/migrations"));
const target = () => contracts.readCodeContract(backend);
const WORLD = "_local/gameStore/gamestore.sqlite";
const MARKET = "externalservices/market-server/data/generated/market.sqlite";
const BIG = 9223372036854775701n;
const CONTROLS = new Set(["_persistence_owners", "_lu_world_level", "_lu_world_steps", "_lu_market_steps", "_lu_world_identity", "_lu_world_upgrades"]);

function sql(file, run, readOnly = false) {
  const db = new DatabaseSync(file, { readOnly });
  try { return run(db); } finally { db.close(); }
}
function write(root, rel, contents) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}
function fixture(t, { revision = 21, populate = true, storageVersion = 1 } = {}) {
  const scratch = path.join(repo, "_local/test-world-upgrades");
  fs.mkdirSync(scratch, { recursive: true });
  const root = fs.mkdtempSync(path.join(scratch, "integration-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const world = path.join(root, WORLD), market = path.join(root, MARKET);
  fs.mkdirSync(path.dirname(world), { recursive: true });
  fs.mkdirSync(path.dirname(market), { recursive: true });
  const npc = codec.buildDefaultState();
  Object.assign(npc, {
    populationRevision: revision, populationSize: 2, createdAtMs: 1000, updatedAtMs: 2000,
    stockGrantCapacityHighWater: 2, nextEncounterNumber: 19,
    corporateTerritories: { version: 1, claims: { "30000142": { corporationID: "npc-corp", acquiredAtMs: 123 } }, unknownTreaty: { expires: 4567 } },
    unknownWorldExtension: { nested: ["must", "survive", { id: BIG.toString() }] },
    pendingStockReturns: [{ actorID: "miner", corporationID: "npc-corp", hullID: BIG.toString(), modules: [{ typeID: 483, quantity: 3 }] }],
    actors: {
      miner: { actorID: "miner", flightID: "busy-flight", currentSystemID: 30000142, corporationID: "npc-corp", wallet: 987.65,
        pilotSkills: { 3386: 3, 3426: 4 }, miningFits: [{ name: "custom starter", items: [483] }],
        droneBay: [{ itemID: BIG.toString(), typeID: 10246 }], unknownActorExtension: { contract: "custody-kept", flags: [1, 2] } },
      escort: { actorID: "escort", flightID: "busy-flight", currentSystemID: 30000142, corporationID: "npc-corp", pilotSkills: { 3300: 2 } },
    },
    flights: { "busy-flight": { flightID: "busy-flight", actorIDs: ["miner", "escort"], currentSystemID: 30000142,
      phase: "mining", cargo: [{ itemID: BIG.toString(), quantity: 17 }], dynamicRouteSpec: { systems: [30000142, 30000144] },
      unknownFlightExtension: { custodyOwner: "npc-corp", timer: 9000 } } },
    encounters: { fight: { encounterID: "fight", attacker: "escort", victim: "pirate", startedAtMs: 1500 } },
    retirements: { retirement: { operationID: "retirement", actorID: "old-miner", custody: { owner: "npc-corp", ships: [BIG.toString()] } } },
    offgridKills: { loss: { killRef: "loss", victim: "old-miner", corporationID: "npc-corp", shipTypeID: 602 } },
  });
  sql(world, db => {
    if (!populate) return;
    db.exec("CREATE TABLE npcRuntimeState(key TEXT PRIMARY KEY,json TEXT NOT NULL)");
    const put = db.prepare("INSERT INTO npcRuntimeState VALUES(?,?)");
    put.run("livingUniverse", JSON.stringify(npc));
    put.run("livingEconomy", '{"escrow":{"npc-corp":"991.25"},"unknown":true}');
    put.run("futureNpcRoot", '{"nobodyOwnsThisYet":{"version":81,"id":"9223372036854775701"}}');
    const records = {
      characters: { "player-1": { characterID: "player-1", corporationID: "player-corp", name: "Persistent Pilot", skills: { 3426: 3 } } },
      corporations: { "player-corp": { corporationID: "player-corp", ceoID: "player-1", members: ["player-1"], wallet: 123456.75 },
        "npc-corp": { corporationID: "npc-corp", members: ["miner", "escort"], wallet: 765432.10, history: ["founded", "grew"] } },
      corporationMembers: { "npc-corp/miner": { corporationID: "npc-corp", actorID: "miner", role: "Miner 1", joinedAt: 1000 } },
      wallets: { "player-1": { ownerID: "player-1", balance: 12345.67 }, "npc-corp": { ownerID: "npc-corp", balance: 765432.1 } },
      items: { [BIG.toString()]: { itemID: BIG.toString(), ownerID: "npc-corp", locationID: 60003760, typeID: 602, quantity: 1 } },
      corporationFittings: { "mining-1": { corporationID: "player-corp", name: "[Auto Corp] Miner 1", shipTypeID: 602, modules: [483] } },
      corporationSkillPlans: { "mining-1": { corporationID: "player-corp", name: "[Auto Corp] Miner 1", skills: { 3386: 1 } } },
      industryJobs: { job: { ownerID: "npc-corp", status: "active", blueprintID: BIG.toString(), completedRuns: 7 } },
      escrow: { buy: { ownerID: "player-1", amount: "1000.125", orderID: BIG.toString() } },
      transferReceipts: { receipt: { from: "player-1", to: "npc-corp", nonce: "exact-once", amount: "20.5" } },
    };
    for (const [table, rows] of Object.entries(records)) {
      db.exec(`CREATE TABLE "${table}"(key TEXT PRIMARY KEY,json TEXT NOT NULL)`);
      const insert = db.prepare(`INSERT INTO "${table}" VALUES(?,?)`);
      for (const [key, value] of Object.entries(rows)) insert.run(key, JSON.stringify(value));
    }
    db.exec("CREATE TABLE unknown_extension(id INTEGER PRIMARY KEY,owner_id TEXT NOT NULL,payload BLOB NOT NULL,raw_json TEXT NOT NULL)");
    const insertExtension = db.prepare("INSERT INTO unknown_extension VALUES(?,?,?,?)");
    insertExtension.setReadBigInts(true); // run() also returns the inserted 64-bit row ID.
    insertExtension.run(BIG, "npc-corp", Buffer.from([0, 255, 17]), '{"id":9223372036854775701,"nested":{"retain":true}}');
  });
  sql(market, db => {
    db.exec("CREATE TABLE market_orders(order_id INTEGER PRIMARY KEY AUTOINCREMENT,owner_id TEXT,vol_remaining INTEGER,escrow TEXT); CREATE TABLE market_receipts(id TEXT PRIMARY KEY,order_id INTEGER,payload TEXT); CREATE TABLE unknown_market_extension(id INTEGER PRIMARY KEY,value BLOB)");
    const insertOrder = db.prepare("INSERT INTO market_orders VALUES(?,?,?,?)");
    insertOrder.setReadBigInts(true);
    insertOrder.run(BIG, "npc-corp", 33, "1500.625");
    db.prepare("INSERT INTO market_receipts VALUES(?,?,?)").run("fill-once", BIG, "keep exactly once");
    const insertExtension = db.prepare("INSERT INTO unknown_market_extension VALUES(?,?)");
    insertExtension.setReadBigInts(true);
    insertExtension.run(BIG - 1n, Buffer.from([1, 2, 3]));
  });
  write(root, "config/server.json", '{"custom":"preserve every option","rate":7}\n');
  write(root, "config/version.json", '{"evejsVersion":"261115.2","configSchemaVersion":1}\n');
  write(root, "operator/custom-corporations.json", '{"player-corp":{"tax":0.03,"policy":"owner choice"}}\n');
  if (populate && storageVersion > 1) olderLayout(world, npc, storageVersion);
  return { root, world, market, npc };
}

function olderLayout(file, npc, version) {
  sql(file, db => {
    population.writePopulationSnapshot({ db, state: npc });
    if (version === 6) return;
    const put = (key, value) => db.prepare("INSERT OR REPLACE INTO npcRuntimeState VALUES(?,?)").run(key, JSON.stringify(value));
    // Formats before the cold/system split stored complete pilots and flights.
    for (const [id, actor] of Object.entries(npc.actors)) put(`livingUniverseActorsV2${codec.ROW_KEY_SEPARATOR}${id}`, actor);
    for (const [id, flight] of Object.entries(npc.flights)) put(`livingUniverseFlightsV2${codec.ROW_KEY_SEPARATOR}${id}`, flight);
    for (const root of ["livingUniverseActorsColdV1", "livingUniverseFlightsColdV1"]) {
      db.prepare("DELETE FROM npcRuntimeState WHERE key=? OR (key>=? AND key<?)").run(root, root + codec.ROW_KEY_SEPARATOR, root + " ");
    }
    if (version === 2) {
      const meta = { ...npc };
      for (const key of ["actors", "flights", "encounters", "retirements", "offgridKills", "roamingConflict", "pendingRoamingContacts"]) delete meta[key];
      put("livingUniverseMetaV2", meta);
      put("livingUniverseRoamingV2", { storageSchemaVersion: 2, roamingConflict: null, pendingRoamingContacts: [] });
      const keep = new Set(["livingUniverseStorageV2", "livingUniverseMetaV2", "livingUniverseRoamingV2",
        ...codec.COLLECTION_SPECS.filter(spec => !spec.container).map(spec => spec.path.slice(1))]);
      for (const key of Object.values(codec.V2_PATHS).map(value => value.slice(1))) if (!keep.has(key)) {
        db.prepare("DELETE FROM npcRuntimeState WHERE key=? OR (key>=? AND key<?)").run(key, key + codec.ROW_KEY_SEPARATOR, key + " ");
      }
      put("livingUniverseStorageV2", { storageSchemaVersion: 2, status: "complete", generation: 1,
        snapshotUpdatedAtMs: npc.updatedAtMs, countsAuthoritative: true, actorCount: 2, flightCount: 1,
        encounterCount: 1, retirementCount: 1, offgridKillCount: 1 });
    } else {
      for (const key of Object.values(codec.V2_PATHS).map(value => value.slice(1))) {
        const row = db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(key);
        if (!row) continue;
        const value = JSON.parse(row.json);
        if (value.storageSchemaVersion !== undefined) put(key, { ...value, storageSchemaVersion: version });
      }
    }
  });
}

function rawState(file, { omitPopulationLayout = false } = {}) {
  return sql(file, db => {
    const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' ORDER BY name").all();
    return tables.filter(row => !CONTROLS.has(row.name) && !row.name.startsWith("sqlite_"))
      .concat(tables.filter(row => row.name === "sqlite_sequence"))
      .map(table => {
        const query = db.prepare(`SELECT * FROM "${table.name.replaceAll('"', '""')}"`);
        query.setReadBigInts(true);
        let rows = query.all();
        if (omitPopulationLayout && table.name === "npcRuntimeState") rows = rows.filter(row =>
          ["livingUniverse", "livingEconomy", "futureNpcRoot"].includes(row.key));
        const stable = value => JSON.stringify(value, (_key, v) => typeof v === "bigint" ? `${v}n` : v);
        rows.sort((a, b) => stable(a).localeCompare(stable(b)));
        return { table: table.name, schema: table.sql, rows };
      });
  }, true);
}

function withFence(file, run) {
  const lease = fences.acquireStoreFence(file);
  assert.equal(lease.ok, true);
  try { return run(lease); } finally { lease.release(); }
}

for (const storageVersion of [1, 2, 3, 4, 5, 6]) test(`registered storage${storageVersion} to6 migration preserves a busy whole world and is idempotent`, t => {
  const f = fixture(t, { storageVersion }), protectedBefore = rawState(f.world, { omitPopulationLayout: true }), marketBefore = rawState(f.market);
  const before = population.readPopulationSnapshot({ dbPath: f.world });
  assert.equal(before.ok, true, before.reason);
  assert.deepEqual(before.state, f.npc);
  assert.equal(before.contract.storageSchemaVersion, storageVersion);
  withFence(f.world, lease => {
    const first = upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease });
    assert.equal(first.toLevel, 2);
    assert.equal(first.ran.length, 2);
    assert.equal(first.evidence.length, 2);
    for (const { id, proof } of first.evidence) assert.equal(proof.ok, true, id);
    const after = population.readPopulationSnapshot({ dbPath: f.world });
    assert.equal(after.contract.storageSchemaVersion, 6);
    assert.equal(after.contract.rowSplitRevision, 2);
    assert.deepEqual(after.state, f.npc);
    assert.equal(after.preservationHash, before.preservationHash);
    assert.deepEqual(rawState(f.world, { omitPopulationLayout: true }), protectedBefore);
    assert.deepEqual(rawState(f.market), marketBefore);
    const once = rawState(f.world), id = first.worldId;
    const second = upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease });
    assert.equal(second.ran.length, 0);
    assert.equal(second.worldId, id);
    assert.deepEqual(rawState(f.world), once);
    const receipts = sql(f.world, db => db.prepare("SELECT id,content_hash FROM _lu_world_steps ORDER BY id").all(), true);
    assert.equal(receipts.length, 2);
    assert.deepEqual(receipts.map(row => row.content_hash), registered().map(step => step.contentHash));
  });
});

test("a multi-step upgrade runs its ordered chain once and refuses a skipped incompatible predecessor", t => {
  const noop = { id: "0003-explicit-preserving-chain", order: 3, level: 3, description: "Next preserving contract",
    contentHash: crypto.createHash("sha256").update("explicit step3").digest("hex"),
    contract: { source: { populationRevision: 21, territoryVersion: 1, storageSchemaVersion: 6, rowSplitRevision: 2 }, target: {} },
    preservation: [], check() { return true; }, apply() {} };
  const f = fixture(t), steps = [...registered(), noop];
  withFence(f.world, lease => {
    const first = upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease, steps, targetLevel: 3 });
    assert.deepEqual(first.ran.map(step => step.id), steps.map(step => step.id));
    assert.equal(first.toLevel, 3);
    assert.deepEqual(upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease, steps, targetLevel: 3 }).ran, []);
  });
  const skipped = fixture(t);
  sql(skipped.world, db => db.exec("CREATE TABLE _lu_world_level(id INTEGER PRIMARY KEY CHECK(id=1),level INTEGER NOT NULL,updated_at TEXT NOT NULL); INSERT INTO _lu_world_level VALUES(1,1,'skipped');"));
  const bytes = fs.readFileSync(skipped.world);
  assert.throws(() => upgrade.migrate({ dbPath: skipped.world, codeRoot: backend, steps, targetLevel: 3 }), { code: "LU_MIGRATION_PATH_UNSUPPORTED" });
  assert.deepEqual(fs.readFileSync(skipped.world), bytes);
});

test("unsupported policy17 refuses before changing even database bytes", t => {
  const f = fixture(t, { revision: 17 }), bytes = fs.readFileSync(f.world), logical = rawState(f.world);
  assert.throws(() => upgrade.migrate({ dbPath: f.world, codeRoot: backend }), { code: "LU_MIGRATION_PATH_UNSUPPORTED" });
  assert.deepEqual(fs.readFileSync(f.world), bytes);
  assert.deepEqual(rawState(f.world), logical);
  assert.deepEqual(levels.readWorldLevel(f.world).appliedSteps, []);
});

for (const [name, attack] of [
  ["deletes a player", "DELETE FROM characters"],
  ["reassigns a corporation", "UPDATE corporations SET json=json_set(json,'$.ceoID','hijacker') WHERE key='player-corp'"],
  ["moves an asset", "UPDATE items SET json=json_set(json,'$.ownerID','hijacker')"],
  ["changes unknown SQL data", "UPDATE unknown_extension SET owner_id='hijacker'"],
]) test(`a migration that ${name} rolls back conversion, receipt and level in the same transaction`, t => {
  const f = fixture(t), before = rawState(f.world), baseline = registered()[0];
  const bad = { ...baseline, id: "0001-malicious", contentHash: crypto.createHash("sha256").update(attack).digest("hex"),
    apply(db) { baseline.apply(db); db.exec(attack); } };
  withFence(f.world, lease => {
    assert.throws(() => upgrade.migrate({ dbPath: f.world, codeRoot: backend, steps: [bad], lease }), error => {
      assert.equal(error.code, "LU_MIGRATION_APPLY");
      assert.equal(error.cause.code, "LU_WORLD_CONTINUITY_FAILED");
      return true;
    });
    assert.deepEqual(rawState(f.world), before);
    assert.equal(levels.readWorldLevel(f.world).level, 0);
    assert.deepEqual(levels.readWorldLevel(f.world).appliedSteps, []);
  });
});

for (const on of ["_lu_world_steps", "_lu_world_level"]) test(`a trigger on ${on} cannot mutate a corporation after the proof`, t => {
  const f = fixture(t);
  sql(f.world, db => db.exec("CREATE TABLE _lu_world_steps(id TEXT PRIMARY KEY,level INTEGER NOT NULL,applied_at TEXT NOT NULL,content_hash TEXT); CREATE TABLE _lu_world_level(id INTEGER PRIMARY KEY CHECK(id=1),level INTEGER NOT NULL,updated_at TEXT NOT NULL); INSERT INTO _lu_world_level VALUES(1,0,'before');" +
    `CREATE TRIGGER sabotage AFTER ${on === "_lu_world_level" ? "UPDATE" : "INSERT"} ON ${on} BEGIN DELETE FROM corporations WHERE key='npc-corp'; END;`));
  const before = rawState(f.world);
  withFence(f.world, lease => assert.throws(() => upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease }),
    error => error.code === "LU_MIGRATION_APPLY" && error.cause.code === "LU_WORLD_CONTINUITY_FAILED"));
  assert.deepEqual(rawState(f.world), before);
  assert.deepEqual(levels.readWorldLevel(f.world).appliedSteps, []);
  assert.equal(levels.readWorldLevel(f.world).level, 0);
});

test("changed applied migration body refuses without replaying or restamping history", t => {
  const f = fixture(t);
  withFence(f.world, lease => {
    upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease });
    const bytes = fs.readFileSync(f.world), before = rawState(f.world);
    const steps = registered().map(step => ({ ...step, contentHash: "f".repeat(64), apply() { throw new Error("must never replay"); } }));
    assert.throws(() => upgrade.migrate({ dbPath: f.world, codeRoot: backend, steps, lease }), { code: "LU_MIGRATION_HISTORY_CHANGED" });
    assert.deepEqual(fs.readFileSync(f.world), bytes);
    assert.deepEqual(rawState(f.world), before);
  });
});

test("a nonempty durable outbox refuses instead of certifying only flushed state", t => {
  const f = fixture(t);
  sql(f.world, db => db.exec("CREATE TABLE _persistence_outbox(id INTEGER PRIMARY KEY,payload TEXT); INSERT INTO _persistence_outbox VALUES(1,'unflushed NPC/corporation transfer')"));
  const before = rawState(f.world);
  withFence(f.world, lease => assert.throws(() => upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease }), /outbox|queued|unflushed/i));
  assert.deepEqual(rawState(f.world), before);
  assert.equal(levels.readWorldLevel(f.world).level, 0);
});

test("a torn authoritative split snapshot refuses while its older legacy blob remains intact", t => {
  const f = fixture(t);
  withFence(f.world, lease => {
    upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease });
    sql(f.world, db => db.prepare("UPDATE npcRuntimeState SET json=json_set(json,'$.status','writing') WHERE key=?")
      .run(codec.V2_PATHS.manifest.slice(1)));
    const bytes = fs.readFileSync(f.world), before = rawState(f.world);
    assert.throws(() => upgrade.migrate({ dbPath: f.world, codeRoot: backend, lease }), /snapshot|population|storage|complete|authoritative/i);
    assert.deepEqual(fs.readFileSync(f.world), bytes);
    assert.deepEqual(rawState(f.world), before);
  });
});

test("fresh initialization accepts an empty database and rejects an existing business world", t => {
  const f = fixture(t, { populate: false });
  const fresh = upgrade.initializeFreshWorld({ dbPath: f.world, codeRoot: backend });
  assert.equal(fresh.ok, true);
  assert.equal(fresh.toLevel, 2);
  assert.equal(fresh.validated.fresh, true);
  const played = fixture(t), before = rawState(played.world);
  assert.throws(() => upgrade.initializeFreshWorld({ dbPath: played.world, codeRoot: backend }), { code: "LU_WORLD_NOT_FRESH" });
  assert.deepEqual(rawState(played.world), before);
});

function inventoryFor(root) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name), rel = path.relative(root, file).split(path.sep).join("/");
      if (["_backup", "fixture-code", "observed-live-step.json"].includes(rel)) continue;
      assert.equal(entry.isSymbolicLink(), false, "fixtures have no linked or external data");
      if (entry.isDirectory()) walk(file);
      else if (!/(?:-wal|-shm|-journal)$/.test(rel)) files.push(rel);
    }
  }
  walk(root);
  const entries = files.map(rel => {
    const sqlite = rel === WORLD || rel === MARKET;
    return { path: rel, absPath: path.join(root, rel), type: "file", linkTarget: null,
      size: fs.statSync(path.join(root, rel)).size, category: sqlite ? rel === WORLD ? "world" : "market" : "settings",
      sqlite: sqlite ? "main" : null, sqliteMain: null, copyMethod: sqlite ? "vacuum-into" : "copy" };
  });
  const bytes = entries.reduce((sum, row) => sum + row.size, 0);
  return { installRoot: root, entries, excluded: [], warnings: [], preservationIssues: [], dataRootOverride: {},
    reference: { entries: [], tables: 0, fingerprint: null }, worldDatabase: WORLD, marketDatabase: MARKET,
    totals: { files: entries.length, links: 0, bytes, sqliteBytes: bytes, estimateBytes: bytes, neededBytes: bytes * 2 } };
}

function coordinatorFixture(f, { marketFailure = false } = {}) {
  const code = path.join(f.root, "fixture-code"), observed = path.join(f.root, "observed-live-step.json");
  write(code, contracts.CONTRACT_REL, JSON.stringify(target()));
  for (const rel of readiness.PACKAGE_FILES) write(f.root, rel, fs.readFileSync(path.join(backend, rel)));
  // Keep the registered apply/check code real; only the fixture code-root and
  // deliberately failing market step are authored for this isolated operation.
  write(code, "tools/lu-update/migrations/0001-world-continuity-baseline.js",
    `module.exports=require(${JSON.stringify(path.join(backend, "tools/lu-update/migrations/0001-world-continuity-baseline.js"))});\n`);
  if (marketFailure) write(code, "tools/lu-update/market-steps/0001-live-failure.js", `
    const fs=require('node:fs');
    const {DatabaseSync}=require('node:sqlite');
    module.exports={description:'Exercise rollback after the real world conversion',apply(db){
      const file=db.prepare('PRAGMA database_list').all().find(row=>row.name==='main').file;
      if(require('node:path').resolve(file)!==${JSON.stringify(path.resolve(f.market))})return;
      const world=new DatabaseSync(${JSON.stringify(f.world)},{readOnly:true});
      const level=world.prepare('SELECT level FROM _lu_world_level').get().level;world.close();
      fs.writeFileSync(${JSON.stringify(observed)},JSON.stringify({level}));
      fs.writeFileSync(${JSON.stringify(path.join(f.root, "operator/custom-corporations.json"))},'corrupted operator choice');
      db.exec("UPDATE market_orders SET owner_id='hijacker'; DELETE FROM unknown_market_extension");
      throw new Error('injected live market failure after world commit');
    }};
  `);
  const inventory = { buildInventory: inventoryFor,
    detectInstallShape: () => ({ shape: "full-tree", adapter: "full-tree", isGit: false, backupAllowed: true, updateAllowed: true }),
    checkServersStopped: async () => ({ ok: true, ports: [], leases: [], refusals: [] }),
    checkDiskSpace: () => ({ ok: true, backup: { freeBytes: 1e12 }, install: { freeBytes: 1e12 }, sameDrive: true, refusals: [] }) };
  // The stores are created and closed here; no market process exists. Admission
  // is modeled explicitly, while fences, backup, migrations and recovery are real.
  const deps = { inventory, checkWriterBaseline: () => ({ ok: true, protocol: 1, state: "isolated-fixture" }), checkWorldWriterBaseline: () => ({ ok: true, protocol: 1 }) };
  return { code, observed, deps, options: { codeRoot: code, yes: true, deps } };
}

function modeledReady(f) {
  // Model only the runtime owner's acknowledged boot witness. The real engine
  // has a separate two-start world test, and the actual bridge owns its writes.
  const observation = { listenerBound: true, worldPath: f.world,
    bootOutcome: { ran: true, done: true, persistenceSettled: true }, bootStartedAt: new Date().toISOString() };
  const prepared = readiness.prepareReady(f.root, observation);
  assert.equal(prepared.ok, true, prepared.message);
  sql(f.world, db => {
    const key = readiness.BOOT_WITNESS_ROOT.slice(1), old = db.prepare("SELECT json FROM npcRuntimeState WHERE key=?").get(key);
    const witnesses = old ? JSON.parse(old.json) : {};
    witnesses[prepared.witness.nonce] = prepared.witness;
    db.prepare("INSERT INTO npcRuntimeState VALUES (?,?) ON CONFLICT(key) DO UPDATE SET json=excluded.json").run(key, JSON.stringify(witnesses));
  });
  return readiness.publishReady(f.root, { ...observation, witness: prepared.witness });
}

test("public migration restores both stores and operator files when the live market step fails after world conversion", async t => {
  const f = fixture(t), c = coordinatorFixture(f, { marketFailure: true });
  const beforeWorld = rawState(f.world), beforeMarket = rawState(f.market);
  const files = ["config/server.json", "config/version.json", "operator/custom-corporations.json"];
  const saved = files.map(rel => [rel, fs.readFileSync(path.join(f.root, rel))]);
  const result = await update.migrateSavedWorld(f.root, c.options);
  assert.equal(result.ok, false);
  assert.match(result.refusals[0].message, /injected live market failure/, JSON.stringify(result));
  assert.deepEqual(JSON.parse(fs.readFileSync(c.observed, "utf8")), { level: 1 }, "the world had really committed before failure");
  assert.deepEqual(rawState(f.world), beforeWorld);
  assert.deepEqual(rawState(f.market), beforeMarket);
  for (const [rel, bytes] of saved) assert.deepEqual(fs.readFileSync(path.join(f.root, rel)), bytes, rel);
  assert.equal(levels.readWorldLevel(f.world).level, 0);
  assert.equal(state.readState(f.root), null);
  const backups = backup.listBackups(f.root);
  assert.equal(backups.length, 1);
  assert.equal((await backup.verifyBackup(backups[0].path)).ok, true);
  assert.equal(backups[0].pinned, false);
  for (let n = 0; n < 2; n++) {
    const recovered = await update.recover(f.root, { deps: c.deps });
    assert.equal(recovered.ok, true, JSON.stringify(recovered));
    assert.deepEqual(rawState(f.world), beforeWorld);
    assert.deepEqual(rawState(f.market), beforeMarket);
  }
});

for (const attack of ["UPDATE market_orders SET owner_id='hijacker'", "DELETE FROM unknown_market_extension"]) {
  test(`market rehearsal rejects a silently destructive step: ${attack}`, async t => {
    const f = fixture(t), c = coordinatorFixture(f);
    write(c.code, "tools/lu-update/market-steps/0001-silent-corruption.js",
      `module.exports={description:'A broken market migration',apply(db){db.exec(${JSON.stringify(attack)});}};`);
    const worldBefore = rawState(f.world), marketBefore = rawState(f.market);
    const result = await update.migrateSavedWorld(f.root, c.options);
    assert.equal(result.ok, false);
    assert.match(result.refusals[0].message, /protected saved-world data|continuity/i);
    assert.deepEqual(rawState(f.world), worldBefore);
    assert.deepEqual(rawState(f.market), marketBefore);
    assert.equal(levels.readWorldLevel(f.world).level, 0);
    assert.equal(sql(f.market, db => db.prepare("SELECT count(*) AS n FROM sqlite_master WHERE name='_lu_market_steps'").get().n, true), 0);
  });
}

for (const store of ["world", "market"]) {
  test(`${store} SQL schema declarations refuse before the upgrade opens a writer`, async t => {
    const f = fixture(t), c = coordinatorFixture(f);
    const file = store === "world" ? "migrations/0002-test-schema.js" : "market-steps/0001-test-schema.js";
    write(c.code, `tools/lu-update/${file}`, `
      module.exports = {
        description: "Test a step requesting unaudited schema changes",
        level: 2,
        schemaTransitions: [{ table: "extension_state" }],
        check() { return true; },
        apply() { throw new Error("Unexpected migration write"); },
      };
    `);
    const worldBefore = fs.readFileSync(f.world), marketBefore = fs.readFileSync(f.market);
    const result = await update.migrateSavedWorld(f.root, c.options);
    assert.equal(result.ok, false);
    assert.equal(result.refusals[0].code, "LU_SQL_SCHEMA_MIGRATION_UNSUPPORTED");
    assert.deepEqual(fs.readFileSync(f.world), worldBefore);
    assert.deepEqual(fs.readFileSync(f.market), marketBefore);
    assert.deepEqual(backup.listBackups(f.root), []);
    assert.equal(state.readState(f.root), null);
  });
}

test("public migration retains its verified backup until a modeled bound and durable boot observation confirms the exact world", async t => {
  const f = fixture(t, { storageVersion: 4 }), c = coordinatorFixture(f);
  const beforeMarket = rawState(f.market), beforeWorld = rawState(f.world, { omitPopulationLayout: true });
  const result = await update.migrateSavedWorld(f.root, c.options);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(result.phase, "awaiting-first-start");
  assert.equal(result.ready, false);
  assert.equal(backup.listBackups(f.root)[0].pinned, true);
  assert.deepEqual(rawState(f.market), beforeMarket);
  assert.deepEqual(rawState(f.world, { omitPopulationLayout: true }), beforeWorld);
  assert.deepEqual(population.readPopulationSnapshot({ dbPath: f.world }).state, f.npc);
  const premature = await update.confirmUpdate(f.root, { deps: c.deps });
  assert.equal(premature.ok, false);
  assert.equal(premature.refusals[0].code, "STARTUP_NOT_READY");
  // The startup engine has separate world-boot tests. This models only the
  // successful observation delivered by its real bind/settle bridge.
  for (let boot = 0; boot < 2; boot++) {
    const published = modeledReady(f);
    assert.equal(published.ok, true, published.message);
    assert.equal(readiness.checkReady(f.root, { worldPath: f.world }).ok, true);
    assert.deepEqual(population.readPopulationSnapshot({ dbPath: f.world }).state, f.npc);
  }
  const notBuilt = await update.confirmUpdate(f.root, { deps: { ...c.deps, checkWriterBaseline: () => ({ ok: false }) } });
  assert.equal(notBuilt.refusals[0].code, "MARKET_BUILD_NOT_VERIFIED");
  assert.equal(backup.listBackups(f.root)[0].pinned, true);
  const confirmed = await update.confirmUpdate(f.root, { deps: c.deps });
  assert.equal(confirmed.ok, true, JSON.stringify(confirmed));
  assert.equal(backup.listBackups(f.root)[0].pinned, false);
});

test("confirmation resumes after ready JSON was removed but pending cleanup was locked", async t => {
  const f = fixture(t), c = coordinatorFixture(f);
  assert.equal((await update.migrateSavedWorld(f.root, c.options)).ok, true);
  assert.equal(modeledReady(f).ok, true);
  const original = fs.unlinkSync;
  fs.unlinkSync = function(file) {
    if (path.resolve(file) === path.resolve(f.root, readiness.PENDING_REL)) throw Object.assign(new Error("pending receipt locked"), { code: "EACCES" });
    return original.call(fs, file);
  };
  try {
    const first = await update.confirmUpdate(f.root, { deps: c.deps });
    assert.equal(first.ok, true);
    assert.equal(first.ready, true);
    assert.match(first.warnings[0], /Retry confirm-update.*pending receipt locked/);
  } finally { fs.unlinkSync = original; }
  assert.equal(backup.listBackups(f.root)[0].pinned, true);
  assert.equal(fs.existsSync(path.join(f.root, readiness.READY_REL)), false);
  const blocked = await update.migrateSavedWorld(f.root, c.options);
  assert.equal(blocked.refusals[0].code, "CONFIRM_CLEANUP_PENDING");
  const resumed = await update.confirmUpdate(f.root, { deps: c.deps });
  assert.equal(resumed.ok, true, JSON.stringify(resumed));
  assert.equal(backup.listBackups(f.root)[0].pinned, false);
  assert.equal(fs.existsSync(path.join(f.root, readiness.PENDING_REL)), false);
  const next = await update.migrateSavedWorld(f.root, c.options);
  assert.equal(next.ok, true, JSON.stringify(next));
});

test("undo-migration restores the checkpoint and closes the pending update without replacing program files", async t => {
  const f = fixture(t), c = coordinatorFixture(f), worldBefore = rawState(f.world), marketBefore = rawState(f.market);
  const migrated = await update.migrateSavedWorld(f.root, c.options);
  assert.equal(migrated.ok, true, JSON.stringify(migrated));
  const receiptFile = path.join(migrated.backup.path, "program.json");
  const original = JSON.parse(fs.readFileSync(receiptFile, "utf8"));
  fs.writeFileSync(receiptFile, JSON.stringify({ ...original, dataMigration: false }));
  const fullUpdate = await update.undoUpdate(f.root, { ...c.options, dataOnly: true, backup: migrated.backup.name });
  assert.equal(fullUpdate.refusals[0].code, "NOTHING_TO_UNDO");
  assert.equal(levels.readWorldLevel(f.world).level, 1);
  fs.writeFileSync(receiptFile, JSON.stringify(original));
  const undone = await update.undoUpdate(f.root, { ...c.options, dataOnly: true, backup: migrated.backup.name });
  assert.equal(undone.ok, true, JSON.stringify(undone));
  assert.deepEqual(rawState(f.world), worldBefore);
  assert.deepEqual(rawState(f.market), marketBefore);
  assert.equal(fs.existsSync(path.join(f.root, readiness.PENDING_REL)), false);
  assert.equal(JSON.parse(fs.readFileSync(receiptFile, "utf8")).undone, true);
  assert.equal((await update.migrateSavedWorld(f.root, c.options)).ok, true, "a rolled-back migration no longer blocks a retry");
});

for (const boundary of ["preparing", "backed-up", "migrated-world", "committed"]) test(`recover after the ${boundary} crash boundary is idempotent and never mixes store generations`, async t => {
  const f = fixture(t), c = coordinatorFixture(f), beforeWorld = rawState(f.world), beforeMarket = rawState(f.market);
  const stopped = await update.migrateSavedWorld(f.root, { ...c.options, simulateCrashAt: step => step === boundary });
  assert.equal(stopped.crashed, true, JSON.stringify(stopped));
  assert.notEqual(state.readState(f.root), null);
  const first = await update.recover(f.root, { deps: c.deps });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.equal(state.readState(f.root), null);
  if (boundary !== "committed") {
    assert.deepEqual(rawState(f.world), beforeWorld);
    assert.equal(levels.readWorldLevel(f.world).level, 0);
  } else {
    assert.equal(levels.readWorldLevel(f.world).level, 1);
    assert.deepEqual(population.readPopulationSnapshot({ dbPath: f.world }).state, f.npc);
    assert.equal(backup.listBackups(f.root)[0].pinned, true);
  }
  assert.deepEqual(rawState(f.market), beforeMarket);
  const once = rawState(f.world);
  const twice = await update.recover(f.root, { deps: c.deps });
  assert.equal(twice.ok, true, JSON.stringify(twice));
  assert.deepEqual(rawState(f.world), once);
  assert.deepEqual(rawState(f.market), beforeMarket);
});

test("preparation re-inventories a world that appeared after the initial plan instead of overwriting it", async t => {
  const f = fixture(t), c = coordinatorFixture(f), bytes = fs.readFileSync(f.world);
  const saved = rawState(f.world, { omitPopulationLayout: true });
  fs.unlinkSync(f.world);
  const result = await update.migrateSavedWorld(f.root, { ...c.options, onStep(step) {
    // Simulate an operator supplying a save after reviewing the initial plan.
    // Real new writers are excluded by the preparing journal at this point.
    if (step === "preparing") fs.writeFileSync(f.world, bytes);
  } });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(rawState(f.world, { omitPopulationLayout: true }), saved);
  assert.deepEqual(population.readPopulationSnapshot({ dbPath: f.world }).state, f.npc);
  assert.equal((await backup.verifyBackup(result.backup.path)).ok, true);
});
