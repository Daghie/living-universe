"use strict";

// Builtin SQLite only. Every database belongs to this test's disposable folder;
// no gameStore, server, market process or played data is imported.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const { captureDatabase: capture, compareDatabaseSnapshots: compare } = require("../../tools/lu-update/continuityAudit");

function fixture(t, sql = "") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lu-continuity-"));
  const file = path.join(dir, "world.sqlite");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  mutate(file, (db) => { if (sql) db.exec(sql); });
  return file;
}

function mutate(file, apply) {
  const db = new DatabaseSync(file);
  try { return apply(db); } finally { db.close(); }
}

function jsonRows(db, table, entries) {
  db.exec(`CREATE TABLE "${table}" (key TEXT PRIMARY KEY,json TEXT NOT NULL)`);
  const insert = db.prepare(`INSERT INTO "${table}" VALUES (?,?)`);
  for (const [key, value] of entries) insert.run(key, JSON.stringify(value));
}

function busyWorld(t) {
  const file = fixture(t);
  mutate(file, (db) => {
    jsonRows(db, "characters", [["pilot", { corporationID: "corp", trained: 1200, locationID: 6000 }]]);
    jsonRows(db, "walletAuthorityState", [["a", { ownerID: "pilot", isk: 300 }], ["b", { ownerID: "npc", isk: 700 }]]);
    jsonRows(db, "playerCorpPlanning", [["corp", { queue: [{ jobID: "job", progress: 0.4 }], tax: 0.12 }]]);
    jsonRows(db, "savedFittings", [["corp", { customName: "My actual fit", items: [1, 2] }]]);
    jsonRows(db, "industryJobs", [["job", { ownerID: "corp", progress: 0.6, remainingRuns: 4 }]]);
    jsonRows(db, "contractSettlements", [["receipt", { paid: 200, delivered: true }]]);
    jsonRows(db, "customExtension", [["unknown", { important: "keep me" }]]);
    db.exec("CREATE TABLE market_orders (station_id INTEGER,order_id INTEGER,owner_id INTEGER,remaining INTEGER,escrow REAL,PRIMARY KEY(station_id,order_id)) WITHOUT ROWID");
    db.prepare("INSERT INTO market_orders VALUES (1,?,?,4,12.5)").run(2000000000000000001n, 140000001n);
  });
  return file;
}

test("a complete read-only capture discovers custom and domain tables without changing the database", (t) => {
  const file = busyWorld(t);
  const before = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  const a = capture(file), b = capture(file);
  assert.equal(compare(a, b).ok, true);
  assert.equal(Object.keys(a.tables).length, 8);
  assert.ok(a.tables.customExtension);
  assert.equal(a.stats.rows, 9);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex"), before);
});

for (const [name, sql] of [
  ["pilot identity", "UPDATE characters SET key='replacement' WHERE key='pilot'"],
  ["equal-count/equal-total owner swap", "UPDATE walletAuthorityState SET json=CASE key WHEN 'a' THEN '{\"ownerID\":\"npc\",\"isk\":300}' ELSE '{\"ownerID\":\"pilot\",\"isk\":700}' END"],
  ["corporation program", "UPDATE playerCorpPlanning SET json='{\"queue\":[],\"tax\":0.12}'"],
  ["CEO-edited fitting", "UPDATE savedFittings SET json='{\"customName\":\"Default fit\",\"items\":[1,2]}'"],
  ["job progress", "UPDATE industryJobs SET json='{\"ownerID\":\"corp\",\"progress\":0,\"remainingRuns\":4}'"],
  ["settlement receipt", "DELETE FROM contractSettlements"],
  ["unknown extension", "DROP TABLE customExtension"],
  ["partial market fill", "UPDATE market_orders SET remaining=5"],
  ["new authoritative row", "INSERT INTO characters VALUES ('duplicate','{}')"],
  ["new user table", "CREATE TABLE newBusinessState (key TEXT PRIMARY KEY,json TEXT)"],
]) {
  test(`strict continuity detects changed ${name}`, (t) => {
    const file = busyWorld(t), before = capture(file);
    mutate(file, (db) => db.exec(sql));
    assert.equal(compare(before, capture(file)).ok, false);
  });
}

test("SQL BigInt IDs, BLOBs, composite keys and WITHOUT ROWID remain exact", (t) => {
  const file = fixture(t, "CREATE TABLE stock (corp INTEGER,hull INTEGER,cargo BLOB,PRIMARY KEY(corp,hull)) WITHOUT ROWID");
  mutate(file, (db) => db.prepare("INSERT INTO stock VALUES (?,?,?)").run(9007199254740993n, 11n, Buffer.from([0, 255, 64])));
  const before = capture(file);
  mutate(file, (db) => db.exec("UPDATE stock SET corp=9007199254740992"));
  assert.equal(compare(before, capture(file)).ok, false);
  mutate(file, (db) => db.exec("UPDATE stock SET corp=9007199254740993"));
  assert.equal(compare(before, capture(file)).ok, true);
  mutate(file, (db) => db.prepare("UPDATE stock SET cargo=?").run(Buffer.from([0, 255, 65])));
  assert.equal(compare(before, capture(file)).ok, false);
});

