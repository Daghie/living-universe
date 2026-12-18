"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

test("station trade rows and faction stock survive process exits after credit and before final accounting", () => {
  const root = path.resolve(__dirname, "../src/space/npc/ambientTraffic");
  function run(body) {
    const source = `
      const assert = require('node:assert/strict'), path = require('node:path');
      const root = ${JSON.stringify(root)};
      const store = require(path.join(root, 'livingEconomyState'));
      const accounts = require(path.join(root, 'livingFactionAccounts'));
      const { EMPLOYERS } = require(path.join(root, '../../../services/corporation/empireEmployers'));
      const employer = EMPLOYERS[0];
      const pool = require(path.join(root, 'livingCorporationStock')).createCorporationStockLedger({ authorizeFactionBase: () => true }).factionResources;
      const { createStationExchange } = require(path.join(root, 'livingStationExchange'));
      let state = store.readState();
      const checkpoint = () => {
        assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
        assert.equal(store.flushDurably().success, true);
      };
      function exchange(credit) { return createStationExchange({ state, checkpoint,
        accountFor: id => accounts.accountFor(state.procurement, id), canUseStation: () => true,
        pool: { credit: credit || (request => pool.credit(request)) }, market: async () => {},
        purchase: async row => ({ quantity: row.quantity, price: row.price }) }); }
      (async () => { ${body} })().then(() => process.exit(0), error => { console.error(error); process.exit(1); });
    `;
    const result = spawnSync(process.execPath, ["-e", source], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
      env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" } });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  }
  run(`
    state = store.buildDefaultState(); state.createdAtMs = 1;
    accounts.ensureAccount(state.procurement, employer.corporationID, 1000, 1);
    await assert.rejects(exchange(request => { pool.credit(request); throw Error('reply lost'); }).buy({
      corporationID: employer.corporationID, stationID: 10, typeID: 34, quantity: 6, price: 10, orderID: '101',
    }), /reply lost/);
  `);
  for (let i = 0; i < 2; i++) run(`
    assert.equal(Object.keys(state.stationTrades).length, 1);
    await exchange().recover();
    const funds = accounts.accountFor(state.procurement, employer.corporationID);
    assert.equal(funds.cashISK, 940); assert.equal(funds.escrowISK, 0); assert.equal(funds.spentISK, 60);
    assert.equal(pool.available(employer.factionID, 34, 10), 6);
    assert.equal(Object.values(store.readState().stationTrades)[0].status, 'settled');
  `);
});
