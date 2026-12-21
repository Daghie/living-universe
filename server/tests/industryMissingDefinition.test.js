"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");

// IND-S2 (1.0.1): a job whose station or product left the catalog is closed once, not retried for ever.
const NOW = 1_800_000_000_000;
function setup() {
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const job = { jobID: "LEI-00000001", status: "running", activity: "manufacturing", corporationID: 1000124,
    stationID: 999_999_991, productTypeID: 999_999_992, productQuantity: 5, runs: 1, inputs: [],
    createdAtMs: NOW - 1000, startedAtMs: NOW - 1000, endsAtMs: NOW - 1, inputValueISK: 0, outputValueISK: 0 };
  state.industryJobs[job.jobID] = job;
  state.industryHistory = { revision: 1, startedAtMs: NOW, startedOnlineMs: 0, onlineMs: 0, allocatedThrough: 1, awaiting: { [job.jobID]: true } };
  return { state, job };
}

test("a job with a missing product is closed once with a named log line and frees its slot", async () => {
  const { state, job } = setup();
  const reports = [];
  const deps = { reportFailure: (...row) => reports.push(row), addEvent() {}, adjustStock: async () => { throw new Error("must not touch stock"); } };
  assert.equal(industry.getStatus(state, NOW).activeJobs, 1, "the job holds a slot before it is due");
  const before = JSON.stringify(state.metrics);
  await industry._testing.processDueCompletions(state, new Map(), deps, NOW);
  assert.equal(job.status, "failed", "closed, not output_pending");
  assert.equal(job.lastError, "industry-output-definition-missing");
  assert.equal(reports.length, 1);
  assert.match(String(reports[0][2].message), /INDUSTRY_JOB_CLOSED_DEFINITION_MISSING: job LEI-00000001/);
  assert.equal(job.nextCompletionAttemptAtMs, undefined, "no retry is scheduled");
  assert.equal(industry.listActiveJobs(state).length, 0, "the job no longer holds an active slot");
  assert.equal(industry.getStatus(state, NOW).activeJobs, 0, "the cap counter (activeJobIDs) is freed too");
  assert.equal(state.industryHistory.awaiting[job.jobID], undefined);
  assert.equal(JSON.stringify(state.metrics), before, "no output, ISK or unit counted: nothing invented");
  await industry._testing.processDueCompletions(state, new Map(), deps, NOW + 30_001);
  await industry._testing.processDueCompletions(state, new Map(), deps, NOW + 60_002);
  assert.equal(reports.length, 1, "logged once, never again");
  assert.equal(job.status, "failed");
});

test("completeJob closes the same job once and returns false", async () => {
  const { state, job } = setup();
  const reports = [];
  const deps = { reportFailure: (...row) => reports.push(row), addEvent() {}, adjustStock: async () => { throw new Error("no"); } };
  assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, NOW), false);
  assert.equal(job.status, "failed");
  assert.equal(reports.length, 1);
  assert.equal(industry.listActiveJobs(state).length, 0);
});

// Blueprint release on a closed job (review C3): the closed job frees its blueprint exactly like a completed one.
function setupWithBlueprint(blueprint) {
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const job = { jobID: "LEI-00000001", status: "running", activity: "manufacturing", corporationID: 1000124,
    stationID: 999_999_991, productTypeID: 999_999_992, productQuantity: 5, runs: 1, inputs: [],
    blueprintAssetID: blueprint.blueprintAssetID, blueprintRunsCommitted: true,
    createdAtMs: NOW - 1000, startedAtMs: NOW - 1000, endsAtMs: NOW - 1, inputValueISK: 0, outputValueISK: 0 };
  state.industryBlueprints[blueprint.blueprintAssetID] = { ...blueprint, inUseByJobID: job.jobID, blueprintItemID: 0 };
  state.industryJobs[job.jobID] = job;
  state.industryHistory = { revision: 1, startedAtMs: NOW, startedOnlineMs: 0, onlineMs: 0, allocatedThrough: 1, awaiting: { [job.jobID]: true } };
  return { state, job };
}
const blueprintDeps = () => ({ reportFailure() {}, addEvent() {}, adjustStock: async () => { throw new Error("no stock"); } });
test("IND-S2 blueprint: a closed job releases its BPO once, no copy is made", async () => {
  const { state } = setupWithBlueprint({ blueprintAssetID: "LEB-000000001", original: true, runsRemaining: 0 });
  const before = Object.keys(state.industryBlueprints).length;
  await industry._testing.processDueCompletions(state, new Map(), blueprintDeps(), NOW);
  assert.equal(Object.keys(state.industryBlueprints).length, before, "no blueprint added or removed");
  assert.equal(state.industryBlueprints["LEB-000000001"].inUseByJobID, null, "BPO released");
});
test("IND-S2 blueprint: a used-up BPC is consumed, a BPC with runs left is kept with the same runs", async () => {
  const a = setupWithBlueprint({ blueprintAssetID: "LEB-000000002", original: false, runsRemaining: 0 });
  await industry._testing.processDueCompletions(a.state, new Map(), blueprintDeps(), NOW);
  assert.equal(a.state.industryBlueprints["LEB-000000002"], undefined, "used-up BPC consumed (same as a completed job)");
  const b = setupWithBlueprint({ blueprintAssetID: "LEB-000000003", original: false, runsRemaining: 2 });
  await industry._testing.processDueCompletions(b.state, new Map(), blueprintDeps(), NOW);
  assert.equal(b.state.industryBlueprints["LEB-000000003"].runsRemaining, 2, "no runs refunded or lost");
  assert.equal(b.state.industryBlueprints["LEB-000000003"].inUseByJobID, null);
  assert.equal(Object.keys(b.state.industryBlueprints).length, 1, "no duplicate BPC");
});
test("IND-S2 blueprint: an old-save job already stuck in output_pending is closed on its next due pass", async () => {
  const { state, job } = setupWithBlueprint({ blueprintAssetID: "LEB-000000004", original: true, runsRemaining: 0 });
  job.status = "output_pending"; job.lastError = "industry-output-definition-missing"; job.nextCompletionAttemptAtMs = NOW;
  await industry._testing.processDueCompletions(state, new Map(), blueprintDeps(), NOW);
  assert.equal(job.status, "failed");
  assert.equal(industry.listActiveJobs(state).length, 0);
});
