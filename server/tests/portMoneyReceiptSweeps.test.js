"use strict";

// Port to EveJS 261223.2: stock now deletes item receipts nobody reads again. Four of these places merge
// cleanly with LU 1.0.2 but come out wrong. One row per place; each says what makes it red.
//
// S1  contracts: the start-up sweep really runs (red when `database` is not defined in the module: the
//     sweep's own catch turns that into "skipped", so nothing else shows it).
// S2  planetary customs: the same.
// S3  industry: the sweep leaves the receipts a corp project still has to read (red without
//     keepsDeliveryReceipts in sweepFinishedJobDeliveryReceipts).
// S4  industry install: finished receipts go once the settlement table is on disk, without a save of every
//     dirty table (red when it waits on gameStore.flushDurable()).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const src = path.join(__dirname, "..", "src");
const gameStore = require(path.join(src, "gameStore"));
const itemStore = require(path.join(src, "services/inventory/itemStore"));

test.after(() => { try { gameStore._closeSqliteForTests(); } catch (_) { /* optional */ } });

// Answers gameStore.read for the named tables' roots; every other read is the real one.
function withTables(t, roots) {
  const real = gameStore.read;
  t.mock.method(gameStore, "read", (table, at) => (
    at === "/" && Object.hasOwn(roots, table) ? { success: true, data: roots[table] } : real(table, at)));
}

// The receipt ledger as the sweeps see it: storage keys, and a prune that asks the sweep's own test.
function withLedger(t, receipts) {
  const left = new Map(receipts.map((receipt, index) => [`r${index}`, receipt]));
  t.mock.method(itemStore, "listIdempotentGrantReceiptStorageKeys", () => [...left.keys()]);
  t.mock.method(itemStore, "pruneIdempotentGrantReceiptsInSlice", (keys, isDone) => {
    let removed = 0;
    for (const key of keys) {
      if (!isDone(left.get(key))) continue;
      left.delete(key);
      removed += 1;
    }
    return { success: true, removed };
  });
  return () => [...left.values()].map((receipt) => (
    receipt.metadata && receipt.metadata.itemCustody ? receipt.metadata.itemCustody.idempotencyKey : receipt.receiptKey));
}
const custody = (idempotencyKey) => ({ metadata: { itemCustody: { idempotencyKey } } });

test("S1 contract sweep: runs, removes a finished contract's receipts, keeps open and pending ones", async (t) => {
  const contracts = require(path.join(src, "services/contracts/contractSettlementState"));
  withTables(t, {
    contractRuntime: {
      11: { contractID: 11, status: 4 }, // finished
      12: { contractID: 12, status: 0 }, // open
      13: { contractID: 13, status: 4 }, // finished, its settlement still pending
    },
    [contracts.TABLE_NAME]: { version: 1, byContractID: { 13: { contractID: 13 } } },
  });
  const left = withLedger(t, [custody("contract:11:accept:1"), custody("contract:12:accept:1"),
    custody("contract:13:accept:1"), custody("market:buy:x:1")]);
  assert.deepEqual(await contracts.sweepSettledContractReceipts(), { removed: 1, complete: true });
  assert.deepEqual(left(), ["contract:12:accept:1", "contract:13:accept:1", "market:buy:x:1"]);
});

test("S2 customs sweep: runs, removes a finished transfer's receipts, keeps the pending one", async (t) => {
  const customs = require(path.join(src, "services/planet/planetaryCustomsSettlementState"));
  withTables(t, {
    planetaryCustomsSettlements: { version: 1, byCharacter: { 140000001: { operationSequence: 8 } } },
  });
  const left = withLedger(t, [custody("planet-customs:140000001:7:import:1"),
    custody("planet-customs:140000001:8:import:1"), custody("market:buy:x:1")]);
  assert.deepEqual(await customs.sweepFinishedPlanetaryCustomsReceipts(), { removed: 1, complete: true });
  assert.deepEqual(left(), ["planet-customs:140000001:8:import:1", "market:buy:x:1"]);
});

test("S3 industry sweep: a corp job's proof stays 30 days, everything else goes as in stock", async (t) => {
  const industry = require(path.join(src, "services/industry/industryRuntimeState"));
  const DAY_MS = 24 * 60 * 60 * 1000;
  const fileTime = (ms) => String((BigInt(Math.trunc(ms)) + 11644473600000n) * 10000n);
  const CORP = 98000001;
  const MEMBER = 140000001;
  const job = (jobID, daysAgo, extra = {}) => ({
    jobID, ownerID: CORP, installerID: MEMBER, activityID: 1, status: 101, blueprintID: 5000 + jobID,
    deliveryReceiptID: `receipt-${jobID}`, deliveredAt: fileTime(Date.now() - daysAgo * DAY_MS), ...extra,
  });
  const jobs = [
    job(1, 1), // corp job, delivered yesterday: its project may not have read it yet
    job(2, 40), // corp job, long ago
    job(3, 1, { ownerID: MEMBER }), // a pilot's own job
    job(4, 1, { activityID: 5 }), // corp copy job: no project reads it
    job(5, 1, { status: 1 }), // still running
  ];
  withTables(t, {
    industryJobs: { _meta: {}, jobs: Object.fromEntries(jobs.map((row) => [row.jobID, row])) },
    industryBlueprintState: { _meta: {}, records: {} },
  });
  const output = (jobID) => ({ receiptKey: `evejsIndustryOutput:receipt-${jobID}:v2` });
  const left = withLedger(t, jobs.map((row) => output(row.jobID)));
  assert.deepEqual(await industry.sweepFinishedJobDeliveryReceipts(), { removed: 3, complete: true });
  assert.deepEqual(left(), [output(1).receiptKey, output(5).receiptKey]);
});

