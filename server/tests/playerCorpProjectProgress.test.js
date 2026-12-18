"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createProjectProgress, FLAG_PROJECTS } = require("../src/_secondary/playerCorporations/jobs/projectProgress");

const CORP = 98000001;
const MEMBER = 2129000114;
const OFFICE = { officeID: 500, officeFolderID: 501, itemID: 502, stationID: 60003760 };

function memRepo() {
  const rows = {};
  let revision = 0;
  const read = (table, path) => {
    if (rows[path] !== undefined) return { success: true, data: structuredClone(rows[path]) };
    const data = {};
    for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = structuredClone(value);
    return Object.keys(data).length || path.split("/").length === 3 ? { success: true, data } : { success: false, errorMsg: "ENTRY_NOT_FOUND" };
  };
  return {
    rows,
    read, readPersisted: read,
    getTableMutationRevision: () => revision,
    flushTableAsync: () => ({ success: true }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); revision += 1; return { success: true }; },
    remove: (table, path) => { delete rows[path]; revision += 1; return { success: true }; },
  };
}

function world({ goals: goalList, repo = memRepo() }) {
  const raw = {
    goals: Object.fromEntries(goalList.map((goal) => [goal.goalID, { corporationID: CORP, goalID: goal.goalID, contributors: {}, currentProgress: 0, desired: goal.quantity, funding: goal.funding || null }])),
    items: {
      1: { itemID: 1, typeID: 600, quantity: 3, singleton: 0, categoryID: 6, flagID: 117, locationID: 500, ownerID: CORP },
      2: { itemID: 2, typeID: 600, quantity: 1, singleton: 1, categoryID: 6, flagID: 117, locationID: 500, ownerID: CORP }, // assembled
      3: { itemID: 3, typeID: 600, quantity: 5, singleton: 0, categoryID: 6, flagID: 4, locationID: 500, ownerID: CORP }, // not a division
    },
    moves: [],
    notices: [],
    settled: [],
    receipts: new Set(),
  };
  const accepted = new Map();
  const credit = (goalID, characterID, units, options = {}) => {
    const workKey = options.work && options.work.key;
    if (workKey && accepted.has(workKey)) return structuredClone(accepted.get(workKey));
    const goal = raw.goals[goalID];
    if (workKey && goal.funding && goal.funding.state === "reserving") return { success: false, errorMsg: "GOAL_FUNDING_RESERVING" };
    const credited = Math.min(units, goal.desired - goal.currentProgress);
    const previousProgress = goal.currentProgress;
    goal.currentProgress += credited;
    const key = String(characterID);
    goal.contributors[key] = { progress: ((goal.contributors[key] || {}).progress || 0) + credited };
    const result = { success: true, data: { goal, credited, previousProgress, currentProgress: goal.currentProgress, completed: goal.currentProgress >= goal.desired, durable: true } };
    if (workKey) accepted.set(workKey, structuredClone(result));
    return result;
  };
  const progress = createProjectProgress({
    // Explicit immediate-durable proof fixture; real SQL/native checks live in
    // playerCorpProjectRecovery and industryManufacturingEvidence.
    manufacturedEvidence: jobID => ({ success: true, found: true, durable: true, data: {
      jobID, ownerID: CORP, installerID: MEMBER, productTypeID: jobID === 82 ? 601 : 600,
      quantity: [78, 79].includes(jobID) ? 2 : 1, deliveryReceiptID: `native-${jobID}`,
    } }),
    goals: () => ({ getGoal: (goalID) => raw.goals[goalID] || null, recordGoalContribution: credit }),
    notices: () => ({
      publishContributed: () => raw.notices.push("contributed"),
      publishProgressed: () => raw.notices.push("progressed"),
      publishCompleted: () => raw.notices.push("completed"),
    }),
    funding: () => ({ settleAsync: async (goalID) => { raw.settled.push(goalID); return { success: true }; } }),
    deliveries: () => ({
      getAcceptableQuantity: (corporationID, characterID, office, typeID) => goalList
        .filter((goal) => goal.kind === "deliver" && goal.typeID === typeID)
        .reduce((sum, goal) => sum + raw.goals[goal.goalID].desired - raw.goals[goal.goalID].currentProgress, 0),
      assertGoalDelivery: ({ item }) => {
        if (item.singleton === 1) throw new Error("CannotMoveTypeToGoalDeliveries");
      },
      creditGoalDelivery: ({ characterID, typeID, quantity }) => {
        const goal = goalList.find((entry) => entry.kind === "deliver" && entry.typeID === typeID);
        raw.notices.push("delivered");
        return credit(goal.goalID, characterID, quantity).data.credited;
      },
    }),
    itemStore: () => ({
      listContainerItems: (ownerID, locationID) => (locationID === 500 ? Object.values(raw.items) : []),
      moveItemToLocationIdempotent: (itemID, locationID, flagID, quantity, options) => {
        if (raw.receipts.has(options.receiptKey)) return { success: true, replayed: true };
        raw.receipts.add(options.receiptKey);
        raw.moves.push({ itemID, locationID, flagID, quantity });
        return { success: true };
      },
    }),
    listProjectGoals: () => goalList,
    getOffice: () => OFFICE,
    divisionFlags: () => [115, 116, 117, 118, 119, 120, 121],
    repo,
    now: () => 1000,
  });
  return { raw, progress, repo };
}

test("Deliver item projects: packaged units in the divisions go to the Projects hangar, credited to the member", () => {
  const { raw, progress } = world({ goals: [{ goalID: "g1", kind: "deliver", typeID: 600, quantity: 2 }] });
  assert.equal(progress.deliverForProjects({ corporationID: CORP, characterID: MEMBER }), 2);
  assert.deepEqual(raw.moves, [{ itemID: 1, locationID: 500, flagID: FLAG_PROJECTS, quantity: 2 }]);
  assert.equal(raw.goals.g1.contributors[MEMBER].progress, 2);
  assert.deepEqual(raw.notices, ["delivered"]);
  // Nothing left to deliver.
  assert.equal(progress.deliverForProjects({ corporationID: CORP, characterID: MEMBER }), 0);
});

