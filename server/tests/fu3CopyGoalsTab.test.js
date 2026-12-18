"use strict";

require("./helpers/testEnv")();

// Owner request (2 Dec): a Copying tab in the corp work queue that lists the
// blueprint ORIGINALS in the research centers, lets the CEO set a goal of
// copies per blueprint per center, and copies until the goal. Owner decisions
// (2 Dec afternoon): the goal is numeric only with a short description beside
// it, per research center, DEFAULT 10 so copies are produced straight away;
// goal jobs also go on the Jobs tab, and a goal copy's runs are the largest
// waiting batch, else the blueprint's max runs, cut to a 24 h job.
// Owner rule (7 Dec): the goal is met by the copies the corp holds ANYWHERE
// plus the copies in progress, not by one center's alone; the page shows that
// corp-wide count on every row.
//
// R1 set/get round trip through the store and the tab row; R2 the refusals;
// R3-R8 the job board's goal pass (one job, goal reached, pile untouched, the
// strict cap, the corp-wide count, one pile with the build copies); R9 the
// control row (goal 0 = the old board, byte for byte); R10 a busy original;
// R11 a type that cannot be copied; R12 the store's row group; R13 the window
// tab (CEO and member, the hint under the field, pressing it sends SetCopyGoal).
// R17 (review 26 finding 1): goal 0 is stored and switches copying off;
// R18 (finding 3): a set goal shows in the next Copying read; R19 (finding 4):
// a failed goals read is not cached as none and refuses the write.
// F2 (final review 91): the shortfall hint stays while the copy runs (every
// claim stage); F-RV2-1: a both center whose original is busy says so.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const { deriveBoard } = require("../src/_secondary/playerCorporations/jobs/jobBoard");
const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { buildPlan } = require("../src/_secondary/playerCorporations/planner");
const { createPlanning, setActivePlanning } = require("../src/_secondary/playerCorporations/planner/planningRuntime");
const { buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");
const { rowGroupsFor } = require("../src/gameStore/sqliteStore");
const { manufactureItem } = require("./helpers/playerCorp/goalConfig");

const CORP = 98000001;
const CEO = 90000001;
const HQ = 60003760;
const MFG = 60003761;
const SKILL = 3380;

// ---- the tiny item world of the job board tests ----
const NAMES = { 34: "Trit", 35: "Pye", 36: "Mex", 500: "Hull Plate", 600: "Testhull", 900: "Test Ammo", 700: "T2 item", 800: "No Copy" };
const MINERALS = new Set([34, 35, 36]);
const RECIPES = {
  500: { bp: 1500, per: 1, mats: [[34, 100], [35, 50]] },
  600: { bp: 1600, per: 1, mats: [[500, 4], [34, 1000], [36, 10]] },
  900: { bp: 1900, per: 100, mats: [[34, 30], [35, 10]] },
};
const staticData = Object.freeze({
  getBlueprintForProduct(typeID) {
    const recipe = RECIPES[typeID];
    if (!recipe) return null;
    return {
      blueprintTypeID: recipe.bp,
      activities: {
        manufacturing: {
          time: 600,
          materials: recipe.mats.map(([id, quantity]) => ({ typeID: id, quantity })),
          products: [{ typeID, quantity: recipe.per }],
          skills: [{ typeID: SKILL, level: 1 }],
        },
      },
    };
  },
  getType: (typeID) => (NAMES[typeID] ? { typeID, name: NAMES[typeID], groupID: 1, categoryID: 1 } : null),
  isMineral: (typeID) => MINERALS.has(typeID),
  isInventedBlueprint: () => false,
  outOfScopeReason: () => null,
});
const copyStatic = Object.freeze({
  ...staticData,
  getBlueprintForProduct(typeID) {
    const definition = staticData.getBlueprintForProduct(typeID);
    if (!definition) return null;
    return {
      ...definition,
      maxProductionLimit: typeID === 900 ? 50 : 10,
      activities: { ...definition.activities, copying: { time: 60, skills: [{ typeID: SKILL, level: 1 }] } },
    };
  },
});
const MEMBERS = [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } }];

// What the board asks about a goal's blueprint: copyFactsOf plus product/name.
const GOAL_FACTS = {
  1600: { productTypeID: 600, name: "Testhull", maxRuns: 10, perRun: 1, canCopy: true, skills: [{ typeID: SKILL, level: 1 }] },
  1500: { productTypeID: 500, name: "Hull Plate", maxRuns: 10, perRun: 1, canCopy: true, skills: [{ typeID: SKILL, level: 1 }] },
  1900: { productTypeID: 900, name: "Test Ammo", maxRuns: 50, perRun: 100, canCopy: true, skills: [{ typeID: SKILL, level: 1 }] },
  1800: { productTypeID: 800, name: "No Copy", maxRuns: 5, perRun: 1, canCopy: false, skills: [] },
};
const copyGoalFacts = (blueprintTypeID) => GOAL_FACTS[blueprintTypeID] || null;

function bp(itemID, typeID, { copy = false, runs = -1, me = 0, te = 0, inJob = false, stationID = 0 } = {}) {
  return {
    itemID, typeID, isCopy: copy, runs, materialEfficiency: me, timeEfficiency: te, inJob,
    ...(stationID ? { stationID } : {}),
  };
}

function goalBoard({ goals, blueprints = [], reservations = [], stations = null, plans = [], onHand = {} }) {
  return deriveBoard({
    plans, staticData: copyStatic, onHand, blueprints, reservations,
    copyGoals: goals, copyGoalFacts,
    ...(stations ? {
      stations,
      manufacturing: [stations[0].stationID],
      research: stations.map((station) => station.stationID),
    } : {}),
  });
}

// ---- R3-R8: the job board's goal pass ----

