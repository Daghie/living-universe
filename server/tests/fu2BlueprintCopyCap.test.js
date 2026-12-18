"use strict";

require("./helpers/testEnv")();

// Owner rule (2 Dec, corp-wide count 7 Dec): no new copy job starts for a
// blueprint when ten copies of it already exist or are queued/running in the
// CORP. The cap is per blueprint type (MAX_COPIES_PER_BLUEPRINT in
// jobs/blueprintCopies) and only blocks NEW copy jobs: the existing pile
// stays and manufacturing uses it as before.
//
// R1 member pick (industryWorker scienceFor), R2 planner queue (jobBoard),
// R3-R6 the cap's edges: nine copies may still be topped up, the cap is per
// blueprint and counts every center, and a pile over the cap is untouched.
// R7-R12 the cap as a ceiling (never more than ten, also within one pass), and
// R13-R15 the owner's exception (BPC EXCEPTION A): one copy sized for waiting
// batch runs no copy anywhere covers, never repeated while that copy is coming.
// F1 (final review 91): a shortfall copy the board lists READY but nobody
// claimed is coming for the filler too (two free originals -> still one copy);
// F-RV2-1: a both center whose original is busy gives the page that reason.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createIndustryWorker } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
const { copiesAtCenter, copyCapReached } = require("../src/_secondary/playerCorporations/jobs/blueprintCopies");
const { buildPlan } = require("../src/_secondary/playerCorporations/planner");
const { deriveBoard } = require("../src/_secondary/playerCorporations/jobs/jobBoard");

// ---- the owner's cap, counted per blueprint type across the corp ----

test("R0 the cap counts the type's copies and copy jobs at every center, and nothing else", () => {
  const A = 60000001;
  const B = 60000002;
  const blueprints = [
    { itemID: 901, typeID: 1600, isCopy: true, runs: 1, stationID: A },
    { itemID: 902, typeID: 1600, isCopy: true, runs: 1, stationID: A },
    { itemID: 903, typeID: 1600, isCopy: true, runs: 1, stationID: B },
    { itemID: 904, typeID: 1700, isCopy: true, runs: 1, stationID: A },
    { itemID: 905, typeID: 1600, isCopy: false, runs: -1, stationID: A },
  ];
  const jobs = [
    { activityID: 5, blueprintTypeID: 1600, stationID: A },
    { activityID: 5, blueprintTypeID: 1600, stationID: A },
    { activityID: 5, blueprintTypeID: 1700, stationID: A },
    { activityID: 1, blueprintTypeID: 1600, stationID: A },
    { activityID: 5, blueprintTypeID: 1600, stationID: B },
  ];
  assert.equal(copiesAtCenter({ blueprints, jobs, blueprintTypeID: 1600, stationID: A }), 4, "2 BPCs + 2 copy jobs at A");
  assert.equal(copiesAtCenter({ blueprints, jobs, blueprintTypeID: 1600, stationID: B }), 2, "1 BPC + 1 copy job at B");
  assert.equal(copiesAtCenter({ blueprints, jobs, blueprintTypeID: 1700, stationID: A }), 2, "another blueprint is its own pile");
  // Owner rule (7 Dec): the cap counts the corp, not one center: every BPC of
  // the type anywhere plus every copy job anywhere, whatever its station.
  assert.equal(copiesAtCenter({ blueprints, jobs, blueprintTypeID: 1600 }), 6, "3 BPCs + 3 copy jobs anywhere");
  assert.equal(copyCapReached({ blueprints, jobs, blueprintTypeID: 1600 }), false);
  const nine = Array.from({ length: 9 }, (_, index) => ({ itemID: 910 + index, typeID: 1600, isCopy: true, runs: 1, stationID: A }));
  assert.equal(copyCapReached({ blueprints: [...blueprints, ...nine], jobs, blueprintTypeID: 1600 }), true, "12 BPCs + 3 copy jobs: over the cap");
  assert.equal(copyCapReached({ blueprints: nine, jobs: [], blueprintTypeID: 1600 }), false, "nine alone is under it");
});

// ---- the member pick: an industry worker with nothing to build ----