test("JSON key order/number spelling normalize without rounding large numeric IDs", (t) => {
  const file = fixture(t, "CREATE TABLE state (key TEXT PRIMARY KEY,json TEXT)");
  mutate(file, (db) => db.prepare("INSERT INTO state VALUES ('row',?)").run('{"id":9007199254740993,"progress":1.0,"nested":{"b":2,"a":1}}'));
  const before = capture(file);
  mutate(file, (db) => db.prepare("UPDATE state SET json=?").run('{"nested":{"a":1e0,"b":2},"progress":1e0,"id":9007199254740993}'));
  assert.equal(compare(before, capture(file)).ok, true);
  mutate(file, (db) => db.prepare("UPDATE state SET json=?").run('{"id":9007199254740992,"progress":1,"nested":{"a":1,"b":2}}'));
  assert.equal(compare(before, capture(file)).ok, false);
});

test("no-PK JSON rows keep implicit identities while benign key ordering remains equal", (t) => {
  const file = fixture(t, "CREATE TABLE notes (json TEXT)");
  mutate(file, (db) => db.exec(`INSERT INTO notes VALUES ('{"z":2,"a":1}'),('{"a":2,"z":1}')`));
  const before = capture(file);
  mutate(file, (db) => db.exec(`UPDATE notes SET json='{"a":1,"z":2}' WHERE rowid=1`));
  assert.equal(compare(before, capture(file)).ok, true);
  mutate(file, (db) => db.exec("UPDATE notes SET rowid=20 WHERE rowid=1"));
  assert.equal(compare(before, capture(file)).ok, false);
});

test("opaque text, SQL storage types and timestamps are not globally normalized", (t) => {
  const file = fixture(t, "CREATE TABLE custom (key TEXT PRIMARY KEY,opaque TEXT,value,updated_at TEXT)");
  mutate(file, (db) => db.prepare("INSERT INTO custom VALUES ('x',?,1,'old')").run('{"b":2,"a":1}'));
  const before = capture(file);
  mutate(file, (db) => db.exec("UPDATE custom SET value=CAST(1 AS REAL)"));
  assert.equal(compare(before, capture(file)).ok, false);
  mutate(file, (db) => db.exec("UPDATE custom SET value=1,updated_at='new'"));
  assert.equal(compare(before, capture(file)).ok, false);
  mutate(file, (db) => db.prepare("UPDATE custom SET updated_at='old',opaque=?").run('{"a":1,"b":2}'));
  assert.equal(compare(before, capture(file)).ok, false);
  assert.equal(compare(capture(file, { jsonColumns: { custom: ["opaque"] } }), capture(file)).ok, false, "different capture policies cannot manufacture equality");
});

test("schema and sqlite_sequence allocator changes are protected", (t) => {
  const file = fixture(t, "CREATE TABLE generated (id INTEGER PRIMARY KEY AUTOINCREMENT,value TEXT); INSERT INTO generated(value) VALUES ('a')");
  const before = capture(file);
  assert.ok(before.tables.sqlite_sequence);
  mutate(file, (db) => db.exec("UPDATE sqlite_sequence SET seq=99 WHERE name='generated'"));
  assert.equal(compare(before, capture(file)).ok, false);
  mutate(file, (db) => db.exec("UPDATE sqlite_sequence SET seq=1; CREATE INDEX extra ON generated(value)"));
  assert.equal(compare(before, capture(file)).ok, false);
});

test("sqlite-like user table names are discovered rather than mistaken for internal tables", (t) => {
  const file = fixture(t, "CREATE TABLE sqliteCustom (key TEXT PRIMARY KEY,json TEXT); INSERT INTO sqliteCustom VALUES ('x','{}')");
  const before = capture(file);
  assert.ok(before.tables.sqliteCustom);
  mutate(file, (db) => db.exec("DELETE FROM sqliteCustom"));
  assert.equal(compare(before, capture(file)).ok, false);
});

test("any persistence outbox row refuses rather than silently ignoring queued effects", (t) => {
  const file = fixture(t, "CREATE TABLE _persistence_outbox (state TEXT,upserts_json TEXT); INSERT INTO _persistence_outbox VALUES ('pending','{\"wallet\":4}')");
  assert.throws(() => capture(file), { code: "LU_CONTINUITY_OUTBOX_NOT_EMPTY" });
  mutate(file, (db) => db.exec("UPDATE _persistence_outbox SET state='applied'"));
  assert.throws(() => capture(file), { code: "LU_CONTINUITY_OUTBOX_NOT_EMPTY" });
  mutate(file, (db) => db.exec("DELETE FROM _persistence_outbox"));
  assert.ok(capture(file).tables._persistence_outbox);
});

test("caller-owned captures observe pending deletions inside the same transaction and do not close/commit it", (t) => {
  const file = busyWorld(t), db = new DatabaseSync(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    const before = capture(db);
    db.exec("DELETE FROM characters");
    assert.equal(compare(before, capture(db)).ok, false);
    db.exec("ROLLBACK");
    assert.equal(db.prepare("SELECT count(*) AS n FROM characters").get().n, 1);
  } finally { db.close(); }
});

function npcAdapter() {
  return {
    id: "npc-layout-v1", table: "npcRuntimeState",
    ownsRow: (row) => row.key.startsWith("population:"),
    *records(db) {
      const legacy = db.prepare("SELECT json FROM npcRuntimeState WHERE key='population:old'").get();
      const value = legacy ? JSON.parse(legacy.json).pilot : JSON.parse(db.prepare("SELECT json FROM npcRuntimeState WHERE key='population:new'").get().json);
      yield { key: "pilot", value };
    },
  };
}

