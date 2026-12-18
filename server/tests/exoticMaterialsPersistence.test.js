"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");
const skip = reference.requireTables(["itemTypes"]);

test("real SQLite restarts preserve an exotic source and its exactly-once ingredient lots", { skip }, () => {
  const source = path.resolve(__dirname, "../src");
  function run(body) {
    const script = `
      const assert = require("node:assert/strict");
      const path = require("node:path");
      const { DatabaseSync } = require("node:sqlite");
      const source = ${JSON.stringify(source)};
      const { ROW_KEY_SEP } = require(path.join(source, "gameStore/sqliteStore"));
      const { EMPLOYERS } = require(path.join(source, "space/npc/ambientTraffic/factionProductionOwners"));
      const employer = EMPLOYERS.find(row => row.factionID === 500010);
      const { itemTypeIDByName } = require(path.join(source, "space/npc/governance/doctrineAuthoring"));
      const typeID = itemTypeIDByName("Guristas NET Resonator");
      assert.ok(typeID > 0);
      const ledger = require(path.join(source, "space/npc/ambientTraffic/livingCorporationStock"))
        .createCorporationStockLedger({ authorizeFactionBase: () => true });
      const pool = ledger.factionResources;
      // Only the pirate's approved own-ingredient lane has a consumer. The
      // berth is synthetic and authorization is an explicit fixture seam.
      const stationID = 20, id = employer.factionID + ":ownIngredient", hour = 3600000;
      const catalog = { datacores: [], decryptors: [], relicLoot: [],
        pirate: factionID => factionID === employer.factionID ? { ingredientTypeID: typeID } : null };
      const accrual = require(path.join(source, "_secondary/exoticMaterials/exoticAccrual"))
        .createExoticAccrual({ pool, catalog,
          factions: () => [{ factionID: employer.factionID, pirate: true }], roster: () => 1000,
          demand: (_factionID, lane) => ({ weights: new Map(lane === "ownIngredient" ? [[typeID, 1]] : []), lotFloor: 60 }),
          sourceBase: () => ({ stationID, corporationID: employer.corporationID }),
          employerAt: () => employer.corporationID });
      const held = () => pool.available(employer.factionID, typeID, stationID);
      const lots = () => pool.listReceipts().filter(row => row.token.startsWith("exotic:"));
      ${body}
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
      env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" },
      encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  }
  run(`
    assert.equal(accrual.review(0, 0).units, 0);
    assert.equal(accrual.review(hour, hour).units, 1);
    assert.equal(held(), 1);
    assert.equal(pool.readExoticSource(id).serial, 1);
    assert.equal(lots().length, 1);
  `);
  run(`
    assert.equal(held(), 1);
    assert.equal(pool.readExoticSource(id).serial, 1);
    assert.equal(accrual.review(hour, 7 * 24 * hour).units, 0, "offline wall time earns nothing");
    assert.equal(held(), 1);
    assert.equal(accrual.review(2 * hour, 7 * 24 * hour + hour).units, 1);
    assert.equal(held(), 2);
    assert.equal(pool.readExoticSource(id).serial, 2);
    assert.equal(lots().length, 2);
  `);
  run(`
    assert.equal(accrual.review(2 * hour, 8 * 24 * hour).units, 0);
    assert.equal(held(), 2);
    assert.equal(lots().length, 2);
    assert.deepEqual(lots().flatMap(row => row.items),
      [{ typeID, quantity: 1 }, { typeID, quantity: 1 }], "no other stock is generated");
    const dbPath = path.resolve(process.env.EVEJS_GAMESTORE_DATA_DIR, "..", "gamestore.sqlite");
    const connection = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const row = connection.prepare('SELECT json FROM livingCorporationStock WHERE key = ?')
        .get("factionExoticSourcesByID" + ROW_KEY_SEP + id);
      assert.ok(row, "source is a native per-lane SQLite row");
      assert.equal(JSON.parse(row.json).serial, 2);
    } finally { connection.close(); }
  `);
});
