"use strict";

const isolation = require("./helpers/testEnv")({ durableFenceQueue: true });
const { test, after } = require("node:test"), assert = require("node:assert/strict");
const database = require("../src/gameStore");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { manufactureItem, deliverItem } = require("../tests/helpers/playerCorp/goalConfig");
const { listProjectGoals } = require("../src/_secondary/playerCorporations/planner/projectGoals");
const { createProjectProgress } = require("../src/_secondary/playerCorporations/jobs/projectProgress");
const planning = createTableRepository("service:playerCorporations", { strict: true });
const goalRepo = createTableRepository("service:corporation", { strict: true });
const CORP = 98000001, MEMBER = 90000001, TYPE = 587;
const ids = Array.from({ length: 32 }, (_, i) => `${(i + 1).toString(16).padStart(8, "0")}-4f50-4162-8374-95a6b7c8d9e0`);
for (const [i, goalID] of ids.entries()) assert.equal(goalRepo.write("corporationGoals", `/goalsByID/${goalID}`, {
  goalID, corporationID: CORP, createdByCharacterID: MEMBER, createdAtMs: 1000, name: "Project recovery",
  desiredProgress: i === 1 ? 2 : 100, currentProgress: 0, state: 1,
  contributionConfig: manufactureItem([TYPE]), contributors: {},
}).success, true);
assert.equal(planning.write("playerCorpPlanning", "/", { progress: {} }).success, true);
const goals = require("../src/services/corporation/corpGoalsState");
const delay = () => new Promise(resolve => setTimeout(resolve, 5));
const key = id => `made:v2:${id}`;
const point = id => `/progress/${CORP}/${encodeURIComponent(key(id))}`;
const goalSQL = id => database.readPersisted("corporationGoals", `/goalsByID/${id}`);
const planSQL = id => planning.readPersisted("playerCorpPlanning", point(id));
const planNow = id => planning.read("playerCorpPlanning", point(id));
const job = (goalID, jobID, units = 2) => ({ key: `${goalID}/${TYPE}#0`, goalID,
  nodeKey: `${goalID}/${TYPE}`, typeID: TYPE, jobID, units, deliveryReceiptID: `native-delivery-${jobID}` });
const request = work => ({ corporationID: CORP, characterID: MEMBER, job: work });
async function until(read, ready, label) {
  const end = Date.now() + 10000;
  let last;
  while (Date.now() < end) { last = read(); if (ready(last)) return last; await delay(); }
  assert.fail(`${label}: ${JSON.stringify(last)}`);
}
async function persistGoal(id) {
  return until(() => { database.flushTableAsync("corporationGoals", { queue: true, syncFallback: false, budgeted: true }); return goalSQL(id); },
    result => result.success === true, "goal seed durable");
}
async function persistPlan(id, expected) {
  return until(() => { database.flushTableAsync("playerCorpPlanning", { queue: true, syncFallback: false, budgeted: true }); return planSQL(id); },
    result => result.success === true && (!expected || expected(result.data)), "planning point durable");
}
function setup(control = {}) {
  const notices = [], evidenceCalls = [], goalCalls = [];
  const deps = {
    goals: () => ({ ...goals, readGoalStatus: id => control.readGoalStatus ? control.readGoalStatus(id) : goals.readGoalStatus(id), recordGoalContribution: (...args) => {
      goalCalls.push(args);
      if (control.pause) throw Error("CONTROLLED_BEFORE_GOAL_CREDIT");
      return goals.recordGoalContribution(...args);
    } }),
    notices: () => ({ publishContributed: () => notices.push("contributed"),
      publishProgressed: () => notices.push("progressed"), publishCompleted: () => notices.push("completed") }),
    deliveries: () => ({}), itemStore: () => ({}), funding: () => ({ settleAsync: async () => ({ success: true }) }),
    listProjectGoals: corporationID => {
      const listed = listProjectGoals({ listGoals: goals.getGoalsForCorporation, corporationID, now: () => 1000 });
      if (control.listed) control.listed(listed);
      return listed;
    },
    getOffice: () => { throw Error("MANUFACTURING_MUST_NOT_NEED_OFFICE"); }, divisionFlags: () => [115],
    repo: planning, now: () => 1000,
    // Explicit injected source-proof boundary. These fixtures do not claim a
    // real installed/delivered Native industry job or inventory receipt.
    manufacturedEvidence: jobID => {
      evidenceCalls.push(jobID);
      if (control.evidence) return control.evidence(jobID);
      const work = control.jobs.get(jobID);
      return { success: true, found: true, durable: true, data: { jobID, ownerID: CORP, installerID: MEMBER,
        productTypeID: work.typeID, quantity: work.units, deliveryReceiptID: work.deliveryReceiptID } };
    },
  };
  return { progress: createProjectProgress(deps), fresh: () => createProjectProgress(deps), notices, evidenceCalls, goalCalls };
}
const complete = (progress, work) => until(() => progress.handoffManufactured(request(work)),
  result => result.status === "complete", "manufacturing complete");