const CORP = 98000001;
const HQ = 60003760;
const OFFICE = 500;
const MEMBER = 2129000114;
const SKILL = 3380;
const TYPES = { 600: { typeID: 600, name: "Testhull", categoryID: 6 }, 500: { typeID: 500, name: "Hull Plate", categoryID: 17 } };

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      const prefix = `${path}/`;
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(prefix)) data[key.slice(prefix.length)] = value;
      return rows[path] !== undefined ? { success: true, data: rows[path] } : { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

// A raw industry stand-in: jobs, blueprint states, a clock.
function fakeIndustry() {
  const state = { jobs: {}, blueprintJob: {}, nextJobID: 900, installs: [], delivers: [], quotes: [], refuse: null, clockReady: false, facilities: [HQ] };
  return {
    state,
    resolveFacilityLocations: (facilityID, ownerID) => {
      assert.ok(state.facilities.includes(facilityID), `no office at ${facilityID}`);
      return [115, 116, 117, 118, 119].map((flagID) => ({ itemID: OFFICE, flagID, ownerID }));
    },
    getBlueprintState: (itemID) => (state.blueprintJob[itemID] ? { jobID: state.blueprintJob[itemID] } : { jobID: null }),
    getJobByID: (jobID) => {
      const job = state.jobs[jobID];
      if (!job) return null;
      return { ...job, status: job.status === 1 && state.clockReady ? 3 : job.status };
    },
    installIndustryJob: async (session, request) => {
      state.installs.push({ session, request });
      if (state.refuse && typeof state.refuse === "object") throw state.refuse;
      if (state.refuse) throw Object.assign(new Error("UserError"), { payload: { notify: state.refuse } });
      const jobID = state.nextJobID++;
      state.jobs[jobID] = { jobID, installerID: session.characterID, status: 1, blueprintID: request.blueprintID };
      state.blueprintJob[request.blueprintID] = jobID;
      return { success: true, data: { jobID } };
    },
    quoteIndustryJob: (session, request) => {
      state.quotes.push({ ...request, materials: { ...request.materials } });
      return { success: true, quote: { materialMap: { 20: 2 * request.runs, 21: 2 * request.runs } } };
    },
    deliverIndustryJob: async (session, jobID) => {
      state.delivers.push(jobID);
      state.jobs[jobID].status = 101;
      delete state.blueprintJob[state.jobs[jobID].blueprintID];
      return { success: true };
    },
  };
}

function setup({ ready = true, skills = { [SKILL]: 5 }, blueprints = [], lab = true, jobOverride = null, members = null, extraJobs = [], repo = memRepo(), industry = fakeIndustry(), extra = {}, copyable = null } = {}) {
  const labNow = { on: lab };
  const reservations = createReservations({ repo });
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: HQ } : null);
  const divisions = createDivisions({ getCorporationRecord });
  const job = {
    key: "g1/600#0", nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, name: "Testhull", runs: 1,
    blueprint: { itemID: 801, typeID: 1600, isCopy: false, me: 0, te: 0 }, inputs: [{ typeID: 34, quantity: 1000 }],
    skills: [{ typeID: SKILL, level: 1 }], status: ready ? "ready" : "waiting",
    ...(jobOverride || {}),
  };
  const buildBoard = () => {
    const taken = reservations.list(CORP).some((entry) => entry.key === job.key) || industry.state.delivers.length > 0;
    const more = extraJobs.filter((entry) => !reservations.list(CORP).some((held) => held.key === entry.key));
    return { jobs: [...(taken ? [] : [job]), ...more], claimed: [], blueprints, ...(copyable ? { copyable } : {}) };
  };
  let board = null;
  const planning = {
    refreshes: 0,
    refresh() {
      this.refreshes += 1;
      board = buildBoard();
    },
    getBoard: () => buildBoard(),
    claimJob({ corporationID, jobKey, memberID }) {
      const claimed = reservations.claim({ corporationID, job: { key: jobKey }, memberID, board: { jobs: [job, ...extraJobs] } });
      if (claimed.success) this.refresh();
      return claimed;
    },
  };
  const sessions = [];
  const standIn = {
    available: true,
    rolesFor: (request) => {
      sessions.push(request);
      return 7n;
    },
    sessionFor: (characterID, options) => ({
      success: true,
      data: { session: { characterID, corporationID: CORP, stationID: options.stationID || HQ, solarsystemid2: 30000142, roles: options.roles }, station: {} },
    }),
  };
  let nowMs = 1000;
  const readMembers = () => members || [
    { memberID: MEMBER, name: "Ind", career: "industrialist", skills },
    { memberID: 2129000115, name: "Miner", career: "miner", skills },
  ];
  const worker = createIndustryWorker({
    reprocessor: null,
    wages: null,
    saleJobs: null,
    planning,
    reservations,
    divisions,
    standIn,
    readMembers,
    producers: [],
    baseStationOf: null,
    staticData: {
      getType: (typeID) => TYPES[typeID] || null,
      getBlueprintForProduct: (typeID) => (typeID === 600 ? { blueprintTypeID: 1600, activities: { manufacturing: { materials: [{ typeID: 34, quantity: 1000 }], skills: [{ typeID: SKILL, level: 1 }] } } }
        : typeID === 500 ? { blueprintTypeID: 1500, activities: { manufacturing: { materials: [{ typeID: 34, quantity: 100 }], skills: [{ typeID: SKILL, level: 1 }] } } }
          : null),
    },
    industry: () => industry,
    blueprintDefinition: (blueprintTypeID) => (blueprintTypeID === 1500 ? { productTypeID: 500, maxProductionLimit: 10, activities: {} } : blueprintTypeID === 1600 ? {
      productTypeID: 600,
      maxProductionLimit: 10,
      activities: {
        research_material: { skills: [{ typeID: SKILL, level: 1 }] },
        research_time: { skills: [{ typeID: SKILL, level: 1 }] },
        copying: { skills: [{ typeID: SKILL, level: 1 }] },
      },
    } : null),
    facility: (facilityID) => (facilityID === HQ && labNow.on ? { activities: { 1: {}, 3: {}, 4: {}, 5: {}, 8: {} } } : { activities: { 1: {} } }),
    now: () => nowMs,
    ...extra,
  });
  return { worker, industry, reservations, repo, sessions, planning, setNow: (value) => { nowMs = value; }, setLab: (on) => { labNow.on = on; } };
}

