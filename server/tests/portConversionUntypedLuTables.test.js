"use strict";

// Port 261126.2 G1 stage A, untyped LU tables. The stock converter (migrateSharedStore.js) copies the whole legacy store
// with sourceDb.backup() and parses ONLY TYPED_TABLES; the LU tables below are not typed in stock, so their rows must come
// through byte-identical. This test builds rows with LU's own layout writers (capsuleerRecovery createRecoveryStorage ->
// sqliteStore.explodeToRows with LU's ROW_GROUPS; for the other tables the LU group layout over LU-shaped records), runs the
// REAL stock converter (CONV_TREE = stock 261126.2 + conv overlay) and compares every row string-for-string.
// Honest limits: the record payloads of tables without a cheap writer (miningCustody, livingCorporationStock, hirelings,
// liveEvent, playerCorp*) are LU-shaped literals, not output of their services; conversion never reads them, so only the row
// layout (keys, row groups, json text incl. unicode / 2^53+ / reals) is under test. Bites: a corrupted expected row is
// reported unequal; the TYPED_TABLES tripwire flags a name stock types (mapTelemetry is used as the control).

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const test = require("node:test");

const CONV_TREE = process.env.CONV_TREE || "/srv/drive1/lu/trees/port-261126.2-conv-stock";
const SEP = "\u001f";
const MUTANT = process.env.PORT_UNTYPED_MUTANT || "";
const TABLES = ["capsuleerRecoveryState", "miningCustodyState", "livingCorporationStock", "industrialHirelingContracts",
  "liveEventRuntime", "playerCorpMembers", "playerCorpHangarDrops", "playerCorpPlanning"];

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function fakeRepository() {
  const root = {};
  const segs = (p) => p.split("/").filter(Boolean);
  return {
    root,
    ensureTable: () => ({ success: true }),
    flushTableSync: () => ({ success: true }),
    read(table, p) {
      const value = segs(p).reduce((n, k) => (n && typeof n === "object" ? n[k] : undefined), root[table] || {});
      return value === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND" } : { success: true, data: clone(value) };
    },
    write(table, p, value) {
      const keys = segs(p);
      let node = (root[table] ||= {});
      for (const key of keys.slice(0, -1)) node = (node[key] ||= {});
      node[keys[keys.length - 1]] = clone(value);
      return { success: true };
    },
  };
}

const TRICKY = { name: "Ünïcode ✓ 日本", big: "9007199254740993", real: 0.1 + 0.2, nested: { list: [1, 2.5, null, true], empty: {} } };

function stateFor(table) {
  switch (table) {
    case "capsuleerRecoveryState": {
      const { createRecoveryStorage } = require("../src/_secondary/capsuleerRecovery/state");
      const repo = fakeRepository();
      const storage = createRecoveryStorage(repo);
      const pilots = { 91000001: "pending", 91000002: "travelling", 91000003: "boarding" };
      for (const [id, phase] of Object.entries(pilots)) {
        storage.put("pilots", id, { id, phase, shipTypeID: 606, solarSystemID: 30000142, retries: 2, updatedAtMs: 1764300000000, ...TRICKY });
      }
      storage.put("holds", "91000001", { id: "91000001", items: [{ itemID: 5000000001, typeID: 34, quantity: 120 }] });
      storage.put("groups", "g-1", { id: "g-1", members: ["91000002", "91000003"] });
      storage.put("outcomes", "o-1", { id: "o-1", outcome: "settled", atMs: 1764300001000 });
      storage.put("returns", "r-1", { id: "r-1", cargo: { 34: 10 } });
      return repo.root.capsuleerRecoveryState;
    }
    case "miningCustodyState":
      return { holdingsByEntityID: { 9001: { entityID: 9001, ore: { 1230: 5000 }, ...TRICKY } },
        deliveriesByManifestID: { "m-1": { manifestID: "m-1", status: "in_transit" } }, cyclesByKey: { "30000142:1": { key: "30000142:1", cycles: 3 } } };
    case "livingCorporationStock":
      return { deploymentsByCorporationID: { 1000001: { corporationID: 1000001, ships: 4 } }, factionBalancesByID: { 500001: { balance: 1234567.89 } },
        factionCustodyByID: { 500001: { items: { 34: 99 }, ...TRICKY } }, factionCustodyRollupByID: { 500001: { total: 3 } } };
    case "industrialHirelingContracts":
      return { contracts: { c1: { contractID: "c1", status: "active", crew: [{ id: 1 }], ...TRICKY } }, archive: { c0: { contractID: "c0", status: "done" } } };
    case "liveEventRuntime":
      return { events: { e1: { eventID: "e1", kind: "wormhole", state: "open", ...TRICKY } }, transactions: { t1: { id: "t1", applied: true } }, archive: {} };
    case "playerCorpMembers":
      return { members: { 98000001: { 90000001: { characterID: 90000001, role: "ceo" } } }, wallets: { 98000001: { balance: "12345678901234567890" } },
        recruitment: { 98000001: { open: true } }, simulation: {}, treasury: { 98000001: { ...TRICKY } }, programs: {}, ops: {} };
    case "playerCorpHangarDrops":
      return { hangarDrops: { "98000001:d1": { corporationID: 98000001, key: "d1", items: [{ typeID: 34, quantity: 1 }] } } };
    case "playerCorpPlanning":
      return { workQueue: { 98000001: { q: [{ id: 1, ...TRICKY }] } }, stockpile: { 98000001: { 34: 100 } }, sales: { 98000001: { open: [] } }, proposals: {} };
    default: throw new Error(table);
  }
}