test("R3 goal 3 with no copies: one copy job of three, from the best-ME original, tagged copyGoal", () => {
  const out = goalBoard({
    goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 3 }],
    blueprints: [bp(801, 1600, { me: 2, te: 4 }), bp(802, 1600, { me: 10, te: 20 })],
  });
  const copies = out.jobs.filter((job) => job.kind === "copy");
  assert.equal(copies.length, 1, "exactly one goal copy job");
  assert.deepEqual([copies[0].runs, copies[0].licensedRuns, copies[0].blueprint.itemID], [3, 10, 802],
    "three copies from the best-ME original, the blueprint's max runs each");
  assert.deepEqual(copies[0].copyGoal, { stationID: HQ, blueprintTypeID: 1600, goal: 3 });
  assert.equal(copies[0].goalID, `copygoal:${HQ}:1600`);
  assert.equal(copies[0].source, "copygoal");
  assert.deepEqual(copies[0].copyFor, { batchRuns: 10, perRun: 1, maxRuns: 10 });
});

test("R4 goal reached: three BPCs mean no job; two BPCs plus a queued copy job mean no job", () => {
  const originals = [bp(801, 1600, { me: 4 })];
  const three = Array.from({ length: 3 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 3 }));
  const out = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 3 }], blueprints: [...originals, ...three] });
  assert.equal(out.jobs.some((job) => job.kind === "copy"), false, "three copies held: the goal is met");
  const two = three.slice(0, 2);
  const queued = { key: "copy/q1", nodeKey: "copy/q1", kind: "copy", activityID: 5, blueprintTypeID: 1600, runs: 1, memberID: 1, stage: "claimed" };
  const waiting = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 3 }], blueprints: [...originals, ...two], reservations: [queued] });
  assert.equal(waiting.jobs.some((job) => job.kind === "copy"), false, "the queued copy counts toward the goal");
  // A goal above the pile lists one more copy (red on the base tree).
  const raised = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 4 }], blueprints: [...originals, ...three] });
  assert.deepEqual(raised.jobs.filter((job) => job.kind === "copy").map((job) => job.runs), [1],
    "raising the goal to four asks for one more copy");
});

test("R6 the cap is strict for a goal: none at ten copies, one more at nine, never two", () => {
  const originals = [bp(801, 1600, { me: 4 })];
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const full = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 10 }], blueprints: [...originals, ...ten] });
  assert.equal(full.jobs.length, 0, "no goal job and no build exception at the cap");
  const nine = ten.slice(0, 9);
  const room = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 10 }], blueprints: [...originals, ...nine] });
  const copies = room.jobs.filter((job) => job.kind === "copy");
  assert.deepEqual(copies.map((job) => [job.runs, job.licensedRuns]), [[1, 10]], "the room left is one copy, not two");
});

test("R7 a goal copies an original at its own center; a second center sees the first center's copies", () => {
  const A = 60000001;
  const B = 60000002;
  const stations = [
    { stationID: A, onHand: {}, blueprints: [bp(801, 1600, { me: 2 })] },
    { stationID: B, onHand: {}, blueprints: [bp(802, 1600, { me: 8 })] },
  ];
  const out = goalBoard({
    goals: [{ stationID: A, blueprintTypeID: 1600, goal: 2 }, { stationID: B, blueprintTypeID: 1600, goal: 3 }],
    stations,
  });
  const copies = out.jobs.filter((job) => job.kind === "copy").sort((a, b) => a.stationID - b.stationID);
  // Owner rule (7 Dec): A's two copies count for B's goal of three, so B asks
  // for one more, not three (red on the per-center tree).
  assert.deepEqual(copies.map((job) => [job.stationID, job.blueprint.itemID, job.runs]), [[A, 801, 2], [B, 802, 1]]);
  const onlyThere = goalBoard({
    goals: [{ stationID: A, blueprintTypeID: 1600, goal: 2 }],
    stations: [
      { stationID: A, onHand: {}, blueprints: [] },
      { stationID: B, onHand: {}, blueprints: [bp(802, 1600)] },
    ],
  });
  assert.equal(onlyThere.jobs.some((job) => job.kind === "copy"), false, "a goal at A never copies B's original");
});

test("R7c owner rule (7 Dec): 20 copies at another center meet a goal of ten (red on the per-center tree)", () => {
  const A = HQ;
  const B = 60000002;
  const hubs = [
    { stationID: A, isHQ: true, stationName: "Jita IV-4" },
    { stationID: B, isHQ: false, stationName: "Amarr VIII" },
  ];
  const twenty = Array.from({ length: 20 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 3 }));
  const world = runtimeSetup({ stationBlueprints: { [A]: [bp(801, 1600, { me: 4 })], [B]: twenty }, hubs });
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  assert.equal(board.jobs.some((job) => job.copyGoal), false, "the corp already holds the goal: no copy job");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows[0];
  assert.deepEqual([row.blueprintTypeID, row.copies, row.coming, row.goal, row.state], [1600, 20, 0, 10, "Goal reached"],
    "the page shows the corp-wide count on the row");
});

test("R7e owner rule (8 Dec): a build shortfall copy past the cap is shown on the Copying row (red on e2a161916)", () => {
  const A = HQ;
  const B = 60000002;
  const hubs = [
    { stationID: A, isHQ: true, stationName: "Jita IV-4" },
    { stationID: B, isHQ: false, stationName: "Amarr VIII" },
  ];
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const goals = [{
    goalID: "g1", name: "Hulls", corporationID: CORP, state: 1,
    desiredProgress: 5, currentProgress: 0, contributionConfig: manufactureItem([600]),
  }];
  const world = runtimeSetup({ stationBlueprints: { [A]: [bp(801, 1600, { me: 4 })], [B]: ten }, hubs, goals });
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  const exception = board.jobs.find((job) => job.exception);
  assert.ok(exception, "the shortfall copy past the cap is listed");
  assert.deepEqual([exception.stationID, exception.runs, exception.licensedRuns], [A, 1, 1],
    "one copy at the build hub, carrying the batch's run");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows.find((entry) => entry.blueprintTypeID === 1600);
  assert.equal(row.state, "Goal reached; 1 copy for a build shortfall coming",
    "the row names the shortfall copy, not plain Goal reached");
});

