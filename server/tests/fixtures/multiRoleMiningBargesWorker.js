"use strict";
require("../helpers/testEnv")();
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const mode = process.argv[2], root = process.env.EVEJS_TEST_STORE_ROOT;
const world = path.join(root, "gamestore.sqlite");
// b22 A2: on the direct lane (default) the journal and the apply are ONE worker transaction. The
// legacy crash points (journal INSERT / mid-application) become: killed INSIDE that transaction
// (nothing durable, then granted once) and killed right AFTER its commit (durable, never granted
// twice). The test passes EVEJS_TEST_DIRECT_KILL; the kill happens inside the worker thread.
const direct = process.env.EVEJS_PERSISTENCE_DIRECT !== "0";
const image = name => path.join(root, `barge-${name}.json`);
const save = (name, rows) => fs.writeFileSync(image(name), JSON.stringify(rows));
const load = name => JSON.parse(fs.readFileSync(image(name), "utf8"));
function raw() {
  const db = new DatabaseSync(world, { readOnly: true });
  try {
    db.exec("PRAGMA query_only=ON; BEGIN");
    return { rows: db.prepare("SELECT key,json FROM livingCorporationStock ORDER BY key").all()
      .map(row => ({ key: row.key, json: row.json })),
      outbox: (() => { try { return db.prepare("SELECT * FROM _persistence_outbox ORDER BY operation_id").all(); } catch (e) { return []; } })() };
  } finally { db.close(); }
}
if (mode === "seed") {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(world + suffix, { force: true });
}
if (mode.endsWith("-raw")) {
  const observed = raw();
  if (!(direct && mode === "pending-raw")) {
    assert.deepEqual(observed.rows, load("before"), "interrupted raw rows retain every prior balance and custody record");
  }
  assert.equal(observed.outbox.length, !direct && mode === "pending-raw" ? 1 : 0);
  if (mode === "pending-raw" && direct) {
    // killed after the worker transaction committed: the whole grant is durable, nothing pending
    assert.notDeepEqual(observed.rows, load("before"), "the committed grant survived the crash");
    save("expected", observed.rows);
  } else if (mode === "pending-raw") {
    const operation = observed.outbox[0];
    assert.equal(operation.table_name, "livingCorporationStock");
    assert.equal(operation.state, "pending"); assert.equal(operation.applied_at, null);
    const projected = new Map(observed.rows.map(row => [row.key, row.json]));
    for (const [key, json] of JSON.parse(operation.upserts_json)) projected.set(key, json);
    for (const key of JSON.parse(operation.deletes_json)) projected.delete(key);
    save("expected", [...projected].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, json]) => ({ key, json })));
  }
  console.log(`EVIDENCE ${JSON.stringify({ mode, stockRows: observed.rows.length, outbox: observed.outbox.length })}`);
  process.exit(0);
}
let armed = false;
if (mode.endsWith("-interrupt") && !direct) {
  const Database = require("better-sqlite3"), prepare = Database.prototype.prepare;
  Database.prototype.prepare = function(sql) {
    const statement = prepare.call(this, sql);
    const journal = /INSERT INTO _persistence_outbox/.test(sql);
    const stock = /livingCorporationStock/.test(sql) && /INSERT|UPDATE|DELETE/i.test(sql);
    if (mode === "journal-interrupt" ? journal : stock) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        const result = run(...args);
        if (!armed || journal && args[0] !== "livingCorporationStock") return result;
        assert.equal(this.inTransaction, true); assert.equal(result.changes, 1);
        fs.writeSync(1, `INTERRUPT ${mode}: mutation executed inside SQLite transaction\n`);
        process.kill(process.pid, "SIGKILL");
        return result;
      };
    }
    return statement;
  };
}
const { createTableRepository } = require("../../src/gameStore/tableRepository");
const { createCorporationStockLedger } = require("../../src/space/npc/ambientTraffic/livingCorporationStock");
const { EMPLOYERS } = require("../../src/space/npc/ambientTraffic/factionProductionOwners");
const { grantMiningBarges, AUTHORITY, tokenFor } = require("../../src/_secondary/multiRoleMiningBarges");
const { createMiningRefits } = require("../../src/_secondary/multiRoleMiningRefits");
const owner = EMPLOYERS[0];
const repo = createTableRepository("in-space");
const ledger = createCorporationStockLedger({ repo, authorizeFactionBase: () => true });
const pool = ledger.factionResources;
const entryItems = [{ typeID: 1, quantity: 1 }, { typeID: 3, quantity: 2 }];
const bargeItems = [{ typeID: 2, quantity: 1 }, { typeID: 3, quantity: 2 }, { typeID: 4, quantity: 5 }];
const actor = { actorID: "faction-barge-pilot", role: "miner", corporationID: owner.corporationID,
  factionID: owner.factionID, homeStationID: 10, stockLocationStationID: 10,
  shipTypeID: 1, doctrineID: "entry", skillTier: "competent", stockDrawn: true,
  stockReservationID: "faction-barge-pilot:0", stockGeneration: 0,
  miningFits: { ore: { shipTypeID: 2, doctrineID: "barge" } } };
