"use strict";

// #620 (owner server, bundle 30 first boot): "source blueprint settlement remains unresolved ... SOURCE_INVALID" for 6 old DELIVERED /
// CANCELLED jobs on every start. Cause (code read, 23 Nov 2026): reconcileIndustrySourceSettlements() tries to finish the source-blueprint
// settlement of a finished job whose blueprint-state record is ALREADY settled (state.jobID 0, lastCompletedJobID / lastCancelledJobID =
// the job) but whose blueprint item is gone or no longer in the installed location (traded, trashed, ...). There is nothing left to move,
// so settleIndustryBlueprintCustody refused with SOURCE_INVALID on every boot. A settled record with no item in the installed
// location is history, not an unresolved settlement. A record still linked to the job stays loud.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const database = require("../src/gameStore");
const industryRuntime = require("../src/services/industry/industryRuntimeState");
const { INDUSTRY_STATUS } = require("../src/services/industry/industryConstants");

const OWNER = 90000001;
const filetime = "134000000000000000";

function job(jobID, blueprintID, status, fields = {}) {
  return { jobID, ownerID: OWNER, installerID: OWNER, completedCharacterID: OWNER, blueprintID, blueprintTypeID: 1000 + (blueprintID % 7),
    blueprintCopy: false, activityID: 3, facilityID: 60003760, solarSystemID: 30000142, runs: 1, status, installedLocationID: 2003,
    startDate: filetime, endDate: filetime, timeInSeconds: 60, ...fields };
}

function seed(jobs, states) {
  const jobTable = { _meta: { version: 1, nextJobID: 900 }, jobs: {} };
  for (const row of jobs) jobTable.jobs[String(row.jobID)] = row;
  assert.equal(database.write("industryJobs", "/", jobTable).success, true);
  const stateTable = { _meta: { version: 1 }, records: {} };
  for (const [blueprintID, state] of Object.entries(states)) stateTable.records[blueprintID] = { itemID: Number(blueprintID), original: true, ...state };
  assert.equal(database.write("industryBlueprintState", "/", stateTable).success, true);
}

const BP = 9988400001870; // no item with this ID exists in the test store

test("#620 a DELIVERED job whose record is settled and whose blueprint item is gone is history, not unresolved", () => {
  seed([job(970000000000006, BP, INDUSTRY_STATUS.DELIVERED)], { [BP]: { jobID: 0, lastCompletedJobID: 970000000000006 } });
  const result = industryRuntime.reconcileIndustrySourceSettlements();
  assert.deepEqual(result, { recovered: 0, unresolved: 0 });
});

test("#620 a CANCELLED job likewise", () => {
  seed([job(970000000000011, BP, INDUSTRY_STATUS.CANCELLED)], { [BP]: { jobID: 0, lastCancelledJobID: 970000000000011 } });
  assert.deepEqual(industryRuntime.reconcileIndustrySourceSettlements(), { recovered: 0, unresolved: 0 });
});

test("#620 one blueprint with a delivered AND a cancelled job (the owner's 9988400001870 x2) settles quietly", () => {
  seed([job(970000000000006, BP, INDUSTRY_STATUS.DELIVERED), job(970000000000014, BP, INDUSTRY_STATUS.CANCELLED)],
    { [BP]: { jobID: 0, lastCompletedJobID: 970000000000006, lastCancelledJobID: 970000000000014 } });
  assert.deepEqual(industryRuntime.reconcileIndustrySourceSettlements(), { recovered: 0, unresolved: 0 });
});

test("#620 control: a record STILL linked to its delivered job with the item gone stays unresolved (a real inconsistency is not hidden)", () => {
  seed([job(970000000000017, BP + 1, INDUSTRY_STATUS.DELIVERED)], { [BP + 1]: { jobID: 970000000000017 } });
  const result = industryRuntime.reconcileIndustrySourceSettlements();
  assert.equal(result.unresolved, 1, JSON.stringify(result));
});

// Sibling (coord 23 Nov): the fix must not hide a REAL recovery. An item still in the installed location (2003) keeps its intent when
// the record is settled (custody half-done) and when the record is still linked to the job.
test("#620 sibling: a finished job whose blueprint is still in the installed location still gets its recovery intent", () => {
  const intentOf = industryRuntime.getRecoverableIndustrySourceIntent;
  const item = (extra = {}) => ({ itemID: BP, ownerID: OWNER, typeID: 1000 + (BP % 7), categoryID: 9, singleton: 1, locationID: 2003, flagID: 0, ...extra });
  const delivered = job(970000000000018, BP, INDUSTRY_STATUS.DELIVERED);
  const cancelled = job(970000000000019, BP, INDUSTRY_STATUS.CANCELLED);
  assert.equal(intentOf(delivered, { jobID: 0, lastCompletedJobID: 970000000000018 }, item()), "delivery", "settled record, item still installed");
  assert.equal(intentOf(cancelled, { jobID: 0, lastCancelledJobID: 970000000000019 }, item()), "cancellation");
  assert.equal(intentOf(delivered, { jobID: 970000000000018 }, item()), "delivery", "record still linked to the job");
  assert.equal(intentOf(cancelled, { jobID: 970000000000019 }, item()), "cancellation");
  // and the stale shapes of this issue have none
  assert.equal(intentOf(delivered, { jobID: 0, lastCompletedJobID: 970000000000018 }, null), null, "item gone");
  assert.equal(intentOf(delivered, { jobID: 0, lastCompletedJobID: 970000000000018 }, item({ locationID: 60003760 })), null, "item in a hangar");
  assert.equal(intentOf(cancelled, { jobID: 0, lastCancelledJobID: 970000000000019 }, item({ ownerID: 5 })), null, "item of another owner (custody would refuse it: SOURCE_INVALID every boot)");
});

// R20 Q-1 (crash window): settleIndustryBlueprintCustody moves the item FIRST and writes the settled record SECOND (finishBlueprintAfterDelivery /
// finishCancelledIndustryJobSource). A crash between the two leaves the record STILL LINKED to the job (jobID = job) with the item already away from the
// installed location (a verified receipt may exist): that is a real recovery and keeps its intent. What separates it from the stale shape of this issue is the settled-record link (stateJobID 0 AND lastCompleted/lastCancelledJobID = the job),
// not the stateJobID clause alone, so this row bites if someone widens the guard to any terminal job.
test("#620 crash window: record still linked to the job (jobID = job) and the item already moved on or gone keeps its recovery intent", () => {
  const intentOf = industryRuntime.getRecoverableIndustrySourceIntent;
  const item = (extra = {}) => ({ itemID: BP, ownerID: OWNER, typeID: 1000 + (BP % 7), categoryID: 9, singleton: 1, locationID: 60003760, flagID: 4, ...extra });
  const delivered = job(970000000000018, BP, INDUSTRY_STATUS.DELIVERED);
  const cancelled = job(970000000000019, BP, INDUSTRY_STATUS.CANCELLED);
  const linkedDelivered = { jobID: 970000000000018 };
  const linkedCancelled = { jobID: 970000000000019 };
  for (const moved of [null, item(), item({ locationID: 0 })]) {
    assert.equal(intentOf(delivered, linkedDelivered, moved), "delivery", `delivery, item ${moved ? "at " + moved.locationID : "gone"}`);
    assert.equal(intentOf(cancelled, linkedCancelled, moved), "cancellation", `cancellation, item ${moved ? "at " + moved.locationID : "gone"}`);
  }
});
