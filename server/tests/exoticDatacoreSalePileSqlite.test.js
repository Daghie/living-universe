"use strict";
require("./helpers/testEnv")();
// b22 C3 3b (P7): saleHeld survives a REAL process restart through the real direct-persistence store (SQLite), a fill
// lowers it once across restarts (replayed key -> no change), and the pile is not refilled twice. Same child-process
// pattern as exoticMaterialsReadyBankPersistence.
const test = require("node:test"), assert = require("node:assert/strict");
const path = require("node:path"), { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData");

test("P7 SQLite restart keeps the datacore sale pile, lowers it once per fill key and never refills it twice", {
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
      const pool = require(path.join(root, "livingCorporationStock")).createCorporationStockLedger({ authorizeFactionBase: () => true }).factionResources;
      const { chooseBillSupply } = require(path.join(source, "_secondary/exoticMaterials/researchBills"));
      const { createExoticAccrual } = require(path.join(source, "_secondary/exoticMaterials/exoticAccrual"));
      const id = employer.factionID + ":datacore", hour = 3600000, stationID = 20;
      let usable = false;
      const bills = [{ productTypeID: 11993, copies: 0, stations: [stationID],
        datacores: typeIDs.map(typeID => ({ typeID, quantity: 2 })) }];
      const catalog = { datacores: typeIDs.map(typeID => ({ typeID })), decryptors: [], relicLoot: [], pirate: () => null };
      // Written at the 3x datacore rate (pre-#253); the 6x default is tested in datacoreSupplyMultiplier.test.js.
      const accrual = createExoticAccrual({ pool, catalog, datacoreMultiplier: () => 3, salePileDays: () => 7,
        factions: () => [{ factionID: employer.factionID, pirate: true }], roster: () => 1000,
        demand: () => ({ weights: new Map(), lotFloor: 4 }),
        sourceBase: () => ({ stationID, corporationID: employer.corporationID }), employerAt: () => employer.corporationID,
        ordinary: () => ({ bills: usable ? bills : [], choose: units => chooseBillSupply(units, {
          bills: usable ? bills : [], source: new Map(typeIDs.map(typeID => [typeID, pool.available(employer.factionID, typeID, stationID)])),
        }) }),
      });
      const held = () => typeIDs.reduce((sum, typeID) => sum + pool.available(employer.factionID, typeID, stationID), 0);
      const lots = () => pool.listReceipts().filter(row => row.token.startsWith("exotic:"));
      const pile = () => Object.values(pool.readExoticSource(id).saleHeld || {}).reduce((s, n) => s + n, 0);
      ${body}
      process.exit(0);
    `;
    const result = spawnSync(process.execPath, ["-e", script], {
      env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
    });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  }
  run(`
    accrual.review(0, 0);
    for (let n = 1; n <= 6; n++) accrual.review(n * hour, n * hour);
    assert.ok(pile() > 0, "pile accrued: " + pile());
    assert.equal(pile(), held(), "all stock is pile (no bill)");
    console.log("PILE1", pile());
  `);
  run(`
    const before = held();
    assert.equal(pile(), before, "saleHeld survived a real process restart");
    const sold = { factionID: employer.factionID, typeID: Number(Object.keys(pool.readExoticSource(id).saleHeld)[0]), stationID, quantity: 2, key: "t:fill-1" };
    const salePile = require(path.join(source, "_secondary/exoticMaterials/datacoreSalePile"));
    assert.equal(salePile.noteSold(pool, sold), true);
    assert.equal(pile(), before - 2);
  `);
  run(`
    const after = pile();
    const salePile = require(path.join(source, "_secondary/exoticMaterials/datacoreSalePile"));
    const type = Number(Object.keys(pool.readExoticSource(id).saleHeld)[0]);
    assert.equal(salePile.noteSold(pool, { factionID: employer.factionID, typeID: type, stationID, quantity: 2, key: "t:fill-1" }), false, "replayed key across a restart: no second decrease");
    assert.equal(pile(), after);
    const serial = pool.readExoticSource(id).serial;
    accrual.review(6 * hour + 300000, 6 * hour + 300000);
    assert.equal(pool.readExoticSource(id).serial, serial, "no offline payout, no refill from a restart");
  `);
});