function npcFixture(t) {
  const file = fixture(t);
  mutate(file, (db) => jsonRows(db, "npcRuntimeState", [["population:old", { pilot: { id: "pilot", skills: { mining: 3 }, cargo: 7 } }], ["unrelated:extension", { important: "keep" }]]));
  return file;
}

function splitNpc(file) {
  mutate(file, (db) => db.exec("INSERT INTO npcRuntimeState SELECT 'population:new',json_extract(json,'$.pilot') FROM npcRuntimeState WHERE key='population:old'; DELETE FROM npcRuntimeState WHERE key='population:old'"));
}

test("an independently captured semantic projection allows only its row-owned representation change", (t) => {
  const file = npcFixture(t), options = { logicalProjections: [npcAdapter()] }, before = capture(file, options);
  splitNpc(file);
  const after = capture(file, options);
  assert.equal(compare(before, after).ok, false, "no implicit table exemption");
  assert.equal(compare(before, after, { logicalProjections: ["npc-layout-v1"] }).ok, true);
  mutate(file, (db) => db.exec("DELETE FROM npcRuntimeState WHERE key='unrelated:extension'"));
  assert.equal(compare(before, capture(file, options), { logicalProjections: ["npc-layout-v1"] }).ok, false, "unchanged NPC digest cannot excuse an unrelated ambient row deletion");
});

test("projection evidence detects pilot progress loss and cannot be missing or unsafe", (t) => {
  const file = npcFixture(t), options = { logicalProjections: [npcAdapter()] }, before = capture(file, options);
  splitNpc(file);
  mutate(file, (db) => db.exec("UPDATE npcRuntimeState SET json='{}' WHERE key='population:new'"));
  assert.equal(compare(before, capture(file, options), { logicalProjections: ["npc-layout-v1"] }).ok, false);
  assert.equal(compare(before, capture(file, options), { logicalProjections: ["missing"] }).ok, false);
  const unsafe = { ...npcAdapter(), *records() { yield { key: "x", value: 9007199254740992 }; } };
  assert.throws(() => capture(file, { logicalProjections: [unsafe] }), { code: "LU_CONTINUITY_UNSAFE_NUMBER" });
});

test("unapproved projections cannot hide other rows in the same table", (t) => {
  const file = npcFixture(t);
  const other = { id: "extension", table: "npcRuntimeState", ownsRow: (row) => row.key.startsWith("unrelated:"), *records() { yield { key: "constant", value: true }; } };
  const options = { logicalProjections: [npcAdapter(), other] }, before = capture(file, options);
  splitNpc(file);
  mutate(file, (db) => db.exec("UPDATE npcRuntimeState SET json='{}' WHERE key='unrelated:extension'"));
  assert.equal(compare(before, capture(file, options), { logicalProjections: ["npc-layout-v1"] }).ok, false);
});

test("projection decoders cannot mutate a caller-owned migration connection unnoticed", (t) => {
  const file = npcFixture(t), db = new DatabaseSync(file);
  try {
    db.exec("BEGIN IMMEDIATE");
    const adapter = { ...npcAdapter(), *records(handle) { handle.exec("DELETE FROM npcRuntimeState"); yield { key: "x", value: true }; } };
    assert.throws(() => capture(db, { logicalProjections: [adapter] }), { code: "LU_CONTINUITY_CAPTURE_MUTATED" });
    db.exec("ROLLBACK");
    assert.equal(db.prepare("SELECT count(*) AS n FROM npcRuntimeState").get().n, 2);
  } finally { db.close(); }
});

test("only the exact tool maintenance row has narrowly normalized lease fields", (t) => {
  const file = fixture(t, "CREATE TABLE _persistence_owners (owner_role TEXT PRIMARY KEY,instance_id TEXT,active INTEGER,lease_expires_at INTEGER,released_at TEXT,epoch INTEGER); INSERT INTO _persistence_owners VALUES ('maintenance','this-run',0,0,'closed',1),('world','other-run',0,0,'closed',2)");
  const options = { maintenanceLease: { ownerRole: "maintenance", instanceId: "this-run" } }, before = capture(file, options);
  mutate(file, (db) => db.exec("UPDATE _persistence_owners SET active=1,lease_expires_at=999,released_at=NULL WHERE owner_role='maintenance'"));
  assert.equal(compare(before, capture(file, options)).ok, true);
  mutate(file, (db) => db.exec("UPDATE _persistence_owners SET lease_expires_at=99 WHERE owner_role='world'"));
  assert.equal(compare(before, capture(file, options)).ok, false);
  mutate(file, (db) => db.exec("UPDATE _persistence_owners SET lease_expires_at=0 WHERE owner_role='world'; UPDATE _persistence_owners SET instance_id='foreign' WHERE owner_role='maintenance'"));
  assert.equal(compare(before, capture(file, options)).ok, false);
  assert.throws(() => capture(file, { maintenanceLease: { ownerRole: "world", instanceId: "other-run" } }), { code: "LU_CONTINUITY_OPTIONS" });
});

