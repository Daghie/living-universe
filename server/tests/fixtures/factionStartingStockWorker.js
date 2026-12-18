"use strict";
require("../helpers/testEnv")();
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const mode = process.argv[2];
// b22 A2: on the direct lane (default) the journal and the apply are ONE worker transaction, so
// the legacy crash points map to: "journal-interrupt" = killed INSIDE that transaction (nothing
// durable), "sql-interrupt" = killed right AFTER its commit (the whole effect is durable, no intent
// to recover, nothing pending), "ack-interrupt" = (no acknowledgement stage exists) a restart that
// would mutate stock again is killed in-txn, so a clean exit proves the retry mutates nothing.
// The test sets EVEJS_TEST_DIRECT_KILL; the worker thread kills the process.
const direct = process.env.EVEJS_PERSISTENCE_DIRECT !== "0";
const root = process.env.EVEJS_TEST_STORE_ROOT;
const marketPath = path.join(root, "market.sqlite"), reviewedPath = path.join(root, "reviewed-cleanup.json");
const worldPath = path.join(root, "gamestore.sqlite"), beforePath = path.join(root, "stock-before.json");
const { EMPLOYERS } = require("../../src/space/npc/ambientTraffic/factionProductionOwners");
const goods = require("../../src/space/npc/ambientTraffic/factionProductionGoods.json");
const owner = EMPLOYERS.find(employer => employer.factionID === 500003);
const mineral = goods.find(good => good.name === "Tritanium");
const salvage = goods.find(good => good.category === "salvage");
const planetary = goods.find(good => good.name === "Bacteria");
const ammo = goods.find(good => good.name === "Scourge Light Missile");
const reviewed = () => JSON.parse(fs.readFileSync(reviewedPath, "utf8"));
const baseline = () => JSON.parse(fs.readFileSync(beforePath, "utf8"));
function readDurable() {
  const db = new DatabaseSync(worldPath, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    return {
      rows: db.prepare("SELECT key,json FROM livingCorporationStock ORDER BY key").all()
        .map(row => ({ key: row.key, json: row.json })),
      outbox: (() => { try { return db.prepare("SELECT * FROM _persistence_outbox ORDER BY operation_id").all(); } catch (e) { return []; } })(),
      owners: db.prepare("SELECT owner_role,active FROM _persistence_owners ORDER BY owner_role").all(),
    };
  } finally { db.close(); }
}
function stockImage(rows) {
  const stock = {};
  for (const row of rows) {
    const [group, id] = row.key.split("\u001f"), value = JSON.parse(row.json);
    if (id === undefined) stock[group] = value;
    else (stock[group] ||= {})[id] = value;
  }
  return stock;
}
function assertMarketUnchanged() {
  const crypto = require("node:crypto");
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(marketPath)).digest("hex"),
    fs.readFileSync(path.join(root, "market-before.sha256"), "utf8"));
}
function assertUnchanged() {
  const durable = readDurable();
  assert.deepEqual(durable.rows, baseline(), "every stock row and receipt must remain at the pre-operation image");
  assert.equal(durable.outbox.length, 0, "an unrecorded intent cannot become recoverable");
  assertMarketUnchanged();
}
function assertCompleted(kind, rows) {
  const stock = stockImage(rows), before = stockImage(baseline());
  const available = (good, stationID) => stock.factionBalancesByID[
    stationID === undefined ? `${owner.factionID}:${good.typeID}` : `${owner.factionID}:${stationID}:${good.typeID}`
  ]?.available || 0;
  for (const [good, local, total] of [[mineral, kind === "cleanup" ? 0 : 100, kind === "cleanup" ? 50 : 150],
    [salvage, kind === "cleanup" ? 0 : 100, kind === "cleanup" ? 0 : 100],
    [planetary, kind === "cleanup" ? 0 : 10, kind === "cleanup" ? 0 : 10],
    [ammo, kind === "ammo" ? 1000000 : 200, kind === "ammo" ? 1000000 : 200]]) {
    assert.equal(available(good, 10), local, `${good.name}: complete local effect`);
    assert.equal(available(good), total, `${good.name}: complete faction total`);
  }
  assert.equal(available(mineral, 20), 50, "genuine refined minerals survive");
  assert.equal(available(ammo, 20), 0, "a later home does not receive a copied allowance");
  const authority = kind === "ammo" ? "faction-starting-ammo" : "operator-reviewed-free-material-cleanup";
  const operations = Object.values(stock.factionCustodyByID).filter(op => op.authority === authority);
  const receipts = Object.values(stock.factionReceiptsByID).filter(row => row.authority === authority);
  const lines = kind === "ammo" ? [{ stationID: 10, typeID: ammo.typeID, quantity: 999800,
    token: `faction-starting-ammo:v1:${owner.factionID}:10` }] : reviewed().rows.filter(row => row.proposedDebit)
    .map(row => ({ stationID: row.stationID, typeID: row.typeID, quantity: row.proposedDebit,
      token: `faction-material-cleanup:v1:${row.factionID}:${row.stationID}:${row.typeID}` }));
  assert.equal(operations.length, lines.length, "exactly one permanent custody record per effect");
  assert.equal(receipts.length, lines.length, "exactly one receipt per effect");
  for (const line of lines) {
    const matching = operations.filter(op => op.token === line.token);
    const matchingReceipts = receipts.filter(row => row.token === line.token);
    assert.equal(matching.length, 1); assert.equal(matchingReceipts.length, 1);
    for (const record of [matching[0], matchingReceipts[0]]) {
      assert.equal(record.corporationID, owner.corporationID); assert.equal(record.factionID, owner.factionID);
      assert.equal(record.stationID, line.stationID);
      assert.deepEqual(record.items, [{ typeID: line.typeID, quantity: line.quantity }]);
    }
    assert.equal(matching[0].status, kind === "ammo" ? "credited" : "consumed");
    assert.equal(matchingReceipts[0].kind, kind === "ammo" ? "credited" : "cleanup-consumed");
    if (kind === "cleanup") assert.equal(matching[0].cleanupReviewDigest, reviewed().digest);
  }
  assert.equal(Object.keys(stock.factionReceiptsByID).length, Object.keys(before.factionReceiptsByID).length + lines.length);
  assert.equal(stock.factionReceiptSerial[owner.factionID], before.factionReceiptSerial[owner.factionID] + lines.length);
  if (kind === "ammo") {
    assert.deepEqual(Object.values(stock.factionStartingAmmoByID), [{ contract: "faction-starting-ammo/1",
      factionID: owner.factionID, atMs: 1000, allowance: 1000000, reserveDepth: 2,
      lines: [{ typeID: ammo.typeID, itemName: ammo.name, target: 1000000, spareQuantity: 200,
        availableBefore: 200, quantity: 999800, bases: [{ stationID: 10, corporationID: owner.corporationID,
          weight: 100, spareQuantity: 200, availableBefore: 200, quantity: 999800 }] }] }]);
    assert.equal(Object.keys(stock.factionMaterialCleanupByID || {}).length, 0);
  } else {
    assert.deepEqual(Object.values(stock.factionMaterialCleanupByID), [reviewed()]);
    assert.equal(lines.reduce((sum, line) => sum + line.quantity, 0), 210);
    assert.equal(Object.keys(stock.factionStartingAmmoByID || {}).length, 0);
  }
  return { ammo: available(ammo), mineral: available(mineral), salvage: available(salvage),
    planetary: available(planetary), effectUnits: lines.reduce((sum, line) => sum + line.quantity, 0),
    custodyTokens: operations.map(op => op.token).sort(), receiptIDs: receipts.map(row => row.receiptID).sort() };
}
function assertFinished(kind) {
  const durable = readDurable();
  assert.equal(durable.outbox.length, 0, "recovered operation must be acknowledged");
  const effect = assertCompleted(kind, durable.rows);
  for (const prefix of ["expected", "completed"]) {
    const file = path.join(root, `${prefix}-${kind}.json`);
    if (fs.existsSync(file)) assert.deepEqual(durable.rows, JSON.parse(fs.readFileSync(file, "utf8")),
      "recovery and every later restart/retry must retain the complete exact stock image");
    else if (prefix === "completed") fs.writeFileSync(file, JSON.stringify(durable.rows));
  }
  assertMarketUnchanged();
  console.log(`EVIDENCE ${JSON.stringify({ mode, outbox: 0, stockRows: durable.rows.length, ...effect })}`);
  return durable.rows;
}

