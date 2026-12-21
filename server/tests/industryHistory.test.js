"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createIndustryHistory, projectIndustryHistory, DAY_MS } = require("../src/_secondary/industryHistory");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createIndustryHistoryCheckpoint } = require("../src/_secondary/industryHistoryCheckpoint");
const NOW = 1_800_000_000_000;
const clone = value => JSON.parse(JSON.stringify(value));

function fixture(state = { industryJobs: {}, nextIndustryJobNumber: 1 }, onlineMs = 0) {
  let clock = onlineMs;
  const owner = createIndustryHistory({ getFactionID: corporationID => corporationID,
    getOnlineMs: () => clock, createQueue: () => new DeadlineQueue() });
  function install(overrides = {}, nowMs = NOW) {
    const number = state.nextIndustryJobNumber++;
    const job = { jobID: `LEI-${String(number).padStart(8, "0")}`, status: "running",
      corporationID: 500001, productTypeID: 34, productQuantity: 7, activity: "manufacturing",
      inputs: [{ typeID: 35, quantity: 20 }], pilotName: "Factory worker", copyRuns: 10,
      ...overrides };
    state.industryJobs[job.jobID] = job;
    owner.allocated(state, job.jobID, nowMs);
    return job;
  }
  function complete(job, nowMs = NOW, mutations) {
    const result = owner.completed(state, job, nowMs, mutations);
    job.status = "completed";
    job.completedAtMs = nowMs;
    return result;
  }
  return { state, owner, install, complete, clock: value => { clock = value; } };
}

test("counts manufacturing units, copying runs and both invention outcomes separately", () => {
  const f = fixture();
  f.complete(f.install());
  f.complete(f.install({ activity: "copying", productQuantity: 0 }));
  f.complete(f.install({ activity: "invention", productQuantity: 0,
    inventionSucceeded: true, inventionCopy: { runs: 13 } }));
  f.complete(f.install({ activity: "invention", productQuantity: 0, inventionSucceeded: false }));
  const rows = projectIndustryHistory(f.state).dailyTotals;
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map(row => [row.activity, row.jobs, row.units, row.successes,
    row.failures, row.copies, row.copyRuns]), [
    ["manufacturing", 1, 7, 0, 0, 0, 0], ["copying", 1, 0, 0, 0, 1, 10],
    ["invention", 2, 0, 1, 1, 1, 13],
  ]);
});

test("each finished job counts once on replay, including after detail and totals expire", () => {
  const f = fixture();
  const job = f.install();
  const before = clone(job);
  assert.equal(f.complete(job), true);
  assert.equal(f.owner.completed(f.state, clone(job), NOW), false);
  f.owner.prune(f.state, NOW + DAY_MS + 1);
  assert.equal(f.owner.completed(f.state, before, NOW + DAY_MS + 2), false);
  assert.equal(projectIndustryHistory(f.state).dailyTotals[0].jobs, 1);
  f.clock(30 * DAY_MS);
  f.owner.prune(f.state, NOW + 31 * DAY_MS);
  assert.deepEqual(f.state.industryDailyTotals, {});
  assert.equal(f.owner.completed(f.state, before, NOW + 31 * DAY_MS), false);
  assert.deepEqual(f.state.industryDailyTotals, {});
});

test("restart keeps a lower unfinished serial while higher completed jobs stay deduplicated", () => {
  const f = fixture();
  const first = f.install();
  const second = f.install();
  f.complete(second);
  const restart = fixture(clone(f.state), DAY_MS);
  assert.equal(restart.complete(restart.state.industryJobs[first.jobID], NOW + DAY_MS), true);
  assert.equal(restart.owner.completed(restart.state, { ...second, industryHistoryRecorded: false }, NOW), false);
  assert.deepEqual(projectIndustryHistory(restart.state).dailyTotals.map(row => [row.onlineDay, row.jobs]),
    [[1, 1], [2, 1]]);
  assert.deepEqual(restart.state.industryHistory.awaiting, {});
});

