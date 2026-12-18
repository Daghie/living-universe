"use strict";

require("./helpers/testEnv")();

const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const database = require("../src/gameStore");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { manufactureItem } = require("./helpers/playerCorp/goalConfig");
const { createProjectProgress } = require("../src/_secondary/playerCorporations/jobs/projectProgress");
const { listProjectGoals } = require("../src/_secondary/playerCorporations/planner/projectGoals");

const CORP = 98000001;
const MEMBER = 90000001;
const TYPE = 587;
const IDS = Array.from({ length: 4 }, (_, i) => `${i + 1}b1c2d3e-4f50-4162-8374-95a6b7c8d9e0`);
const repo = createTableRepository("service:corporation", { strict: true });
const planning = createTableRepository("service:playerCorporations", { strict: true });

// Seed before the goal owner first loads/caches its root. Wallet calls below are
// controlled boundaries; all goal and planning writes use the real isolated store.
for (const [index, goalID] of IDS.entries()) {
  assert.equal(repo.write("corporationGoals", `/goalsByID/${goalID}`, {
    goalID, corporationID: CORP, createdByCharacterID: MEMBER, createdAtMs: 1000,
    name: "Save acknowledgement", desiredProgress: 10, currentProgress: index >= 2 ? 2 : 0,
    state: 1, contributionConfig: manufactureItem([TYPE]),
    funding: index >= 2 ? { state: "funded", accountKey: 1000, reservedCents: 1000, perUnitCents: 100, paidCents: 0 } : null,
    contributors: index >= 2 ? { [MEMBER]: { characterID: MEMBER, progress: 2, rewardTotal: 2, rewardRedeemed: 0 } } : {},
  }).success, true);
}
for (const table of ["characters", "corporationRuntime", "walletAuthorityState"]) database.ensureTable(table);
const goals = require("../src/services/corporation/corpGoalsState");
const funding = require("../src/services/corporation/corpGoalFunding");
const wallet = require("../src/services/account/walletState");
const goalNotices = require("../src/services/corporation/corpGoalNotices");
for (const id of IDS) assert.ok(goals.getGoal(id));

function flush() {
  database.flushTableSync("corporationGoals");
  database.flushTableSync("playerCorpPlanning");
}

function savedGoal(id) {
  const result = database.readPersisted("corporationGoals", `/goalsByID/${id}`);
  assert.equal(result.success, true);
  return result.data;
}

function work(id) {
  const notices = [];
  const progress = createProjectProgress({
    // Delivered-job proof is an explicit boundary; goal/planning writes are real.
    manufacturedEvidence: jobID => ({ success: true, found: true, durable: true, data: {
      jobID, ownerID: CORP, installerID: MEMBER, productTypeID: TYPE, quantity: 2, deliveryReceiptID: `native-${jobID}`,
    } }),
    goals: () => goals,
    notices: () => ({ publishContributed: () => notices.push("contributed"), publishProgressed: () => notices.push("progressed"), publishCompleted: () => notices.push("completed") }),
    deliveries: () => ({}), funding: () => funding, itemStore: () => ({}),
    listProjectGoals: (corporationID) => listProjectGoals({ listGoals: goals.getGoalsForCorporation, corporationID, now: () => 1000 }),
    getOffice: () => null, divisionFlags: () => [115], repo: planning, now: () => 1000,
  });
  const request = { corporationID: CORP, characterID: MEMBER, job: { key: `${id}/${TYPE}#0`, goalID: id, nodeKey: `${id}/${TYPE}`, typeID: TYPE, units: 2, jobID: 701 + IDS.indexOf(id) } };
  return { progress, request, notices };
}

function drive(f) {
  let result;
  for (let i = 0; i < 6; i++) { result = f.progress.handoffManufactured(f.request); flush(); }
  return result;
}

test("a saved goal contribution still closes the work credit and publishes", () => {
  const id = IDS[0], f = work(id);
  assert.equal(drive(f).status, "complete");
  flush();
  assert.equal(savedGoal(id).currentProgress, 2);
  assert.deepEqual(f.notices, ["contributed", "progressed"]);
});