// These modes exit before loading the owner. A read-only SQLite connection
// observes WAL rollback without gameStore's startup journal recovery.
if (mode.endsWith("-raw")) {
  const durable = readDurable(), kind = mode.split("-")[0];
  if (direct && mode.endsWith("-pending-raw")) {
    // killed right after the worker transaction committed: the complete effect is durable, nothing pending
    assert.equal(durable.outbox.length, 0, "the direct lane leaves no pending intent");
    assert.notDeepEqual(durable.rows, baseline(), "the committed effect survived the crash");
    const effect = assertCompleted(kind, durable.rows); assertMarketUnchanged();
    fs.writeFileSync(path.join(root, `expected-${kind}.json`), JSON.stringify(durable.rows));
    console.log(`EVIDENCE ${JSON.stringify({ mode, durablePoint: "worker transaction committed; process killed before the reply", outbox: 0, ...effect })}`);
    process.exit(0);
  }
  if (direct && mode.endsWith("-ack-raw")) {
    assert.deepEqual(durable.rows, JSON.parse(fs.readFileSync(path.join(root, `expected-${kind}.json`), "utf8")),
      "a retry that mutated nothing leaves the entire committed image");
    assert.equal(durable.outbox.length, 0);
    const effect = assertCompleted(kind, durable.rows); assertMarketUnchanged();
    console.log(`EVIDENCE ${JSON.stringify({ mode, durablePoint: "retry mutated nothing", outbox: 0, ...effect })}`);
    process.exit(0);
  }
  if (mode === "cleanup-completed-raw" || mode === "cleanup-stale-raw") {
    assert.equal(durable.owners.find(row => row.owner_role === "world")?.active, 0,
      "the cold CLI must release its production lease after success or refusal");
  }
  if (mode === "cleanup-completed-raw") {
    assertFinished(kind); process.exit(0);
  }
  if (mode === "cleanup-stale-raw") {
    assert.deepEqual(durable.rows, JSON.parse(fs.readFileSync(path.join(root, "stale-stock-before.json"), "utf8")),
      "the cold CLI's stale refusal changes no balance, custody, receipt or cleanup marker");
    assert.equal(durable.outbox.length, 0);
    const stock = stockImage(durable.rows);
    assert.equal(stock.factionBalancesByID[`${owner.factionID}:10:${salvage.typeID}`].available, 100);
    assert.equal(Object.keys(stock.factionMaterialCleanupByID || {}).length, 0);
    assertMarketUnchanged();
    console.log(`EVIDENCE ${JSON.stringify({ mode, genuineSalvageRetained: 100, outbox: 0 })}`);
    process.exit(0);
  }
  if (mode.endsWith("-ack-raw")) {
    assert.deepEqual(durable.rows, JSON.parse(fs.readFileSync(path.join(root, `expected-${kind}.json`), "utf8")),
      "effects committed before acknowledgement retain the entire recovered image");
    assert.equal(durable.outbox.length, 1, "the interrupted acknowledgement must leave its applied intent");
    const operation = durable.outbox[0];
    const pending = JSON.parse(fs.readFileSync(path.join(root, `pending-${kind}.json`), "utf8"));
    for (const field of ["operation_id", "table_name", "owner_role", "upserts_json", "deletes_json"]) {
      assert.equal(operation[field], pending[field], `recovery retains the exact intent: ${field}`);
    }
    assert.equal(operation.state, "applied"); assert.ok(operation.applied_at);
    const effect = assertCompleted(kind, durable.rows); assertMarketUnchanged();
    console.log(`EVIDENCE ${JSON.stringify({ mode, operationID: operation.operation_id,
      durablePoint: "recovered effects committed; acknowledgement rolled back", outbox: 1, state: operation.state, ...effect })}`);
    process.exit(0);
  }
  assert.deepEqual(durable.rows, baseline(), "the interrupted transaction leaves no partial stock effect");
  assertMarketUnchanged();
  if (mode.endsWith("-pending-raw")) {
    assert.equal(durable.outbox.length, 1, "exactly one durable intent survived");
    const operation = durable.outbox[0];
    assert.equal(operation.table_name, "livingCorporationStock"); assert.equal(operation.owner_role, "standalone");
    assert.ok(operation.owner_epoch > 0); assert.ok(operation.owner_instance_id);
    assert.equal(operation.state, "pending"); assert.equal(operation.applied_at, null);
    const projected = new Map(durable.rows.map(row => [row.key, row.json]));
    const upserts = JSON.parse(operation.upserts_json), deletes = JSON.parse(operation.deletes_json);
    for (const [key, json] of upserts) projected.set(key, json);
    for (const key of deletes) projected.delete(key);
    const expected = [...projected].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, json]) => ({ key, json }));
    const effect = assertCompleted(kind, expected);
    fs.writeFileSync(path.join(root, `expected-${kind}.json`), JSON.stringify(expected));
    fs.writeFileSync(path.join(root, `pending-${kind}.json`), JSON.stringify(operation));
    console.log(`EVIDENCE ${JSON.stringify({ mode, durablePoint: "journal committed; stock application rolled back",
      operationID: operation.operation_id, upserts: upserts.length, deletes: deletes.length, ...effect })}`);
  } else {
    assert.equal(mode, `${kind}-unrecorded-raw`); assert.equal(durable.outbox.length, 0);
    console.log(`EVIDENCE ${JSON.stringify({ mode, durablePoint: "journal insert rolled back; no durable intent", stockRows: durable.rows.length })}`);
  }
  process.exit(0);
}
if (mode === "seed") {
  // A ledger clear deliberately preserves historical grant/accrual markers.
  // Each scenario instead starts a new attested, disposable SQLite world.
  for (const suffix of ["", "-wal", "-shm"]) {
    fs.rmSync(path.join(root, "gamestore.sqlite" + suffix), { force: true });
  }
}
if (mode.endsWith("-ack-interrupt") && !direct) {
  // Recovery has already committed the complete stock effect. Kill after the
  // DELETE executes but before its separate acknowledgement transaction commits.
  const Database = require("better-sqlite3"), prepare = Database.prototype.prepare;
  Database.prototype.prepare = function(sql) {
    const statement = prepare.call(this, sql);
    if (/DELETE FROM _persistence_outbox/.test(sql)) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        if (args[1] !== "livingCorporationStock") return run(...args);
        const operation = this.prepare("SELECT operation_id,state,applied_at FROM _persistence_outbox WHERE operation_id = ?")
          .get(args[0]);
        assert.ok(operation); assert.equal(operation.state, "applied"); assert.ok(operation.applied_at);
        const result = run(...args);
        assert.equal(this.inTransaction, true); assert.equal(result.changes, 1);
        fs.writeSync(1, `INTERRUPT ${mode}: recovery acknowledgement executed inside SQLite transaction\n`);
        fs.writeSync(1, `EVIDENCE ${JSON.stringify({ mode, operationID: operation.operation_id,
          state: operation.state, inTransaction: this.inTransaction, changes: result.changes })}\n`);
        process.kill(process.pid, "SIGKILL");
        return result;
      };
    }
    return statement;
  };
} else if (mode.endsWith("-interrupt") && !direct) {
  // At journal insertion the intent is still uncommitted. At the first stock
  // mutation its separate journal transaction has committed: raw rows roll
  // back, then the next owner must recover the whole exact batch once.
  // The gameStore writer uses better-sqlite3; node:sqlite is only the audit reader.
  const Database = require("better-sqlite3"), prepare = Database.prototype.prepare;
  Database.prototype.prepare = function(sql) {
    const statement = prepare.call(this, sql);
    const journalInsert = /INSERT INTO _persistence_outbox/.test(sql);
    const stockMutation = /livingCorporationStock/.test(sql) && /INSERT|UPDATE|DELETE/i.test(sql);
    if (mode.endsWith("-journal-interrupt") ? journalInsert : stockMutation) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        const result = run(...args);
        if (journalInsert && args[0] !== "livingCorporationStock") return result;
        assert.equal(this.inTransaction, true, "interrupt must occur inside the real SQLite transaction");
        assert.equal(result.changes, 1, "the injected SQL mutation must have executed");
        const operation = this.prepare("SELECT operation_id,state FROM _persistence_outbox WHERE table_name = ?")
          .get("livingCorporationStock");
        assert.ok(operation); assert.equal(operation.state, "pending");
        const point = journalInsert ? "pending journal inserted inside SQLite transaction before commit" :
          "stock mutation executed inside SQLite transaction";
        fs.writeSync(1, `INTERRUPT ${mode}: ${point}\n`);
        fs.writeSync(1, `EVIDENCE ${JSON.stringify({ mode, operationID: operation.operation_id,
          inTransaction: this.inTransaction, changes: result.changes, stockKey: journalInsert ? null : args[0] })}\n`);
        process.kill(process.pid, "SIGKILL");
        return result;
      };
    }
    return statement;
  };
}
const { createTableRepository } = require("../../src/gameStore/tableRepository");
const { createCorporationStockLedger } = require("../../src/space/npc/ambientTraffic/livingCorporationStock");
const { createFactionStartingAmmo } = require("../../src/_secondary/factionStartingAmmo");
const { buildCleanupManifest, applyReviewedCleanup } = require("../../src/_secondary/factionMaterialCleanup");
const tool = require("../../../tools/faction-starting-stock");
const repo = createTableRepository("in-space");
const ledger = createCorporationStockLedger({ repo, authorizeFactionBase: () => true,
  readCleanupMarketAdjustments: () => tool.readMarketAdjustments(marketPath) }), pool = ledger.factionResources;