test("F2 the shortfall copy while it RUNS: the row keeps naming it, not plain Goal reached (red on cb52aa7fb)", () => {
  const A = HQ;
  const B = 60000002;
  const hubs = [
    { stationID: A, isHQ: true, stationName: "Jita IV-4" },
    { stationID: B, isHQ: false, stationName: "Amarr VIII" },
  ];
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const goals = [{
    goalID: "g1", name: "Hulls", corporationID: CORP, state: 1,
    desiredProgress: 5, currentProgress: 0, contributionConfig: manufactureItem([600]),
  }];
  // R7e's world one step later: the shortfall copy was claimed and INSTALLED
  // (the claim keeps the flag at that stage too), the board lists no copy job,
  // and the copy it is making is an incoming entry at the build hub.
  const incoming = { itemID: 0, typeID: 1600, isCopy: true, runs: 1, incoming: true, materialEfficiency: 0, timeEfficiency: 0 };
  const installed = { key: "copies/1600#0", nodeKey: "copies/1600", kind: "copy", activityID: 5, typeID: 600, runs: 1, licensedRuns: 1,
    blueprintItemID: 801, blueprintTypeID: 1600, stationID: A, exception: true, memberID: 11, stage: "installed", jobID: 777, items: {} };
  const world = runtimeSetup({ stationBlueprints: { [A]: [bp(801, 1600, { me: 4, inJob: true }), incoming], [B]: ten }, hubs, goals,
    extra: { reservations: { list: () => [installed] } } });
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  assert.equal(board.jobs.some((job) => job.kind === "copy"), false, "the running copy is the incoming entry: no board copy job");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows.find((entry) => entry.blueprintTypeID === 1600);
  assert.equal(row.coming, 1, "the running shortfall copy is Coming 1");
  assert.equal(row.state, "Goal reached; 1 copy for a build shortfall coming",
    "an installed shortfall copy is still named, not plain Goal reached");
});

test("F-RV2-1 a both center exists but its original is busy: the row says Original busy, not Goal reached (red on cb52aa7fb)", () => {
  const A = HQ;
  const B = 60000002;
  const hubs = [
    { stationID: A, isHQ: true, stationName: "Jita IV-4" },
    { stationID: B, isHQ: false, stationName: "Amarr VIII" },
  ];
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const goals = [{
    goalID: "g1", name: "Hulls", corporationID: CORP, state: 1,
    desiredProgress: 5, currentProgress: 0, contributionConfig: manufactureItem([600]),
  }];
  const world = runtimeSetup({ stationBlueprints: { [A]: [bp(801, 1600, { me: 4, inJob: true })], [B]: ten }, hubs, goals });
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  assert.equal(board.jobs.some((job) => job.kind === "copy"), false, "no free original at the both center: no copy job");
  assert.deepEqual(board.copyBlocked, [{ blueprintTypeID: 1600, copies: 0, centerStationID: 0, hubStationID: A, originalBusy: true }],
    "the board gives the page the busy-original reason");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows.find((entry) => entry.blueprintTypeID === 1600);
  assert.equal(row.state, "Original busy", "the row says why the build waits, not plain Goal reached");
});

// RVC-SH1 (final review 91 R1): the most common corp shape - a single HQ, no
// hubs - runs the board non-multi. The busy reason must reach the page there
// too, not only for corps with a hub away from the HQ.
function shWorld(busy) {
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const goals = [{
    goalID: "g1", name: "Hulls", corporationID: CORP, state: 1,
    desiredProgress: 15, currentProgress: 0, contributionConfig: manufactureItem([600]),
  }];
  return runtimeSetup({ stationBlueprints: { [HQ]: [bp(801, 1600, { me: 4, inJob: busy }), ...ten] }, goals });
}

test("RVC-SH1c control: single HQ, original FREE, copies used up by batches: the shortfall copy is listed and the row names it", () => {
  const world = shWorld(false);
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  const ready = board.jobs.filter((job) => job.kind === "copy" && job.status === "ready");
  assert.equal(ready.length, 1, "the free original gives the waiting batches one shortfall copy");
  assert.equal(ready[0].exception, true, "the shortfall copy is the owner's exception");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows.find((entry) => entry.blueprintTypeID === 1600);
  assert.equal(row.state, "Goal reached; 1 copy for a build shortfall coming", "the row names the shortfall copy, not plain Goal reached");
});

test("RVC-SH1 single HQ, same shape, original BUSY: the row says Original busy, not plain Goal reached (red on e94ed2601)", () => {
  const world = shWorld(true);
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  assert.equal(board.jobs.some((job) => job.kind === "copy"), false, "no free original: no copy job");
  assert.deepEqual(board.copyBlocked, [{ blueprintTypeID: 1600, copies: 0, centerStationID: 0, hubStationID: 0, originalBusy: true }],
    "the board gives the page the busy-original reason for a single-HQ corp too");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows.find((entry) => entry.blueprintTypeID === 1600);
  assert.equal(row.state, "Original busy", "the row says why the build waits, not plain Goal reached");
});

test("R7d owner rule (7 Dec): copies at one center count against the other center's goal (red on the per-center tree)", () => {
  const A = 60000001;
  const B = 60000002;
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const stations = [
    { stationID: A, onHand: {}, blueprints: [bp(801, 1600, { me: 2 }), ...ten] },
    { stationID: B, onHand: {}, blueprints: [bp(802, 1600, { me: 8 })] },
  ];
  const out = goalBoard({
    goals: [{ stationID: A, blueprintTypeID: 1600, goal: 10 }, { stationID: B, blueprintTypeID: 1600, goal: 10 }],
    stations,
  });
  assert.equal(out.jobs.some((job) => job.kind === "copy"), false, "ten copies anywhere meet both goals");
});

