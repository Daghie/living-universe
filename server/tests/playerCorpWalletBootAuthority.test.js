"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const authority = require("../src/services/account/walletCommandAuthority");
const wallet = require("../src/services/corporation/corpWalletState");

test("a recovered corp payout waits for the production wallet command owner", async (t) => {
  t.after(() => authority._resetWalletAuthorityExecutionModeForTests());
  const key = "pco:98007001-1:gross";
  const request = { idempotencyKey: key, requireExactCredit: true };
  const metadata = { source: "player-corp-op-gross" };
  authority.expectWalletAuthorityProcess();
  assert.deepEqual(await wallet.adjustCorporationWalletDivisionBalanceAsync(98007001, 1000, 3529.41, request, metadata),
    { success: false, pending: true, errorMsg: "WALLET_AUTHORITY_STARTUP_PENDING" });

  const handled = [];
  const ownerResult = { success: false, errorMsg: "TEST_WALLET_OWNER" };
  await authority.enableWalletAuthorityProcess({ start: false, transport: {
    execute(commandType, payload, details) {
      handled.push({ commandType, payload, details });
      return Promise.resolve(ownerResult);
    },
  } });
  assert.deepEqual(await wallet.adjustCorporationWalletDivisionBalanceAsync(98007001, 1000, 3529.41, request, metadata), ownerResult);
  assert.deepEqual(handled, [{
    commandType: authority.WALLET_COMMAND_TYPE.CORPORATION_ADJUST_ISK,
    payload: { corporationID: 98007001, accountKey: 1000, delta: 3529.41, options: request },
    details: metadata,
  }]);
});

test("a CEO reserve edit governs unpaid fleet bills and preserves paid receipts", async () => {
  const { setCorporationRecord } = require("../src/services/corporation/corporationState");
  const { createLuCommandService } = require("../src/_secondary/luCommand/luCommandService");
  const { buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");
  const BaseService = require("../src/services/baseService");
  const corporationID = 98007998;
  const characterID = 90007998;
  assert.equal(setCorporationRecord({ corporationID, ceoID: characterID, creatorID: characterID,
    corporationName: "Fleet reserve test", tickerName: "FRTST", isNPC: false }).success, true);
  const service = createLuCommandService({ BaseService, corp: buildCorpDependencies() });
  const change = async (amount, who = characterID) => JSON.parse(await service.Handle_CorpCall([
    JSON.stringify({ method: "SetAutomaticSpendingReserve", payload: { amount } }),
  ], { corporationID, characterID: who }));
  const bill = () => wallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, -200, {
    automaticMainSpend: true, idempotencyKey: "reserve-test:repair", description: "Fleet home repair",
  });
  const confirmBill = async () => {
    for (let attempt = 0; attempt < 50; attempt++) {
      const result = await bill();
      if (!result.pending) return result;
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    assert.fail("Fleet bill did not acknowledge");
  };
  assert.equal((await wallet.adjustCorporationWalletDivisionBalanceAsync(corporationID, 1000, 1000)).success, true);
  assert.equal((await change(900, characterID + 1)).ok, false);
  assert.equal(wallet.getCorporationSpendingReserve(corporationID), 0);
  // A held save must not turn the live edit into a false refusal or an early success.
  const database = require("../src/gameStore");
  const table = "corporationRuntime";
  const record = "/corporations/" + corporationID;
  assert.equal(database.flushTableSync(table).success, true);
  const release = database.holdTableFlush(table);
  const setting = change(900);
  let completed = false;
  setting.then(() => { completed = true; });
  let held;
  try {
    await new Promise(resolve => setImmediate(resolve));
    held = completed;
    assert.equal(database.readPersisted(table, record).data.wallet.automaticMainReserve, undefined);
  } finally {
    release();
  }
  const accepted = await setting;
  assert.deepEqual({ completedWhileHeld: held, ok: accepted.ok },
    { completedWhileHeld: false, ok: true }, JSON.stringify(accepted));
  assert.equal(database.readPersisted(table, record).data.wallet.automaticMainReserve.reserveCents, "90000");
  assert.equal((await bill()).errorMsg, "WALLET_RESERVE_REQUIRED");
  assert.equal((await change(800)).ok, true);
  assert.equal((await confirmBill()).success, true);
  assert.equal((await change(1000)).ok, true);
  assert.equal((await confirmBill()).duplicate, true);
  assert.equal(wallet.getCorporationWalletBalance(corporationID), 800);

  // Two edits can share the worker wake, but only the saved version is acknowledged.
  const releaseConcurrent = database.holdTableFlush(table);
  const oldEdit = change(700);
  const newEdit = change(750);
  try {
    await new Promise(resolve => setImmediate(resolve));
  } finally {
    releaseConcurrent();
  }
  const replies = await Promise.all([oldEdit, newEdit]);
  assert.deepEqual(replies.map(result => result.ok), [false, true]);
  assert.equal(database.readPersisted(table, record).data.wallet.automaticMainReserve.reserveCents, "75000");
});