test("every detail inside the inclusive wall-clock 24 hours survives, without a count cutoff", () => {
  const f = fixture();
  for (let i = 0; i < 1200; i++) f.complete(f.install(), NOW + i);
  f.owner.prune(f.state, NOW + DAY_MS);
  assert.equal(Object.keys(f.state.industryJobs).length, 1200);
  for (const job of Object.values(f.state.industryJobs)) {
    assert.deepEqual(job.inputs, [{ typeID: 35, quantity: 20 }]);
    assert.equal(job.pilotName, "Factory worker");
    assert.equal(job.copyRuns, 10);
  }
  assert.deepEqual(f.owner.prune(f.state, NOW + DAY_MS + 1), { detail: 1, daily: 0 });
  assert.deepEqual(f.owner.prune(f.state, NOW + DAY_MS + 1200), { detail: 1199, daily: 0 });
  assert.equal(projectIndustryHistory(f.state).dailyTotals[0].jobs, 1200);
});

test("online days ignore offline wall time and expire the oldest bucket at day 30", () => {
  const f = fixture();
  f.complete(f.install());
  f.owner.prune(f.state, NOW + 100 * DAY_MS);
  assert.equal(projectIndustryHistory(f.state).dailyTotals[0].onlineDay, 1);
  f.clock(DAY_MS - 1);
  f.complete(f.install(), NOW + 101 * DAY_MS);
  f.clock(DAY_MS);
  f.complete(f.install(), NOW + 102 * DAY_MS);
  assert.deepEqual(projectIndustryHistory(f.state).dailyTotals.map(row => [row.onlineDay, row.jobs]), [[1, 2], [2, 1]]);
  f.clock(30 * DAY_MS - 1);
  assert.equal(f.owner.prune(f.state, NOW + 102 * DAY_MS).daily, 0);
  f.clock(30 * DAY_MS);
  assert.equal(f.owner.prune(f.state, NOW + 102 * DAY_MS).daily, 1);
  assert.equal(projectIndustryHistory(f.state).dailyTotals[0].onlineDay, 2);
  const restart = fixture(clone(f.state), 31 * DAY_MS);
  assert.equal(restart.owner.prune(restart.state, NOW + 103 * DAY_MS).daily, 1);
});

test("existing retained records and pending work are adopted without fabricated daily dates", () => {
  const state = { industryJobs: {}, nextIndustryJobNumber: 503 };
  for (let i = 1; i <= 500; i++) state.industryJobs[`LEI-${String(i).padStart(8, "0")}`] = {
    jobID: `LEI-${String(i).padStart(8, "0")}`, status: "completed", completedAtMs: NOW - i,
    inputs: [{ typeID: 34, quantity: i }],
  };
  state.industryJobs["LEI-00000501"] = { jobID: "LEI-00000501", status: "running",
    corporationID: 500001, productTypeID: 34, productQuantity: 1 };
  const before = clone(state.industryJobs);
  const f = fixture(state, 12 * DAY_MS);
  f.owner.ensure(state, NOW);
  assert.deepEqual(state.industryJobs, before);
  assert.deepEqual(state.industryDailyTotals, {});
  assert.equal(f.complete(state.industryJobs["LEI-00000501"]), true);
  assert.equal(f.owner.completed(state, before["LEI-00000001"], NOW), false);
  assert.equal(projectIndustryHistory(state).startedOnlineMs, 12 * DAY_MS);
  assert.equal(projectIndustryHistory(state).dailyTotals[0].onlineDay, 13);
});

test("completion and expiry name exactly the changed and removed rows for one checkpoint", () => {
  const f = fixture();
  const changed = [], removed = [];
  let metas = 0;
  const mutations = { changed: (group, id) => changed.push([group, id]),
    removed: (group, id) => removed.push([group, id]), meta: () => { metas += 1; } };
  const job = f.install();
  f.complete(job, NOW, mutations);
  assert.deepEqual(changed, [["industryDailyTotals", "1:500001:34:manufacturing"], ["industryJobs", job.jobID]]);
  assert.equal(metas, 1);
  f.owner.completed(f.state, job, NOW, mutations);
  assert.equal(changed.length, 2);
  f.clock(30 * DAY_MS);
  f.owner.prune(f.state, NOW + DAY_MS + 1, mutations);
  assert.deepEqual(removed, [["industryJobs", job.jobID], ["industryDailyTotals", "1:500001:34:manufacturing"]]);
});