test("declared bookkeeping appends receipts without changing or deleting earlier ones", (t) => {
  const file = fixture(t, "CREATE TABLE _lu_world_steps (id TEXT PRIMARY KEY,level INTEGER NOT NULL,applied_at TEXT NOT NULL); INSERT INTO _lu_world_steps VALUES ('old',1,'then')");
  const before = capture(file), options = { bookkeepingTables: ["_lu_world_steps"] };
  mutate(file, (db) => db.exec("ALTER TABLE _lu_world_steps ADD COLUMN content_hash TEXT; INSERT INTO _lu_world_steps VALUES ('new',2,'now','" + "a".repeat(64) + "')"));
  assert.equal(compare(before, capture(file)).ok, false);
  assert.equal(compare(before, capture(file), options).ok, true);
  mutate(file, (db) => db.exec("UPDATE _lu_world_steps SET applied_at='rewritten' WHERE id='old'"));
  assert.equal(compare(before, capture(file), options).ok, false);
  mutate(file, (db) => db.exec("DELETE FROM _lu_world_steps WHERE id='old'"));
  assert.equal(compare(before, capture(file), options).ok, false);
  assert.throws(() => compare(before, capture(file), { bookkeepingTables: ["characters"] }), { code: "LU_CONTINUITY_OPTIONS" });
});

test("legacy receipt content-hash adoption is explicit and new hashes cannot be missing", (t) => {
  const file = fixture(t, "CREATE TABLE _lu_market_steps (id TEXT PRIMARY KEY,description TEXT NOT NULL,applied_at TEXT NOT NULL,content_hash TEXT); INSERT INTO _lu_market_steps VALUES ('old','old step','then',NULL)");
  const before = capture(file), options = { bookkeepingTables: ["_lu_market_steps"] };
  mutate(file, (db) => db.exec("UPDATE _lu_market_steps SET content_hash='" + "b".repeat(64) + "' WHERE id='old'"));
  assert.equal(compare(before, capture(file), options).ok, false);
  assert.equal(compare(before, capture(file), { ...options, legacyReceiptHashAdoptions: { _lu_market_steps: ["old"] } }).ok, true);
  mutate(file, (db) => db.exec("INSERT INTO _lu_market_steps VALUES ('bad','new step','now',NULL)"));
  assert.equal(compare(before, capture(file), { ...options, legacyReceiptHashAdoptions: { _lu_market_steps: ["old"] } }).ok, false);
});

test("bookkeeping cannot hide new triggers that would mutate business data on receipt insertion", (t) => {
  const file = fixture(t, "CREATE TABLE characters (key TEXT PRIMARY KEY,json TEXT); INSERT INTO characters VALUES ('pilot','{}'); CREATE TABLE _lu_world_steps (id TEXT PRIMARY KEY,level INTEGER NOT NULL,applied_at TEXT NOT NULL)");
  const before = capture(file);
  mutate(file, (db) => db.exec("CREATE TRIGGER trap AFTER INSERT ON _lu_world_steps BEGIN DELETE FROM characters; END; INSERT INTO _lu_world_steps VALUES ('new',1,'now')"));
  const after = capture(file);
  assert.equal(compare(before, after, { bookkeepingTables: ["_lu_world_steps"] }).ok, false);
  assert.ok(compare(before, after, { bookkeepingTables: ["_lu_world_steps"] }).differences.some((entry) => entry.table === "_lu_world_steps"));
});

test("world-level bookkeeping permits advancement but never a lowered or deleted level", (t) => {
  const file = fixture(t, "CREATE TABLE _lu_world_level (id INTEGER PRIMARY KEY,level INTEGER NOT NULL,updated_at TEXT NOT NULL); INSERT INTO _lu_world_level VALUES (1,1,'then')");
  const before = capture(file), options = { bookkeepingTables: ["_lu_world_level"] };
  mutate(file, (db) => db.exec("UPDATE _lu_world_level SET level=2,updated_at='now'"));
  assert.equal(compare(before, capture(file), options).ok, true);
  mutate(file, (db) => db.exec("UPDATE _lu_world_level SET level=0"));
  assert.equal(compare(before, capture(file), options).ok, false);
  mutate(file, (db) => db.exec("DROP TABLE _lu_world_level"));
  assert.equal(compare(before, capture(file), options).ok, false);
});

const STATE_SCHEMA = "CREATE TABLE states (id TEXT PRIMARY KEY,owner INTEGER NOT NULL,payload_json TEXT NOT NULL,sentinel TEXT NOT NULL)";
const ADD_FORMAT = "ALTER TABLE states ADD COLUMN format_tag INTEGER NOT NULL DEFAULT 0";
const RENAME_PAYLOAD = "ALTER TABLE states RENAME COLUMN payload_json TO state_json";

function schemaFixture(t) {
  const file = fixture(t, STATE_SCHEMA);
  mutate(file, (db) => {
    const insert = db.prepare("INSERT INTO states VALUES (?,?,?,?)");
    insert.run("a", 2000000000000000001n, '{"progress":0.7,"settings":{"enabled":true}}', "unknown extension a");
    insert.run("b", 2000000000000000002n, '{"progress":0.2,"settings":{"enabled":false}}', "unknown extension b");
  });
  return file;
}

function schemaAdapter(ownsRow = () => true) {
  return {
    id: "state-layout-v1", table: "states", ownsRow,
    *records(db) {
      if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='states'").get()) return;
      const renamed = db.prepare('PRAGMA table_info("states")').all().some((column) => column.name === "state_json");
      const query = db.prepare(`SELECT id,owner,${renamed ? "state_json" : "payload_json"} AS payload,sentinel FROM states ORDER BY id COLLATE BINARY`);
      query.setReadBigInts(true);
      for (const row of query.iterate()) {
        yield { key: row.id, value: { id: row.id, owner: row.owner, payload: JSON.parse(row.payload), sentinel: row.sentinel } };
      }
    },
  };
}