test("R7b per center through the runtime: a research-only center gets its own default goal", () => {
  const A = HQ;
  const B = 60003761;
  const hubs = [
    { stationID: A, isHQ: true, stationName: "Jita IV-4" },
    { stationID: B, isHQ: false, stationName: "Amarr VIII" },
  ];
  const world = runtimeSetup({
    stationBlueprints: { [A]: [bp(801, 1600, { me: 4 })], [B]: [bp(802, 1500, { me: 2 })] },
    hubs,
  });
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  const copies = board.jobs.filter((job) => job.copyGoal).sort((a, b) => a.stationID - b.stationID);
  assert.deepEqual(copies.map((job) => [job.stationID, job.copyGoal.blueprintTypeID, job.runs]),
    [[A, 1600, 5], [B, 1500, 5]], "a default goal of ten at each center, five copies a job");
  const view = world.planning.describeCopyGoals(CORP);
  assert.deepEqual(view.centers.map((center) => [center.stationID, center.title]),
    [[A, "HQ - Jita IV-4"], [B, "Research center - Amarr VIII"]]);
  assert.deepEqual(view.centers[1].rows.map((row) => [row.blueprintTypeID, row.goal, row.copyable]),
    [[1500, 10, true]]);
});

test("R8 one pile: a build copy and a goal copy never pass ten between them", () => {
  // Four BPCs of one run and ten waiting hull batches: the builds' pass lists
  // five copies from the first original, the goal then has room for one and
  // takes exactly one from the second original.
  const four = Array.from({ length: 4 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const blueprints = [bp(801, 1600, { me: 0 }), bp(803, 1600, { me: 0 }), ...four];
  const plan = buildPlan({
    goal: { goalID: 7, kind: "manufacture", typeID: 600, quantity: 10 },
    stock: { items: { 34: 100000, 35: 100000, 36: 1000, 500: 1000 }, blueprints },
    members: MEMBERS, staticData: copyStatic, options: { canCopy: (typeID) => typeID === 1600 },
  });
  const out = deriveBoard({
    plans: [{ goalID: 7, goalName: "Goal", source: "stockpile", tree: plan.tree, bill: plan.bill }],
    staticData: copyStatic,
    onHand: { 34: 100000, 35: 100000, 36: 1000, 500: 1000 },
    blueprints,
    copyable: [1600],
    copyGoals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 10 }],
    copyGoalFacts,
  });
  const buildCopy = out.jobs.find((job) => job.kind === "copy" && !job.copyGoal);
  const goalCopy = out.jobs.find((job) => job.copyGoal);
  assert.ok(buildCopy, "the builds' copy job");
  assert.ok(goalCopy, "the goal's copy job (red on the base tree)");
  assert.deepEqual([buildCopy.runs, goalCopy.runs], [5, 1], "the goal sees the build copy's copies");
  assert.equal(goalCopy.blueprint.itemID, 803, "the goal copies from its own free original");
  assert.equal(4 + buildCopy.runs + goalCopy.runs, 10, "the two jobs share one pile under the cap");
});

test("R9 control: with goal 0 (off) the board is byte-identical to the base's", () => {
  const input = {
    plans: [], staticData: copyStatic, onHand: {},
    blueprints: [bp(801, 1600, { me: 4 }), bp(802, 1500), bp(900, 1600, { copy: true, runs: 3 })],
    copyable: [1500, 1600],
  };
  const plain = deriveBoard(input);
  const off = deriveBoard({ ...input, copyGoals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 0 }], copyGoalFacts });
  assert.deepEqual(off, plain, "a goal of 0 changes nothing");
});

test("R10 a busy original: no goal job (the tab says so), the job appears once it is free", () => {
  const busy = bp(801, 1600, { me: 4, inJob: true });
  const world = runtimeSetup({ blueprints: [busy] });
  world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 2 });
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  assert.equal(board.jobs.some((job) => job.copyGoal), false, "a busy original lists no goal job");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows[0];
  assert.deepEqual([row.state, row.copyable, row.originals], ["Original busy", true, 1]);
  world.state.blueprints[0].inJob = false;
  world.planning.refresh(CORP);
  const job = world.planning.getBoard(CORP).jobs.find((entry) => entry.copyGoal);
  assert.ok(job, "the goal job appears once the original is free");
  assert.deepEqual(job.copyGoal, { stationID: HQ, blueprintTypeID: 1600, goal: 2 });
});

test("R11 a type without a copying activity: no goal job, row copyable false, the field disabled", () => {
  const world = runtimeSetup({ blueprints: [bp(801, 1600, { me: 4 }), bp(802, 1700, { me: 0 })] });
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  assert.equal(board.jobs.filter((job) => job.kind === "copy").some((job) => job.blueprint && job.blueprint.typeID === 1700), false,
    "no goal job for a type that cannot be copied");
  const rows = world.planning.describeCopyGoals(CORP).centers[0].rows;
  const noCopy = rows.find((row) => row.blueprintTypeID === 1700);
  assert.deepEqual([noCopy.copyable, noCopy.state, noCopy.goal], [false, "Cannot copy", 0]);
  // Owner decision: DEFAULT 10, so the copyable original is copied straight away.
  const copyable = rows.find((row) => row.blueprintTypeID === 1600);
  assert.deepEqual([copyable.copyable, copyable.goal], [true, 10]);
  assert.ok(board.jobs.some((job) => job.copyGoal && job.copyGoal.blueprintTypeID === 1600),
    "the default goal of ten lists its copy job with no CEO action");
});

test("R12 the store: /copyGoals/<corpID> through the planning repo and the row split", () => {
  const repo = memoryRepo();
  const world = runtimeSetup({ blueprints: [bp(801, 1600)], repo });
  const set = world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 4 });
  assert.deepEqual(set, { success: true, data: { stationID: HQ, blueprintTypeID: 1600, goal: 4 } });
  assert.deepEqual(repo.tables.playerCorpPlanning[`/copyGoals/${CORP}`].goals, [{ stationID: HQ, blueprintTypeID: 1600, goal: 4 }]);
  const restarted = runtimeSetup({ blueprints: [bp(801, 1600)], repo });
  assert.deepEqual(restarted.planning.getCopyGoals(CORP), [{ stationID: HQ, blueprintTypeID: 1600, goal: 4 }], "read back after a restart");
  world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 0 });
  assert.deepEqual(world.planning.getCopyGoals(CORP), [{ stationID: HQ, blueprintTypeID: 1600, goal: 0 }],
    "0 is stored as the off switch, not removed");
  assert.deepEqual(repo.tables.playerCorpPlanning[`/copyGoals/${CORP}`].goals, [{ stationID: HQ, blueprintTypeID: 1600, goal: 0 }]);
  assert.ok(rowGroupsFor("playerCorpPlanning").includes("copyGoals"), "the group is in the per-corp row split");
});

