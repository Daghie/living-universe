"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");

test("SQLite restart preserves the capped datacore bank and releases it to usable bills exactly once", {
  skip: reference.requireTables(["itemTypes"]),
}, () => {
  const source = path.resolve(__dirname, "../src");
  function run(body) {
    const script = `
      const assert = require("node:assert/strict"), path = require("node:path");
      const source = ${JSON.stringify(source)};
      const root = path.join(source, "space/npc/ambientTraffic");
      const employer = require(path.join(root, "factionProductionOwners")).EMPLOYERS.find(row => row.factionID === 500010);
      const resolve = require(path.join(source, "space/npc/governance/doctrineAuthoring")).itemTypeIDByName;
      const typeIDs = [resolve("Datacore - Mechanical Engineering"), resolve("Datacore - Caldari Starship Engineering")];
      assert.ok(typeIDs.every(id => id > 0));
      const pool = require(path.join(root, "livingCorporationStock")).createCorporationStockLedger({ authorizeFactionBase: () => true }).factionResources;
      const { chooseBillSupply } = require(path.join(source, "_secondary/exoticMaterials/researchBills"));
      const { createExoticAccrual } = require(path.join(source, "_secondary/exoticMaterials/exoticAccrual"));
      const id = employer.factionID + ":datacore", hour = 3600000, stationID = 20;
      let usable = false;
      const bills = [{ productTypeID: 11993, copies: 0, stations: [stationID],
        datacores: typeIDs.map(typeID => ({ typeID, quantity: 2 })) }];
      const catalog = { datacores: typeIDs.map(typeID => ({ typeID })), decryptors: [], relicLoot: [], pirate: () => null };
      // Written at the 3x datacore rate (pre-#253); the 6x default is tested in datacoreSupplyMultiplier.test.js.
      const accrual = createExoticAccrual({ pool, catalog, datacoreMultiplier: () => 3, salePileDays: () => 0, // b22 C3 3b: pins the bank mechanism; the pile has its own tests
        factions: () => [{ factionID: employer.factionID, pirate: true }], roster: () => 1000,
        demand: () => ({ weights: new Map(), lotFloor: 4 }),
        sourceBase: () => ({ stationID, corporationID: employer.corporationID }), employerAt: () => employer.corporationID,
        ordinary: () => ({ bills: usable ? bills : [], choose: units => chooseBillSupply(units, {
          bills: usable ? bills : [], source: new Map(typeIDs.map(typeID => [typeID, pool.available(employer.factionID, typeID, stationID)])),
        }) }),
      });
      const held = () => typeIDs.reduce((sum, typeID) => sum + pool.available(employer.factionID, typeID, stationID), 0);
      const lots = () => pool.listReceipts().filter(row => row.token.startsWith("exotic:"));
      ${body}
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
      env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  }
  run(`
    assert.equal(accrual.review(0, 0).units, 0);
    for (let n = 1; n <= 5; n++) assert.equal(accrual.review(n * hour, n * hour).units, 0);
    assert.equal(pool.readExoticSource(id).progress, 5);
    assert.equal(held(), 0); assert.equal(lots().length, 0);
  `);
  run(`
    assert.equal(pool.readExoticSource(id).progress, 5, "legacy progress field survives a real process restart");
    assert.equal(accrual.review(5 * hour, 7 * 24 * hour).units, 0, "no offline payout or replay accrual");
    assert.equal(pool.readExoticSource(id).progress, 5);
    usable = true;
    assert.equal(accrual.review(5 * hour + 300000, 7 * 24 * hour + 300000).units, 5);
    assert.equal(held(), 5); assert.equal(lots().length, 1);
    assert.equal(pool.readExoticSource(id).serial, 1);
  `);
  run(`
    assert.equal(held(), 5); assert.equal(lots().length, 1);
    assert.equal(accrual.review(5 * hour + 300000, 8 * 24 * hour).units, 0);
    assert.equal(held(), 5); assert.equal(lots().length, 1, "bank release is never re-credited");
    for (let n = 6; n <= 30 * 24; n++) accrual.review(n * hour, n * hour);
    const row = pool.readExoticSource(id);
    assert.equal(row.progress + held(), row.lastCap);
    assert.equal(row.lastCap, 672); assert.ok(row.discarded > 0);
  `);
  run(`
    assert.equal(held() + pool.readExoticSource(id).progress, 672);
    assert.equal(accrual.review(31 * 24 * hour, 31 * 24 * hour).units, 0);
    assert.equal(held() + pool.readExoticSource(id).progress, 672);
    assert.equal(lots().length, 1);
  `);
});