function authoredEdge(t, before, migration) {
  // The target fingerprint comes from an independently constructed reference,
  // never from observing whatever the candidate migration happened to produce.
  const reference = fixture(t, STATE_SCHEMA);
  mutate(reference, (db) => db.exec(migration));
  return { table: "states", fromSchemaDigest: before.tables.states.schemaDigest,
    toSchemaDigest: capture(reference).tables.states.schemaDigest, logicalProjection: "state-layout-v1" };
}

for (const [name, migration] of [["add a derived column", ADD_FORMAT], ["rename a stored column", RENAME_PAYLOAD]]) {
  test(`an exact authored schema edge may ${name} with independent complete logical proof`, (t) => {
    const file = schemaFixture(t), policy = { logicalProjections: [schemaAdapter()] }, before = capture(file, policy);
    const edge = authoredEdge(t, before, migration);
    mutate(file, (db) => db.exec(migration));
    const after = capture(file, policy), options = { schemaTransitions: [edge], logicalProjections: ["state-layout-v1"] };
    assert.equal(compare(before, after).ok, false);
    assert.equal(compare(before, after, { logicalProjections: ["state-layout-v1"] }).ok, false);
    const result = compare(before, after, options);
    assert.equal(result.ok, true);
    assert.deepEqual(result.allowedChanges, [{ kind: "authored-schema-transition", table: "states", projection: "state-layout-v1" }]);
    mutate(file, (db) => db.exec("UPDATE states SET sentinel='lost extension' WHERE id='a'"));
    assert.equal(compare(before, capture(file, policy), options).ok, false, "unknown extension fields are part of the semantic proof");
  });
}

test("authored schema edges reject incorrect fingerprints and missing or mismatched projection approval", (t) => {
  const file = schemaFixture(t), policy = { logicalProjections: [schemaAdapter()] }, before = capture(file, policy);
  const edge = authoredEdge(t, before, ADD_FORMAT);
  mutate(file, (db) => db.exec(ADD_FORMAT));
  const after = capture(file, policy), approval = { logicalProjections: ["state-layout-v1"] };
  for (const invalid of [
    { ...edge, fromSchemaDigest: "a".repeat(64) },
    { ...edge, toSchemaDigest: "b".repeat(64) },
    { ...edge, logicalProjection: "missing" },
  ]) assert.equal(compare(before, after, { ...approval, schemaTransitions: [invalid] }).ok, false);
  assert.equal(compare(before, after, { schemaTransitions: [edge] }).ok, false);
  assert.equal(compare(before, after, { ...approval, schemaTransitions: [{ ...edge, table: "other" }] }).ok, false);
  assert.equal(compare(before, capture(file), { ...approval, schemaTransitions: [edge] }).ok, false, "capture policy must remain identical");
});

test("partial row ownership cannot authorize a whole-table physical schema transition", (t) => {
  const file = schemaFixture(t), policy = { logicalProjections: [schemaAdapter((row) => row.id === "a")] }, before = capture(file, policy);
  const edge = authoredEdge(t, before, ADD_FORMAT);
  mutate(file, (db) => db.exec(ADD_FORMAT));
  const after = capture(file, policy);
  assert.equal(before.projections["state-layout-v1"].digest, after.projections["state-layout-v1"].digest);
  assert.equal(after.tables.states.unownedRows, 1);
  assert.equal(compare(before, after, { schemaTransitions: [edge], logicalProjections: ["state-layout-v1"] }).ok, false);
});

test("authored schema edges preserve owners and progress and cannot hide unrelated writes or extra triggers", (t) => {
  const file = schemaFixture(t), policy = { logicalProjections: [schemaAdapter()] };
  mutate(file, (db) => db.exec("CREATE TABLE extra (id TEXT PRIMARY KEY,value TEXT); INSERT INTO extra VALUES ('keep','intact')"));
  const before = capture(file, policy), edge = authoredEdge(t, before, ADD_FORMAT);
  const options = { schemaTransitions: [edge], logicalProjections: ["state-layout-v1"] };
  mutate(file, (db) => db.exec(ADD_FORMAT));
  assert.equal(compare(before, capture(file, policy), options).ok, true);
  for (const sql of [
    "UPDATE states SET owner=2000000000000000002 WHERE id='a'",
    "UPDATE states SET payload_json='{}' WHERE id='a'",
    "UPDATE extra SET value='changed'",
    "CREATE TRIGGER surprise AFTER UPDATE ON states BEGIN DELETE FROM extra; END",
    "DROP TABLE states",
  ]) {
    const db = new DatabaseSync(file);
    try {
      db.exec("BEGIN IMMEDIATE");
      db.exec(sql);
      assert.equal(compare(before, capture(db, policy), options).ok, false, sql);
      db.exec("ROLLBACK");
    } finally { db.close(); }
  }
});