// The board lists a hull batch that waits for a copy of its blueprint type;
// the corp's original and ten BPCs of it sit at the HQ, the builds at another
// hub (so the copies at the HQ are no coverage for them, by the board's
// rules). Only the owner's cap stops the filler making an eleventh copy.
const OTHER_HUB = 60003761;
const OWN_BPO = { itemID: 801, typeID: 1600, isCopy: false, inJob: false, stationID: HQ, materialEfficiency: 0, timeEfficiency: 0 };
const hullCopy = (itemID, runs = 5) => ({ itemID, typeID: 1600, isCopy: true, inJob: false, runs, stationID: HQ, materialEfficiency: 0, timeEfficiency: 0 });
const HULL_BATCH = { key: "g1/600#0", nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, runs: 1, blueprint: null,
  inputs: [], skills: [{ typeID: SKILL, level: 1 }], status: "waiting" };
const pileBoard = (blueprints) => ({ jobs: [HULL_BATCH], claimed: [], copyable: [1600], buildStations: [OTHER_HUB], copyStations: [HQ], blueprints });

test("R1 member pick: ten BPCs at the center stop the filler copying; ME research takes the turn", async () => {
  const world = setup({ ready: false });
  world.planning.getBoard = () => (world.reservations.list(CORP).length ? { jobs: [], blueprints: [] }
    : pileBoard([OWN_BPO, ...Array.from({ length: 10 }, (_, index) => hullCopy(900 + index))]));
  await world.worker.tick(CORP);
  // The cap: the pile is full, so the member researches the original (ME, 4)
  // instead of starting an eleventh copy (5).
  assert.deepEqual(world.industry.state.installs.map((install) => [install.request.activityID, install.request.blueprintID]), [[4, 801]],
    "research, not another copy");
});

test("R1b member pick: nine BPCs at the center still allow the copy the board asks for", async () => {
  const world = setup({ ready: false });
  world.planning.getBoard = () => (world.reservations.list(CORP).length ? { jobs: [], blueprints: [] }
    : pileBoard([OWN_BPO, ...Array.from({ length: 9 }, (_, index) => hullCopy(900 + index))]));
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.installs.map((install) => install.request.activityID), [5], "under the cap: copy");
});

test("P3e member pick: twelve BPCs and a CEO goal of 25 let the worker copy; goal 10 (or none) keeps the cap and research takes the turn (red if capPile ignores the goal)", async () => {
  const twelve = Array.from({ length: 12 }, (_, index) => hullCopy(900 + index));
  const goals = (goal) => ({ centers: [{ stationID: HQ, rows: [{ blueprintTypeID: 1600, goal }] }] });
  const run = async (copyGoals) => {
    const world = setup({ ready: false });
    world.planning.getBoard = () => (world.reservations.list(CORP).length ? { jobs: [], blueprints: [] }
      : { ...pileBoard([OWN_BPO, ...twelve]), copyGoals });
    await world.worker.tick(CORP);
    return world.industry.state.installs.map((install) => install.request.activityID);
  };
  assert.deepEqual(await run(goals(25)), [5], "goal 25: the worker installs the copy above ten");
  assert.deepEqual(await run(goals(10)), [4], "goal 10: cap stays ten, research instead");
  assert.deepEqual(await run(undefined), [4], "no goals: cap stays ten, research instead");
});

// ---- the planner queue: the job board ----