test("warm idle pruning and one completion do not enumerate retained history or daily totals", () => {
  const f = fixture();
  for (let i = 0; i < 5000; i++) f.complete(f.install({ productTypeID: i + 1 }), NOW);
  const before = f.owner.stats(f.state);
  const fail = () => { throw Error("whole history enumerated"); };
  // Replacing a collection deliberately rebuilds once. For the warm path,
  // install the proxy first and then arm it after that one reconstruction.
  let armed = false;
  f.state.industryJobs = new Proxy(f.state.industryJobs, { ownKeys: target => armed ? fail() : Reflect.ownKeys(target) });
  f.state.industryDailyTotals = new Proxy(f.state.industryDailyTotals,
    { ownKeys: target => armed ? fail() : Reflect.ownKeys(target) });
  f.owner.ensure(f.state, NOW);
  armed = true;
  for (let i = 0; i < 100; i++) f.owner.prune(f.state, NOW + i);
  f.complete(f.install(), NOW + 101);
  const after = f.owner.stats(f.state);
  assert.equal(after.jobsIndexed, 5000);
  assert.equal(after.totalsIndexed, 5000);
  assert.equal(after.detailsExpired, 0);
  assert.equal(before.jobsIndexed, 1);
});

test("faction selection is read-only and retains item/activity separation", () => {
  const f = fixture();
  f.complete(f.install({ corporationID: 500001 }));
  f.complete(f.install({ corporationID: 500002 }));
  f.complete(f.install({ corporationID: 500001, productTypeID: 35 }));
  const before = JSON.stringify(f.state);
  const view = projectIndustryHistory(f.state, 500001);
  assert.equal(view.dailyTotals.length, 2);
  view.dailyTotals[0].jobs = 999;
  assert.equal(JSON.stringify(f.state), before);
});

test("failed setup and blueprint research leave no immortal pending receipt or manufactured units", () => {
  const f = fixture();
  const failed = f.install();
  f.owner.failed(f.state, failed, NOW);
  assert.equal(f.owner.completed(f.state, failed, NOW), false);
  f.complete(f.install({ activity: "research_material" }));
  assert.deepEqual(f.state.industryHistory.awaiting, {});
  assert.deepEqual(f.state.industryDailyTotals, {});
});

test("legacy failed and quarantined jobs do not enter the unfinished receipt set", () => {
  const state = { nextIndustryJobNumber: 4, industryJobs: {
    "LEI-00000001": { jobID: "LEI-00000001", status: "failed" },
    "LEI-00000002": { jobID: "LEI-00000002", status: "adjustment_conflict" },
    "LEI-00000003": { jobID: "LEI-00000003", status: "output_pending" },
  } };
  const f = fixture(state);
  f.owner.ensure(state, NOW);
  assert.deepEqual(state.industryHistory.awaiting, { "LEI-00000003": true });
  f.owner.failed(state, state.industryJobs["LEI-00000003"], NOW);
  assert.deepEqual(state.industryHistory.awaiting, {});
  const restarted = fixture(clone(state));
  assert.equal(restarted.owner.completed(restarted.state,
    { ...state.industryJobs["LEI-00000003"], corporationID: 500001 }, NOW), false);
});

test("failed setup keeps full recent detail and expires after restart; quarantine remains owned", () => {
  const f = fixture();
  const failed = f.install();
  f.owner.failed(f.state, failed, NOW);
  failed.status = "failed";
  failed.updatedAtMs = NOW;
  const quarantine = f.install();
  f.owner.failed(f.state, quarantine, NOW);
  quarantine.status = "adjustment_conflict";
  quarantine.updatedAtMs = NOW;
  const restarted = fixture(clone(f.state));
  assert.deepEqual(restarted.owner.prune(restarted.state, NOW + DAY_MS), { detail: 0, daily: 0 });
  assert.deepEqual(restarted.state.industryJobs[failed.jobID].inputs, failed.inputs);
  assert.deepEqual(restarted.owner.prune(restarted.state, NOW + DAY_MS + 1), { detail: 1, daily: 0 });
  assert.equal(restarted.state.industryJobs[failed.jobID], undefined);
  assert.equal(restarted.state.industryJobs[quarantine.jobID].status, "adjustment_conflict");
  assert.deepEqual(restarted.state.industryDailyTotals, {});
});

test("receipts remain bounded by unfinished jobs through a busy 30-day rate fixture", () => {
  const f = fixture();
  const held = Array.from({ length: 100 }, () => f.install());
  for (let day = 0; day < 31; day++) {
    f.clock(day * DAY_MS);
    for (let job = 0; job < 767; job++) f.complete(f.install(), NOW + day * DAY_MS);
    f.owner.prune(f.state, NOW + day * DAY_MS);
  }
  assert.equal(Object.keys(f.state.industryHistory.awaiting).length, held.length);
  assert.equal(Object.keys(f.state.industryDailyTotals).length, 30);
  assert.equal(f.owner.stats(f.state).detailQueueSize, 1534);
  assert.ok(Buffer.byteLength(JSON.stringify(f.state.industryHistory)) < 3000);
});