const details = (good, quantity, token, stationID = 10) => ({ corporationID: owner.corporationID, stationID, nowMs: 1000,
  token, items: [{ typeID: good.typeID, quantity }] });
const actor = { actorID: "synthetic-ammo-user", corporationID: owner.corporationID, homeStationID: 10 };
const starting = createFactionStartingAmmo({ resources: pool, resolveFit: () => ({ chargeBindings: [
  { moduleTypeID: 1, chargeTypeID: ammo.typeID, quantityPerModule: 100 },
] }), weaponModule: () => true, itemName: () => ammo.name });
if (direct && mode.endsWith("-interrupt")) {
  assert.ok(process.env.EVEJS_TEST_DIRECT_KILL, "the worker kill hook is armed");
}
const seedToken = `faction-market:${owner.factionID}:1:1000`;
if (mode === "seed") {
  ledger.clear();
  pool.credit({ ...details(mineral, 100, seedToken), authority: "market-custody-transfer" });
  pool.credit({ ...details(mineral, 50, "genuine-refinery", 20), reason: "Reprocessing yield mined ore" });
  pool.grantOnce({ ...details(salvage, 100, `faction-salvage-start:v1:${owner.factionID}`), authority: "faction-starting-salvage" });
  const accrual = { corporationID: owner.corporationID, stationID: 10, source: "planetary:v1", intervalMs: 60000,
    items: [{ typeID: planetary.typeID, quantity: 10, cap: 5000 }] };
  pool.accrue({ ...accrual, nowMs: 1000 }); pool.accrue({ ...accrual, nowMs: 61000 });
  pool.credit(details(ammo, 200, "historical-spare-ammo"));
  for (const name of [marketPath, reviewedPath, reviewedPath + ".tsv", path.join(root, "apply.json"), path.join(root, "replay.json"),
    ...["expected-ammo", "expected-cleanup", "completed-ammo", "completed-cleanup", "pending-ammo", "pending-cleanup",
      "stale-stock-before"].map(name => path.join(root, name + ".json"))]) {
    if (fs.existsSync(name)) fs.rmSync(name);
  }
  const market = new DatabaseSync(marketPath);
  market.exec(`CREATE TABLE seed_stock_adjustments (adjustment_id TEXT PRIMARY KEY,station_id INTEGER,type_id INTEGER,delta_quantity INTEGER,quantity_after INTEGER,applied_at TEXT);
    CREATE TABLE player_orders (order_id INTEGER PRIMARY KEY,owner_id INTEGER,quantity INTEGER,price REAL,escrow REAL);
    INSERT INTO player_orders VALUES (123,456,999,17.5,17482.5);`);
  const insert = market.prepare("INSERT INTO seed_stock_adjustments VALUES (?,?,?,?,?,?)");
  insert.run(`living-economy:auto-regional-stock:v1:10:${mineral.typeID}`, 10, mineral.typeID, 100, 100, "2026-10-03T00:00:00Z");
  insert.run(seedToken, 10, mineral.typeID, -100, 0, "2026-10-03T00:00:01Z");
  market.close();
  fs.writeFileSync(path.join(root, "market-before.sha256"), tool.sha256(marketPath));
  const input = tool.readSnapshot(path.join(root, "gamestore.sqlite"), marketPath);
  const review = buildCleanupManifest({ ...input, goods, atMs: 10000 });
  assert.equal(review.proposedDebit, 210); tool.writeManifest(reviewedPath, review);
  const durable = readDurable(); assert.equal(durable.outbox.length, 0);
  fs.writeFileSync(beforePath, JSON.stringify(durable.rows));
} else if (mode.startsWith("ammo-")) {
  if (mode === "ammo-lost-reply") {
    const flush = repo.flushTableSync;
    repo.flushTableSync = table => { assert.equal(flush(table).success, true); return { success: false, errorMsg: "lost commit reply" }; };
    assert.throws(() => starting.initialize([actor], 2, 1000), /lost commit reply/);
  } else if (mode === "ammo-before") {
    assert.equal(pool.available(owner.factionID, ammo.typeID), 200);
    assert.equal(pool.getStartingAmmo(owner.factionID), null);
    assertUnchanged();
  } else if (mode === "ammo-recovered") {
    assert.equal(pool.available(owner.factionID, ammo.typeID), 1000000);
    assertFinished("ammo");
  } else if (mode === "ammo-check") {
    assert.equal(pool.available(owner.factionID, ammo.typeID), 1000000);
    const rowsBefore = assertFinished("ammo");
    const before = pool.getStartingAmmo(owner.factionID);
    assert.equal(starting.initialize([{ ...actor, homeStationID: 20, stockGeneration: 2 },
      { ...actor, actorID: "growth" }, { ...actor, actorID: "retirement-replacement", stockGrantEligible: false }], 2, 2000).ammoGranted, 0);
    assert.deepEqual(pool.getStartingAmmo(owner.factionID), before);
    assert.equal(pool.available(owner.factionID, ammo.typeID), 1000000);
    assert.equal(pool.available(owner.factionID, ammo.typeID, 20), 0);
    assert.deepEqual(readDurable().rows, rowsBefore, "retry changes no balance, policy, custody or receipt");
    assertFinished("ammo");
  } else starting.initialize([actor], 2, 1000);
} else if (mode.startsWith("cleanup-")) {
  const review = reviewed();
  if (mode === "cleanup-before") {
    assert.equal(pool.available(owner.factionID, mineral.typeID, 10), 100);
    assert.equal(pool.getMaterialCleanup(review.cleanupID), null);
    assertUnchanged();
  } else if (mode === "cleanup-recovered") {
    assert.equal(pool.available(owner.factionID, mineral.typeID, 10), 0);
    assertFinished("cleanup");
  } else if (mode === "cleanup-check") {
    assert.equal(pool.available(owner.factionID, mineral.typeID, 10), 0);
    const rowsBefore = assertFinished("cleanup");
    assert.equal(pool.available(owner.factionID, mineral.typeID, 20), 50);
    assert.equal(pool.available(owner.factionID, salvage.typeID), 0);
    assert.equal(pool.available(owner.factionID, planetary.typeID), 0);
    assert.equal(pool.getMaterialCleanup(review.cleanupID).digest, review.digest);
    assert.equal(applyReviewedCleanup({ resources: pool, reviewed: review, enabled: true }).replayed, true);
    assert.equal(pool.listCustody().filter(op => op.authority === "operator-reviewed-free-material-cleanup").length, 3);
    assert.deepEqual(readDurable().rows, rowsBefore, "retry changes no balance, review, custody or receipt");
    assertFinished("cleanup");
  } else if (mode === "cleanup-off") {
    assert.throws(() => tool.main(["--apply-reviewed", reviewedPath]), /CLEANUP_DISABLED/);
  } else if (mode === "cleanup-substitute") {
    const spent = details(salvage, 100, "spend-free-salvage");
    pool.reserve(spent); pool.consume(spent);
    pool.credit({ ...details(salvage, 100, "genuine-salvage"), authority: "salvage-job" });
    assert.equal(pool.available(owner.factionID, salvage.typeID, 10), 100);
    fs.writeFileSync(path.join(root, "stale-stock-before.json"), JSON.stringify(readDurable().rows));
  } else if (mode === "cleanup-cli" || mode === "cleanup-cli-replay") {
    tool.main(["--game-store", path.join(root, "gamestore.sqlite"), "--market", marketPath,
      "--apply-reviewed", reviewedPath, "--enable-free-material-cleanup", "--output", path.join(root, mode === "cleanup-cli" ? "apply.json" : "replay.json")]);
  } else {
    if (mode === "cleanup-lost-reply") {
      const flush = repo.flushTableSync;
      repo.flushTableSync = table => { assert.equal(flush(table).success, true); return { success: false, errorMsg: "lost commit reply" }; };
      assert.throws(() => applyReviewedCleanup({ resources: pool, reviewed: review, enabled: true }), /lost commit reply/);
    } else applyReviewedCleanup({ resources: pool, reviewed: review, enabled: true });
  }
  assert.equal(tool.sha256(marketPath), fs.readFileSync(path.join(root, "market-before.sha256"), "utf8"));
} else throw Error("Unknown fixture mode");
console.log(`PASS ${mode}`);
process.exit(0);
