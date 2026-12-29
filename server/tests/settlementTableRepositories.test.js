"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const store = require("../src/gameStore");
const ownership = require("../src/gameStore/tableOwnership");
const contracts = require("../src/services/contracts/contractSettlementState");
const reprocessing = require("../src/services/reprocessing/reprocessingSettlementState");
const replay = require("../src/services/observatoryFlashpoint/flashpointRewards")._testing;
const REPLAY = "observatoryFlashpointReplay";

test.after(() => store._closeSqliteForTests());

// Removing the scanner exceptions catches direct calls. These controls also
// exercise the repository behind the durable-root helper, outside that scan.
test("settlement reads and Flashpoint transactions refuse another domain's table", t => {
  const lookup = ownership.getTableOwnership;
  const cases = [
    [reprocessing.TABLE_NAME, "service:reprocessing", () => reprocessing.getPendingReprocessingSettlement(1)],
    [reprocessing.TABLE_NAME, "service:reprocessing", () => reprocessing.listPendingReprocessingSettlements()],
    [REPLAY, "service:observatoryFlashpoint", () => replay.transaction([["/receipts/refused", {}]])],
  ];
  const tables = new Set(cases.map(([table]) => table));
  t.mock.method(ownership, "getTableOwnership", table =>
    tables.has(table) ? { ...lookup(table), domain: "service:other" } : lookup(table));
  for (const [table, domain, run] of cases) {
    assert.throws(run, { name: "OwnershipViolationError", table, domain, ownerDomain: "service:other" });
  }
});

// Stock 261223.2 keeps contract settlements on the raw store, so no repository refuses a foreign table there.
// Its reads and writes, LU's save step and the put-back after a refused save must stay on its own table.
test("contract settlements touch only their own table on the raw store", t => {
  assert.equal(ownership.getTableOwnership(contracts.TABLE_NAME).domain, "service:contracts");
  const touched = [], operations = new Set();
  for (const name of ["read", "ensureTable", "write", "remove", "flushTableSync"]) {
    const real = store[name];
    t.mock.method(store, name, (table, ...rest) => {
      touched.push(table);
      operations.add(name);
      return real(table, ...rest);
    });
  }
  const request = { contractID: 16, kind: "create", requestFingerprint: "own-table" };
  assert.equal(contracts.prepareContractSettlement(request).success, true);
  assert.equal(contracts.getPendingContractSettlement(16).requestFingerprint, "own-table");
  store.flushTableSync.mock.mockImplementationOnce(() => ({ success: false, errorMsg: "REFUSED" }));
  assert.equal(contracts.updateContractSettlement(16, () => null).errorMsg, "REFUSED");
  assert.equal(contracts.updateContractSettlement(16, () => null).success, true);
  assert.equal(contracts.getPendingContractSettlement(16), null);
  for (const name of ["read", "write", "flushTableSync"]) assert.ok(operations.has(name), name + " was seen");
  assert.deepEqual([...new Set(touched)], [contracts.TABLE_NAME]);
});

test("a failed contract read or flush preserves the pending settlement", t => {
  const table = contracts.TABLE_NAME;
  const request = { contractID: 17, kind: "create", requestFingerprint: "first" };
  const saved = contracts.prepareContractSettlement(request);
  assert.equal(saved.success, true);
  const read = store.read;
  const fault = t.mock.method(store, "read", (name, path) =>
    name === table ? { success: false, errorMsg: "READ_ERROR" } : read(name, path));
  assert.equal(contracts.prepareContractSettlement({ ...request, contractID: 18 }).errorMsg,
    "CONTRACT_SETTLEMENT_READ_FAILED");
  fault.mock.restore();
  t.mock.method(store, "flushTableSync", () => ({ success: false, errorMsg: "REFUSED" }), { times: 1 });
  assert.equal(contracts.updateContractSettlement(17, () => null).errorMsg, "REFUSED");
  assert.deepEqual(contracts.getPendingContractSettlement(17), saved.data);
  assert.deepEqual(store.readPersisted(table, "/byContractID").data, { 17: saved.data });
});

test("a reprocessing lookup stays detached and a retry reuses its durable sequence", () => {
  const request = {
    characterID: 42, outputTarget: { ownerID: 42, locationID: 60003760 },
    inputs: [{ itemID: 9, typeID: 1230, quantity: 100, ownerID: 42, locationID: 60003760 }],
  };
  const saved = reprocessing.prepareReprocessingSettlement(request);
  assert.equal(saved.success, true);
  const record = reprocessing.getPendingReprocessingSettlement(42);
  assert.deepEqual(record, saved.data);
  record.inputLegs[0].quantity = 0;
  assert.deepEqual(reprocessing.getPendingReprocessingSettlement(42), saved.data);
  assert.equal(reprocessing.prepareReprocessingSettlement(request).duplicate, true);
  const root = store.readPersisted(reprocessing.TABLE_NAME, "/").data;
  assert.deepEqual(root.byCharacter[42], saved.data);
  assert.equal(root.nextOperationID, saved.data.operationSequence + 1);
});

test("a refused Flashpoint flush restores both removed and newly staged paths", t => {
  const receipt = replay.prepareRewards({
    instanceID: 7001, solarSystemID: 30000142,
    spawnState: { observatoryFlashpoint: { phase: "completed", completedAtMs: 1 } },
  }, [], 1);
  const previous = `/receipts/${receipt.id}`;
  const next = { ...receipt, instanceID: 7002, id: "flashpoint-v1:7002" };
  const staged = `/receipts/${next.id}`;
  t.mock.method(store, "flushTableSync", () => ({ success: false, errorMsg: "REFUSED" }), { times: 1 });
  assert.throws(() => replay.transaction([[previous, undefined], [staged, next]]), /FLASHPOINT_FLUSH_FAILED: REFUSED/);
  assert.deepEqual(replay.read(previous), receipt);
  assert.equal(replay.read(staged), undefined);
  assert.deepEqual(store.readPersisted(REPLAY, "/receipts").data, { [receipt.id]: receipt });
});
