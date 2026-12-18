"use strict";
require("../helpers/testEnv")();
const fs = require("node:fs"), path = require("node:path"), assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const mode = process.argv[2], root = process.env.EVEJS_TEST_STORE_ROOT;
// b22 A2: direct lane (default) = journal + apply in ONE worker transaction; both legacy crash
// points ("journal" / "stock" write) are the same logical point now: killed INSIDE that transaction
// (the test sets EVEJS_TEST_DIRECT_KILL; the worker thread kills the process). See DirectCrash test.
const direct = process.env.EVEJS_PERSISTENCE_DIRECT !== "0";
const file = path.join(root, "gamestore.sqlite"), image = path.join(root, "salvage-completed.json");
function rows() {
  const db = new DatabaseSync(file, { readOnly: true });
  try { return db.prepare("SELECT key,json FROM livingCorporationStock ORDER BY key").all().map(row => ({ ...row })); }
  finally { db.close(); }
}
if (mode === "seed") {
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(file + suffix, { force: true });
  fs.rmSync(image, { force: true });
}
if (mode === "raw") {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const stock = rows();
    assert.equal(stock.some(row => /^faction(BalancesByID|StartingSalvageByID|CustodyByID)/.test(row.key)), false,
      "an interrupted SQLite transaction cannot leave half a grant or its receipt");
    let intents = [];
    try { intents = db.prepare("SELECT state FROM _persistence_outbox WHERE table_name=?").all("livingCorporationStock"); } catch (e) { /* the direct lane has no journal */ }
    if (direct) assert.deepEqual(intents, [], "the direct lane leaves no journal intent");
    console.log(`EVIDENCE ${JSON.stringify({ mode, stockRows: stock.length, intents })}`);
  } finally { db.close(); }
  process.exit(0);
}
if (mode.endsWith("interrupt") && direct) {
  assert.ok(process.env.EVEJS_TEST_DIRECT_KILL, "the worker kill hook is armed");
} else if (mode.endsWith("interrupt")) {
  const Database = require("better-sqlite3"), prepare = Database.prototype.prepare;
  Database.prototype.prepare = function(sql) {
    const statement = prepare.call(this, sql);
    const journal = /INSERT INTO _persistence_outbox/.test(sql);
    const effect = /livingCorporationStock/.test(sql) && /INSERT|UPDATE|DELETE/i.test(sql);
    if (mode === "journal-interrupt" ? journal : effect) {
      const run = statement.run.bind(statement);
      statement.run = (...args) => {
        const result = run(...args);
        if (journal && args[0] !== "livingCorporationStock") return result;
        assert.equal(this.inTransaction, true); assert.equal(result.changes, 1);
        fs.writeSync(1, `INTERRUPT ${mode}: mutation executed inside SQLite transaction\n`);
        process.kill(process.pid, "SIGKILL");
        return result;
      };
    }
    return statement;
  };
}
const { factions, types, grantor } = require("../helpers/startingSalvage");
const repo = require("../../src/gameStore/tableRepository").createTableRepository("in-space");
const ledger = require("../../src/space/npc/ambientTraffic/livingCorporationStock")
  .createCorporationStockLedger({ repo, authorizeFactionBase: () => true });
const pool = ledger.factionResources;
if (mode === "seed") ledger.clear();
else {
  if (mode === "lost-reply") {
    const flush = repo.flushTableSync;
    repo.flushTableSync = table => { assert.equal(flush(table).success, true); return { success: false, errorMsg: "FIXTURE_LOST_REPLY" }; };
    assert.throws(() => grantor(pool).initialize([], 1000, "existing-world"), /FIXTURE_LOST_REPLY/);
  } else {
    const result = grantor(pool).initialize([], mode === "creation" ? 1000 : 2000,
      mode === "creation" ? "creation" : "existing-world");
    if (mode === "check") assert.equal(result.salvageGranted, 0);
    for (const [index, faction] of factions.entries()) {
      const receipt = pool.getStartingSalvage(faction.factionID);
      assert.ok(receipt); assert.equal(receipt.types.length, 60); assert.equal(receipt.bases.length, 2);
      for (const type of types) {
        assert.equal(pool.available(faction.factionID, type.typeID), 5000);
        for (const stationID of [index * 10 + 1, index * 10 + 2]) assert.equal(pool.available(faction.factionID, type.typeID, stationID), 2500);
      }
    }
    assert.equal(pool.listCustody().length, 18);
    const current = rows();
    if (fs.existsSync(image)) assert.deepEqual(current, JSON.parse(fs.readFileSync(image, "utf8")), "restart/retry changes no grant row");
    else fs.writeFileSync(image, JSON.stringify(current));
    console.log(`EVIDENCE ${JSON.stringify({ mode, factions: 9, types: 60, totalUnits: 2700000,
      permanentFactionReceipts: factions.map(faction => pool.getStartingSalvage(faction.factionID).mode), stockRows: current.length })}`);
  }
}
require("../../src/gameStore").shutdown("salvage-fixture");
