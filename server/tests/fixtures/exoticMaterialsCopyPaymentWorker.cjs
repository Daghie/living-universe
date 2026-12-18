"use strict";
require("../helpers/testEnv")({ livingEconomy: true });
const assert = require("node:assert/strict");
const industry = require("../../src/space/npc/ambientTraffic/livingEconomyIndustry");
const store = require("../../src/space/npc/ambientTraffic/livingEconomyState");
const catalog = require("../../src/space/npc/ambientTraffic/livingEconomyCatalog");
const treasury = require("../../src/_secondary/factionMarkets/treasury");
const stage = process.argv[2], factionID = 500010, stationID = catalog.STATIONS[0].stationID;
const employer = require("../../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => row.factionID === factionID);
let state = stage === "prepare" ? store.buildDefaultState() : store.readState();
const save = () => {
  assert.equal(store.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(store.flushDurably().success, true);
  return true;
};
if (stage === "prepare") {
  state.createdAtMs = 1;
  state.procurement.factions = { [factionID]: { factionID, cashISK: 1000, escrowISK: 0 } };
  state.industryBlueprints.source = { blueprintAssetID: "source", corporationID: employer.corporationID, stationID,
    blueprintTypeID: 1, productTypeID: 2183, original: true, inUseByJobID: "LEI-00000001" };
  state.industryJobs["LEI-00000001"] = { jobID: "LEI-00000001", corporationID: employer.corporationID,
    stationID, blueprintAssetID: "source", blueprintTypeID: 1, productTypeID: 2183, productTypeName: "Hammerhead I",
    activity: "copying", activityGroup: "science", status: "reserving", inventionFor: 2185,
    copyInstallationRequired: true, copyRuns: 10, runs: 10, durationSeconds: 120, createdAtMs: 100,
    startedAtMs: 0, endsAtMs: 0, pilotID: 1 };
  state.nextIndustryJobNumber = 2;
  save();
}
const account = state.procurement.factions[factionID], job = state.industryJobs["LEI-00000001"];
const deps = { quoteCopyInstallationCost: () => {
  assert.equal(stage, "prepare", "restart must reuse the saved native quote");
  return { totalCost: 137, cost: 100, tax: 12, sccSurcharge: 25 };
}, accountForCopyInstallation: () => account,
checkpointCopyInstallation: () => { save(); if (stage === "prepare") throw Error("lost durable reply"); return true; },
getStockRow: () => { throw Error("copying spends no material stock"); }, addEvent() {} };
(async () => {
  if (stage === "prepare") {
    assert.equal(await industry._testing.reserveInputs(state, job, new Map(), deps, 100), false);
    assert.equal(job.status, "reserving"); assert.equal(job.endsAtMs, 0);
  } else if (stage === "restart") {
    assert.equal(job.status, "reserving");
    assert.equal(await industry._testing.reserveInputs(state, job, new Map(), deps, 200), true);
    assert.equal(job.endsAtMs, 120_200);
    assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, 120_201), true);
    save();
  } else {
    assert.equal(job.status, "completed");
    await industry._testing.processDueCompletions(state, new Map(), deps, 999_999);
  }
  assert.equal(account.cashISK, 863); assert.equal(account.industryCopyInstallationISK, 137);
  assert.equal(treasury.balance(account).balanced, true);
  assert.equal(account.ledger.sinks.tax, 13_700);
  const copies = Object.values(state.industryBlueprints).filter(row => !row.original);
  assert.equal(copies.length, stage === "prepare" ? 0 : 1);
  if (copies.length) assert.equal(copies[0].runsRemaining, 10);
  console.log("COPY_PAYMENT=" + JSON.stringify({ stage, cashISK: account.cashISK, receipt: job.installationReceipt,
    copies: copies.length, copyRuns: copies[0]?.runsRemaining || 0 }));
  process.exit(0);
})().catch(error => { console.error(error); process.exit(1); });