test("A2 is interrupted after its durable intent; B3 and an independent manufacturing resume produce exactly5", async () => {
  assert.ok(process.env.NODE_TEST_CONTEXT, "normal Node test context is inherited");
  const a = job(ids[0], 801, 2), b = job(ids[0], 802, 3);
  const control = { pause: true, jobs: new Map([[801, a], [802, b]]) }, f = setup(control);
  await persistGoal(ids[0]);
  const held = await until(() => f.progress.handoffManufactured(request(a)), r => r.retryOwned === true, "A retry owned");
  assert.equal(held.status, "held");
  assert.equal(goalSQL(ids[0]).data.currentProgress, 0);
  control.pause = false;
  await complete(f.progress, b);
  assert.equal(goalSQL(ids[0]).data.currentProgress, 3);
  const fresh = f.fresh();
  await until(() => { fresh.resume(CORP); return goalSQL(ids[0]); }, r => r.data?.currentProgress === 5, "resume A");
  await complete(fresh, a);
  for (let i = 0; i < 3; i++) fresh.resume(CORP);
  assert.equal(goalSQL(ids[0]).data.currentProgress, 5);
  assert.equal(Object.keys(goalSQL(ids[0]).data.workReceipts).length, 2);
});

test("refused, missing and thrown initial intent writes retain industry retry ownership and accept no goal credit", async t => {
  const work = job(ids[2], 803), f = setup({ jobs: new Map([[803, work]]) });
  await persistGoal(ids[2]);
  const original = database.write;
  let mode = "false";
  const mock = t.mock.method(database, "write", function(table, p, ...args) {
    if (table === "playerCorpPlanning" && p === point(803)) {
      if (mode === "throw") throw Error("CONTROLLED_INTENT_THROW");
      return mode === "false" ? { success: false } : undefined;
    }
    return original.call(this, table, p, ...args);
  });
  try {
    for (mode of ["false", "missing", "throw"]) {
      const result = f.progress.handoffManufactured(request(work));
      assert.equal(result.status, "pending"); assert.equal(result.retryOwned, false);
      assert.equal(f.goalCalls.length, 0); assert.equal(goalSQL(ids[2]).data.currentProgress, 0);
      assert.equal(planNow(803).success, false);
    }
  } finally { mock.mock.restore(); }
});

test("actual held planning ACK prevents goal admission until the exact immutable intent is selected from SQL", async () => {
  const work = job(ids[3], 804), f = setup({ jobs: new Map([[804, work]]) });
  await persistGoal(ids[3]);
  const release = database.holdTableFlush("playerCorpPlanning");
  try {
    const result = f.progress.handoffManufactured(request(work));
    assert.equal(result.status, "pending"); assert.equal(result.retryOwned, false);
    assert.equal(planNow(804).success, true); assert.equal(planSQL(804).success, false);
    assert.equal(f.goalCalls.length, 0);
  } finally { release(); }
  await complete(f.progress, work);
  assert.equal(goalSQL(ids[3]).data.currentProgress, 2);
});

