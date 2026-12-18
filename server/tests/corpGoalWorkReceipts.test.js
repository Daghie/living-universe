"use strict";

require("./helpers/testEnv")();

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const database = require("../src/gameStore");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const repo = createTableRepository("service:corporation", { strict: true });
const CORP = 98000001, MEMBER = 90000001, TYPE = 587;
const ids = Array.from({ length: 22 }, (_, i) => `${(i + 1).toString(16).padStart(2, "0")}1c2d3e-4f50-4162-8374-95a6b7c8d9e0`);
const numericCases = [{ participationLimit: 1.5 }, { desiredProgress: 1.5 }, { desiredProgress: Infinity },
  { desiredProgress: Number.MAX_SAFE_INTEGER + 2, currentProgress: Number.MAX_SAFE_INTEGER - 1 }];
const malformedCases = [null, [], false, "bad", { "playerCorp:made:850": null }, { "playerCorp:made:850": false }, { "playerCorp:made:850": 0 }];
for (const [i, id] of ids.entries()) {
  assert.equal(repo.write("corporationGoals", `/goalsByID/${id}`, {
    goalID: id, corporationID: CORP, name: "Work receipt", createdAtMs: 1000,
    state: 1, desiredProgress: i === 1 ? 2 : 100, currentProgress: 0, contributors: {},
    ...(i >= 8 && i < 12 ? numericCases[i - 8] : {}),
    ...(i === 12 ? { participationLimit: 1.5 } : {}),
    ...(i >= 13 && i < 20 ? { workReceipts: malformedCases[i - 13] } : {}),
  }).success, true);
}
const goals = require("../src/services/corporation/corpGoalsState");
const work = (sourceID, patch = {}) => ({ work: { key: `playerCorp:made:${sourceID}`, kind: "manufacture", sourceID,
  sourceKey: `original/${TYPE}#0`, corporationID: CORP, typeID: TYPE, ...patch } });
const saved = id => database.readPersisted("corporationGoals", `/goalsByID/${id}`).data;
const flush = () => database.flushTableSync("corporationGoals");

test("keyed interleaved jobs credit their own units once, never another job's progress", () => {
  const id = ids[0];
  assert.equal(goals.recordGoalContribution(id, MEMBER, 2, work(701)).data.credited, 2);
  assert.equal(goals.recordGoalContribution(id, MEMBER, 3, work(702)).data.credited, 3);
  const replay = goals.recordGoalContribution(id, MEMBER, 2, work(701));
  flush();
  assert.equal(saved(id).currentProgress, 5, "replay cannot add job A a second time");
  assert.equal(replay.success, true);
  assert.equal(replay.data.credited, 2, "replay reports the original outcome");
  assert.equal(replay.data.replayed, true);
});

test("the original accepted outcome replays after completion and changed contribution limits", () => {
  const id = ids[1];
  assert.equal(goals.recordGoalContribution(id, MEMBER, 7, work(703)).data.credited, 2);
  goals.updateGoalState(id, goal => ({ ...goal, participationLimit: 1 }));
  const replay = goals.recordGoalContribution(id, MEMBER, 7, work(703));
  assert.equal(replay.data.credited, 2);
  assert.equal(replay.data.replayed, true);
  assert.equal(goals.getGoal(id).currentProgress, 2);
});

test("a reused work identity with different units or source fields refuses without mutation", () => {
  const id = ids[2];
  goals.recordGoalContribution(id, MEMBER, 2, work(704));
  for (const [units, options] of [[3, work(704)], [2, work(704, { sourceKey: "different/batch" })], [2, work(704, { typeID: 588 })]]) {
    assert.equal(goals.recordGoalContribution(id, MEMBER, units, options).success, false);
  }
  flush();
  assert.equal(saved(id).currentProgress, 2);
});

test("private receipts survive ordinary updates and owner reload but do not enter public goal results", () => {
  const id = ids[3], options = work(705);
  goals.recordGoalContribution(id, MEMBER, 2, options);
  const updated = goals.updateGoalState(id, goal => {
    assert.equal(Object.hasOwn(goal, "workReceipts"), false);
    return { ...goal, name: "Renamed", workReceipts: {} };
  });
  assert.equal(Object.hasOwn(updated, "workReceipts"), false);
  flush();
  assert.equal(Object.keys(saved(id).workReceipts).length, 1);
  const modulePath = require.resolve("../src/services/corporation/corpGoalsState");
  delete require.cache[modulePath];
  const reloaded = require(modulePath);
  const replay = reloaded.recordGoalContribution(id, MEMBER, 2, options);
  assert.equal(replay.data.replayed, true);
  assert.equal(replay.data.credited, 2);
  assert.equal(replay.data.durable, true);
  for (const goal of [reloaded.getGoal(id), ...reloaded.getGoalsForCorporation(CORP), ...reloaded.listAllGoals(), replay.data.goal]) {
    assert.equal(Object.hasOwn(goal, "workReceipts"), false);
  }
});