test("schema transition declarations cannot wildcard fingerprints or excuse control tables", (t) => {
  const file = schemaFixture(t), before = capture(file);
  const edge = { table: "states", fromSchemaDigest: "a".repeat(64), toSchemaDigest: "b".repeat(64), logicalProjection: "state-layout-v1" };
  for (const table of ["_lu_world_level", "_lu_world_steps", "_lu_market_steps", "_lu_world_identity", "_lu_world_upgrades", "_persistence_owners", "_PERSISTENCE_OUTBOX", "sqlite_sequence"]) {
    assert.throws(() => compare(before, before, { schemaTransitions: [{ ...edge, table }] }), { code: "LU_CONTINUITY_OPTIONS" });
  }
  for (const invalid of [
    { ...edge, fromSchemaDigest: null }, { ...edge, toSchemaDigest: "*" },
    { ...edge, toSchemaDigest: edge.fromSchemaDigest }, { ...edge, logicalProjection: "" },
  ]) assert.throws(() => compare(before, before, { schemaTransitions: [invalid] }), { code: "LU_CONTINUITY_OPTIONS" });
  assert.throws(() => compare(before, before, { schemaTransitions: [edge, edge] }), { code: "LU_CONTINUITY_OPTIONS" });
});

const IDENTITY_SCHEMA = "CREATE TABLE _lu_world_identity (id INTEGER PRIMARY KEY CHECK(id=1),world_id TEXT NOT NULL,created_at TEXT NOT NULL)";
const IDENTITY_OPTIONS = { bookkeepingTables: ["_lu_world_identity"] };

test("world identity is additive metadata only when its exact table contains one valid identity", (t) => {
  const file = fixture(t, "CREATE TABLE player (id TEXT PRIMARY KEY); INSERT INTO player VALUES ('keep')"), before = capture(file);
  mutate(file, (db) => {
    db.exec(IDENTITY_SCHEMA);
    db.prepare("INSERT INTO _lu_world_identity VALUES (1,?,?)").run(crypto.randomUUID(), "2026-11-24T09:00:00.000Z");
  });
  const after = capture(file);
  assert.equal(compare(before, after).ok, false);
  assert.equal(compare(before, after, IDENTITY_OPTIONS).ok, true);
  assert.equal(compare(after, capture(file), IDENTITY_OPTIONS).ok, true);
  mutate(file, (db) => db.exec("DELETE FROM player"));
  assert.equal(compare(before, capture(file), IDENTITY_OPTIONS).ok, false);
});

test("an existing world identity cannot be replaced, retimestamped, deleted or reshaped", (t) => {
  const file = fixture(t, IDENTITY_SCHEMA);
  mutate(file, (db) => db.prepare("INSERT INTO _lu_world_identity VALUES (1,?,?)").run(crypto.randomUUID(), "2026-11-24T09:00:00.000Z"));
  const before = capture(file);
  for (const sql of [
    "UPDATE _lu_world_identity SET world_id='35d6dbcb-5014-4b7a-b12e-71616defe350'",
    "UPDATE _lu_world_identity SET created_at='2026-11-24T10:00:00.000Z'",
    "DELETE FROM _lu_world_identity", "DROP TABLE _lu_world_identity",
    "ALTER TABLE _lu_world_identity ADD COLUMN surprise TEXT",
  ]) {
    const db = new DatabaseSync(file);
    try {
      db.exec("BEGIN IMMEDIATE"); db.exec(sql);
      assert.equal(compare(before, capture(db), IDENTITY_OPTIONS).ok, false, sql);
      db.exec("ROLLBACK");
    } finally { db.close(); }
  }
});

test("world identity creation refuses malformed values, missing constraints and pre-existing empty identity tables", (t) => {
  for (const [schema, uuid, timestamp] of [
    [IDENTITY_SCHEMA, "not-a-uuid", "2026-11-24T09:00:00.000Z"],
    [IDENTITY_SCHEMA, crypto.randomUUID(), "yesterday"],
    [IDENTITY_SCHEMA, crypto.randomUUID(), "2026-02-31T09:00:00.000Z"],
    [IDENTITY_SCHEMA.replace(" CHECK(id=1)", ""), crypto.randomUUID(), "2026-11-24T09:00:00.000Z"],
  ]) {
    const file = fixture(t), before = capture(file);
    mutate(file, (db) => { db.exec(schema); db.prepare("INSERT INTO _lu_world_identity VALUES (1,?,?)").run(uuid, timestamp); });
    assert.equal(compare(before, capture(file), IDENTITY_OPTIONS).ok, false);
  }
  const empty = fixture(t, IDENTITY_SCHEMA), before = capture(empty);
  mutate(empty, (db) => db.prepare("INSERT INTO _lu_world_identity VALUES (1,?,?)").run(crypto.randomUUID(), "2026-11-24T09:00:00.000Z"));
  assert.equal(compare(before, capture(empty), IDENTITY_OPTIONS).ok, false);
});

test("unknown table names cannot collide with bookkeeping object prototypes", (t) => {
  const file = fixture(t, 'CREATE TABLE "constructor" (id TEXT PRIMARY KEY,value TEXT); INSERT INTO "constructor" VALUES (\'keep\',\'intact\'); CREATE TABLE "__proto__" (id TEXT PRIMARY KEY,value TEXT); INSERT INTO "__proto__" VALUES (\'keep\',\'intact\')');
  const before = capture(file);
  assert.equal(compare(before, capture(file)).ok, true);
  mutate(file, (db) => db.exec('UPDATE "constructor" SET value=\'lost\''));
  assert.equal(compare(before, capture(file)).ok, false);
});

const UPGRADES_SCHEMA = "CREATE TABLE _lu_world_upgrades (nonce TEXT PRIMARY KEY,package_hash TEXT NOT NULL,backup_hash TEXT NOT NULL,created_at TEXT NOT NULL)";
const UPGRADES_OPTIONS = { bookkeepingTables: ["_lu_world_upgrades"] };

