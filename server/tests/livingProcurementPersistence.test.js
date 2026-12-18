"use strict";
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");

test("production treasury and stock survive process exits between settlement legs", () => {
  const root = path.resolve(__dirname, "../src/space/npc/ambientTraffic");
  function run(body) {
    const result = spawnSync(process.execPath, ["-e", `
      const assert = require('node:assert/strict');
      const path = require('node:path');
      const root = ${JSON.stringify(root)};
      const store = require(path.join(root, 'livingEconomyState'));
      const procurement = require(path.join(root, 'livingEconomyProcurement'));
      const accounts = require(path.join(root, 'livingFactionAccounts'));
      const { EMPLOYERS } = require(path.join(root, '../../../services/corporation/empireEmployers'));
      const employer = EMPLOYERS[0];
      const ledger = require(path.join(root, 'livingCorporationStock')).createCorporationStockLedger({ authorizeFactionBase: () => true });
      const pool = ledger.factionResources;
      const { createProcurementJournal } = require(path.join(root, 'livingProcurementJournal'));
      const { createProcurementSettlement } = require(path.join(root, 'livingProcurementSettlement'));
      let state;
      const checkpoint = () => {
        assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
        assert.equal(store.flushDurably().success, true);
      };
      const fill = { orderID: '101', quantity: 6, price: 10, sellerKind: 'player', idempotencyKey: 'restart-sale', nowMs: 100 };
      const creditStock = async (order, receipt, token) => pool.credit({
        corporationID: employer.corporationID, stationID: 10, token,
        items: [{ typeID: 34, quantity: receipt.quantity }], authority: 'funded-market-purchase',
      });
      (async () => { ${body} })().then(() => process.exit(0), e => { console.error(e); process.exit(1); });
    `], { encoding: "utf8", timeout: CHILD_TIMEOUT_MS,
      env: { ...process.env, EVEJS_GAMESTORE_OWNER_ROLE: "standalone" } });
    assert.equal(result.status, 0, `${result.error || ""}\n${result.stdout}\n${result.stderr}`);
  }
  run(`
    state = store.buildDefaultState(); state.createdAtMs = 1;
    accounts.ensureAccount(state.procurement, employer.corporationID, 1000, 1);
    const journal = createProcurementJournal({ state, checkpoint, accountFor: accounts.accountFor,
      call: async () => { throw Error('lost placement reply'); } });
    await assert.rejects(journal.place({ quantity: 20, price: 10, bid: true }, {
      corporationID: employer.corporationID, stationID: 10, typeID: 34,
      price: 10, remainingQuantity: 20, escrowISK: 200,
    }), /lost placement reply/);
  `);
  run(`
    state = store.readState();
    assert.equal(accounts.accountFor(state.procurement, employer.corporationID).cashISK, 800);
    const journal = createProcurementJournal({ state, checkpoint, accountFor: accounts.accountFor,
      call: async () => ({ order_id: '101' }) });
    await journal.recover(10);
    const settlement = createProcurementSettlement({ state, procurement, creditStock,
      checkpoint: order => {
        if (order.fillReceipts?.['restart-sale']?.state === 'settled') throw Error('final checkpoint interrupted');
        checkpoint();
      } });
    await assert.rejects(settlement.settle(fill), /final checkpoint interrupted/);
    assert.equal(pool.available(employer.factionID, 34, 10), 6);
  `);
  for (let repeat = 0; repeat < 2; repeat++) run(`
    state = store.readState();
    await createProcurementSettlement({ state, procurement, creditStock, checkpoint }).settle(fill);
    assert.equal(pool.available(employer.factionID, 34, 10), 6);
    assert.equal(state.procurement.orders['101'].remainingQuantity, 14);
    const account = accounts.accountFor(state.procurement, employer.corporationID);
    assert.equal(account.cashISK, 800); assert.equal(account.escrowISK, 140); assert.equal(account.spentISK, 60);
  `);
});
