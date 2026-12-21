"use strict";
// Shared by miningOreCustodyCredit.test.js and playerCorpOpsRelease.test.js: a real custody service over an in-memory durable
// store (the REAL safe-return settlement), with an optional creditFn (the ops' real creditMiningDelivery).
const assert = require("node:assert/strict");
const path = require("node:path");
const { createOreCustodyService } = require(path.join(__dirname, "..", "..", "src", "services", "mining", "miningOreCustody"));
const { createMiningSafeReturns } = require(path.join(__dirname, "..", "..", "src", "_secondary", "capsuleerRecovery", "miningSafeReturns"));

const A = 1_230;
const B = 1_228;
const TYPES = {
  [A]: { typeID: A, name: "Veldspar", volume: 0.1, groupID: 462, categoryID: 25 },
  [B]: { typeID: B, name: "Scordite", volume: 0.15, groupID: 462, categoryID: 25 },
};
const OP = "98000001-16";
const HULL = 1_900_001;
const copy = (value) => (value == null ? value : JSON.parse(JSON.stringify(value)));

// A durable stand-in: the same path rows the real store keeps, so the REAL safe-return code settles the ledger.
function world({ holdings, rows, ledger, proven, creditFn, defaultLogger } = {}) {
  const data = new Map();
  const put = (key, value) => { data.set(key, copy(value)); return true; };
  const d = {
    read: (key) => copy(data.get(key)),
    write: put,
    remove: (key) => { data.delete(key); return true; },
    fenceCorpDelivery: () => true,
    flush: () => {},
  };
  put("/ledger", { version: 1, minedUnitsByTypeID: {}, deliveredUnitsByTypeID: {}, writtenOffUnitsByTypeID: {}, outstandingUnitsByTypeID: {},
    compressedUnitsByTypeID: {}, externalUnitsByTypeID: {}, deliveryCount: 0, ...ledger });
  put("/meta/nextManifestSerial", 1);
  const saved = [];
  const store = {
    fenceCorpDelivery: () => true,
    saveLedger: (snapshot) => put("/ledger", snapshot),
    saveHolding: (entityID, held) => put(`/holdingsByEntityID/${entityID}`, held),
    saveDelivery: (delivery) => { saved.push(copy(delivery)); return put(`/deliveriesByManifestID/${delivery.manifestID}`, delivery); },
    saveRecoveredCorpExtraction: (holdingID, totals, nextLedger) => { put(`/holdingsByEntityID/${holdingID}`, totals); put("/ledger", nextLedger); return true; },
    returnHolding: createMiningSafeReturns(d),
  };
  const live = new Map(rows.map((row) => [row.cargoID, copy(row)]));
  const debited = [];
  const lines = [];
  const log = { info: (line) => lines.push(line), warn: (line) => lines.push("WARN " + line), error() {} };
  const service = createOreCustodyService({
    store,
    itemTypeRegistry: { resolveItemByTypeID: (id) => TYPES[Number(id)] || null },
    nativeNpcStore: { applyMiningCargoMutation: ({ cargoID }) => { debited.push(cargoID); live.delete(cargoID); return { success: true }; } },
    ...(defaultLogger ? {} : { logger: log }),
  });
  const hull = { itemID: HULL, corpIssuedMiningHull: { itemID: HULL } };
  for (const [id, units] of Object.entries(holdings)) service.recordMinedOre(hull, Number(id), units);
  assert.deepEqual(service.getEntityHoldings(HULL), holdings);
  const credits = [];
  let creditMode = "ok";
  const credit = creditFn ? (delivery) => { credits.push(delivery.lines.map((line) => [line.typeID, line.units])); return creditFn(delivery); } : (delivery) => {
    if (creditMode === "pending") return { success: false, errorMsg: "PLAYER_CORP_ORE_APPRAISAL_PENDING" };
    credits.push(delivery.lines.map((line) => [line.typeID, line.units]));
    return { success: true, durable: true, data: { receiptID: delivery.manifestID } };
  };
  const holdFor = (extra = {}) => ({
    corpOp: { corporationID: 98_000_001, opID: OP, characterID: 5_001, issuedHullItemID: HULL },
    holdingID: HULL, rows: [...live.values()].map(copy), provenByCargoID: new Map(proven || []), allDropped: true, ...extra,
  });
  return { service, saved, credits, debited, lines, credit, holdFor, d, live, setCredit: (mode) => { creditMode = mode; } };
}


module.exports = { A, B, OP, HULL, world };