// The tiny item world of the job board tests: 500 Hull Plate <- 1500;
// 600 Testhull <- 1600; 900 Test Ammo <- 1900 (bulk, 100 a run).
const NAMES = { 34: "Trit", 35: "Pye", 36: "Mex", 500: "Hull Plate", 600: "Testhull", 900: "Test Ammo" };
const MINERALS = new Set([34, 35, 36]);
const RECIPES = {
  500: { bp: 1500, per: 1, mats: [[34, 100], [35, 50]] },
  600: { bp: 1600, per: 1, mats: [[500, 4], [34, 1000], [36, 10]] },
  900: { bp: 1900, per: 100, mats: [[34, 30], [35, 10]] },
};
const SKILL_INDUSTRY = 3380;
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
          skills: [{ typeID: SKILL_INDUSTRY, level: 1 }],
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
    return { ...definition, maxProductionLimit: typeID === 900 ? 50 : 10,
      activities: { ...definition.activities, copying: { time: 60, skills: [{ typeID: SKILL_INDUSTRY, level: 1 }] } } };
  },
});
const MEMBERS = [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL_INDUSTRY]: 5 } }];

function bp(itemID, typeID, { copy = false, runs = -1, me = 0, inJob = false } = {}) {
  return { itemID, typeID, isCopy: copy, runs, materialEfficiency: me, timeEfficiency: 0, inJob };
}

// One board from one or more goals, with the copy rules on.
function boardFor(goals, { onHand = {}, blueprints = [], reservations = [], stations = null } = {}) {
  const plans = goals.map((goal, index) => {
    const goalID = 7 + index;
    const result = buildPlan({ goal: { goalID, ...goal }, stock: { items: onHand, blueprints }, members: MEMBERS, staticData: copyStatic,
      options: { canCopy: (typeID) => [1500, 1600, 1900].includes(typeID) } });
    return { goalID, goalName: "Goal", source: "stockpile", tree: result.tree, bill: result.bill };
  });
  return deriveBoard({
    plans, staticData: copyStatic, onHand, blueprints, reservations,
    copyable: [1500, 1600, 1900],
    ...(stations ? { stations, manufacturing: [stations[0].stationID], research: stations.map((station) => station.stationID) } : {}),
  });
}

const BATCH_ONHAND = { 34: 100000, 35: 100000, 36: 1000, 500: 1000 };