test("R17 goal 0 switches copying off: the 0 is stored, the tab says Off, no goal job (finding 1)", () => {
  const world = runtimeSetup({ blueprints: [bp(801, 1600, { me: 4 })] });
  const set = world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 0 });
  assert.deepEqual(set, { success: true, data: { stationID: HQ, blueprintTypeID: 1600, goal: 0 } });
  assert.deepEqual(world.planning.getCopyGoals(CORP), [{ stationID: HQ, blueprintTypeID: 1600, goal: 0 }],
    "the 0 entry is kept (red on bf2a42a46: dropped, so DEFAULT 10 re-applies)");
  assert.deepEqual(world.repo.tables.playerCorpPlanning[`/copyGoals/${CORP}`].goals,
    [{ stationID: HQ, blueprintTypeID: 1600, goal: 0 }], "the 0 is in the store");
  world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  assert.deepEqual(board.jobs.filter((job) => job.copyGoal), [], "the goal lists no copy job when off");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows[0];
  assert.deepEqual([row.goal, row.state], [0, "Off"], "the tab says Off at goal 0");
});

test("R18 a set goal shows in the next Copying read, before any plan refresh (finding 3)", () => {
  const world = runtimeSetup({ blueprints: [bp(801, 1600, { me: 4 })] });
  world.planning.refresh(CORP);
  assert.equal(world.planning.describeCopyGoals(CORP).centers[0].rows[0].goal, 10, "the default before the set");
  const set = world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 6 });
  assert.equal(set.success, true);
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows[0];
  assert.equal(row.goal, 6, "the goal the CEO just set (red on bf2a42a46: the old cached board still says 10)");
  assert.equal(row.state, "Working", "the copy job already on the cached board names the new goal");
});

test("R19 a failed goals read is not cached as none; a set after it is refused (finding 4)", () => {
  const repo = memoryRepo();
  repo.tables.playerCorpPlanning = { [`/copyGoals/${CORP}`]: { goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 4 }] } };
  const world = runtimeSetup({ blueprints: [bp(801, 1600)], repo });
  const realRead = repo.read;
  let failing = true;
  repo.read = (table, key) => (failing ? { success: false, errorMsg: "READ_ERROR" } : realRead(table, key));
  const refused = world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 2 });
  assert.deepEqual([refused.success, refused.errorMsg], [false, "PLAYER_CORP_COPY_GOALS_UNREADABLE"],
    "a write after a failed read would drop the other goals: refused");
  assert.deepEqual(repo.tables.playerCorpPlanning[`/copyGoals/${CORP}`].goals,
    [{ stationID: HQ, blueprintTypeID: 1600, goal: 4 }], "the stored goals were not overwritten");
  assert.deepEqual(world.planning.getCopyGoals(CORP), [], "while the read fails the goals are unknown, not none");
  failing = false;
  assert.deepEqual(world.planning.getCopyGoals(CORP), [{ stationID: HQ, blueprintTypeID: 1600, goal: 4 }],
    "the failed read was not cached as [] (a good read finds the stored goal)");
  // A missing row is the normal first set, not a read failure, and a table the
  // repo has not opened yet is empty too (the adapter opens it on first write).
  const fresh = runtimeSetup({ blueprints: [bp(801, 1600)] });
  assert.equal(fresh.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 3 }).success,
    true, "an empty store accepts the first goal");
  const noTable = memoryRepo();
  noTable.read = () => ({ success: false, errorMsg: "TABLE_NOT_FOUND" });
  const noTableWorld = runtimeSetup({ blueprints: [bp(801, 1600)], repo: noTable });
  assert.equal(noTableWorld.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 3 }).success,
    true, "a table not opened yet is an empty store, not a failed read");
});

// ---- the planning runtime's world (a corp at one HQ research center) ----
const RT_NAMES = { 500: "Hull Plate", 600: "Testhull", 700: "T2 Item", 1600: "Testhull Blueprint", 1700: "T2 Blueprint" };

function rtDef(blueprintTypeID) {
  if (blueprintTypeID === 1600) {
    return {
      blueprintTypeID: 1600, productTypeID: 600, maxProductionLimit: 10,
      activities: {
        manufacturing: { products: [{ typeID: 600, quantity: 1 }], materials: [], skills: [{ typeID: SKILL, level: 1 }] },
        copying: { time: 600, skills: [{ typeID: SKILL, level: 1 }] },
      },
    };
  }
  if (blueprintTypeID === 1500) {
    return {
      blueprintTypeID: 1500, productTypeID: 500, maxProductionLimit: 10,
      activities: {
        manufacturing: { products: [{ typeID: 500, quantity: 1 }], materials: [], skills: [{ typeID: SKILL, level: 1 }] },
        copying: { time: 600, skills: [{ typeID: SKILL, level: 1 }] },
      },
    };
  }
  // T2 blueprint: manufacturing only, so it cannot be copied.
  if (blueprintTypeID === 1700) {
    return { blueprintTypeID: 1700, productTypeID: 700, maxProductionLimit: 5, activities: { manufacturing: { products: [{ typeID: 700, quantity: 1 }], materials: [], skills: [] } } };
  }
  return null;
}