test("an interrupted row batch stays held through a refused retry and preserves its legacy source path", () => {
  let fail = true;
  const writes = [], holds = [];
  const checkpoint = createIndustryHistoryCheckpoint({
    writeState: (state, options, legacyPath) => {
      writes.push({ state, options, legacyPath }); return { success: !fail };
    }, suspend: reason => holds.push(reason), resume: () => holds.push("resumed"),
  });
  const state = { industryJobs: {}, industryHistory: {} };
  const options = { fullRewrite: false, dirtyIndustryDailyTotalsIDs: ["1:500001:34:manufacturing"] };
  assert.equal(checkpoint(state, options, "/livingEconomy").success, false);
  assert.equal(checkpoint(state, options, "/livingEconomy").success, false);
  fail = false;
  assert.equal(checkpoint(state, options, "/livingEconomy").success, true);
  assert.equal(checkpoint(state, options, "/livingEconomy").success, true);
  assert.deepEqual(writes.map(row => row.options.fullRewrite), [false, true, true, false]);
  assert.ok(writes.every(row => row.legacyPath === "/livingEconomy"));
  assert.deepEqual(options, { fullRewrite: false, dirtyIndustryDailyTotalsIDs: ["1:500001:34:manufacturing"] });
  assert.deepEqual(holds, ["INDUSTRY_HISTORY_CHECKPOINT_INCOMPLETE", "INDUSTRY_HISTORY_CHECKPOINT_INCOMPLETE", "resumed"]);
});

// IND-S3 (1.0.1): a history row that cannot be written must not hold the whole economy save.
test("a failing history write is isolated: the economy still saves, one log line, history retried on the next save", () => {
  let historyBroken = true;
  const writes = [], holds = [], lines = [];
  const checkpoint = createIndustryHistoryCheckpoint({
    writeState: (state, options) => {
      writes.push({ totals: Object.keys(state.industryDailyTotals || {}).length, fullRewrite: options.fullRewrite });
      return { success: !(historyBroken && Object.keys(state.industryDailyTotals || {}).length > 0) };
    },
    suspend: reason => holds.push(reason), resume: () => holds.push("resumed"),
    stripHistory: state => ({ ...state, industryDailyTotals: {} }),
    log: line => lines.push(line),
  });
  const state = { industryJobs: {}, industryHistory: {}, industryDailyTotals: { "1:500001:34:manufacturing": { jobs: 1 } } };
  const options = { fullRewrite: false };
  const first = checkpoint(state, options, "/livingEconomy");
  assert.equal(first.success, true, "the economy save lands without its history rows");
  assert.deepEqual(holds, [], "the table flush is never suspended for a history fault");
  assert.equal(lines.length, 1);
  assert.match(lines[0], /INDUSTRY_HISTORY_WRITE_DEFERRED/);
  assert.equal(Object.keys(state.industryDailyTotals).length, 1, "the caller's history stays in memory");
  assert.equal(checkpoint(state, options, "/livingEconomy").success, true);
  assert.equal(lines.length, 1, "logged once, not on every retry");
  historyBroken = false;
  assert.equal(checkpoint(state, options, "/livingEconomy").success, true);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /INDUSTRY_HISTORY_WRITE_RESTORED/);
  const last = writes[writes.length - 1];
  assert.equal(last.totals, 1, "the retry carries the history again");
  assert.equal(last.fullRewrite, true, "a retry is a full rewrite: dirty ids of the failed save are gone");
  assert.equal(checkpoint(state, options, "/livingEconomy").success, true);
  assert.equal(writes[writes.length - 1].fullRewrite, false);
  assert.deepEqual(holds, []);
});

test("a fault that is not history still holds the flush as before", () => {
  const holds = [], lines = [];
  const checkpoint = createIndustryHistoryCheckpoint({
    writeState: () => ({ success: false }), suspend: reason => holds.push(reason), resume: () => holds.push("resumed"),
    stripHistory: state => ({ ...state, industryDailyTotals: {} }), log: line => lines.push(line),
  });
  assert.equal(checkpoint({ industryDailyTotals: { a: {} } }, {}, "/x").success, false);
  assert.deepEqual(holds, ["INDUSTRY_HISTORY_CHECKPOINT_INCOMPLETE"]);
  assert.deepEqual(lines, []);
});