test("R2 planner queue: nine BPCs plus one queued copy job fill the center, so no second copy job is listed", () => {
  const nine = Array.from({ length: 9 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const queuedCopy = { key: "copy/802", nodeKey: "copy/802", kind: "copy", activityID: 5, blueprintItemID: 802, blueprintTypeID: 1600, runs: 1, memberID: 1 };
  const out = boardFor([{ kind: "manufacture", typeID: 600, quantity: 10 }],
    { onHand: BATCH_ONHAND, blueprints: [bp(802, 1600), ...nine], reservations: [queuedCopy] });
  assert.equal(out.jobs.some((job) => job.kind === "copy"), false, "9 held + 1 queued = 10: no new copy job");
});

test("R3 planner queue: nine BPCs leave room for one more, so the copy job is clamped to one copy", () => {
  const nine = Array.from({ length: 9 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const out = boardFor([{ kind: "manufacture", typeID: 600, quantity: 10 }],
    { onHand: BATCH_ONHAND, blueprints: [bp(802, 1600), ...nine] });
  const copy = out.jobs.find((job) => job.kind === "copy");
  assert.ok(copy, "one copy job for the waiting batch");
  // The ceiling (C1): nine held means one more copy, not the two the batches
  // and their spare would want.
  assert.deepEqual([copy.nodeKey, copy.runs, copy.blueprint.itemID], ["copies/1600", 1, 802]);
});

test("R4 the cap is per blueprint: ten BPCs of the hull do not block copying another type", () => {
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  // Eight plates on hand: the two hulls are covered, the twenty-plate goal is not, and no
  // plate copies exist yet, so that type must still get its copy job.
  const out = boardFor([{ kind: "manufacture", typeID: 600, quantity: 2 }, { kind: "manufacture", typeID: 500, quantity: 20 }],
    { onHand: { 34: 100000, 35: 100000, 36: 1000, 500: 8 }, blueprints: [bp(802, 1600), bp(803, 1500), ...ten] });
  assert.equal(out.jobs.some((job) => job.nodeKey === "copies/1600"), false, "the hull pile is full");
  assert.equal(out.jobs.some((job) => job.nodeKey === "copies/1500"), true, "the plates still get their copy job");
});

test("R5 the cap counts every center; a pile the build cannot reach still lets the shortfall copy land at the build hub (red on e2a161916)", () => {
  const HOME = 60000001;
  const PILE = 60000002;
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 5 }));
  const stations = [
    { stationID: HOME, onHand: BATCH_ONHAND, blueprints: [bp(802, 1600)] },
    { stationID: PILE, onHand: {}, blueprints: ten },
  ];
  const out = boardFor([{ kind: "manufacture", typeID: 600, quantity: 1 }], { stations, blueprints: [] });
  const copies = out.jobs.filter((job) => job.kind === "copy");
  assert.equal(copies.length, 1, "one shortfall copy past the cap");
  assert.deepEqual([copies[0].stationID, copies[0].runs, copies[0].licensedRuns, copies[0].exception], [HOME, 1, 1, true],
    "at the build hub that researches, carrying the batch's run no usable copy covers");
});

test("R5b no center both researches and manufactures: no shortfall copy, the page gets the reason (red on e2a161916)", () => {
  const BLD = 60000003;
  const PILE = 60000004;
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const stations = [
    { stationID: BLD, onHand: BATCH_ONHAND, blueprints: [] },
    { stationID: PILE, onHand: {}, blueprints: [bp(802, 1600), ...ten] },
  ];
  const plan = buildPlan({
    goal: { goalID: 7, kind: "manufacture", typeID: 600, quantity: 5 },
    stock: { items: BATCH_ONHAND, blueprints: [] }, members: MEMBERS, staticData: copyStatic,
    options: { canCopy: (typeID) => [1500, 1600, 1900].includes(typeID) },
  });
  const out = deriveBoard({
    plans: [{ goalID: 7, goalName: "Goal", source: "stockpile", tree: plan.tree, bill: plan.bill }],
    staticData: copyStatic, onHand: BATCH_ONHAND, blueprints: [], copyable: [1600],
    stations, manufacturing: [BLD], research: [PILE],
  });
  assert.equal(out.jobs.some((job) => job.kind === "copy"), false, "no usable center: no copy job");
  assert.deepEqual(out.copyBlocked, [{ blueprintTypeID: 1600, copies: 10, centerStationID: PILE, hubStationID: BLD }],
    "the page names the pile and the build hub it cannot be used at");
});

test("F-RV2-1 a center that both researches and manufactures exists but its original is busy: the page gets that reason (red on cb52aa7fb)", () => {
  const HOME = 60000001;
  const PILE = 60000002;
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const stations = [
    { stationID: HOME, onHand: BATCH_ONHAND, blueprints: [bp(802, 1600, { inJob: true })] },
    { stationID: PILE, onHand: {}, blueprints: ten },
  ];
  const plan = buildPlan({
    goal: { goalID: 7, kind: "manufacture", typeID: 600, quantity: 5 },
    stock: { items: BATCH_ONHAND, blueprints: [] }, members: MEMBERS, staticData: copyStatic,
    options: { canCopy: (typeID) => [1500, 1600, 1900].includes(typeID) },
  });
  const out = deriveBoard({
    plans: [{ goalID: 7, goalName: "Goal", source: "stockpile", tree: plan.tree, bill: plan.bill }],
    staticData: copyStatic, onHand: BATCH_ONHAND, blueprints: [], copyable: [1600],
    stations, manufacturing: [HOME], research: [HOME, PILE],
  });
  assert.equal(out.jobs.some((job) => job.kind === "copy"), false, "no free original at the both center: no copy job");
  assert.deepEqual(out.copyBlocked, [{ blueprintTypeID: 1600, copies: 0, centerStationID: 0, hubStationID: HOME, originalBusy: true }],
    "the page names the busy original, not a pile it cannot reach");
});

test("R6 the existing pile is untouched: 25 BPCs stay, manufacturing builds from them, no copy job", () => {
  const pile = Array.from({ length: 25 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const before = pile.map((entry) => entry.itemID);
  const out = boardFor([{ kind: "manufacture", typeID: 600, quantity: 5 }],
    { onHand: BATCH_ONHAND, blueprints: [bp(802, 1600), ...pile] });
  const hulls = out.jobs.filter((job) => job.kind === "manufacture");
  assert.equal(hulls.length, 5);
  assert.ok(hulls.every((job) => job.status === "ready" && job.blueprint && job.blueprint.isCopy), "all five build from the pile");
  assert.equal(out.jobs.some((job) => job.kind === "copy"), false, "no new copy job over the cap");
  assert.deepEqual(pile.map((entry) => entry.itemID), before, "nothing removed from the pile");
  assert.equal(pile.length, 25);
});

// ---- the cap is a ceiling: never more than ten, also within one pass ----

// A queued claim for the cap's accounting (the resume path writes the same
// shaped rows under the planning reservations).
function seedClaim(world, entry) {
  world.repo.write("playerCorpPlanning", `/reservations/${CORP}/${entry.key}`, { stage: "claimed", ...entry });
}

test("R7 member pick: nine copies at the center leave room for one more, not a two-copy job", async () => {
  const world = setup({ ready: false });
  world.planning.getBoard = () => (world.reservations.list(CORP).length ? { jobs: [], blueprints: [] }
    : pileBoard([OWN_BPO, ...Array.from({ length: 9 }, (_, index) => hullCopy(900 + index))]));
  await world.worker.tick(CORP);
  const copies = world.industry.state.installs.filter((install) => install.request.activityID === 5);
  assert.equal(copies.length, 1, "one copy job");
  assert.equal(copies[0].request.runs, 1, "the ceiling: the room left is one copy, not two");
});

// A T2 plan with the invention node and the T1 copy node it waits for, as the
// planner makes them (planner.js: licensedRuns per copy, runs = copies).
function inventionCopyPlan({ goalID = 7, attempts = 1, copies = 1, licensedRuns = 1 } = {}) {
  const copy = {
    typeID: 1700, name: "T1 BP", needed: attempts, inStock: 0, short: attempts, runs: copies, activity: "copy",
    productTypeID: 700, licensedRuns, skills: [{ typeID: SKILL_INDUSTRY, level: 1 }],
    blueprint: { typeID: 1700, itemID: 41, isCopy: false, me: 0, te: 0 }, children: [], blockers: [],
  };
  const invention = {
    typeID: 1710, name: "T2 BP", needed: 1, inStock: 0, short: 1, runs: attempts, activity: "invention",
    productTypeID: 710, chance: 0.36, runsPerCopy: 10, decryptor: null, materials: [{ typeID: 20, quantity: 2 }],
    skills: [{ typeID: 11000, level: 1 }], blueprint: { typeID: 1700, itemID: null, isCopy: true, me: 0, te: 0 },
    children: [copy], blockers: [],
  };
  return { goalID, goalName: "T2", source: "project", tree: {
    typeID: 710, name: "T2 item", needed: 1, inStock: 0, short: 1, runs: 0, children: [invention], blockers: [],
    blueprint: { typeID: 1710, itemID: null, isCopy: true, me: 2, te: 4 },
  }, bill: [] };
}

test("R8 same pass: two free originals and two copy nodes at nine never pass ten between them", () => {
  const nine = Array.from({ length: 9 }, (_, index) => bp(900 + index, 1700, { copy: true, runs: 1 }));
  const plans = [inventionCopyPlan({ goalID: 7 }), inventionCopyPlan({ goalID: 8 })];
  const out = deriveBoard({ plans, staticData: copyStatic, onHand: { 20: 100 }, blueprints: [bp(41, 1700), bp(42, 1700), ...nine] });
  const copies = out.jobs.filter((job) => job.kind === "copy");
  assert.equal(copies.length, 1, "the second consumer sees the first copy job");
  assert.ok(9 + copies.reduce((sum, job) => sum + job.runs, 0) <= 10, "the pile never jumps over ten");
});

test("R9 planner queue: the invention copy node is clamped at nine and capped at ten", () => {
  const nine = Array.from({ length: 9 }, (_, index) => bp(900 + index, 1700, { copy: true, runs: 1 }));
  const plan = () => inventionCopyPlan({ goalID: 7, attempts: 2, copies: 2 });
  const out = deriveBoard({ plans: [plan()], staticData: copyStatic, onHand: { 20: 100 }, blueprints: [bp(41, 1700), ...nine] });
  const copy = out.jobs.find((job) => job.kind === "copy");
  assert.ok(copy, "the invention copy node lists its copy job");
  assert.deepEqual([copy.runs, copy.licensedRuns], [1, 1], "nine held: one more copy, not two");
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1700, { copy: true, runs: 1 }));
  const full = deriveBoard({ plans: [plan()], staticData: copyStatic, onHand: { 20: 100 }, blueprints: [bp(41, 1700), ...ten] });
  assert.equal(full.jobs.some((job) => job.kind === "copy"), false, "ten held: no copy job (a build exception is not for invention)");
});

test("R10 member pick: the non-copyable filler is clamped to the room left", async () => {
  const world = setup({ ready: false });
  const waiting = Array.from({ length: 11 }, (_, index) => ({ ...HULL_BATCH, key: `g1/600#${index}`, nodeKey: "g1/600", runs: 5 }));
  // Nine copies whose runs are already spoken for fill the center's pile (the
  // cap counts the BPCs, not their free runs); eleven batches of five wait.
  const spent = Array.from({ length: 9 }, (_, index) => hullCopy(900 + index, 0));
  world.planning.getBoard = () => ({ jobs: waiting, blueprints: [{ ...OWN_BPO, materialEfficiency: 10, timeEfficiency: 20 }, ...spent], claimed: [] });
  await world.worker.tick(CORP);
  const copies = world.industry.state.installs.filter((install) => install.request.activityID === 5);
  assert.equal(copies.length, 1, "one copy job");
  assert.deepEqual([copies[0].request.runs, copies[0].request.licensedRuns], [1, 5], "one more copy, sized for the batch");
});

test("R11 corp-wide cap: a full pile elsewhere counts; only the runs no copy covers may be copied (red on the per-center tree)", async () => {
  const world = setup({ ready: false });
  const elsewhere = Array.from({ length: 10 }, (_, index) => ({ ...hullCopy(900 + index, 1), stationID: OTHER_HUB }));
  world.planning.getBoard = () => ({
    jobs: Array.from({ length: 12 }, (_, index) => ({ ...HULL_BATCH, key: `g1/600#${index}`, nodeKey: "g1/600", runs: 5 })),
    blueprints: [OWN_BPO, ...elsewhere],
    claimed: [],
    copyable: [1600],
    buildStations: [HQ],
    copyStations: [HQ],
  });
  await world.worker.tick(CORP);
  const copies = world.industry.state.installs.filter((install) => install.request.activityID === 5);
  assert.equal(copies.length, 1, "the per-center tree starts five copies; the corp cap asks for one exception copy");
  assert.deepEqual([copies[0].request.runs, copies[0].request.licensedRuns], [1, 5],
    "one copy carrying the five runs no copy the build can use covers");
});

test("R11b member pick: copies at another center with the runs do not cover the build; the shortfall copy lands at the build hub (red on e2a161916)", async () => {
  const world = setup({ ready: false });
  const elsewhere = Array.from({ length: 10 }, (_, index) => ({ ...hullCopy(900 + index, 5), stationID: OTHER_HUB }));
  world.planning.getBoard = () => ({
    jobs: [{ ...HULL_BATCH, runs: 5 }],
    blueprints: [OWN_BPO, ...elsewhere],
    claimed: [],
    copyable: [1600],
    buildStations: [HQ],
    copyStations: [HQ],
  });
  await world.worker.tick(CORP);
  const copies = world.industry.state.installs.filter((install) => install.request.activityID === 5);
  assert.equal(copies.length, 1, "the pile elsewhere does not cover the build: one shortfall copy");
  assert.deepEqual([copies[0].request.runs, copies[0].request.licensedRuns], [1, 5],
    "one copy at the build hub carrying the five runs");
});

// Final review 91 F1 (probe FP2): a shortfall copy the board already lists
// READY but nobody claimed is coming too, so a second free original of the
// type at the same hub must not start another copy in the same pass.
const MEMBER2 = 2129000116;
const TWO_INDUSTRIALISTS = [
  { memberID: MEMBER, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } },
  { memberID: MEMBER2, name: "Ind2", career: "industrialist", skills: { [SKILL]: 5 } },
];
const SECOND_BPO = { ...OWN_BPO, itemID: 802 };
const readyShortfallCopy = {
  key: "copies/1600#9", nodeKey: "copies/1600", goalID: "g1", kind: "copy", activityID: 5, typeID: 600, productTypeID: 600,
  runs: 1, licensedRuns: 5, blueprint: { itemID: 801, typeID: 1600, isCopy: false, me: 0, te: 0 }, inputs: [],
  skills: [{ typeID: SKILL, level: 1 }], status: "ready", exception: true, stationID: HQ,
  copyFor: { batchRuns: 5, perRun: 1, maxRuns: 10 },
};