const state = { actors: { [actor.actorID]: actor }, miningKitMigration: { revision: 1, actorIDs: [actor.actorID] } };
const resolveFit = pilot => ({ items: Number(pilot.shipTypeID) === 1 ? entryItems : bargeItems });
const grant = () => grantMiningBarges({ state, actors: [actor], ledger, resolveFit, nowMs: 1000, entryShipTypeID: 1 });
const receipts = () => pool.listCustody().filter(row => row.authority === AUTHORITY);
function complete() {
  // The owner opens lazily on its first table read. A raw read-only connection
  // observes an interrupted intent but cannot replay it on the owner's behalf.
  assert.equal(pool.available(owner.factionID, 2, 10), 1);
  const durable = raw();
  assert.equal(durable.outbox.length, 0);
  assert.equal(receipts().length, 1);
  const receipt = receipts()[0];
  assert.equal(receipt.status, "credited"); assert.equal(receipt.token, tokenFor(actor.actorID));
  assert.equal(receipt.corporationID, owner.corporationID); assert.equal(receipt.stationID, 10);
  assert.equal(receipt.factionID, owner.factionID); assert.deepEqual(receipt.items, bargeItems);
  for (const item of bargeItems) {
    assert.equal(pool.available(owner.factionID, item.typeID, 10), item.quantity);
    assert.equal(pool.available(owner.factionID, item.typeID), item.quantity);
  }
  if (fs.existsSync(image("expected"))) assert.deepEqual(durable.rows, load("expected"));
  if (fs.existsSync(image("complete"))) assert.deepEqual(durable.rows, load("complete"));
  else save("complete", durable.rows);
}
if (mode === "seed") {
  ledger.clear();
  const details = { corporationID: actor.corporationID, stationID: 10, token: actor.stockReservationID,
    actorID: actor.actorID, shipTypeID: 1, items: entryItems, nowMs: 500 };
  assert.equal(ledger.deployments.credit({ ...details, token: "fixture-entry-supply" }).success, true);
  assert.equal(ledger.deployments.reserve(details).success, true);
  assert.equal(ledger.deployments.issue(details).success, true);
  for (const name of ["expected", "complete", "swapped", "spent"]) fs.rmSync(image(name), { force: true });
  save("before", raw().rows);
} else if (mode === "replay" || mode === "recovered") {
  complete(); assert.equal(grant().bargesGranted, 0); complete();
} else if (mode === "lost-reply") {
  const flush = repo.flushTableSync;
  repo.flushTableSync = table => {
    assert.equal(flush(table).success, true);
    return { success: false, errorMsg: "lost barge commit reply" };
  };
  assert.throws(grant, /lost barge commit reply/);
  repo.flushTableSync = flush;
  assert.equal(grant().bargesGranted, 0); complete();
} else if (mode === "swap") {
  complete();
  const total = () => {
    const rows = new Map(), add = (id, n) => rows.set(id, (rows.get(id) || 0) + n);
    for (const row of pool.listBalances()) add(row.typeID, row.available);
    for (const row of pool.listCustody()) if (["issued", "reserved"].includes(row.status)) {
      for (const item of row.items) add(item.typeID, item.quantity);
    }
    return [...rows].sort(([a], [b]) => a - b);
  };
  const before = total(), identity = [actor.actorID, actor.corporationID, actor.factionID];
  const refits = createMiningRefits({ ledger: () => ledger, resolveFit, actor: () => actor,
    markActor() {}, checkpoint: () => true, healthy: () => true, isBoarding: () => false });
  assert.equal(refits.refitPilot(actor, 10, "ore", 1100).success, true);
  assert.deepEqual(total(), before); assert.equal(actor.shipTypeID, 2);
  assert.deepEqual([actor.actorID, actor.corporationID, actor.factionID], identity);
  assert.equal(pool.available(owner.factionID, 1, 10), 1, "the original Venture returns to stock");
  assert.equal(pool.available(owner.factionID, 2, 10), 0, "the granted barge is issued, not copied");
  assert.equal(receipts().length, 1);
  save("swapped", actor);
} else if (mode === "spent") {
  const swapped = load("swapped");
  assert.equal(ledger.deployments.lose({ corporationID: swapped.corporationID,
    token: swapped.stockReservationID, nowMs: 1200 }).success, true);
  assert.equal(grant().bargesGranted, 0, "loss never refills the permanent receipt");
  assert.equal(pool.available(owner.factionID, 2, 10), 0);
  save("spent", raw().rows);
} else if (mode === "moved-replay") {
  actor.corporationID = EMPLOYERS.find(row => row.factionID === owner.factionID && row.corporationID !== owner.corporationID).corporationID;
  actor.homeStationID = 20;
  actor.miningFits.ore = { shipTypeID: 7, doctrineID: "changed-future-fit" };
  state.createdAtMs = 9999;
  assert.equal(grant().bargesGranted, 0);
  assert.equal(pool.available(owner.factionID, 2, 20), 0);
  assert.equal(receipts().length, 1); assert.deepEqual(raw().rows, load("spent"));
} else {
  armed = true;
  if (direct && mode.endsWith("-interrupt")) {
    assert.ok(process.env.EVEJS_TEST_DIRECT_KILL, "the worker kill hook is armed");
  }
  const result = pool.transaction(grant);
  assert.equal(result.bargesGranted, 1); complete();
}
console.log(`EVIDENCE ${JSON.stringify({ mode, grants: receipts().length, stockRows: raw().rows.length })}`);
process.exit(0);