test("#549 a refused goal save leaves the real planning intent pending, with no notices", (t) => {
  const id = IDS[1], f = work(id), original = database.write;
  let refuse = true, rejected = 0;
  t.mock.method(database, "write", function (table, p, ...args) {
    if (refuse && table === "corporationGoals" && p === `/goalsByID/${id}`) {
      rejected += 1;
      return { success: false, errorMsg: "CONTROLLED_GOAL_WRITE_REFUSAL" };
    }
    return original.call(this, table, p, ...args);
  });
  const admitted = f.progress.handoffManufactured(f.request);
  assert.equal(admitted.retryOwned, false, "planning intent must be durable first");
  flush();
  const held = f.progress.handoffManufactured(f.request);
  flush();
  assert.equal(rejected, 1);
  assert.equal(savedGoal(id).currentProgress, 0);
  assert.equal(goals.getGoal(id).currentProgress, 0);
  const pending = database.readPersisted("playerCorpPlanning", `/progress/${CORP}`);
  assert.equal(pending.success, true);
  assert.notEqual(Object.values(pending.data).find((row) => row.intent.goalID === id).done, true);
  assert.deepEqual(f.notices, []);
  assert.equal(held.errorMsg, "CORP_GOAL_WRITE_FAILED");
  assert.equal(held.retryOwned, true);
  refuse = false;
  assert.equal(drive(f).status, "complete", "the same saved intent can retry");
  flush();
  assert.equal(savedGoal(id).currentProgress, 2);
  assert.equal(f.progress.creditManufactured(f.request), 0, "accepted work is not credited twice");
});

test("#549 a refused reward-intent save stops before calling the wallet", async (t) => {
  const id = IDS[2], original = database.write;
  let walletCalls = 0;
  t.mock.method(wallet, "adjustCharacterBalanceAsync", async () => { walletCalls += 1; return { success: true }; });
  t.mock.method(database, "write", function (table, p, ...args) {
    if (table === "corporationGoals" && p === `/goalsByID/${id}`) return { success: false, errorMsg: "CONTROLLED_INTENT_SAVE_REFUSAL" };
    return original.call(this, table, p, ...args);
  });
  await assert.rejects(funding.redeemAsync(id, MEMBER), { code: "CORP_GOAL_WRITE_FAILED" });
  assert.equal(walletCalls, 0);
  flush();
  assert.equal(savedGoal(id).contributors[MEMBER].rewardRedeemed, 0);
});

test("#549 a refused paid-state save keeps the existing wallet key for retry and sends no early notice", async (t) => {
  const id = IDS[3], original = database.write, keys = [], paid = new Set();
  let rejectFinal = true, balance = 0, notices = 0;
  t.mock.method(wallet, "adjustCharacterBalanceAsync", async (_id, amount, journal) => {
    keys.push(journal.idempotencyKey);
    if (!paid.has(journal.idempotencyKey)) { paid.add(journal.idempotencyKey); balance += amount; }
    return { success: true };
  });
  t.mock.method(goalNotices, "publishRedeemed", () => { notices += 1; });
  t.mock.method(database, "write", function (table, p, value, ...args) {
    if (rejectFinal && table === "corporationGoals" && p === `/goalsByID/${id}` && value.contributors[MEMBER].rewardRedeemed > 0) return { success: false, errorMsg: "CONTROLLED_FINAL_SAVE_REFUSAL" };
    return original.call(this, table, p, value, ...args);
  });
  await assert.rejects(funding.redeemAsync(id, MEMBER), { code: "CORP_GOAL_WRITE_FAILED" });
  flush();
  const pending = savedGoal(id);
  assert.ok(pending.funding.claimIntents[MEMBER]);
  assert.equal(pending.contributors[MEMBER].rewardRedeemed, 0);
  assert.equal(notices, 0);
  rejectFinal = false;
  assert.equal((await funding.redeemAsync(id, MEMBER)).success, true);
  flush();
  assert.equal(keys.length, 2);
  assert.equal(keys[0], keys[1]);
  assert.equal(balance, 2, "a keyed wallet boundary accepts the intent once");
  assert.equal(savedGoal(id).contributors[MEMBER].rewardRedeemed, 2);
  assert.equal(notices, 1);
});

after(async () => {
  flush();
  await database.shutdown();
  require("../src/gameStore/sqliteStore").close();
});