test("failed done write keeps the same durable receipt; completed goals replay before active filtering", async t => {
  const work = job(ids[1], 805), f = setup({ jobs: new Map([[805, work]]) });
  await persistGoal(ids[1]);
  const original = database.write;
  const mock = t.mock.method(database, "write", function(table, p, value, ...args) {
    if (table === "playerCorpPlanning" && p === point(805) && value.done === true) return { success: false, errorMsg: "CONTROLLED_DONE_REFUSAL" };
    return original.call(this, table, p, value, ...args);
  });
  try {
    const pending = await until(() => f.progress.handoffManufactured(request(work)), r => r.errorMsg === "PROJECT_MANUFACTURING_DONE_NOT_SAVED", "done refusal");
    assert.equal(pending.retryOwned, true); assert.equal(f.notices.length, 0);
    assert.equal(goalSQL(ids[1]).data.currentProgress, 2); assert.equal(planNow(805).data.done, false);
    assert.equal(goals.getGoal(ids[1]).state, goals.GOAL_STATE.COMPLETED);
  } finally { mock.mock.restore(); }
  const fresh = f.fresh(), done = await complete(fresh, work);
  assert.equal(done.credited, 2);
  const replay = fresh.handoffManufactured(request(work));
  assert.equal(replay.status, "complete"); assert.equal(replay.replayed, true); assert.equal(replay.credited, 2);
  assert.equal(fresh.creditManufactured(request(work)), 0, "numeric wrapper does not report a new credit for replay");
  assert.equal(goalSQL(ids[1]).data.currentProgress, 2);
  await persistPlan(805, row => row.done === true);
});

test("same durable jobID cannot retarget its project, batch, quantity or Native delivery identity", async () => {
  const work = job(ids[4], 806), f = setup({ jobs: new Map([[806, work]]) });
  await complete(f.progress, work);
  for (const changed of [job(ids[5], 806), { ...work, key: "changed/batch" }, { ...work, units: 3 }, { ...work, deliveryReceiptID: "another-native-receipt" }]) {
    const result = f.fresh().handoffManufactured(request(changed));
    assert.equal(result.status, "refused"); assert.equal(result.retryOwned, false);
  }
  assert.equal(goalSQL(ids[4]).data.currentProgress, 2);
  assert.equal(goals.getGoal(ids[5]).currentProgress, 0);
});