function appendUpgrade(db, nonce = crypto.randomUUID(), packageHash = "a".repeat(64), backupHash = "b".repeat(64), timestamp = "2026-11-24T09:00:00.000Z") {
  db.prepare("INSERT INTO _lu_world_upgrades VALUES (?,?,?,?)").run(nonce, packageHash, backupHash, timestamp);
  return nonce;
}

test("upgrade challenge history may be created and appended only through its exact metadata allowance", (t) => {
  const file = fixture(t, "CREATE TABLE progress (id TEXT PRIMARY KEY,value TEXT); INSERT INTO progress VALUES ('keep','intact')"), before = capture(file);
  mutate(file, (db) => { db.exec(UPGRADES_SCHEMA); appendUpgrade(db); });
  const first = capture(file);
  assert.equal(compare(before, first).ok, false);
  assert.equal(compare(before, first, UPGRADES_OPTIONS).ok, true);
  mutate(file, (db) => appendUpgrade(db));
  assert.equal(compare(first, capture(file), UPGRADES_OPTIONS).ok, true);
  mutate(file, (db) => db.exec("UPDATE progress SET value='lost'"));
  assert.equal(compare(first, capture(file), UPGRADES_OPTIONS).ok, false);
});

test("existing upgrade challenges cannot be rewritten, removed or concealed by append-only metadata", (t) => {
  const file = fixture(t, UPGRADES_SCHEMA);
  mutate(file, (db) => appendUpgrade(db));
  const before = capture(file);
  for (const sql of [
    "UPDATE _lu_world_upgrades SET nonce='35d6dbcb-5014-4b7a-b12e-71616defe350'",
    `UPDATE _lu_world_upgrades SET package_hash='${"c".repeat(64)}'`,
    `UPDATE _lu_world_upgrades SET backup_hash='${"d".repeat(64)}'`,
    "UPDATE _lu_world_upgrades SET created_at='2026-11-24T10:00:00.000Z'",
    "DELETE FROM _lu_world_upgrades", "DROP TABLE _lu_world_upgrades",
    "ALTER TABLE _lu_world_upgrades ADD COLUMN surprise TEXT",
    "CREATE TRIGGER surprise AFTER INSERT ON _lu_world_upgrades BEGIN DELETE FROM _lu_world_upgrades; END",
  ]) {
    const db = new DatabaseSync(file);
    try {
      db.exec("BEGIN IMMEDIATE"); db.exec(sql);
      assert.equal(compare(before, capture(db), UPGRADES_OPTIONS).ok, false, sql);
      db.exec("ROLLBACK");
    } finally { db.close(); }
  }
});

test("new upgrade challenges require a UUID, exact hashes, canonical timestamp and exact schema", (t) => {
  for (const values of [
    ["not-a-uuid"], [crypto.randomUUID(), "bad hash"],
    [crypto.randomUUID(), "a".repeat(64), "bad backup"],
    [crypto.randomUUID(), "a".repeat(64), "b".repeat(64), "yesterday"],
  ]) {
    const file = fixture(t, UPGRADES_SCHEMA), before = capture(file);
    mutate(file, (db) => appendUpgrade(db, ...values));
    assert.equal(compare(before, capture(file), UPGRADES_OPTIONS).ok, false);
  }
  for (const schema of [
    UPGRADES_SCHEMA.replace("backup_hash TEXT NOT NULL", "backup_hash TEXT"),
    UPGRADES_SCHEMA.replace("created_at TEXT NOT NULL", "created_at TEXT NOT NULL CHECK(length(created_at)>1)"),
    UPGRADES_SCHEMA.replace("package_hash TEXT NOT NULL", "package_hash TEXT NOT NULL REFERENCES unrelated(id)"),
  ]) {
    const file = fixture(t, `CREATE TABLE unrelated (id TEXT PRIMARY KEY); INSERT INTO unrelated VALUES ('${"a".repeat(64)}')`), before = capture(file);
    mutate(file, (db) => { db.exec(schema); appendUpgrade(db); });
    assert.equal(compare(before, capture(file), UPGRADES_OPTIONS).ok, false);
  }
});

test("large traversal returns digests/stats instead of world rows, including wide schemas", (t) => {
  const file = fixture(t, "CREATE TABLE bulk (key INTEGER PRIMARY KEY,json TEXT)");
  mutate(file, (db) => {
    const insert = db.prepare("INSERT INTO bulk VALUES (?,?)");
    db.exec("BEGIN");
    for (let id = 0; id < 5000; id++) insert.run(id, JSON.stringify({ id, payload: "x".repeat(128) }));
    db.exec("COMMIT");
    db.exec(`CREATE TABLE wide (${Array.from({ length: 130 }, (_, n) => `c${n} INTEGER`).join(",")})`);
    db.exec(`INSERT INTO wide VALUES (${Array.from({ length: 130 }, (_, n) => n).join(",")})`);
  });
  const captured = capture(file);
  assert.equal(captured.stats.rows, 5001);
  assert.ok(captured.stats.largestRowBytes < 10000);
  assert.ok(JSON.stringify(captured).length < 40000, "evidence size depends on schema, not the 5,000 payloads");
  assert.equal(compare(captured, capture(file)).ok, true);
});

// ---------------------------------------------------------------------------------------------
// The exact form (exactRows): the rows as they lie in the store. It is the form a migrate uses when no step rewrites
// saved rows, and the only thing that then stands between a lost row and the player.