test("F1 the board's ready shortfall copy is coming: a second free original starts no second copy (red on cb52aa7fb)", async () => {
  const world = setup({ ready: false, members: TWO_INDUSTRIALISTS, extraJobs: [readyShortfallCopy] });
  const ten = Array.from({ length: 10 }, (_, index) => hullCopy(900 + index, 1));
  world.planning.getBoard = () => {
    const held = new Set(world.reservations.list(CORP).map((entry) => entry.key));
    return {
      jobs: [{ ...HULL_BATCH, runs: 5 }, ...[readyShortfallCopy].filter((job) => !held.has(job.key))],
      blueprints: [OWN_BPO, SECOND_BPO, ...ten],
      claimed: [], copyable: [1600], buildStations: [HQ], copyStations: [HQ],
    };
  };
  await world.worker.tick(CORP);
  const copies = world.industry.state.installs.filter((install) => install.request.activityID === 5);
  assert.deepEqual(copies.map((install) => [install.request.blueprintID, install.request.runs, install.request.licensedRuns]),
    [[801, 1, 5]], "one shortfall copy in total: the board's job, not a second one from original 802");
});

test("F1 control: no shortfall copy on the board, two free originals -> one copy (probe FP1)", async () => {
  const world = setup({ ready: false, members: TWO_INDUSTRIALISTS });
  const ten = Array.from({ length: 10 }, (_, index) => hullCopy(900 + index, 1));
  world.planning.getBoard = () => ({
    jobs: [{ ...HULL_BATCH, runs: 5 }], blueprints: [OWN_BPO, SECOND_BPO, ...ten],
    claimed: [], copyable: [1600], buildStations: [HQ], copyStations: [HQ],
  });
  await world.worker.tick(CORP);
  const copies = world.industry.state.installs.filter((install) => install.request.activityID === 5);
  assert.equal(copies.length, 1, "one shortfall copy for the waiting batch");
});

