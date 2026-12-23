"use strict";

// #529 (owner YES, 16 Nov 2026): changing the Industry/Science job speed in the player Monitor
// must re-time jobs that are already running, not only jobs installed after the change.
// The stock part: industryRuntimeState.retimeInstalledIndustryJobs scales the time each running
// (or paused) job has left by old/new speed, keeps its start date (the output receipt key reads
// it) and leaves finished or not-yet-installed jobs alone.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const database = require("../src/gameStore");
const industryRuntime = require("../src/services/industry/industryRuntimeState");
const { INDUSTRY_STATUS } = require("../src/services/industry/industryConstants");

const TICKS_PER_SECOND = 10_000_000n;
const NOW = 134_000_000_000_000_000n;
const at = (seconds) => (NOW + BigInt(seconds) * TICKS_PER_SECOND).toString();

function seedJobs(jobs) {
  const table = { _meta: { version: 1, nextJobID: 900 }, jobs: {} };
  for (const job of jobs) table.jobs[String(job.jobID)] = job;
  assert.equal(database.write("industryJobs", "/", table).success, true);
}

function readJob(jobID) {
  return database.read("industryJobs", "/").data.jobs[String(jobID)];
}

const baseJob = (jobID, fields) => ({ jobID, ownerID: 90000001, installerID: 90000001, blueprintID: 5000 + jobID,
  activityID: 1, facilityID: 60003760, solarSystemID: 30000142, runs: 1, ...fields });

test("#529: running and paused jobs keep their progress; time left scales by old/new speed", () => {
  seedJobs([
    baseJob(1, { status: INDUSTRY_STATUS.INSTALLED, startDate: at(-100), endDate: at(100), timeInSeconds: 200 }),
    baseJob(2, { status: INDUSTRY_STATUS.PAUSED, startDate: at(-300), pauseDate: at(-50), endDate: at(150), timeInSeconds: 450 }),
    baseJob(3, { status: INDUSTRY_STATUS.DELIVERED, startDate: at(-500), endDate: at(-10), timeInSeconds: 490 }),
    baseJob(4, { status: INDUSTRY_STATUS.INSTALLED, installationPending: true, startDate: at(0), endDate: at(60), timeInSeconds: 60 }),
    baseJob(5, { status: INDUSTRY_STATUS.INSTALLED, startDate: at(-100), endDate: at(-1), timeInSeconds: 99 }),
  ]);
  assert.equal(typeof industryRuntime.retimeInstalledIndustryJobs, "function", "the stock re-time entry point exists");
  // Speed 1 -> 2: every running job needs half the time it had left.
  const result = industryRuntime.retimeInstalledIndustryJobs(0.5, { nowFiletime: NOW });
  assert.equal(result.success, true);
  assert.deepEqual([...result.data.changedJobIDs].sort(), [1, 2]);
  assert.equal(readJob(1).endDate, at(50), "running: now + 100 s x 0.5");
  assert.equal(readJob(1).startDate, at(-100), "start date (output receipt key) unchanged");
  assert.equal(readJob(2).endDate, at(50), "paused: pause date + 200 s x 0.5");
  assert.equal(readJob(2).pauseDate, at(-50), "still paused at the same moment");
  assert.equal(readJob(2).status, INDUSTRY_STATUS.PAUSED);
  assert.equal(readJob(3).endDate, at(-10), "a delivered job is history");
  assert.equal(readJob(4).endDate, at(60), "an install still pending is not a running job yet");
  assert.equal(readJob(5).endDate, at(-1), "a job already due stays due");
});

test("#529: slowing down lengthens the time left; factor 1 or a bad factor changes nothing", () => {
  seedJobs([baseJob(1, { status: INDUSTRY_STATUS.INSTALLED, startDate: at(-10), endDate: at(30), timeInSeconds: 40 })]);
  let result = industryRuntime.retimeInstalledIndustryJobs(4, { nowFiletime: NOW });
  assert.deepEqual(result.data.changedJobIDs, [1]);
  assert.equal(readJob(1).endDate, at(120), "speed 2 -> 0.5: 30 s left becomes 120 s");
  for (const factor of [1, 0, -2, Number.NaN, Infinity, "2"]) {
    result = industryRuntime.retimeInstalledIndustryJobs(factor, { nowFiletime: NOW });
    assert.deepEqual(result.data.changedJobIDs, [], `factor ${String(factor)} changes nothing`);
  }
  assert.equal(readJob(1).endDate, at(120));
});

