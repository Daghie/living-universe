"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");

// IND-S1 (1.0.1). ROOT CAUSE of "jobs stuck on the stock-adjustment conflict":
//  (1) a FACTION job's collision comes from the faction pool as Error("FACTION_TOKEN_COLLISION"); industry only knew the
//      market daemon's English sentence, so the collision was never classified: the job stayed output_pending and was
//      retried every 30 s for ever (slot held, same refusal each time).
// Quarantined rows stay saved on purpose (industryHistory.test.js "quarantine remains owned"): not changed here.
const NOW = 1_800_000_000_000;
const GOOD = catalog.GOODS[0];
const STATION = catalog.STATIONS[0];

function setup(extra = {}) {
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const job = { jobID: "LEI-00000001", status: "running", activity: "manufacturing", corporationID: 1000124,
    stationID: STATION.stationID, productTypeID: GOOD.typeID, productQuantity: 5, runs: 1, inputs: [],
    adjustmentNamespaceVersion: 2, createdAtMs: NOW - 1000, startedAtMs: NOW - 1000, endsAtMs: NOW - 1,
    inputValueISK: 0, outputValueISK: 0, ...extra };
  state.industryJobs[job.jobID] = job;
  state.industryHistory = { revision: 1, startedAtMs: NOW, startedOnlineMs: 0, onlineMs: 0, allocatedThrough: 1, awaiting: { [job.jobID]: true } };
  return { state, job };
}
const factionCollision = () => ({ success: false, retryable: false, error: new Error("FACTION_TOKEN_COLLISION") });
const daemonCollision = () => ({ success: false, error: new Error("seed stock adjustment id was already used with a different delta") });
const depsFor = result => ({ reportFailure() {}, addEvent() {}, adjustStock: async () => result(), adjustStocks: async rows => rows.map(() => result()) });

test("S1-1 a v2 job that hits the faction pool's token collision is quarantined once, not retried for ever", async () => {
  const { state, job } = setup();
  await industry._testing.processDueCompletions(state, new Map(), depsFor(factionCollision), NOW);
  assert.equal(job.status, "adjustment_conflict", "classified as an identity conflict");
  assert.equal(job.lastError, "FACTION_TOKEN_COLLISION");
  assert.equal(job.nextCompletionAttemptAtMs, undefined, "no 30 s retry is scheduled");
  assert.equal(industry.getStatus(state, NOW).activeJobs, 0, "its slot is freed");
});

test("S1-2 a v1 job that hits the faction pool's collision is promoted to the v2 namespace (same as the daemon sentence)", async () => {
  const { state, job } = setup({ adjustmentNamespaceVersion: 1 });
  await industry._testing.processDueCompletions(state, new Map(), depsFor(factionCollision), NOW);
  assert.equal(job.adjustmentNamespaceVersion, 2);
  assert.notEqual(job.status, "adjustment_conflict");
});

test("S1-3 the market daemon's sentence still quarantines a v2 job (unchanged)", async () => {
  const { state, job } = setup();
  await industry._testing.processDueCompletions(state, new Map(), depsFor(daemonCollision), NOW);
  assert.equal(job.status, "adjustment_conflict");
});

test("S1-4 an unrelated failure is still retried, not quarantined", async () => {
  const { state, job } = setup();
  await industry._testing.processDueCompletions(state, new Map(),
    depsFor(() => ({ success: false, retryable: true, error: new Error("daemon unavailable") })), NOW);
  assert.equal(job.status, "output_pending");
});