test("Manufacture projects: the job that built the project's type credits it once, with notices", () => {
  const { raw, progress } = world({ goals: [{ goalID: "g2", kind: "manufacture", typeID: 600, quantity: 10 }] });
  const job = { key: "g2/600#0", goalID: "g2", nodeKey: "g2/600", typeID: 600, units: 1, jobID: 77 };
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job }), 1);
  assert.deepEqual(raw.notices, ["contributed", "progressed"]);
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job }), 0, "credited once");
  // A component for the project, or another goal's job, is not the project's progress.
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job: { ...job, key: "g2/600.500#0", nodeKey: "g2/600.500", typeID: 500 } }), 0);
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job: { ...job, goalID: "stock:600", nodeKey: "stock:600/600" } }), 0);
  assert.equal(raw.goals.g2.currentProgress, 1);
});

test("a delivery a restart cut off is finished: the keyed move replays, then the credit", () => {
  const repo = memRepo();
  const { raw, progress } = world({ goals: [{ goalID: "g1", kind: "deliver", typeID: 600, quantity: 2 }], repo });
  // Saved and moved before the restart; never credited.
  const record = { key: "deliver:g1:1:2:2129000114:5", goalID: "g1", typeID: 600, characterID: MEMBER, units: 2, itemID: 1, locationID: 500, before: 0 };
  repo.write("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(record.key)}`, record);
  raw.receipts.add(`playerCorp:project:${record.key}`);
  assert.equal(progress.resume(CORP), 1);
  assert.deepEqual(raw.moves, [], "the move is not made twice");
  assert.equal(raw.goals.g1.contributors[MEMBER].progress, 2);
  assert.equal(progress.resume(CORP), 0, "closed");
  // Already credited before the restart: closed without a second credit.
  const again = world({ goals: [{ goalID: "g1", kind: "deliver", typeID: 600, quantity: 4 }], repo: memRepo() });
  again.raw.goals.g1.contributors[MEMBER] = { progress: 2 };
  again.repo.write("playerCorpPlanning", `/progress/${CORP}/deliver-x`, { ...record, key: "deliver:x" });
  assert.equal(again.progress.resume(CORP), 0);
  assert.equal(again.raw.notices.length, 0);
});

test("Manufacture projects: a credit is held while the project's reward ISK is reserving, then given", () => {
  const { raw, progress } = world({ goals: [{ goalID: "g3", kind: "manufacture", typeID: 600, quantity: 10, funding: { state: "reserving" } }] });
  const job = { key: "g3/600#0", goalID: "g3", nodeKey: "g3/600", typeID: 600, units: 2, jobID: 78 };
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job }), 0, "held");
  assert.equal(raw.goals.g3.currentProgress, 0);
  assert.deepEqual(raw.notices, []);
  assert.equal(progress.resume(CORP), 0, "still reserving: still held");
  assert.equal(raw.goals.g3.currentProgress, 0);
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job }), 0, "the job again is not a second hold");
  assert.equal(progress.stats().held, 1);

  // Another delivery to the goal while held does not close the held credit.
  raw.goals.g3.funding.state = "funded";
  raw.goals.g3.contributors[MEMBER] = { progress: 1 };
  raw.goals.g3.currentProgress = 1;
  assert.equal(progress.resume(CORP), 1);
  assert.equal(raw.goals.g3.contributors[MEMBER].progress, 3);
  assert.deepEqual(raw.notices, ["contributed", "progressed"]);
  assert.equal(progress.resume(CORP), 0, "closed");
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job }), 0, "credited once");
  assert.equal(raw.goals.g3.contributors[MEMBER].progress, 3);
});

test("Manufacture projects: a held credit for a project deleted meanwhile retains its immutable retry intent", () => {
  const { raw, progress, repo } = world({ goals: [{ goalID: "g4", kind: "manufacture", typeID: 600, quantity: 10, funding: { state: "reserving" } }] });
  const job = { key: "g4/600#0", goalID: "g4", nodeKey: "g4/600", typeID: 600, units: 2, jobID: 79 };
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job }), 0);
  delete raw.goals.g4;
  assert.equal(progress.resume(CORP), 0);
  const held = Object.values(repo.rows)[0];
  assert.equal(held.done, false, "missing goals cannot erase accepted retry ownership");
  assert.equal(held.intent.goalID, "g4");
});

test("Manufacture projects: completing a funded project settles its funding", async () => {
  const { raw, progress } = world({ goals: [
    { goalID: "g5", kind: "manufacture", typeID: 600, quantity: 2, funding: { state: "funded" } },
    { goalID: "g6", kind: "manufacture", typeID: 601, quantity: 1 },
  ] });
  const job = { key: "g5/600#0", goalID: "g5", nodeKey: "g5/600", typeID: 600, units: 1, jobID: 80 };
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job }), 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(raw.settled, [], "not complete: not settled");
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job: { ...job, key: "g5/600#1", jobID: 81 } }), 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(raw.notices, ["contributed", "progressed", "contributed", "progressed", "completed"]);
  assert.deepEqual(raw.settled, ["g5"]);
  // An unfunded project completes without a settlement.
  assert.equal(progress.creditManufactured({ corporationID: CORP, characterID: MEMBER, job: { key: "g6/601#0", goalID: "g6", nodeKey: "g6/601", typeID: 601, units: 1, jobID: 82 } }), 1);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(raw.settled, ["g5"]);
});
