"use strict";

// C50 F3 piece A: one mined rock is written alone (gameStore/shared-schema/miningRockSql.js) through the real
// store write path, on throw-away stores. What must hold: the saved system reads back as a whole save of the same
// document would leave it, and the next whole save neither skips a rock written this way (ore lost) nor rewrites
// it for nothing. Counts and bytes only, never a clock.
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Database = require("better-sqlite3");
const sqliteStore = require("../src/gameStore/sqliteStore");
const { APPLICATION_ID, SCHEMA_VERSION } = require("../src/gameStore/shared-schema/version");
const { installRuntimeTable } = require("../src/gameStore/shared-schema/install");
const { rockRowKey } = require("../src/gameStore/rockRowKey");

const TABLE = "miningRuntimeState";
const SYSTEM = "systems\u001f30000777";
const BASE = "154923fc6"; // the 1.0.1 line: its store code must read and continue a store this code wrote

const rock = (id, remaining = 5000, extra = {}) => ({ version: 1, revision: 0, entityID: id, visualTypeID: 17428, beltID: 40000001,
  fieldStyleID: "s", siteInstanceID: 0, resourceSource: "belt", resourceGeneration: 1, resourcePolicyRevision: 1, yieldTypeID: 1230,
  yieldKind: "ore", unitVolume: 0.1, originalQuantity: 5000, remainingQuantity: remaining, originalRadius: 1234.5,
  updatedAtMs: 1764300000000, ...extra });
// Only keys a column owns: no extension fragment.
const bareRock = (id, remaining = 5000) => ({ version: 1, entityID: id, beltID: null, yieldTypeID: 1230, yieldKind: "ore",
  originalQuantity: 5000, remainingQuantity: remaining });
const system = (rocks, first = 900000) => {
  const entities = {};
  for (let i = 0; i < rocks; i += 1) entities[String(first + i)] = i % 5 === 2 ? bareRock(first + i) : rock(first + i);
  return { entities, belts: {}, moonBelts: {}, virtualMiningTransactions: { "tx-1": { oreRemoved: 12, note: "a \"b\" \\c" } } };
};
const copy = value => JSON.parse(JSON.stringify(value));
const withRocks = (document, ...rocks) => {
  const next = copy(document);
  for (const value of rocks) next.entities[String(value.entityID)] = value;
  return next;
};

const save = (document, key = SYSTEM) => sqliteStore.applyDirectBatch(TABLE, [[key, JSON.stringify(document)]], []);
const rockChange = (value, key = SYSTEM) => [rockRowKey(key, String(value.entityID)), JSON.stringify(value)];
const saveRocks = (rocks, key = SYSTEM) => sqliteStore.applyDirectBatch(TABLE, rocks.map(value => rockChange(value, key)), []);