test("R12 member pick: a running copy job counts once (incoming copies, not its claim too)", async () => {
  const world = setup({ ready: false });
  const held = Array.from({ length: 8 }, (_, index) => hullCopy(900 + index, 1));
  const incoming = { itemID: 0, typeID: 1600, isCopy: true, runs: 1, stationID: HQ, incoming: true };
  // A second, free original (803) of the same type: the running copy job on
  // 802 holds that original, not this one.
  const freeOriginal = { itemID: 803, typeID: 1600, isCopy: false, inJob: false, stationID: HQ, materialEfficiency: 0, timeEfficiency: 0 };
  world.planning.getBoard = () => ({
    jobs: Array.from({ length: 12 }, (_, index) => ({ ...HULL_BATCH, key: `g1/600#${index}`, nodeKey: "g1/600" })),
    blueprints: [OWN_BPO, freeOriginal, ...held, incoming],
    claimed: [],
    copyable: [1600],
    buildStations: [HQ],
    copyStations: [HQ],
  });
  // A valid running job keeps the installed claim (the worker drops a claim
  // whose job is gone), so the claim and its incoming copy are both present.
  world.industry.state.jobs[77] = { jobID: 77, installerID: 2129000116, status: 1, blueprintID: 802 };
  seedClaim(world, { key: "copy/run1", activityID: 5, blueprintTypeID: 1600, blueprintItemID: 802, runs: 1, licensedRuns: 1, memberID: 2129000116, stage: "installed", stationID: HQ, jobID: 77 });
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.installs.map((install) => install.request.activityID), [5], "nine copies there: one more fits");
  assert.equal(world.industry.state.installs[0].request.runs, 1, "the room left is one copy");
});