const rtStatic = Object.freeze({
  getBlueprintForProduct: (typeID) => (typeID === 600 ? rtDef(1600) : typeID === 500 ? rtDef(1500) : typeID === 700 ? rtDef(1700) : null),
  getType: (typeID) => (RT_NAMES[typeID] ? { typeID, name: RT_NAMES[typeID], groupID: 1, categoryID: 1 } : null),
  isMineral: () => false,
  isInventedBlueprint: () => false,
  outOfScopeReason: () => null,
});

function memoryRepo() {
  const tables = {};
  return {
    tables,
    read(table, key) {
      const value = (tables[table] || {})[key];
      return value === undefined ? { success: false } : { success: true, data: JSON.parse(JSON.stringify(value)) };
    },
    write(table, key, value) {
      (tables[table] = tables[table] || {})[key] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
  };
}

function runtimeSetup({ blueprints = [], repo = memoryRepo(), members = null, stationBlueprints = null, hubs = null, goals = [], extra = {} } = {}) {
  const state = {
    blueprints: blueprints.map((entry) => ({ ...entry })),
    repo,
    members: members || [{ memberID: 11, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } }],
  };
  const byStation = stationBlueprints || { [HQ]: state.blueprints };
  if (!byStation[HQ]) byStation[HQ] = [];
  const planning = createPlanning({
    listGoals: () => goals,
    corpStock: {
      read: (corporationID, stationID = HQ) => ({
        items: { 34: 100000 }, onHand: { 34: 100000 },
        blueprints: (byStation[stationID] || []).map((entry) => ({ ...entry })),
        stationID, note: null,
      }),
    },
    staticData: rtStatic,
    readMembers: () => state.members,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: HQ } : null),
    repo,
    now: () => 1_000_000,
    refreshMs: 60_000,
    stationName: (stationID) => (stationID === HQ ? "Jita IV-4" : `Station ${stationID}`),
    industryHubs: (corporationID, role) => {
      const research = hubs || [{ stationID: HQ, isHQ: true, stationName: "Jita IV-4" }];
      if (role === "research") return research;
      if (role === "manufacturing") return research.filter((hub) => hub.isHQ);
      return [];
    },
    stationOffers: () => true,
    blueprintDefinition: (blueprintTypeID) => rtDef(blueprintTypeID),
    ...extra,
  });
  return { planning, state, repo };
}

test("R1 SetCopyGoal stores the CEO's goal; the tab returns the row after a refresh", () => {
  const world = runtimeSetup({ blueprints: [bp(801, 1600, { me: 4, te: 8 })] });
  const set = world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 3 });
  assert.deepEqual(set, { success: true, data: { stationID: HQ, blueprintTypeID: 1600, goal: 3 } });
  assert.deepEqual(world.planning.getCopyGoals(CORP), [{ stationID: HQ, blueprintTypeID: 1600, goal: 3 }]);
  assert.deepEqual(world.repo.tables.playerCorpPlanning[`/copyGoals/${CORP}`].goals, [{ stationID: HQ, blueprintTypeID: 1600, goal: 3 }],
    "the goal is in the planning table");
  const plans = world.planning.refresh(CORP);
  const view = world.planning.describeCopyGoals(CORP);
  assert.ok(view, `the board built (notice ${plans && plans.notice})`);
  assert.equal(view.cap, 10);
  assert.match(view.hint, /at most 10 copies per blueprint unless you set a higher goal/);
  assert.equal(view.centers.length, 1);
  assert.match(view.centers[0].title, /^HQ - Jita IV-4/);
  const row = view.centers[0].rows[0];
  assert.deepEqual(
    [row.blueprintTypeID, row.name, row.me, row.te, row.originals, row.copies, row.coming, row.goal, row.copyable, row.state],
    [1600, "Testhull blueprint", 4, 8, 1, 0, 3, 3, true, "Working"],
  );
});

test("R5 pile above the goal: the tab says Goal reached, the board lists no copy job, nothing is removed", () => {
  const five = Array.from({ length: 5 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 3 }));
  const world = runtimeSetup({ blueprints: [bp(801, 1600, { me: 4 }), ...five] });
  world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 3 });
  const plans = world.planning.refresh(CORP);
  const board = world.planning.getBoard(CORP);
  assert.ok(board, `the board built (notice ${plans && plans.notice})`);
  assert.equal(board.jobs.some((job) => job.kind === "copy"), false, "no goal copy job over the pile");
  assert.deepEqual(board.blueprints.filter((entry) => entry.isCopy).map((entry) => entry.itemID).sort(), [900, 901, 902, 903, 904],
    "the pile is untouched");
  const row = world.planning.describeCopyGoals(CORP).centers[0].rows[0];
  assert.deepEqual([row.copies, row.coming, row.goal, row.state], [5, 0, 3, "Goal reached"]);
});

