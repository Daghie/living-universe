"use strict";
const isolation = require("./helpers/testEnv")();
const { test, after } = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const inventoryRepo = createTableRepository("service:inventory", { strict: true });
const industryRepo = createTableRepository("service:industry", { strict: true });
// Real native inventory grants with explicit seeded job metadata. Installation
// and timed production lifecycle are separate integration coverage.
const itemStore = require("../src/services/inventory/itemStore");
const industry = require("../src/services/industry/industryRuntimeState");
const CORP = 98000001, MEMBER = 90000001, TYPE = 34, LOCATION = 60003760, FLAG = 62;
const key = id => `evejsIndustryOutput:00000000-0000-4000-8000-${String(id).padStart(12, "0")}:v2`;
const ledgerPath = id => `/__evejsInventoryGrantReceipts/${encodeURIComponent(key(id))}`;
const receiptID = id => `00000000-0000-4000-8000-${String(id).padStart(12, "0")}`;
function job(id, status = 101) {
  const data = { jobID: id, ownerID: CORP, installerID: MEMBER, productTypeID: TYPE, activityID: 1, status,
    runs: 1, successfulRuns: 1, deliveryReceiptID: receiptID(id), outputLocationID: LOCATION,
    outputInventoryLocationID: LOCATION, outputFlagID: FLAG, outputInventoryFlagID: FLAG };
  assert.equal(industryRepo.write("industryJobs", `/jobs/${id}`, data).success, true);
  assert.equal(database.flushTableSync("industryJobs").success, true);
  return data;
}
function grant(id, metadataID = id) {
  const result = itemStore.grantItemsToOwnerLocationIdempotent(CORP, LOCATION, FLAG,
    [{ itemType: { typeID: TYPE, name: "Tritanium", categoryID: 4, groupID: 18, volume: 0.01 }, quantity: 3 }],
    { receiptKey: key(id), receiptMetadata: { domain: "industry", jobID: metadataID, activityID: 1 } });
  assert.equal(result.success, true, JSON.stringify(result));
  assert.equal(result.durable, true);
  return result;
}

test("native produced-item manifest supplies quantity through two selected SQL reads, with no write or synchronous fence", t => {
  job(901); grant(901);
  const selected = [], read = database.readPersisted;
  const readMock = t.mock.method(database, "readPersisted", function(table, p) { selected.push([table, p]); return read.call(this, table, p); });
  const writeMock = t.mock.method(database, "write", () => { throw Error("EVIDENCE_LOOKUP_WROTE"); });
  const syncMock = t.mock.method(database, "flushTableSync", () => { throw Error("EVIDENCE_LOOKUP_SYNC_FENCED"); });
  try {
    const result = industry.getManufacturingDeliveryEvidence(901);
    assert.deepEqual(result, { success: true, found: true, durable: true, data: { jobID: 901, ownerID: CORP, installerID: MEMBER,
      productTypeID: TYPE, quantity: 3, deliveryReceiptID: receiptID(901) } });
    assert.deepEqual(selected, [["industryJobs", "/jobs/901"], ["items", ledgerPath(901)]]);
  } finally { syncMock.mock.restore(); writeMock.mock.restore(); readMock.mock.restore(); }
});

test("a cached delivered job cannot replace a still-ready durable job record", () => {
  const row = job(902, 3); grant(902);
  const release = database.holdTableFlush("industryJobs");
  try {
    industryRepo.write("industryJobs", "/jobs/902", { ...row, status: 101 });
    const result = industry.getManufacturingDeliveryEvidence(902);
    assert.equal(result.success, true);
    assert.equal(result.durable, false);
    assert.equal(result.errorMsg, "MANUFACTURING_JOB_NOT_DURABLE_DELIVERED");
  } finally { industryRepo.write("industryJobs", "/jobs/902", row); release(); database.flushTableSync("industryJobs"); }
});

test("a committed output receipt with another job's metadata refuses source attribution", () => {
  job(903); grant(903, 999);
  const result = industry.getManufacturingDeliveryEvidence(903);
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "MANUFACTURING_OUTPUT_IDENTITY_MISMATCH");
});

test("a missing receipt remains missing and does not create, migrate or fence inventory", t => {
  job(904);
  const revision = database.getTableMutationRevision("items");
  const mocked = t.mock.method(database, "flushTableSync", () => { throw Error("READ_FENCED_MISSING_RECEIPT"); });
  try {
    const result = industry.getManufacturingDeliveryEvidence(904);
    assert.equal(result.success, true);
    assert.equal(result.durable, false);
    assert.equal(result.errorMsg, "MANUFACTURING_OUTPUT_RECEIPT_MISSING");
    assert.equal(database.getTableMutationRevision("items"), revision);
  } finally { mocked.mock.restore(); }
});

for (const [i, value] of [null, false, 0].entries()) {
  test(`an existing malformed selected inventory receipt is never absence: ${value}`, () => {
    const id = 905 + i;
    inventoryRepo.write("items", ledgerPath(id), value); database.flushTableSync("items");
    const result = itemStore.getIdempotentGrantReceipt(key(id), { persistedOnly: true });
    assert.equal(result.success, false);
    assert.equal(result.found, true);
    assert.equal(result.ambiguous, true);
    assert.deepEqual(database.readPersisted("items", ledgerPath(id)).data, value);
  });
}

test("an unavailable selected SQL read is not reported as a missing source", t => {
  const mocked = t.mock.method(database, "readPersisted", () => ({ success: false, errorMsg: "READ_ERROR", data: null }));
  try {
    const result = itemStore.getIdempotentGrantReceipt(key(908), { persistedOnly: true });
    assert.equal(result.success, false);
    assert.equal(result.ambiguous, true);
    assert.equal(result.errorMsg, "READ_ERROR");
    assert.notEqual(result.found, false);
  } finally { mocked.mock.restore(); }
});

after(async () => { await database.shutdown(); require("../src/gameStore/sqliteStore").close(); });