test("an uncommitted receipt stays pending without a synchronous fence; unrelated dirty work cannot hold a persisted receipt", async t => {
  const id = ids[4], options = work(706);
  flush();
  const hold = database.holdTableFlush("corporationGoals");
  let syncCalls = 0;
  const syncMock = t.mock.method(database, "flushTableSync", () => { syncCalls += 1; throw Error("SYNC_FENCE_ON_GAME_THREAD"); });
  try {
    const pending = goals.recordGoalContribution(id, MEMBER, 2, options);
    assert.equal(pending.success, true, "cache acceptance is distinct from durable acknowledgement");
    assert.equal(pending.data.durable, false);
    assert.equal(saved(id).currentProgress, 0);
  } finally { hold(); }
  await database.waitForTableFlush("corporationGoals");
  const unrelated = database.holdTableFlush("corporationGoals");
  try {
    goals.recordGoalContribution(ids[7], MEMBER, 1);
    const replay = goals.recordGoalContribution(id, MEMBER, 2, options);
    assert.equal(replay.data.durable, true);
    assert.equal(replay.data.replayed, true);
    assert.equal(syncCalls, 0);
  } finally { unrelated(); syncMock.mock.restore(); }
});

test("a refused atomic goal write accepts neither progress nor its work receipt", t => {
  const id = ids[5], original = database.write;
  t.mock.method(database, "write", function(table, p, ...args) {
    if (table === "corporationGoals" && p === `/goalsByID/${id}`) return { success: false, errorMsg: "CONTROLLED_REFUSAL" };
    return original.call(this, table, p, ...args);
  });
  assert.throws(() => goals.recordGoalContribution(id, MEMBER, 2, work(707)), { code: "CORP_GOAL_WRITE_FAILED" });
  flush();
  assert.equal(saved(id).currentProgress, 0);
  assert.equal(Object.keys(saved(id).workReceipts || {}).length, 0);
});

test("an updater cannot overwrite a reentrant accepted contribution with its stale snapshot", () => {
  const id = ids[6];
  assert.throws(() => goals.updateGoalState(id, goal => {
    goals.recordGoalContribution(id, MEMBER, 2, work(708));
    return { ...goal, name: "Stale update" };
  }), { code: "CORP_GOAL_STALE_UPDATE" });
  flush();
  assert.equal(saved(id).currentProgress, 2);
  assert.equal(Object.keys(saved(id).workReceipts).length, 1);
});

for (const [i, patch] of numericCases.entries()) {
  test(`a keyed invalid numeric outcome refuses before mutation: ${JSON.stringify(patch)}`, () => {
    const id = ids[8 + i];
    flush();
    const before = saved(id);
    const result = goals.recordGoalContribution(id, MEMBER, 2, work(820 + i));
    assert.equal(result.success, false);
    flush();
    assert.deepEqual(saved(id), before, "a refusal cannot leave progress or a receipt behind");
  });
}

test("unkeyed legacy fractional contributions retain their existing behavior", () => {
  const id = ids[12];
  assert.equal(goals.recordGoalContribution(id, MEMBER, 2).data.credited, 1.5);
  flush();
  assert.equal(saved(id).currentProgress, 1.5);
  assert.equal(Object.hasOwn(saved(id), "workReceipts"), false);
});

for (const [i, value] of malformedCases.entries()) {
  test(`malformed present work evidence is held rather than treated as empty: ${JSON.stringify(value)}`, () => {
    const id = ids[13 + i];
    flush();
    const before = saved(id);
    assert.equal(goals.recordGoalContribution(id, MEMBER, 2, work(850)).success, false);
    flush();
    assert.deepEqual(saved(id), before);
    goals.updateGoalState(id, goal => ({ ...goal, name: "Keep invalid evidence" }));
    flush();
    assert.deepEqual(saved(id).workReceipts, value, "ordinary updates preserve the evidence for review");
  });
}

for (const i of [17, 18, 19]) {
  test(`SQL-only malformed target evidence cannot be overwritten after a stale cache lost it: ${JSON.stringify(malformedCases[i - 13])}`, () => {
    const id = ids[i];
    flush();
    const before = saved(id), release = database.holdTableFlush("corporationGoals");
    try {
      // Simulate an old writer having used a public goal snapshot. SQL still
      // owns the invalid entry; hold the cache change out of persistence.
      const { workReceipts, ...stale } = structuredClone(before);
      assert.equal(repo.write("corporationGoals", `/goalsByID/${id}`, stale).success, true);
      goals.updateGoalState(ids[21], goal => ({ ...goal, name: "Invalidate controlled cache index" }));
      assert.equal(goals.recordGoalContribution(id, MEMBER, 2, work(850)).success, false);
      assert.equal(goals.getGoal(id).currentProgress, 0);
      assert.deepEqual(saved(id), before);
    } finally {
      repo.write("corporationGoals", `/goalsByID/${id}`, before);
      goals.updateGoalState(ids[21], goal => ({ ...goal }));
      release();
      flush();
    }
  });
}

test("a persisted-read preflight reentry cannot accept the same work twice", t => {
  const id = ids[20], options = work(851), original = database.readPersisted;
  flush();
  const release = database.holdTableFlush("corporationGoals");
  let entered = false;
  const mocked = t.mock.method(database, "readPersisted", function(table, p) {
    const result = original.call(this, table, p);
    if (!entered && table === "corporationGoals" && p === `/goalsByID/${id}`) {
      entered = true;
      assert.equal(goals.recordGoalContribution(id, MEMBER, 2, options).success, true);
    }
    return result;
  });
  try {
    const result = goals.recordGoalContribution(id, MEMBER, 2, options);
    assert.equal(result.success, false);
    assert.equal(result.errorMsg, "CORP_GOAL_STALE_UPDATE");
    assert.equal(goals.getGoal(id).currentProgress, 2);
  } finally { mocked.mock.restore(); release(); }
  flush();
  assert.equal(saved(id).currentProgress, 2);
  assert.equal(Object.keys(saved(id).workReceipts).length, 1);
});

after(async () => {
  flush();
  await database.shutdown();
  require("../src/gameStore/sqliteStore").close();
});