test("R2 SetCopyGoal refusals: non-CEO, out of range, not a research center, unknown, non-copyable; the bridge's words", () => {
  const world = runtimeSetup({ blueprints: [bp(801, 1600)] });
  const base = { corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600 };
  assert.equal(world.planning.setCopyGoal({ ...base, goal: 3 }).success, true);
  assert.equal(world.planning.setCopyGoal({ ...base, characterID: 42, goal: 3 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  for (const goal of [-1, 2.5, "x", 1001, null, undefined]) {
    assert.equal(world.planning.setCopyGoal({ ...base, goal }).errorMsg, "PLAYER_CORP_COPY_GOAL_INVALID", `goal ${goal}`);
  }
  assert.equal(world.planning.setCopyGoal({ ...base, stationID: MFG, goal: 3 }).errorMsg, "PLAYER_CORP_COPY_STATION_INVALID");
  assert.equal(world.planning.setCopyGoal({ ...base, blueprintTypeID: 9999, goal: 3 }).errorMsg, "PLAYER_CORP_COPY_TYPE_INVALID");
  assert.equal(world.planning.setCopyGoal({ ...base, blueprintTypeID: 1700, goal: 3 }).errorMsg, "PLAYER_CORP_COPY_TYPE_INVALID");
  // The window's words through the real bridge.
  setActivePlanning({
    setCopyGoal: (request) => (request.goal === 1001
      ? { success: false, errorMsg: "PLAYER_CORP_COPY_GOAL_INVALID" }
      : request.characterID === 42
        ? { success: false, errorMsg: "PLAYER_CORP_NOT_CEO" }
        : { success: true, data: { goal: request.goal } }),
    describeCopyGoals: () => null,
  });
  try {
    const calls = buildCorpDependencies().calls;
    const atEleven = calls.SetCopyGoal({ characterID: CEO, corporationID: CORP, payload: { stationID: HQ, blueprintTypeID: 1600, goal: 1001 } });
    assert.equal(atEleven.ok, false);
    assert.match(atEleven.message, /whole number of copies from 0 to 1000 \(default 10\)/);
    assert.match(atEleven.message, /cap is 10 copies per blueprint unless a higher goal is set, counted across the corp/);
    assert.match(calls.SetCopyGoal({ characterID: 42, corporationID: CORP, payload: { goal: 3 } }).message, /Only the CEO can set copy goals/);
    const saved = calls.SetCopyGoal({ characterID: CEO, corporationID: CORP, payload: { goal: 4 } });
    assert.deepEqual([saved.ok, saved.message], [true, "Copy goal saved: 4 copies."]);
    assert.equal(calls.GetCopyGoals({ corporationID: CORP }).ok, false);
  } finally {
    setActivePlanning(null);
  }
});

// ---- R16: the installer's 24 h cut (owner Q4) ----

// A minimal industry worker with eve.js's install and quote stand-ins.
function workerSetup(blueprintDefinition) {
  const repo = memoryRepo();
  const reservations = createReservations({ repo });
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: HQ } : null);
  const divisions = createDivisions({ getCorporationRecord });
  const state = { jobs: {}, blueprintJob: {}, nextJobID: 900, installs: [] };
  const industry = {
    resolveFacilityLocations: () => [115, 116, 117, 118, 119].map((flagID) => ({ itemID: 500, flagID, ownerID: CORP })),
    getBlueprintState: (itemID) => ({ jobID: state.blueprintJob[itemID] || null }),
    getJobByID: (jobID) => state.jobs[jobID] || null,
    installIndustryJob: async (session, request) => {
      state.installs.push({ session, request });
      const jobID = state.nextJobID++;
      state.jobs[jobID] = { jobID, installerID: session.characterID, status: 1, blueprintID: request.blueprintID };
      state.blueprintJob[request.blueprintID] = jobID;
      return { success: true, data: { jobID } };
    },
    quoteIndustryJob: () => ({ success: true, quote: { materialMap: {} } }),
    deliverIndustryJob: async () => ({ success: true }),
  };
  const worker = createIndustryWorker({
    planning: { refresh() {}, getBoard: () => ({ jobs: [], blueprints: [] }) },
    reservations, divisions,
    standIn: {
      available: true, rolesFor: () => 7n,
      sessionFor: (characterID, options) => ({
        success: true,
        data: { session: { characterID, corporationID: CORP, stationID: options.stationID || HQ, solarsystemid2: 30000142, roles: options.roles }, station: {} },
      }),
    },
    readMembers: () => [{ memberID: 2129000114, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 }, docked: true }],
    staticData: rtStatic,
    industry: () => industry,
    blueprintDefinition,
    facility: () => ({ activities: { 1: {}, 3: {}, 4: {}, 5: {}, 8: {} } }),
    now: () => 1_000_000,
  });
  return { worker, reservations, state };
}

test("R16 a goal copy's install is cut to a 24 hour job, and the claim carries its goal", async () => {
  // Copying one run takes 50,000 s: 2 copies x 10 runs is far past 24 h.
  const world = workerSetup((typeID) => (typeID === 1600 ? {
    productTypeID: 600, maxProductionLimit: 10,
    activities: {
      manufacturing: { products: [{ typeID: 600, quantity: 1 }], materials: [], skills: [] },
      copying: { time: 50_000, skills: [{ typeID: SKILL, level: 1 }] },
    },
  } : null));
  const job = {
    key: "copygoal/60003760/1600#0", nodeKey: "copygoal/60003760/1600", batch: 0,
    goalID: "copygoal:60003760:1600", goalName: "Copy Testhull", source: "copygoal",
    kind: "copy", role: "industrialist", activityID: 5, typeID: 600, name: null, runs: 2, licensedRuns: 10,
    blueprint: { itemID: 801, typeID: 1600, isCopy: false, me: 0, te: 0 }, inputs: [], skills: [{ typeID: SKILL, level: 1 }],
    status: "ready", waitingFor: [], reason: null, stationID: HQ,
    copyGoal: { stationID: HQ, blueprintTypeID: 1600, goal: 10 },
    copyFor: { batchRuns: 10, perRun: 1, maxRuns: 10 },
  };
  const claimed = world.reservations.claim({ corporationID: CORP, memberID: 2129000114, job, board: { jobs: [job] } });
  assert.equal(claimed.success, true, claimed.errorMsg);
  assert.deepEqual(claimed.data.copyGoal, job.copyGoal, "the claim carries the goal (red on the base tree)");
  await world.worker.tick(CORP);
  const install = world.state.installs.find((entry) => entry.request.activityID === 5);
  assert.ok(install, "the goal copy installed");
  // One copy of one run is 50,000 s (13.9 h); two copies of one run would be
  // 27.8 h, so the cut drops a copy too.
  assert.deepEqual([install.request.runs, install.request.licensedRuns], [1, 1]);
});

// ---- R13: the window ----

function findPython() {
  for (const name of ["python3", "python"]) {
    const run = spawnSync(name, ["-c", "import sys; sys.exit(0 if sys.version_info[0] >= 3 else 1)"]);
    if (!run.error && run.status === 0) return name;
  }
  return null;
}
const python = findPython();
const skip = python ? false : "python3 is not installed";