function buildRows() {
  const { explodeToRows } = require("../src/gameStore/sqliteStore");
  const rows = {};
  for (const table of TABLES) rows[table] = Object.entries(explodeToRows(table, stateFor(table))).map(([key, doc]) => [key, JSON.stringify(doc)]);
  return rows;
}

function typedNamesClash(typedTables, names) { return names.filter(name => typedTables.includes(name)); }

if (process.env.PORT_UNTYPED_CHILD === "1") {
  // Parent process: build fixtures with LU code, run the real stock converter in a child, compare rows.
  const out = {};
  try {
    const Database = require("better-sqlite3");
    const rows = buildRows();
    const dir = fs.mkdtempSync(path.join(process.env.PORT_UNTYPED_TMP, "u-"));
    const source = path.join(dir, "legacy.sqlite");
    const db = new Database(source);
    db.exec("CREATE TABLE _migrations (table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)");
    for (const table of TABLES) {
      db.exec(`CREATE TABLE "${table}" (key TEXT PRIMARY KEY, json TEXT NOT NULL)`);
      const insert = db.prepare(`INSERT INTO "${table}"(key, json) VALUES (?, ?)`);
      for (const [key, json] of rows[table]) insert.run(key, json);
    }
    db.close();
    const output = path.join(dir, "converted.sqlite");
    const script = `const { migrateSharedStore } = require(${JSON.stringify(path.join(CONV_TREE, "server/src/gameStore/migrateSharedStore.js"))});
      const { TYPED_TABLES } = require(${JSON.stringify(path.join(CONV_TREE, "server/src/gameStore/shared-schema/version.js"))});
      migrateSharedStore(${JSON.stringify(source)}, ${JSON.stringify(output)}, {}).then(r => console.log(JSON.stringify({ ok: true, typed: [...TYPED_TABLES.keys()], schemaVersion: r.schemaVersion })), e => { console.log(JSON.stringify({ ok: false, error: e.message.slice(0, 300) })); });`;
    const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf8", env: { ...process.env, EVEJS_GAMESTORE_DATA_DIR: path.join(dir, "data", "gameStore") } });
    const verdict = JSON.parse(run.stdout.trim().split("\n").filter(Boolean).pop() || "{}");
    if (!verdict.ok) throw new Error(`converter: ${verdict.error || run.stderr.slice(0, 300)}`);
    out.clash = typedNamesClash(verdict.typed, MUTANT === "tripwire-control" ? [...TABLES, "mapTelemetry"] : TABLES);
    const converted = new Database(output, { readonly: true });
    out.rowCounts = {}; out.unequal = [];
    for (const table of TABLES) {
      const back = new Map(converted.prepare(`SELECT key, json FROM "${table}"`).all().map(r => [r.key, r.json]));
      const expected = rows[table].map(([key, json]) => [key, MUTANT === "corrupt-row" && table === "capsuleerRecoveryState" && key.includes(`${SEP}91000002`) ? json.replace("travelling", "travellinG") : json]);
      out.rowCounts[table] = expected.length;
      for (const [key, json] of expected) if (back.get(key) !== json) out.unequal.push(`${table}[${key.replace(SEP, "|")}]`);
      if (back.size !== expected.length) out.unequal.push(`${table}: row count ${back.size} != ${expected.length}`);
    }
    out.phases = rows.capsuleerRecoveryState.filter(([key]) => key.startsWith(`capsuleerPilotsV1${SEP}`)).map(([, json]) => JSON.parse(json).phase).sort();
    converted.close();
    out.schemaVersion = verdict.schemaVersion;
  } catch (error) { out.error = error.message.slice(0, 400); }
  console.log(JSON.stringify(out));
} else {
  const tmp = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "portuntyped-"));
  const run = (mutant = "") => JSON.parse(spawnSync(process.execPath, [__filename], {
    env: { ...process.env, PORT_UNTYPED_CHILD: "1", PORT_UNTYPED_MUTANT: mutant, PORT_UNTYPED_TMP: tmp }, encoding: "utf8",
  }).stdout.trim().split("\n").filter(Boolean).pop() || "{}");

  test("LU-written rows of the untyped tables come through the real stock converter string-for-string", () => {
    const v = run();
    assert.equal(v.error, undefined, v.error);
    assert.deepEqual(v.phases, ["boarding", "pending", "travelling"], "capsuleer fixture holds pending + travelling + boarding pilots");
    for (const table of TABLES) assert.ok(v.rowCounts[table] > 0, `${table} has fixture rows`);
    assert.deepEqual(v.unequal, []);
    assert.deepEqual(v.clash, [], "no LU table became typed in stock: if one did, it needs a seam like the typed tables");
  });
  test("bite: a corrupted expected row is reported unequal", () => {
    const v = run("corrupt-row");
    assert.equal(v.error, undefined, v.error);
    assert.equal(v.unequal.length, 1);
    assert.match(v.unequal[0], /^capsuleerRecoveryState\[/);
  });
  test("bite: the TYPED_TABLES tripwire flags a name stock does type (control: mapTelemetry)", () => {
    const v = run("tripwire-control");
    assert.deepEqual(v.clash, ["mapTelemetry"]);
  });
}