for (const done of [false, true]) test(`matching legacy v1 manufacturing done=${done} is left untouched, never credited, and frees its claim`, async () => {
  const work = job(ids[6], done ? 808 : 807), legacyKey = `made:${work.key}:${work.jobID}`.replace(/\//g, "_");
  const row = { key: legacyKey, goalID: work.goalID, characterID: MEMBER, units: 2, before: 0, done, atMs: 1000 };
  assert.equal(planning.write("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(legacyKey)}`, row).success, true);
  await until(() => { database.flushTableAsync("playerCorpPlanning", { queue: true, syncFallback: false, budgeted: true });
    return planning.readPersisted("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(legacyKey)}`); }, r => r.success, "legacy durable");
  const f = setup({ jobs: new Map([[work.jobID, work]]) });
  const held = f.progress.handoffManufactured(request(work));
  assert.equal(held.status, "irrelevant"); assert.equal(held.errorMsg, "PROJECT_MANUFACTURING_LEGACY_V1");
  assert.equal(held.retryOwned, false); assert.equal(planNow(work.jobID).success, false);
  for (const changed of [
    { ...work, goalID: null }, { ...work, nodeKey: "different/component" },
    { ...work, goalID: "stock:587", nodeKey: "stock:587/587" },
    { ...work, goalID: "ship:140000111", nodeKey: "ship:140000111/587" },
  ]) {
    const heldReplay = f.progress.handoffManufactured(request(changed));
    assert.equal(heldReplay.status, "irrelevant", "a legacy match is never admitted as v2 work");
    assert.equal(heldReplay.errorMsg, "PROJECT_MANUFACTURING_LEGACY_V1");
    assert.equal(heldReplay.retryOwned, false);
  }
  f.progress.resume(CORP);
  assert.deepEqual(planning.read("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(legacyKey)}`).data, row);
  assert.equal(f.evidenceCalls.length, 0); assert.equal(f.goalCalls.length, 0);
});

test("Native source failure/absence/pending and wrong output quantity/owner/receipt refuse before planning", async () => {
  const work = job(ids[7], 809), control = { jobs: new Map([[809, work]]) }, f = setup(control);
  const healthy = { jobID: 809, ownerID: CORP, installerID: MEMBER, productTypeID: TYPE, quantity: 2, deliveryReceiptID: work.deliveryReceiptID };
  const cases = [
    [{ success: false, errorMsg: "SOURCE_READ_ERROR" }, "SOURCE_READ_ERROR"],
    [{ success: true, found: false }, "PROJECT_MANUFACTURED_EVIDENCE_ABSENT"],
    [{ success: true, found: true, durable: false, data: healthy }, "PROJECT_MANUFACTURED_EVIDENCE_PENDING"],
    ...[{ quantity: 3 }, { ownerID: CORP + 1 }, { installerID: MEMBER + 1 }, { deliveryReceiptID: "changed" }]
      .map(patch => [{ success: true, found: true, durable: true, data: { ...healthy, ...patch } }, "PROJECT_MANUFACTURED_EVIDENCE_CONFLICT"]),
  ];
  for (const [answer, error] of cases) {
    control.evidence = () => answer;
    const result = f.progress.handoffManufactured(request(work));
    assert.equal(result.status, "held"); assert.equal(result.errorMsg, error); assert.equal(result.retryOwned, false);
    assert.equal(planNow(809).success, false); assert.equal(f.goalCalls.length, 0);
  }
});

test("failed selected planning read is unknown, not fresh absence", async t => {
  const work = job(ids[8], 810), f = setup({ jobs: new Map([[810, work]]) });
  const original = database.readPersisted;
  const mock = t.mock.method(database, "readPersisted", function(table, p, ...args) {
    if (table === "playerCorpPlanning" && p === point(810)) return { success: false, errorMsg: "CONTROLLED_READ_ERROR", data: null };
    return original.call(this, table, p, ...args);
  });
  try {
    const result = f.progress.handoffManufactured(request(work));
    assert.equal(result.status, "held"); assert.equal(result.errorMsg, "CONTROLLED_READ_ERROR");
    assert.equal(result.retryOwned, false); assert.equal(planNow(810).success, false);
  } finally { mock.mock.restore(); }
});

test("durable intent and goal receipt can complete beside unrelated dirty planning C without any sync fence", async t => {
  const work = job(ids[9], 811), control = { pause: true, jobs: new Map([[811, work]]) }, f = setup(control);
  await until(() => f.progress.handoffManufactured(request(work)), r => r.retryOwned, "retry owner durable");
  const held = database.holdTableFlush("playerCorpPlanning");
  let syncCalls = 0;
  const sync = t.mock.method(database, "flushTableSync", () => { syncCalls += 1; throw Error("NO_SYNC_FENCE"); });
  try {
    assert.equal(planning.write("playerCorpPlanning", `/progress/${CORP}/unrelated-C`, { key: "unrelated-C", fixture: true }).success, true);
    control.pause = false;
    const result = await complete(f.progress, work);
    assert.equal(result.retryOwned, true); assert.equal(goalSQL(ids[9]).data.currentProgress, 2);
    assert.equal(planning.readPersisted("playerCorpPlanning", `/progress/${CORP}/unrelated-C`).success, false);
    assert.equal(planSQL(811).data.done, false, "only the immutable intent, not every later row, had to be durable");
    assert.equal(syncCalls, 0);
  } finally { held(); sync.mock.restore(); }
});

test("funding-held and subsequently missing-goal intents retain their original durable retry ownership", async () => {
  const work = job(ids[10], 812), control = { jobs: new Map([[812, work]]) }, f = setup(control);
  // This is a fixture goal funding state, not a successful wallet reservation.
  goals.updateGoalState(ids[10], goal => ({ ...goal, funding: { state: "reserving" } }));
  const held = await until(() => f.progress.handoffManufactured(request(work)), r => r.retryOwned, "funding held");
  assert.equal(held.status, "held"); assert.equal(held.errorMsg, "GOAL_FUNDING_RESERVING");
  for (let i = 0; i < 4; i++) f.progress.handoffManufactured(request(work));
  assert.equal(f.progress.stats().held, 1, "one cumulative funding hold, not one per poll");
  assert.equal(goalSQL(ids[10]).data.currentProgress, 0);
  goals.removeGoal(ids[10]);
  const missing = f.fresh().handoffManufactured(request(work));
  assert.equal(missing.status, "held"); assert.equal(missing.retryOwned, true);
  assert.equal(missing.errorMsg, "PROJECT_MANUFACTURING_GOAL_MISSING");
  assert.equal(planNow(812).data.done, false); assert.deepEqual(planNow(812).data.intent, planSQL(812).data.intent);
});

test("irrelevant jobs are explicit, but an existing project identity cannot become irrelevant", async () => {
  const work = job(ids[11], 813), f = setup({ jobs: new Map([[813, work]]) });
  assert.equal(f.progress.handoffManufactured(request({ ...work, jobID: 814, goalID: null })).status, "irrelevant");
  await complete(f.progress, work);
  assert.equal(f.progress.handoffManufactured(request({ ...work, goalID: null })).status, "refused");
});

test("manufacturing-only resume ignores pending delivery rows and never asks for an office or courier", async () => {
  const work = job(ids[12], 815), control = { pause: true, jobs: new Map([[815, work]]) }, f = setup(control);
  await until(() => f.progress.handoffManufactured(request(work)), r => r.retryOwned, "manufacturing intent durable");
  const delivery = { key: "deliver:pending-fixture", goalID: ids[13], characterID: MEMBER,
    typeID: TYPE, units: 1, itemID: 12345, locationID: 67890, before: 0, atMs: 1000 };
  assert.equal(planning.write("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(delivery.key)}`, delivery).success, true);
  control.pause = false;
  const fresh = f.fresh();
  await until(() => { fresh.resumeManufactured(CORP); return goalSQL(ids[12]); }, r => r.data?.currentProgress === 2, "manufacturing-only resume");
  assert.deepEqual(planning.read("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(delivery.key)}`).data, delivery);
  assert.equal(goalSQL(ids[12]).data.currentProgress, 2);
});


for (const inverse of [false, true]) test(`legacy identity is conservative when path and DTO disagree: inverse=${inverse}`, async () => {
  const work = job(ids[14], inverse ? 817 : 816), matching = `made:${work.key}:${work.jobID}`.replace(/\//g, "_");
  const other = "made:another-batch:999999", storedKey = inverse ? other : matching;
  const row = { key: inverse ? matching : other, done: false, before: 0 };
  const location = `/progress/${CORP}/${encodeURIComponent(storedKey)}`;
  assert.equal(planning.write("playerCorpPlanning", location, row).success, true);
  const f = setup({ jobs: new Map([[work.jobID, work]]) });
  const held = f.progress.handoffManufactured(request(work));
  assert.equal(held.errorMsg, "PROJECT_MANUFACTURING_LEGACY_V1"); assert.equal(held.status, "irrelevant");
  assert.equal(held.retryOwned, false);
  assert.deepEqual(planning.read("playerCorpPlanning", location).data, row);
  assert.equal(planNow(work.jobID).success, false);
  assert.equal(f.goalCalls.length, 0);
});

test("canonical polls avoid group-history enumeration beside 1000 unrelated rows", async t => {
  const work = job(ids[15], 818), f = setup({ jobs: new Map([[818, work]]) });
  for (let i = 0; i < 1000; i++) assert.equal(planning.write("playerCorpPlanning", `/progress/${CORP}/unrelated-${i}`,
    { key: `made:unrelated:${10000 + i}`, done: true }).success, true);
  const grouped = [];
  for (const method of ["read", "readPersisted"]) {
    const original = database[method];
    t.mock.method(database, method, function(table, p, ...args) {
      if (table === "playerCorpPlanning" && p === `/progress/${CORP}`) grouped.push(method);
      return original.call(this, table, p, ...args);
    });
  }
  await complete(f.progress, work);
  assert.equal(grouped.length, 2, "one current and one saved group selection at first admission");
  for (let i = 0; i < 8; i++) {
    assert.equal(f.fresh().handoffManufactured(request(work)).replayed, true);
    assert.equal(goalSQL(ids[15]).data.currentProgress, 2);
  }
  assert.equal(grouped.length, 2, "no repeated full-group legacy walk on canonical replay");
  // Point selections still parse the corporation's stored JSON row. This
  // deterministic check proves avoided enumeration, not constant-time storage.
});

test("worker-style request without a recipe quantity locks the delivered Native manifest", async () => {
  const work = job(ids[16], 819, 7), f = setup({ jobs: new Map([[819, work]]) });
  const input = { ...work }; delete input.units; delete input.deliveryReceiptID;
  await complete(f.progress, input);
  assert.equal(planNow(819).data.intent.units, 7);
  assert.equal(planNow(819).data.intent.native.deliveryReceiptID, work.deliveryReceiptID);
  assert.equal(goalSQL(ids[16]).data.currentProgress, 7);
  assert.equal(f.fresh().handoffManufactured(request(input)).replayed, true);
});

test("explicit planner stock/ship/fuel namespaces remain non-project work without guessing missing goals", () => {
  const f = setup({ jobs: new Map() });
  for (const goalID of ["stock:600", "ship:90000001", "ammo", "fuel"]) {
    const work = job(goalID, 820);
    assert.equal(f.progress.handoffManufactured(request(work)).status, "irrelevant");
  }
  const missing = f.progress.handoffManufactured(request(job(ids[17], 821)));
  assert.notEqual(missing.status, "irrelevant");
  assert.equal(missing.retryOwned, false);
});

test("a reentrant held-state write cannot acknowledge an intent that was replaced meanwhile", async t => {
  const work = job(ids[18], 822), f = setup({ jobs: new Map([[822, work]]) });
  goals.updateGoalState(ids[18], goal => ({ ...goal, funding: { state: "reserving" } }));
  const original = database.write;
  const mock = t.mock.method(database, "write", function(table, p, value, ...args) {
    const result = original.call(this, table, p, value, ...args);
    if (table === "playerCorpPlanning" && p === point(822) && value && value.held) {
      original.call(this, table, p, { ...value, intent: { ...value.intent, jobKey: "reentrant/replacement" } });
    }
    return result;
  });
  try {
    const answer = await until(() => f.progress.handoffManufactured(request(work)),
      result => result.status !== "pending", "funding hold callback");
    assert.equal(answer.retryOwned, false, "industry retains ownership when the immutable intent changed");
    assert.equal(planNow(822).data.intent.jobKey, "reentrant/replacement");
    assert.equal(goalSQL(ids[18]).data.currentProgress, 0);
  } finally { mock.mock.restore(); }
});

test("a refused done ACK that reenters and replaces intent retains the industry claim", async t => {
  const work = job(ids[19], 823), f = setup({ jobs: new Map([[823, work]]) });
  const original = database.write;
  const mock = t.mock.method(database, "write", function(table, p, value, ...args) {
    if (table === "playerCorpPlanning" && p === point(823) && value && value.done) {
      original.call(this, table, p, { ...value, intent: { ...value.intent, jobKey: "refused/replacement" } });
      return { success: false, errorMsg: "CONTROLLED_DONE_REPLACEMENT" };
    }
    return original.call(this, table, p, value, ...args);
  });
  try {
    const answer = await until(() => f.progress.handoffManufactured(request(work)),
      result => result.status === "held" && !result.retryOwned, "refused done ownership");
    assert.equal(answer.retryOwned, false);
    assert.equal(planNow(823).data.intent.jobKey, "refused/replacement");
    assert.equal(goalSQL(ids[19]).data.currentProgress, 2, "accepted work is retained, never re-credited");
  } finally { mock.mock.restore(); }
});


for (const boundary of ["namespace-read", "deliver-list"]) test(`first-admission irrelevance cannot release after planning ownership changes: ${boundary}`, t => {
  const work = job(ids[boundary === "namespace-read" ? 20 : 21], boundary === "namespace-read" ? 824 : 825);
  const replacement = { key: key(work.jobID), owner: "reentrant-owner" };
  const control = { jobs: new Map([[work.jobID, work]]) };
  if (boundary === "deliver-list") {
    goals.updateGoalState(work.goalID, goal => ({ ...goal, contributionConfig: deliverItem([TYPE]) }));
    control.listed = listed => {
      assert.equal(listed.find(row => row.goalID === work.goalID).kind, "deliver");
      assert.equal(planning.write("playerCorpPlanning", point(work.jobID), replacement).success, true);
    };
  } else {
    work.goalID = "stock:587"; work.nodeKey = "stock:587/587";
    const original = database.read;
    t.mock.method(database, "read", function(table, p, ...args) {
      const result = original.call(this, table, p, ...args);
      if (table === "playerCorpPlanning" && p === `/progress/${CORP}`) {
        assert.equal(planning.write("playerCorpPlanning", point(work.jobID), replacement).success, true);
      }
      return result;
    });
  }
  const f = setup(control), result = f.progress.handoffManufactured(request(work));
  assert.notEqual(result.status, "irrelevant", "only a current first-admission snapshot can release non-project work");
  assert.equal(result.retryOwned, false);
  assert.deepEqual(planNow(work.jobID).data, replacement, "the retry does not overwrite the new owner");
  assert.equal(f.goalCalls.length, 0);
});


test("a late first handoff after B completed the project records A's durable zero outcome", async () => {
  const id = ids[22], a = job(id, 826, 2), b = job(id, 827, 3);
  goals.updateGoalState(id, goal => ({ ...goal, desiredProgress: 3 }));
  const f = setup({ jobs: new Map([[826, a], [827, b]]) });
  await complete(f.progress, b);
  assert.equal(goalSQL(id).data.currentProgress, 3);
  assert.equal(goals.getGoal(id).state, goals.GOAL_STATE.COMPLETED);
  assert.equal(planNow(826).success, false, "A has never handed off an intent");
  const noticeCount = f.notices.length;
  const first = f.progress.handoffManufactured(request(a));
  assert.notEqual(first.errorMsg, "PROJECT_MANUFACTURING_GOAL_NOT_LISTED", "the completed target remains identifiable");
  const done = await complete(f.progress, a);
  assert.equal(done.credited, 0); assert.equal(done.retryOwned, true);
  const saved = goalSQL(id).data;
  assert.equal(saved.currentProgress, 3);
  assert.equal(Object.keys(saved.workReceipts).length, 2, "B3 and A0 each have an explicit atomic owner receipt");
  assert.equal(saved.contributors[MEMBER].progress, 3);
  assert.equal(f.notices.length, noticeCount, "zero work neither contributes nor announces completion again");
  const replay = f.fresh().handoffManufactured(request(a));
  assert.equal(replay.replayed, true); assert.equal(replay.credited, 0);
  assert.equal(f.progress.handoffManufactured(request({ ...a, goalID: ids[23], nodeKey: `${ids[23]}/${TYPE}` })).status, "refused");
});

for (const [offset, state] of [[23, goals.GOAL_STATE.CLOSED], [24, goals.GOAL_STATE.EXPIRED]]) {
  test(`first admission never uses the completed fallback for goal state ${state}`, () => {
    const work = job(ids[offset], 828 + offset);
    goals.updateGoalState(work.goalID, goal => ({ ...goal, state }));
    const f = setup({ jobs: new Map([[work.jobID, work]]) }), held = f.progress.handoffManufactured(request(work));
    // Closed or expired: no credit, and the delivered claim is freed.
    assert.equal(held.status, "irrelevant"); assert.equal(held.errorMsg, "PROJECT_MANUFACTURING_GOAL_GONE");
    assert.equal(held.retryOwned, false);
    assert.equal(planNow(work.jobID).success, false); assert.equal(f.goalCalls.length, 0);
  });
}

test("completed-target lookup cannot assign wrong-type, foreign, deleted or unavailable goals", () => {
  const cases = [
    { offset: 25, patch: { contributionConfig: manufactureItem([TYPE + 1]) } },
    { offset: 26, patch: { corporationID: CORP + 1 } },
    { offset: 27, remove: true },
    { offset: 28, unavailable: true },
  ];
  for (const control of cases) {
    const work = job(ids[control.offset], 900 + control.offset);
    goals.updateGoalState(work.goalID, goal => ({ ...goal, state: goals.GOAL_STATE.COMPLETED, currentProgress: 100, ...(control.patch || {}) }));
    if (control.remove) goals.removeGoal(work.goalID);
    const f = setup({ jobs: new Map([[work.jobID, work]]), ...(control.unavailable ? {
      readGoalStatus: () => ({ success: false, errorMsg: "CONTROLLED_COMPLETED_GOAL_READ_ERROR" }),
    } : {}) });
    const held = f.progress.handoffManufactured(request(work));
    assert.notEqual(held.status, "complete");
    // A deleted project of this corp takes no credit and frees the claim; the
    // others are not provably gone and keep it.
    assert.equal(held.status === "irrelevant", control.remove === true, JSON.stringify(held));
    if (control.remove) assert.equal(held.errorMsg, "PROJECT_MANUFACTURING_GOAL_GONE");
    if (control.unavailable) assert.equal(held.errorMsg, "CONTROLLED_COMPLETED_GOAL_READ_ERROR");
    assert.equal(held.retryOwned, false); assert.equal(planNow(work.jobID).success, false);
    assert.equal(f.goalCalls.length, 0);
  }
});

test("completed-target fallback rechecks planning ownership after the goal read", () => {
  const work = job(ids[29], 929), replacement = { key: key(929), owner: "completed-read-reentry" };
  goals.updateGoalState(work.goalID, goal => ({ ...goal, state: goals.GOAL_STATE.COMPLETED, currentProgress: 100 }));
  const f = setup({ jobs: new Map([[929, work]]), readGoalStatus(id) {
    const actual = goals.readGoalStatus(id);
    planning.write("playerCorpPlanning", point(929), replacement);
    return actual;
  } });
  const held = f.progress.handoffManufactured(request(work));
  assert.equal(held.retryOwned, false); assert.notEqual(held.status, "irrelevant");
  assert.deepEqual(planNow(929).data, replacement);
  assert.equal(f.goalCalls.length, 0);
});

test("a completed Deliver Item target still needs no automatic manufacturing credit", () => {
  const work = job(ids[30], 930);
  goals.updateGoalState(work.goalID, goal => ({ ...goal, state: goals.GOAL_STATE.COMPLETED, currentProgress: 100, contributionConfig: deliverItem([TYPE]) }));
  const f = setup({ jobs: new Map([[930, work]]) }), result = f.progress.handoffManufactured(request(work));
  assert.equal(result.status, "irrelevant"); assert.equal(result.retryOwned, false);
  assert.equal(f.goalCalls.length, 0); assert.equal(planNow(930).success, false);
});

after(async () => {
  // Owning asynchronous teardown, before the normal attested fixture cleanup.
  await database.shutdown();
  require("../src/gameStore/sqliteStore").close();
});