const exact = (file) => capture(file, { exactRows: true });
const LOOSE = "CREATE TABLE loose(a, b); INSERT INTO loose VALUES(1,'x'),(2,'y'),(3,'z'),(4,'w');";

for (const [name, value, other] of [
  ["a whole number and the same number with a point", "1", "1.0"],
  ["a number and its text", "1", "'1'"],
  ["zero and minus zero", "0.0", "-0.0"],
  ["the last digit of a number past 2^53", "9007199254740993", "9007199254740992"],
  ["the last bit of a fraction", "0.1", "0.10000000000000002"],
  ["nothing and an empty text", "NULL", "''"],
  ["a text and the same bytes as a blob", "'ab'", "x'6162'"],
  ["what follows a zero character in a text", "'a'||char(0)||'b'", "'a'||char(0)||'c'"],
  ["a line end in a text", "'a'||char(10)", "'a'"],
  ["one letter at the end of a very long text", "printf('%.*c',200000,'x')||'a'", "printf('%.*c',200000,'x')||'b'"],
]) {
  test(`exact form: ${name} are not the same`, (t) => {
    const made = (sql) => exact(fixture(t, `${LOOSE} UPDATE loose SET b=${sql} WHERE a=2`));
    assert.equal(compare(made(value), made(value)).ok, true);
    assert.equal(compare(made(value), made(other)).ok, false);
  });
}

for (const [name, sql] of [
  ["a row lost", "DELETE FROM loose WHERE a=2"],
  ["a row doubled", "INSERT INTO loose SELECT * FROM loose WHERE a=2"],
  ["one row lost and another doubled", "UPDATE loose SET a=1,b='x' WHERE a=2"],
  ["the values of two rows exchanged", "UPDATE loose SET b=CASE a WHEN 1 THEN 'y' ELSE 'x' END WHERE a<3"],
  ["letters moved from one column to the next", "UPDATE loose SET a='2y',b='' WHERE a=2"],
  ["a table emptied", "DELETE FROM loose"],
  ["a table gone", "DROP TABLE loose"],
]) {
  test(`exact form: ${name} is seen`, (t) => {
    const file = fixture(t, LOOSE), before = exact(file);
    assert.equal(compare(before, exact(file)).ok, true);
    mutate(file, (db) => db.exec(sql));
    assert.equal(compare(before, exact(file)).ok, false);
  });
}

test("exact form: a VACUUM INTO copy is the same, with holes between the rows and without a primary key", (t) => {
  const file = busyWorld(t), copy = `${file}.copy`;
  mutate(file, (db) => {
    db.exec("CREATE TABLE loose(a,b); BEGIN");
    const insert = db.prepare("INSERT INTO loose VALUES(?,?)");
    for (let index = 0; index < 5000; index += 1) insert.run(5000 - index, index % 3 ? `text ${index}` : index / 7);
    db.exec("COMMIT; DELETE FROM loose WHERE rowid%5=2 OR rowid BETWEEN 1000 AND 2200; INSERT INTO loose(rowid,a,b) VALUES(1500,'late','filled a hole')");
    db.prepare("VACUUM INTO ?").run(copy);
  });
  assert.deepEqual(compare(exact(file), exact(copy)).ok, true);
  mutate(copy, (db) => db.exec("DELETE FROM loose WHERE rowid=1500"));
  assert.equal(compare(exact(file), exact(copy)).ok, false);
});

test("exact form: damaged JSON is refused as in the other form, and the two forms are never compared", (t) => {
  const file = busyWorld(t);
  assert.throws(() => assert.equal(compare(exact(file), capture(file)).ok, true));
  mutate(file, (db) => db.exec("UPDATE characters SET json='{\"corporationID\":' WHERE key='pilot'"));
  assert.throws(() => capture(file));
  assert.throws(() => exact(file));
});

const MANY = (rows, order, key = "") => `CREATE TABLE many(a ${key}, b); WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i+1 FROM n WHERE i<${rows - 1})
  INSERT INTO many SELECT i, 'row '||i FROM n ORDER BY ${order}`;

test("a table too long to sort in memory: another row order is the same data, one changed row is not", (t) => {
  const [up, down, other] = ["i", "i DESC", "i"].map((order) => fixture(t, MANY(60000, order, "PRIMARY KEY"))); // without a key the hidden row number counts as saved data
  mutate(other, (db) => db.exec("UPDATE many SET b='row 59999x' WHERE a=59999"));
  assert.equal(compare(capture(up), capture(down)).ok, true);
  assert.equal(compare(capture(up), capture(other)).ok, false);
  mutate(other, (db) => db.exec("DELETE FROM many WHERE a=59999"));
  assert.equal(compare(capture(up), capture(other)).ok, false);
});

test("a long table is read in bounded memory, in both forms", (t) => {
  const file = fixture(t, MANY(400000, "i"));
  for (const options of ["{}", "{ exactRows: true }"]) {
    const child = require("node:child_process").spawnSync(process.execPath, ["--max-old-space-size=96", "-e",
      `console.log(require(${JSON.stringify(require.resolve("../../tools/lu-update/continuityAudit"))}).captureDatabase(${JSON.stringify(file)}, ${options}).stats.rows)`], { encoding: "utf8" });
    assert.equal(child.status, 0, `${options}: ${child.stderr.slice(-600)}`);
    assert.equal(child.stdout.trim(), "400000");
  }
});
