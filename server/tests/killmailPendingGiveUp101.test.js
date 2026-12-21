"use strict";

// C-S1: a pending killmail whose prepare keeps failing was re-enqueued on every boot forever.
// Rule: retried once per boot for 7 days (reservedAt), then dropped with ONE error line.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const log = require(path.join(__dirname, "..", "src", "utils", "logger"));
const pipelinePath = path.join(__dirname, "..", "src", "services", "killmail", "killmailPostCommitPipeline");
const { _createPipelineForTests } = require(pipelinePath);

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 11, 20);
const toFileTime = (ms) => (BigInt(ms) * 10000n + 116444736000000000n).toString();

function makeHarness({ ageDays, prepare, commit = () => null, completeOk = true, ...rest }) {
  const completed = [];
  const pendingRow = {
    killID: 77,
    reservedAt: "reservedAt" in rest ? rest.reservedAt : toFileTime(NOW - ageDays * DAY),
    record: { victimShipTypeID: 606 },
    preparationOptions: {},
  };
  const killmailState = {
    listPendingKillmailEvents: () => [pendingRow],
    completePendingKillmailEvent: (id) => { completed.push(id); return completeOk; },
    commitPreparedKillmailRecord: commit,
    buildKillmailPreparationOptions: () => ({}),
  };
  const workerPool = {
    plan: () => ({ mode: "inline", reason: "test" }),
    getStats: () => ({}),
    drain: async () => {},
    shutdown: async () => {},
  };
  const pipeline = _createPipelineForTests({
    killmailState, workerPool, prepareKillmailRecord: prepare, nowMs: () => NOW,
  });
  return { pipeline, completed };
}

// Runs fn while capturing every log.err line (restored afterwards).
async function captureErr(fn) {
  const lines = [];
  const original = log.err;
  log.err = (message) => { lines.push(String(message)); };
  try { await fn(); } finally { log.err = original; }
  return lines;
}
const giveUpLines = (lines) => lines.filter((l) => l.includes("Giving up on pending killID"));

const failing = () => { throw new Error("bad data"); };

test("a pending killmail that failed for over 7 days is given up once and dropped", async () => {
  const { pipeline, completed } = makeHarness({ ageDays: 8, prepare: failing });
  const lines = await captureErr(async () => {
    await Promise.all(pipeline.recoverPending().map((r) => r.completion));
  });
  assert.deepEqual(completed, [77]);
  assert.equal(pipeline.getStats().pendingGivenUp, 1);
  assert.equal(giveUpLines(lines).length, 1, "exactly ONE give-up line");
  assert.match(giveUpLines(lines)[0], /Giving up on pending killID=77 after 8 days/);
  assert.equal(pipeline.recoverPending().length, 0, "recovery runs once per boot");
});

test("a recent pending killmail that fails is kept for the next boot", async () => {
  const { pipeline, completed } = makeHarness({ ageDays: 2, prepare: failing });
  const lines = await captureErr(async () => {
    await Promise.all(pipeline.recoverPending().map((r) => r.completion));
  });
  assert.deepEqual(completed, []);
  assert.equal(pipeline.getStats().pendingGivenUp, 0);
  assert.equal(giveUpLines(lines).length, 0);
});

test("an old pending killmail that prepares fine is NOT given up (nothing lost that can succeed)", async () => {
  const { pipeline, completed } = makeHarness({
    ageDays: 30,
    prepare: () => ({ record: { killID: 77 }, projection: null }),
    commit: (record) => record,
  });
  await Promise.all(pipeline.recoverPending().map((r) => r.completion));
  assert.equal(pipeline.getStats().pendingGivenUp, 0);
  assert.deepEqual(completed, [77], "finalised normally by the success path, not given up");
});

test("an old pending killmail whose commit fails is also given up", async () => {
  const { pipeline, completed } = makeHarness({ ageDays: 9, prepare: () => ({ record: { killID: 77 }, projection: null }) });
  await Promise.all(pipeline.recoverPending().map((r) => r.completion));
  assert.deepEqual(completed, [77]);
  assert.equal(pipeline.getStats().pendingGivenUp, 1);
});

test("a row that cannot be dropped is kept (retried next boot), not counted as given up", async () => {
  const { pipeline } = makeHarness({ ageDays: 8, prepare: failing, completeOk: false });
  const lines = await captureErr(async () => {
    await Promise.all(pipeline.recoverPending().map((r) => r.completion));
  });
  assert.equal(pipeline.getStats().pendingGivenUp, 0);
  assert.equal(giveUpLines(lines).length, 0);
});

test("an old recovered row with a missing/garbage reservedAt is never given up (cannot be dated)", async () => {
  for (const bad of [undefined, null, "null", "garbage", ""]) {
    const { pipeline, completed } = makeHarness({ ageDays: 8, prepare: failing, reservedAt: bad });
    const lines = await captureErr(async () => {
      await Promise.all(pipeline.recoverPending().map((r) => r.completion));
    });
    assert.deepEqual(completed, [], `reservedAt=${String(bad)} must be kept`);
    assert.equal(pipeline.getStats().pendingGivenUp, 0);
    assert.equal(giveUpLines(lines).length, 0);
  }
});

test("a live (not recovered) killmail that fails is never given up, whatever its row age", async () => {
  const completed = [];
  const killmailState = {
    reserveKillmailEvent: (record) => ({
      killID: 78, reservedAt: toFileTime(NOW - 30 * DAY), record, preparationOptions: {},
    }),
    completePendingKillmailEvent: (id) => { completed.push(id); return true; },
    commitPreparedKillmailRecord: () => null,
    buildKillmailPreparationOptions: () => ({}),
  };
  const workerPool = {
    plan: () => ({ mode: "inline", reason: "test" }),
    getStats: () => ({}), drain: async () => {}, shutdown: async () => {},
  };
  const pipeline = _createPipelineForTests({
    killmailState, workerPool, prepareKillmailRecord: failing, nowMs: () => NOW,
  });
  const lines = await captureErr(async () => {
    await pipeline.enqueue({ victimShipTypeID: 606 }).completion;
  });
  assert.deepEqual(completed, []);
  assert.equal(giveUpLines(lines).length, 0);
  assert.equal(pipeline.getStats().pendingGivenUp, 0);
});
