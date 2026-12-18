"use strict";

// Port 261126.2: stock moved industryInstallSettlementState's single-row reads and
// durable checkpoint onto `database.*` (readDurable / flushTableDurable); LU keeps the
// root pair on createDurableRootStore. The clean 3-way merge kept both and dropped the
// gameStore require, so every install settlement died with a ReferenceError
// ('database' is not defined). These rows run the settlement through that path.
// Rows that settle need the STOCK gameStore durable API, which the LU gameStore only
// has after P2a merges: until then they are SKIPPED (not green), by design.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const gameStore = require(path.join(src, "gameStore"));
const settlements = require(path.join(src, "services/industry/industryInstallSettlementState"));

const TABLE = settlements.TABLE_NAME;
const NEEDS_P2A = typeof gameStore.readDurable === "function" && typeof gameStore.flushTableDurable === "function"
  ? false
  : "needs the stock gameStore durable API (P2a)";
const CHARACTER_ID = 140009901;

function seedRow(row) {
  gameStore.ensureTable(TABLE);
  const result = gameStore.write(TABLE, "/", {
    version: 1,
    nextOperationID: 5,
    byCharacter: row ? { [String(CHARACTER_ID)]: row } : {},
  });
  assert.equal(result.success, true);
}

test("a pending settlement row is read back by character", () => {
  seedRow({ operationID: 4, createdAt: "2026-11-28T00:00:00Z", marker: "root-store-row" });
  const row = settlements.getPendingIndustryInstallSettlement(CHARACTER_ID);
  assert.equal(row.marker, "root-store-row");
  assert.equal(settlements.listPendingIndustryInstallSettlements().length, 1);
  assert.equal(settlements.getPendingIndustryInstallSettlement(CHARACTER_ID + 1), null);
});

test("settling with no pending row reports already settled", { skip: NEEDS_P2A }, async () => {
  seedRow(null);
  const result = await settlements.settleIndustryInstallSettlement(CHARACTER_ID);
  assert.equal(result.success, true);
  assert.equal(result.alreadySettled, true);
});

test("a failed durable checkpoint stops the settlement instead of reporting it settled", { skip: NEEDS_P2A }, async () => {
  seedRow({ operationID: 4, createdAt: "2026-11-28T00:00:00Z", marker: "live-ahead-of-disk" });
  const originalRead = gameStore.readDurable;
  const originalFlush = gameStore.flushTableDurable;
  gameStore.readDurable = () => ({ success: false, errorMsg: "ENTRY_NOT_FOUND" });
  gameStore.flushTableDurable = async () => ({ success: false, errorMsg: "TEST_FLUSH_FAILED" });
  try {
    const result = await settlements.settleIndustryInstallSettlement(CHARACTER_ID);
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "TEST_FLUSH_FAILED");
  } finally {
    gameStore.readDurable = originalRead;
    gameStore.flushTableDurable = originalFlush;
  }
});

// End to end through the module's own store path: prepare -> settle -> settled once.
// The wallet, item custody and industry runtime are stubbed (they have their own tests);
// the gameStore, the durable root and the module's updateSettlement/flush path are real.
// Dropping the store wiring (the port bug: `database` undefined) turns this red.
test("an install settlement debits once, moves items once, publishes once, and is gone after", { skip: NEEDS_P2A }, async () => {
  const path2 = require("node:path");
  const calls = { wallet: [], stageMaterial: 0, stageBlueprint: 0, commitMaterial: 0,
    installBlueprint: 0, persist: 0, finalize: 0, publish: 0 };
  const stub = (rel, exports) => {
    const file = require.resolve(path2.join(src, rel));
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
  };
  const ok = (item) => ({ success: true, durable: true, data: { changes: item ? [{ item }] : [] } });
  stub("services/account/walletState", {
    adjustCharacterBalanceAsync: async (ownerID, delta, options) => {
      calls.wallet.push({ ownerID, delta, key: options.idempotencyKey });
      return { success: true, data: { delta } };
    },
  });
  stub("services/inventory/industryInstallItemCustody", {
    stageMaterial: (args) => { calls.stageMaterial += 1;
      return ok({ itemID: args.itemID, typeID: 34, locationID: args.escrowLocationID, flagID: 0 }); },
    stageBlueprint: (args) => { calls.stageBlueprint += 1;
      return ok({ itemID: args.itemID, typeID: 681, locationID: args.escrowLocationID, flagID: 0 }); },
    commitMaterial: () => { calls.commitMaterial += 1; return ok(); },
    installBlueprint: () => { calls.installBlueprint += 1; return ok(); },
    returnMaterial: () => ok(), returnBlueprint: () => ok(),
  });
  stub("services/industry/industryRuntimeState", {
    persistPreparedIndustryInstall: () => { calls.persist += 1; return { success: true }; },
    finalizePreparedIndustryInstall: () => { calls.finalize += 1; return { success: true }; },
    publishPreparedIndustryInstall: () => { calls.publish += 1; },
  });
  delete require.cache[require.resolve(path2.join(src, "services/industry/industryInstallSettlementState"))];
  const fresh = require(path2.join(src, "services/industry/industryInstallSettlementState"));
  const { INDUSTRY_INSTALLED_LOCATION_ID } = require(path2.join(src, "services/industry/industryConstants"));

  seedRow(null);
  const prepared = fresh.prepareIndustryInstallSettlement({
    characterID: CHARACTER_ID, ownerID: CHARACTER_ID, ownerKind: "character",
    payerOwnerID: CHARACTER_ID, payerKind: "character", jobID: 9001, totalCost: 1500.5,
    jobRecord: { installedLocationID: INDUSTRY_INSTALLED_LOCATION_ID },
    quote: { cost: 1500.5 },
    materialInputs: [{ itemID: 5001, typeID: 34, quantity: 10, ownerID: CHARACTER_ID, locationID: 60003760, flagID: 4 }],
    blueprintInput: { itemID: 5002, typeID: 681, ownerID: CHARACTER_ID, locationID: 60003760, flagID: 4,
      sourceSnapshot: { itemID: 5002, typeID: 681, ownerID: CHARACTER_ID, locationID: 60003760, flagID: 4 } },
  });
  assert.equal(prepared.success, true);
  assert.ok(fresh.getPendingIndustryInstallSettlement(CHARACTER_ID), "row is pending after prepare");

  const settled = await fresh.settleIndustryInstallSettlement(CHARACTER_ID);
  assert.equal(settled.success, true, JSON.stringify(settled));
  assert.equal(settled.data.jobID, 9001);
  assert.equal(fresh.getPendingIndustryInstallSettlement(CHARACTER_ID), null, "row removed once settled");
  assert.deepEqual(calls.wallet.map((entry) => entry.delta), [-1500.5]);
  assert.equal(calls.stageMaterial, 1);
  assert.equal(calls.stageBlueprint, 1);
  assert.equal(calls.commitMaterial, 1);
  assert.equal(calls.installBlueprint, 1);
  assert.equal(calls.persist, 1);
  assert.equal(calls.finalize, 1);
  assert.equal(calls.publish, 1);

  const again = await fresh.settleIndustryInstallSettlement(CHARACTER_ID);
  assert.equal(again.alreadySettled, true);
  assert.equal(calls.wallet.length, 1, "a second settle never charges again");
});