function createStore(t, { typed = true } = {}) {
  const dir = fs.mkdtempSync(path.join(process.env.TMPDIR || os.tmpdir(), "rock-row-"));
  const dbPath = path.join(dir, "store.sqlite");
  const seed = new Database(dbPath);
  if (typed) {
    seed.pragma(`application_id = ${APPLICATION_ID}`); seed.pragma(`user_version = ${SCHEMA_VERSION}`); seed.pragma("foreign_keys = ON");
    installRuntimeTable(seed, TABLE, "miningSchemas.js");
    // Counts every rock row written, by either way of saving.
    seed.exec(`CREATE TABLE ledger (member_key TEXT NOT NULL);
      CREATE TRIGGER count_rock AFTER INSERT ON mining_resources BEGIN INSERT INTO ledger VALUES (NEW.member_key); END;
      CREATE TRIGGER count_rock_update AFTER UPDATE ON mining_resources BEGIN INSERT INTO ledger VALUES (NEW.member_key); END;`);
  } else seed.exec("CREATE TABLE unrelated (x)");
  seed.close();
  sqliteStore.init(dbPath);
  const side = new Database(dbPath);
  let open = true;
  const close = () => { if (!open) return; open = false; side.close(); sqliteStore.close(); };
  t.after(() => { close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const all = (sql, ...values) => side.prepare(sql).all(...values);
  return {
    dir, dbPath, side, close, all,
    read: (key = SYSTEM) => { const row = side.prepare(`SELECT json FROM "${TABLE}" WHERE key = ?`).get(key); return row && JSON.parse(row.json); },
    writtenRocks: () => all("SELECT member_key FROM ledger ORDER BY rowid").map(row => row.member_key),
    forgetWritten: () => side.exec("DELETE FROM ledger"),
    rowIDs: () => new Map(all("SELECT member_key, row_id FROM mining_resources").map(row => [row.member_key, row.row_id])),
    // Every typed column of every rock; row ids and order numbers differ between stores by design.
    rockColumns: () => all("SELECT * FROM mining_resources ORDER BY member_key")
      .map(({ row_id, parent_id, member_order, ...columns }) => columns),
    text: (key = SYSTEM) => side.prepare(`SELECT json FROM "${TABLE}" WHERE key = ?`).get(key).json,
    // The extension values of every rock, by rock; document ids differ between stores.
    fragmentValues: () => all(`SELECT r.member_key, v.* FROM mining_resources AS r
      JOIN mining_state_documents AS d ON d.legacy_key = 'mining_resources_extensions:' || r.row_id
      JOIN mining_state_values AS v ON v.document_id = d.row_id ORDER BY r.member_key, v.visit_order`)
      .map(({ document_id, ...value }) => value),
    fragments: () => ({
      documents: all("SELECT count(*) AS n FROM mining_state_documents WHERE legacy_key LIKE 'mining_resources_extensions:%'")[0].n,
      links: all("SELECT count(*) AS n FROM mining_resources_extensions")[0].n,
    }),
  };
}
// Rocks with at least one key no column owns.
const extras = document => Object.values(document.entities).filter(value => "revision" in value).length;

test("A1 rocks changed, new, with and without extra keys, used up: reads back as a whole save of the same document", t => {
  const before = system(20);
  const gains = rock(900002, 4000, { revision: 3 });                 // a bare rock gains extension keys
  const loses = bareRock(900003, 4100);                              // a rock with extension keys loses them
  // One extension key and one column field removed, the other keys in another order with a new one in the middle.
  const { siteInstanceID, originalRadius, entityID, ...rest } = rock(900005, 4200);
  const reordered = { updatedAtMs: 1764300000001, newKey: { a: [1, null, "x"] }, ...rest, updatedAtMs2: null, entityID };
  const changed = [
    rock(900001, 4989, { revision: 1, resourceSource: "anomaly \u001f \"q\"" }), bareRock(900007, 10), gains, loses, reordered,
    rock(900004, 0, { revision: 9 }),                                // used up: the row stays with 0
    rock(900100, 100, { revision: 2 }), bareRock(900101, 7),         // new, with and without extra keys
  ];
  const after = withRocks(before, ...changed);

  const reference = createStore(t);
  save(after);
  const expectedColumns = reference.rockColumns(), expectedFragments = reference.fragments();
  const expectedValues = reference.fragmentValues(), expectedText = reference.text();
  assert.deepEqual(reference.read(), after);
  reference.close();

  const store = createStore(t);
  save(before);
  const ids = store.rowIDs();
  store.forgetWritten();
  saveRocks(changed);
  assert.deepEqual(store.read(), after, "the view reads the document with these rocks");
  assert.deepEqual(store.writtenRocks(), changed.map(value => String(value.entityID)), "only these rocks were written");
  const now = store.rowIDs();
  for (const [member, row] of ids) {
    if (!changed.some(value => String(value.entityID) === member)) assert.equal(now.get(member), row, `rock ${member} keeps its row`);
  }
  assert.deepEqual(store.rockColumns(), expectedColumns, "every rock column as the whole save writes it");
  assert.deepEqual(store.fragmentValues(), expectedValues, "every stored extension value as the whole save writes it");
  assert.equal(store.text(), expectedText, "the view's text is the same, key order included");
  assert.deepEqual(store.fragments(), expectedFragments, "no extension fragment left over or missing");
  assert.deepEqual(store.fragments(), { documents: extras(after), links: extras(after) });

  // The same rocks again, through the store's other strict lane (sync writes): same content.
  sqliteStore.applyChanges(TABLE, changed.map(value => rockChange(value)), []);
  assert.deepEqual(store.read(), after);
  assert.deepEqual(store.fragments(), { documents: extras(after), links: extras(after) });
});

test("A2 the next whole save skips a rock written alone, and puts an old value back over it", t => {
  const store = createStore(t);
  const before = system(20);
  save(before);
  const changed = [rock(900001, 4989, { revision: 1 }), bareRock(900002, 12), rock(900100, 100), rock(900101, 101)];
  const after = withRocks(before, ...changed);
  saveRocks(changed);
  store.forgetWritten();
  save(after);
  assert.deepEqual(store.writtenRocks().sort(), ["900100", "900101"], "the same document rewrites only the two new rocks, once");
  store.forgetWritten();
  save(after);
  assert.deepEqual(store.writtenRocks(), [], "and then nothing");

  // Disk at 4,900, memory rolled back to the value of the last whole save: that value must land on disk.
  saveRocks([rock(900001, 4900, { revision: 2 })]);
  assert.equal(store.read().entities["900001"].remainingQuantity, 4900);
  save(after);
  assert.deepEqual(store.read(), after, "rolled-back rock: the whole save is not skipped");
  // The same for a new rock that memory dropped again.
  saveRocks([rock(900102, 55)]);
  save(after);
  assert.deepEqual(store.read(), after, "removed new rock: gone from disk");

  // A system saved without digests stays without them and is rewritten whole.
  store.side.exec("UPDATE mining_systems SET subtree_digests = NULL");
  saveRocks([rock(900003, 3)]);
  assert.equal(store.all("SELECT subtree_digests FROM mining_systems")[0].subtree_digests, null);
  save(after);
  assert.deepEqual(store.read(), after);
});

test("A2 a batch of 128 rocks: every one of their digests is written", t => {
  const store = createStore(t);
  const before = system(200);
  save(before);
  const changed = Array.from({ length: 128 }, (_, i) => rock(900000 + i, 1000 + i));
  saveRocks(changed);
  const after = withRocks(before, ...changed);
  assert.deepEqual(store.read(), after);
  store.forgetWritten();
  save(after);
  assert.deepEqual(store.writtenRocks(), [], "no rock of the batch is written a second time");
  save(before);
  assert.deepEqual(store.read(), before, "and every old value goes back");
});

test("A3 system without rocks yet: written whole; system not saved: named error, nothing written", t => {
  const store = createStore(t);
  const empty = { belts: {}, moonBelts: {}, virtualMiningTransactions: { "tx-1": { oreRemoved: 1 } } };
  save(empty);
  const first = rock(900000, 42), second = bareRock(900001, 43);
  saveRocks([first, second]);
  assert.deepEqual(store.read(), withRocks({ ...empty, entities: {} }, first, second));
  store.forgetWritten();
  save(store.read());
  // The first rock went with the whole write and has its digest; the second, new one has none yet: written again once.
  assert.deepEqual(store.writtenRocks(), ["900001"]);
  store.forgetWritten();
  save(store.read());
  assert.deepEqual(store.writtenRocks(), []);
  save(empty);
  assert.deepEqual(store.read(), empty, "and the next whole save without rocks removes them");

  const disk = store.read();
  const missing = "systems\u001f30000999";
  assert.throws(() => sqliteStore.applyDirectBatch(TABLE, [rockChange(rock(900000, 1)), rockChange(rock(900000, 1), missing)], []),
    error => error.code === "ROCK_WITHOUT_SYSTEM" && error.message.includes(JSON.stringify(rockRowKey(missing, "900000"))));
  assert.deepEqual(store.read(), disk, "the whole batch rolled back");
  assert.equal(store.read(missing), undefined);
  assert.deepEqual(store.all("SELECT legacy_key FROM mining_systems").map(row => row.legacy_key), [SYSTEM]);
});

test("A3 a rock row is refused on the set-aside lane and on a store without typed tables", t => {
  const change = rockChange(rock(900000, 1));
  const store = createStore(t);
  save(system(3));
  const disk = store.read();
  const [operationId] = sqliteStore.enqueuePersistenceOperations([{ table: TABLE, upserts: [change], deletes: [] }])
    .map(operation => operation.operationId);
  assert.throws(() => sqliteStore.applyPersistenceOperation(operationId, TABLE), { code: "ROCK_ROW_NOT_ALLOWED" });
  assert.deepEqual(store.read(), disk);
  store.close();

  const plain = createStore(t, { typed: false });
  assert.throws(() => sqliteStore.applyDirectBatch(TABLE, [change], []), { code: "ROCK_ROW_NOT_ALLOWED" });
  assert.equal(plain.all(`SELECT count(*) AS n FROM sqlite_master WHERE name = '${TABLE}'`)[0].n, 0, "nothing was stored");
});

test("A4 one known rock adds the same few pages to the journal at 1,000 and at 17,000 rocks", t => {
  const pages = count => {
    const store = createStore(t);
    const document = system(count);
    save(document);
    const pageSize = store.side.pragma("page_size", { simple: true });
    const frames = write => {
      assert.equal(store.side.pragma("wal_checkpoint(TRUNCATE)")[0].busy, 0);
      assert.equal(fs.statSync(`${store.dbPath}-wal`).size, 0);
      write();
      return (fs.statSync(`${store.dbPath}-wal`).size - 32) / (pageSize + 24);
    };
    const ids = [0, 1, 2, count >> 1, count - 2, count - 1].map(i => 900000 + i);
    // Each rock twice: its first write after a whole save, and the next one.
    const known = ids.flatMap(id => [4000, 3999].map(remaining => frames(() => saveRocks([rock(id, remaining)]))));
    const added = frames(() => saveRocks([rock(900000 + count + 5, 1)]));
    store.close();
    return { known, added, max: Math.max(...known) };
  };
  const small = pages(1000), large = pages(17000);
  t.diagnostic(`A4 pages per known rock: 1,000 rocks max ${small.max} [${small.known}], new rock ${small.added}; `
    + `17,000 rocks max ${large.max} [${large.known}], new rock ${large.added}`);
  assert.ok(Math.abs(large.max - small.max) <= 4, `known rock: ${small.max} pages at 1,000 rocks, ${large.max} at 17,000`);
  assert.ok(large.max < 40 && small.max < 40, `known rock: ${small.max} / ${large.max} pages`);
  assert.ok(large.added < 40, `new rock at 17,000: ${large.added} pages`);
});

test("A5 a rock of a bad shape is refused with the row's name and the batch rolls back", t => {
  const store = createStore(t);
  const before = system(5);
  save(before);
  const good = rockChange(rock(900000, 1));
  for (const [bad, why] of [
    [rock(900001, "many"), /Invalid mining_resources field or shape/],
    [rock(900001, 1, { entityID: 900002 }), /CHECK constraint failed/],
  ]) {
    const change = [rockRowKey(SYSTEM, "900001"), JSON.stringify(bad)];
    assert.throws(() => sqliteStore.applyDirectBatch(TABLE, [good, change], []), error => {
      assert.match(error.message, /save refused upsert of miningRuntimeState row /);
      assert.match(error.message, why);
      assert.equal(error.rowKey, change[0]);
      assert.match(error.code, /^SQLITE_CONSTRAINT/);
      return true;
    });
    assert.deepEqual(store.read(), before);
  }
});

test("A6 the 1.0.1 store code reads and continues a store with rocks written alone", t => {
  const store = createStore(t);
  const before = system(20);
  save(before);
  const changed = [rock(900001, 4989, { revision: 1 }), bareRock(900002, 12), rock(900100, 100)];
  saveRocks(changed);
  const after = withRocks(before, ...changed);
  store.close();

  const root = path.join(__dirname, "..", "..");
  const old = path.join(store.dir, "old");
  fs.mkdirSync(old);
  const archive = execFileSync("git", ["-C", root, "archive", BASE, "server/src/gameStore", "server/src/utils", "server/src/config",
    "server/src/_secondary/luWriterStartGuard.js"], { maxBuffer: 64 * 1024 * 1024 });
  execFileSync("tar", ["-x", "-C", old], { input: archive });
  assert.equal(fs.existsSync(path.join(old, "server/src/gameStore/shared-schema/miningRockSql.js")), false, "the old code is old");
  fs.symlinkSync(fs.realpathSync(path.join(root, "server", "node_modules")), path.join(old, "server", "node_modules"));

  // A new process with the old code: a whole save, then the view and the rock rows it wrote.
  const oldSave = document => JSON.parse(execFileSync(process.execPath, ["-e", `
    const store = require(${JSON.stringify(path.join(old, "server/src/gameStore/sqliteStore.js"))});
    const Database = require(${JSON.stringify(require.resolve("better-sqlite3"))});
    const fs = require("node:fs");
    const [dbPath] = process.argv.slice(1);
    store.init(dbPath);
    const side = new Database(dbPath);
    side.exec("DELETE FROM ledger");
    const read = () => JSON.parse(side.prepare('SELECT json FROM "${TABLE}" WHERE key = ?').get(${JSON.stringify(SYSTEM)}).json);
    const found = read();
    store.applyDirectBatch("${TABLE}", [[${JSON.stringify(SYSTEM)}, fs.readFileSync(0, "utf8")]], []);
    process.stdout.write(JSON.stringify({ found, saved: read(), written: side.prepare("SELECT member_key FROM ledger").all().map(r => r.member_key) }));
    side.close(); store.close();`, store.dbPath], { input: JSON.stringify(document), maxBuffer: 16 * 1024 * 1024 }));

  const rolledBack = oldSave(before);
  assert.deepEqual(rolledBack.found, after, "the old view reads what this code wrote");
  assert.deepEqual(rolledBack.saved, before, "no rock is skipped: every old value is back, the new rock is gone");
  assert.deepEqual(rolledBack.written.sort(), ["900001", "900002"], "and only the two rocks that differ are written");
});