// ---- the owner's exception (BPC EXCEPTION A) ----

test("R13 exception: ten too-small copies and a waiting build get one copy sized for it", () => {
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const out = boardFor([{ kind: "manufacture", typeID: 600, quantity: 22 }], { onHand: BATCH_ONHAND, blueprints: [bp(802, 1600), ...ten] });
  const copies = out.jobs.filter((job) => job.kind === "copy");
  assert.equal(copies.length, 1, "exactly one exception copy job");
  assert.deepEqual([copies[0].runs, copies[0].licensedRuns, copies[0].status, copies[0].blueprint.itemID], [1, 2, "ready", 802]);
  assert.equal(copies[0].exception, true, "the owner's exception");
});

test("R13w member pick: the exception makes one copy sized for a waiting build the pile cannot cover", async () => {
  const world = setup({ ready: false });
  const ten = Array.from({ length: 10 }, (_, index) => hullCopy(900 + index, 1));
  world.planning.getBoard = () => ({
    jobs: [{ ...HULL_BATCH, runs: 5 }],
    blueprints: [OWN_BPO, ...ten],
    claimed: [],
    copyable: [1600],
    buildStations: [HQ],
    copyStations: [HQ],
  });
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.installs.map((install) => install.request.activityID), [5], "a copy, not research");
  assert.deepEqual([world.industry.state.installs[0].request.runs, world.industry.state.installs[0].request.licensedRuns], [1, 5], "one copy sized for the batch");
});

test("R14 exception: it does not repeat while the exception's copy is queued or running", () => {
  const ten = Array.from({ length: 10 }, (_, index) => bp(900 + index, 1600, { copy: true, runs: 1 }));
  const goal = { kind: "manufacture", typeID: 600, quantity: 22 };
  const queued = { key: "copies/1600#0", nodeKey: "copies/1600", kind: "copy", activityID: 5, blueprintItemID: 802, blueprintTypeID: 1600, runs: 1, licensedRuns: 2, memberID: 1, stage: "claimed" };
  const waiting = boardFor([goal], { onHand: BATCH_ONHAND, blueprints: [bp(802, 1600), ...ten], reservations: [queued] });
  assert.equal(waiting.jobs.some((job) => job.kind === "copy"), false, "the queued copy is the exception's: no second one");
  const incoming = { itemID: 0, typeID: 1600, isCopy: true, runs: 2, incoming: true };
  const running = boardFor([goal], { onHand: BATCH_ONHAND, blueprints: [bp(802, 1600), ...ten, incoming] });
  assert.equal(running.jobs.some((job) => job.kind === "copy"), false, "the running exception copy holds the batch's runs: no second one");
});

test("R15 exception: a queued copy with the batch's runs means no exception copy", () => {
  const queued = Array.from({ length: 10 }, (_, index) => ({ key: `copy/c${index}`, nodeKey: `copy/c${index}`, kind: "copy", activityID: 5, blueprintTypeID: 1600, runs: 1, licensedRuns: 5, memberID: 1, stage: "claimed" }));
  const out = boardFor([{ kind: "manufacture", typeID: 600, quantity: 12 }], { onHand: BATCH_ONHAND, blueprints: [bp(802, 1600)], reservations: queued });
  assert.equal(out.jobs.some((job) => job.kind === "copy"), false, "a copy with enough runs is coming: no exception copy");
});
