"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const reference = require("./helpers/referenceData").linkReferenceData();
const registry = require("../src/services/inventory/itemTypeRegistry");

// One real complete fit, authored by item name: a Slasher, two 150mm Light AutoCannon I
// and six Republic Fleet Phased Plasma S. The ledger only needs type IDs, so they are
// fixed here for the data-less CI lane and checked against their names whenever the
// reference data is present. Slasher is ambiguous by bare name (an unpublished copy
// exists), so its published type ID is checked by ID.
const HULL = 585, CANNON = 485, AMMO = 21924;
test("the fit's type IDs are the named items", { skip: !reference.available }, () => {
  assert.equal(registry.resolveItemByTypeID(HULL)?.name, "Slasher");
  assert.equal(registry.resolveItemByName("150mm Light AutoCannon I").match.typeID, CANNON);
  assert.equal(registry.resolveItemByName("Republic Fleet Phased Plasma S").match.typeID, AMMO);
});

test("real SQLite restart preserves shared debits, custody and intake receipts", () => {
  const ledgerPath = path.resolve(__dirname, "../src/space/npc/ambientTraffic/livingCorporationStock.js");
  function run(body) {
    const result = spawnSync(process.execPath, ["-e", `
      const { EMPLOYERS } = require(${JSON.stringify(path.resolve(__dirname, "../src/services/corporation/empireEmployers.js"))});
      const ledger = require(${JSON.stringify(ledgerPath)}).createCorporationStockLedger({ authorizeFactionBase: () => true });
      const pool = ledger.factionResources;
      const HULL = ${HULL}, CANNON = ${CANNON}, AMMO = ${AMMO};
      const fit = [{ typeID: HULL, quantity: 1 }, { typeID: CANNON, quantity: 2 }, { typeID: AMMO, quantity: 6 }];
      const grant = { corporationID: EMPLOYERS[0].corporationID, stationID: 10, token: 'deposit', items: fit };
      const draw = { corporationID: EMPLOYERS[2].corporationID, stationID: 20, token: 'draw', actorID: 'pilot', shipTypeID: HULL, items: fit };
      const held = typeID => pool.available(EMPLOYERS[0].factionID, typeID);
      ${body}
      process.exit(0);
    `], { env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" }, encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  }
  run("pool.credit(grant); pool.transfer({ ...grant, token: 'trip', destinationStationID: 20 });");
  run("if (pool.available(EMPLOYERS[0].factionID, HULL, 20)) throw Error('cargo arrived early'); pool.settleTransfer({ ...grant, token: 'trip', delivered: true }); pool.reserve(draw); pool.issue(draw);");
  run("pool.credit(grant); if (held(HULL) !== 0 || held(AMMO) !== 0) throw Error('duplicate credit'); pool.returnFit(draw);");
  run("pool.returnFit(draw); if (held(HULL) !== 1 || held(CANNON) !== 2 || held(AMMO) !== 6) throw Error('duplicate return'); const intent = pool.prepareIntake(grant); pool.creditIntake(intent);");
  run("if (held(HULL) !== 2 || held(CANNON) !== 4 || held(AMMO) !== 12 || Object.keys(pool.pendingIntakes()).length) throw Error('intake not atomic');");
});