test("#529 review note 2: the re-time persists, re-plans the readiness job and notifies the owner once", async () => {
  const sessionRegistry = require("../src/services/chat/sessionRegistry");
  const realNow = BigInt(Date.now()) * 10_000n + 116_444_736_000_000_000n; // the scheduler reads the real clock
  const atReal = (seconds) => (realNow + BigInt(seconds) * TICKS_PER_SECOND).toString();
  seedJobs([baseJob(1, { status: INDUSTRY_STATUS.INSTALLED, startDate: atReal(-100), endDate: atReal(3600), timeInSeconds: 3700 })]);
  const scheduled = [], cancelled = [], notices = [];
  const scheduler = { schedule: async (job) => { scheduled.push(job); }, cancel: async (id) => { cancelled.push(id); } };
  const session = { characterID: 90000001, socket: { destroyed: false },
    sendNotification: (name, idType, payload) => notices.push({ name, payload }) };
  industryRuntime.bindDurableScheduler(scheduler);
  sessionRegistry.register(session);
  try {
    await industryRuntime.queueDurableIndustryJobReconciliation(1); // the readiness job of the old end time
    assert.equal(scheduled.length, 1);
    const result = industryRuntime.retimeInstalledIndustryJobs(0.5, { nowFiletime: realNow });
    assert.deepEqual(result.data.changedJobIDs, [1]);
    await industryRuntime.queueDurableIndustryJobReconciliation(1); // waits behind the lane the re-time queued
    assert.equal(scheduled.length, 2, "one new readiness job for the new end time");
    assert.equal(scheduled[1].payload.endDate, atReal(1800));
    assert.deepEqual(cancelled, [scheduled[0].jobID], "the old readiness job is cancelled");
    assert.deepEqual(notices.map((notice) => [notice.name, notice.payload[0]]), [["OnIndustryJob", 1]]);
    assert.equal(database.flushTableSync("industryJobs").success, true);
    assert.equal(database.readPersisted("industryJobs", "/jobs/1").data.endDate, atReal(1800), "durable read-back");
  } finally {
    sessionRegistry.unregister(session);
    industryRuntime.unbindDurableScheduler(scheduler);
  }
});

test("MON-F3: the re-time can be limited to jobs installed in a window", () => {
  seedJobs([baseJob(1, { status: INDUSTRY_STATUS.INSTALLED, startDate: at(-100), endDate: at(100), timeInSeconds: 200 }),
    baseJob(2, { status: INDUSTRY_STATUS.INSTALLED, startDate: at(-10), endDate: at(100), timeInSeconds: 110 })]);
  let result = industryRuntime.retimeInstalledIndustryJobs(0.5, { nowFiletime: NOW, startedBefore: BigInt(at(-50)) });
  assert.deepEqual(result.data.changedJobIDs, [1]);
  result = industryRuntime.retimeInstalledIndustryJobs(2, { nowFiletime: NOW, startedFrom: BigInt(at(-50)) });
  assert.deepEqual(result.data.changedJobIDs, [2]);
  assert.deepEqual([readJob(1).endDate, readJob(2).endDate], [at(50), at(200)]);
});

test("MON-F3: a notice that throws after the save is not a failed re-time, so the next save cannot scale twice", async () => {
  const sessionRegistry = require("../src/services/chat/sessionRegistry");
  const config = require("../src/config");
  const monitor = require("../src/_secondary/luMonitor/server").__testing;
  const realNow = BigInt(Date.now()) * 10_000n + 116_444_736_000_000_000n; // the Monitor re-times on the real clock
  const atReal = (seconds) => (realNow + BigInt(seconds) * TICKS_PER_SECOND).toString();
  const secondsLeft = (jobID) => Number(BigInt(readJob(jobID).endDate) - realNow) / Number(TICKS_PER_SECOND);
  seedJobs([1, 2].map((jobID) => baseJob(jobID, { ownerID: 90000000 + jobID, installerID: 90000000 + jobID,
    status: INDUSTRY_STATUS.INSTALLED, startDate: atReal(-100), endDate: atReal(10000), timeInSeconds: 10100 })));
  const notices = [];
  const broken = { characterID: 90000001, socket: { destroyed: false }, sendNotification() { throw new Error("encode failed"); } };
  const healthy = { characterID: 90000002, socket: { destroyed: false },
    sendNotification: (name, idType, payload) => notices.push(payload[0]) };
  const seams = {
    config: { skillTrainingSpeed: 1, industryJobSpeedMultiplier: 1, sandboxRatLootChanceMultiplier: 1,
      newCharacterStartingIsk: 0, getConfigDefinitions: () => config.getConfigDefinitions(),
      getConfigStateSnapshot: () => ({ sources: {} }), saveConfig(writes) { Object.assign(this, writes); } },
    industryJobs: industryRuntime,
  };
  const save = () => monitor.applyPlayerSettings(seams,
    { expectedRevision: monitor.readPlayerSettings(seams).revision, changes: { industryJobSpeedMultiplier: 10 } });
  sessionRegistry.register(broken);
  sessionRegistry.register(healthy);
  try {
    let result = await save();
    assert.match(result.body.applied[0].message, /2 running jobs re-timed\./);
    assert.doesNotMatch(result.body.applied[0].message, /could not be re-timed/);
    assert.ok(Math.abs(secondsLeft(1) - 1000) < 60, `save 1 leaves 1000 s, got ${secondsLeft(1)}`);
    assert.deepEqual(notices, [2], "the other job's owner is still told");
    const saved = [readJob(1).endDate, readJob(2).endDate];
    result = await save();
    assert.deepEqual([readJob(1).endDate, readJob(2).endDate], saved, "save 2 leaves the end times alone");
  } finally {
    sessionRegistry.unregister(broken);
    sessionRegistry.unregister(healthy);
  }
});

test("MON-F3: a re-time that could not be saved still answers failure", (t) => {
  seedJobs([baseJob(1, { status: INDUSTRY_STATUS.INSTALLED, startDate: at(-10), endDate: at(30), timeInSeconds: 40 })]);
  t.mock.method(database, "write", () => ({ success: false, errorMsg: "DISK" }));
  const result = industryRuntime.retimeInstalledIndustryJobs(0.5, { nowFiletime: NOW });
  assert.deepEqual([result.success, result.errorMsg, result.data.changedJobIDs], [false, "WRITE_ERROR", []]);
});