test("R13 the Copying tab draws for the CEO and a member, its hint line sits under the field, and a press sends SetCopyGoal", { skip }, () => {
  // The shared render helper grows the tab's check; on the base tree (no tab)
  // the helper has no such check and this row is red.
  const render = path.join(__dirname, "helpers", "playerCorp", "corp_window_render.py");
  const window = path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "corpWindow.py");
  const run = spawnSync(python, ["-I", render, window], { encoding: "utf8", timeout: 120000 });
  assert.equal(run.status, 0, (run.stdout || "") + (run.stderr || ""));
  assert.match(run.stdout, /ok\s+Copy goals tab/, "the render helper checked the Copying tab");
  assert.match(run.stdout, /every page drew/);
});

// ---- P3 (owner playtest 17 Dec): 10 is the default, not a hard limit ----

test("P3a a goal of 25 is accepted and kept (red on 4742b0df1: refused above ten); the default stays 10", () => {
  const repo = memoryRepo();
  const world = runtimeSetup({ blueprints: [bp(801, 1600)], repo });
  world.planning.refresh(CORP);
  assert.equal(world.planning.describeCopyGoals(CORP).centers[0].rows[0].goal, 10, "the default goal is still ten");
  assert.equal(world.planning.describeCopyGoals(CORP).cap, 10, "the default cap is still ten");
  const set = world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 25 });
  assert.deepEqual(set, { success: true, data: { stationID: HQ, blueprintTypeID: 1600, goal: 25 } });
  assert.deepEqual(repo.tables.playerCorpPlanning[`/copyGoals/${CORP}`].goals, [{ stationID: HQ, blueprintTypeID: 1600, goal: 25 }]);
  assert.equal(world.planning.describeCopyGoals(CORP).centers[0].rows[0].goal, 25, "the tab shows the 25");
  const restarted = runtimeSetup({ blueprints: [bp(801, 1600)], repo });
  assert.deepEqual(restarted.planning.getCopyGoals(CORP), [{ stationID: HQ, blueprintTypeID: 1600, goal: 25 }], "kept after a restart");
  assert.equal(world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 1000 }).success, true, "1000 is the bound");
  assert.equal(world.planning.setCopyGoal({ corporationID: CORP, characterID: CEO, stationID: HQ, blueprintTypeID: 1600, goal: 1001 }).errorMsg,
    "PLAYER_CORP_COPY_GOAL_INVALID");
});

test("P3b the cap follows the goal: 12 copies and a goal of 25 still get a goal job; a goal of 10 gets none (red on 4742b0df1)", () => {
  const original = [bp(801, 1600, { me: 4 })];
  const twelve = Array.from({ length: 12 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const high = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 25 }], blueprints: [...original, ...twelve] });
  const jobs = high.jobs.filter((job) => job.copyGoal);
  assert.equal(jobs.length, 1, "a goal job is listed above ten");
  assert.equal(jobs[0].runs, 5, "five copies per job (MAX_COPIES), the pile grows pass by pass");
  const same = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 10 }], blueprints: [...original, ...twelve] });
  assert.equal(same.jobs.filter((job) => job.kind === "copy").length, 0, "a goal of ten is met by twelve copies");
  // Never past the goal: 23 copies and a goal of 25 -> two more, not five.
  const more = Array.from({ length: 23 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const last = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 25 }], blueprints: [...original, ...more] });
  assert.deepEqual(last.jobs.filter((job) => job.copyGoal).map((job) => job.runs), [2], "the room left under the goal");
  const done = goalBoard({ goals: [{ stationID: HQ, blueprintTypeID: 1600, goal: 25 }], blueprints: [...original, ...more, ...twelve.slice(0, 2).map((e, i) => bp(990 + i, 1600, { copy: true, runs: 1 }))] });
  assert.equal(done.jobs.filter((job) => job.kind === "copy").length, 0, "25 copies: no job");
});

test("P3c blueprintCopies: cap helpers default to ten, rise with the goal, never below ten, bounded at 1000", () => {
  const { MAX_COPY_GOAL, copyCapFor, copyCapReached, copiesRoomAt } = require("../src/_secondary/playerCorporations/jobs/blueprintCopies");
  assert.equal(copyCapFor(1600, []), 10);
  assert.equal(copyCapFor(1600, [{ blueprintTypeID: 1600, goal: 3 }]), 10, "a low goal never lowers the cap");
  assert.equal(copyCapFor(1600, [{ blueprintTypeID: 1600, goal: 25 }, { blueprintTypeID: 1600, goal: 40 }, { blueprintTypeID: 1700, goal: 99 }]), 40);
  assert.equal(copyCapFor(1600, [{ blueprintTypeID: 1600, goal: 5000 }]), MAX_COPY_GOAL);
  const fifteen = Array.from({ length: 15 }, (_, index) => ({ itemID: 900 + index, typeID: 1600, isCopy: true, runs: 1 }));
  assert.equal(copyCapReached({ blueprints: fifteen, jobs: [], blueprintTypeID: 1600 }), true, "no cap given: ten");
  assert.equal(copyCapReached({ blueprints: fifteen, jobs: [], blueprintTypeID: 1600, cap: 25 }), false);
  assert.equal(copiesRoomAt({ blueprints: fifteen, jobs: [], blueprintTypeID: 1600, cap: 25 }), 10);
  assert.equal(copiesRoomAt({ blueprints: fifteen, jobs: [], blueprintTypeID: 1600, cap: 4 }), 0, "a cap below ten is ten");
});

test("P3d the Copying tab's number box allows more than ten (red on 4742b0df1: maxValue=10)", () => {
  const fs = require("node:fs");
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "_secondary", "luCommand", "client", "lu_ui_pages.py"), "utf8");
  const at = source.indexOf("'method': 'SetCopyGoal'");
  assert.ok(at > 0, "the goal field is in the page");
  const field = source.slice(at, at + 400);
  const max = /maxValue=(\d+)/.exec(field);
  assert.ok(max, "the goal field sets a maxValue");
  assert.ok(Number(max[1]) >= 1000, `maxValue ${max[1]} must allow the server's bound of 1000`);
});