test("S4 industry install: receipts go after a save of the settlement table alone", async (t) => {
  const stub = (rel, exports) => {
    const file = require.resolve(path.join(src, rel));
    const before = require.cache[file];
    require.cache[file] = { id: file, filename: file, loaded: true, exports };
    t.after(() => { if (before) require.cache[file] = before; else delete require.cache[file]; });
  };
  const retired = [];
  const moved = (item) => ({ success: true, durable: true, data: { changes: item ? [{ item }] : [] } });
  stub("services/account/walletState", {
    adjustCharacterBalanceAsync: async (ownerID, delta) => ({ success: true, data: { delta } }),
  });
  stub("services/inventory/industryInstallItemCustody", {
    stageMaterial: (args) => moved({ itemID: args.itemID, typeID: 34, locationID: args.escrowLocationID, flagID: 0 }),
    stageBlueprint: (args) => moved({ itemID: args.itemID, typeID: 681, locationID: args.escrowLocationID, flagID: 0 }),
    commitMaterial: () => moved(), installBlueprint: () => moved(),
    returnMaterial: () => moved(), returnBlueprint: () => moved(),
    retireReceipts: (keys) => { retired.push(keys); return { success: true }; },
  });
  stub("services/industry/industryRuntimeState", {
    persistPreparedIndustryInstall: () => ({ success: true }),
    finalizePreparedIndustryInstall: () => ({ success: true }),
    publishPreparedIndustryInstall: () => {},
  });
  const file = require.resolve(path.join(src, "services/industry/industryInstallSettlementState"));
  const before = require.cache[file];
  delete require.cache[file];
  const settlements = require(file);
  t.after(() => { if (before) require.cache[file] = before; else delete require.cache[file]; });

  const CHARACTER = 140009921;
  const { INDUSTRY_INSTALLED_LOCATION_ID } = require(path.join(src, "services/industry/industryConstants"));
  gameStore.ensureTable(settlements.TABLE_NAME);
  assert.equal(gameStore.write(settlements.TABLE_NAME, "/", { version: 1, nextOperationID: 5, byCharacter: {} }).success, true);
  const blueprint = { itemID: 91202, typeID: 681, ownerID: CHARACTER, locationID: 60003760, flagID: 4 };
  const prepared = settlements.prepareIndustryInstallSettlement({
    characterID: CHARACTER, ownerID: CHARACTER, ownerKind: "character", payerOwnerID: CHARACTER, payerKind: "character",
    jobID: 9120, totalCost: 1500.5, jobRecord: { installedLocationID: INDUSTRY_INSTALLED_LOCATION_ID }, quote: { cost: 1500.5 },
    materialInputs: [{ itemID: 91201, typeID: 34, quantity: 10, ownerID: CHARACTER, locationID: 60003760, flagID: 4 }],
    blueprintInput: { ...blueprint, sourceSnapshot: blueprint },
  });
  assert.equal(prepared.success, true, JSON.stringify(prepared));

  const realTableFlush = gameStore.flushTableDurable;
  const flushedTables = [];
  const everyTable = t.mock.method(gameStore, "flushDurable", async () => ({ success: true }));
  t.mock.method(gameStore, "flushTableDurable", (table, ...rest) => {
    flushedTables.push(table);
    return realTableFlush(table, ...rest);
  });
  const settled = await settlements.settleIndustryInstallSettlement(CHARACTER);
  assert.equal(settled.success, true, JSON.stringify(settled));
  assert.equal(settlements.getPendingIndustryInstallSettlement(CHARACTER), null, "the settlement is finished");
  for (let turn = 0; turn < 500 && retired.length === 0; turn += 1) await delay(10);

  assert.equal(retired.length, 1, "the finished install's receipts were retired once");
  assert.ok(retired[0].length >= 4, `${retired[0].length} receipt keys`);
  assert.equal(everyTable.mock.callCount(), 0, "no save of every dirty table");
  assert.deepEqual([...new Set(flushedTables)], [settlements.TABLE_NAME], "only the settlement table was waited for");
});
