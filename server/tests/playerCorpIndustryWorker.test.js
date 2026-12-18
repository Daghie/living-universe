"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createIndustryWorker, jobSlotLimit } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");

const CORP = 98000001;
const HQ = 60003760;
const OFFICE = 500;
const MEMBER = 2129000114;
const SKILL = 3380;
// 600 Testhull (category 6, a ship) <- blueprint 1600; 500 Hull Plate (category 17) <- 1500.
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

function setup({ ready = true, skills = { [SKILL]: 5 }, reprocessor = null, blueprints = [], lab = true, wages = null, saleJobs = null, snapshot = false, jobOverride = null, members = null, producers = [], extraJobs = [], baseStationOf = null, repo = memRepo(), industry = fakeIndustry(), makeQueue = null, extra = {}, copyable = null } = {}) {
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
  // Built once: gone from the board after the first delivery. extraJobs: more
  // batches (each its own blueprint) listed while nobody holds them.
  const buildBoard = () => {
    const taken = reservations.list(CORP).some((entry) => entry.key === job.key) || industry.state.delivers.length > 0;
    const more = extraJobs.filter((entry) => !reservations.list(CORP).some((held) => held.key === entry.key));
    return { jobs: [...(taken ? [] : [job]), ...more], claimed: [], blueprints, ...(copyable ? { copyable } : {}) };
  };
  // snapshot: like the real planner, getBoard returns the board built at
  // the last refresh, and a successful claim refreshes it.
  let board = null;
  const planning = {
    refreshes: 0,
    refresh() {
      this.refreshes += 1;
      board = buildBoard();
    },
    getBoard: () => (snapshot ? board : buildBoard()),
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
    reprocessor,
    wages,
    saleJobs,
    planning,
    reservations,
    divisions,
    standIn,
    readMembers,
    // makeQueue({ ledger, members }): a queue over a repo the test keeps (a restart).
    ...(makeQueue ? { queue: makeQueue({ ledger: reservations.ledger, members: readMembers }) } : {}),
    producers,
    baseStationOf,
    staticData: {
      getType: (typeID) => TYPES[typeID] || null,
      getBlueprintForProduct: (typeID) => (typeID === 600 ? { blueprintTypeID: 1600, activities: { manufacturing: { materials: [{ typeID: 34, quantity: 1000 }], skills: [{ typeID: SKILL, level: 1 }] } } }
        : typeID === 500 ? { blueprintTypeID: 1500, activities: { manufacturing: { materials: [{ typeID: 34, quantity: 100 }], skills: [{ typeID: SKILL, level: 1 }] } } }
          : null),
    },
    industry: () => industry,
    blueprintDefinition: (blueprintTypeID) => (blueprintTypeID === 1500 ? { productTypeID: 500, activities: {} } : blueprintTypeID === 1600 ? {
      productTypeID: 600,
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

test("a structured project read refusal preserves the delivered claim, unpaid wage and saved goal", async t => {
  const store = require("../src/gameStore");
  const { createTableRepository } = require("../src/gameStore/tableRepository");
  const { createTableRepo } = require("../src/_secondary/playerCorporations/adapters/tableRepo");
  const { createProjectProgress } = require("../src/_secondary/playerCorporations/jobs/projectProgress");
  const { listProjectGoals } = require("../src/_secondary/playerCorporations/planner/projectGoals");
  const { manufactureItem } = require("./helpers/playerCorp/goalConfig");
  const goals = require("../src/services/corporation/corpGoalsState");
  const nativeIndustry = require("../src/services/industry/industryRuntimeState");
  const items = require("../src/services/inventory/itemStore");
  const goalID = "63f98503-aabc-4b67-9d8a-2d688a4269c1";
  const goalPath = `/goalsByID/${goalID}`;
  const planning = createTableRepo(store, { table: "playerCorpPlanning" });
  const careers = createTableRepository("service:corporation", { strict: true });
  const industry = createTableRepository("service:industry", { strict: true });
  const row = { goalID, corporationID: CORP, createdByCharacterID: MEMBER, createdAtMs: 1000,
    name: "Delivered project", state: goals.GOAL_STATE.ACTIVE, desiredProgress: 2, currentProgress: 0,
    contributionConfig: manufactureItem([600]), contributors: {} };
  assert.equal(careers.write("corporationGoals", goalPath, row).success, true);
  assert.equal(store.flushTableSync("corporationGoals").success, true);
  const wagesPaid = [];
  let savedPlanAtPay;
  const projectProgress = createProjectProgress({ repo: planning, table: "playerCorpPlanning", goals: () => goals,
    listProjectGoals: corporationID => listProjectGoals({ listGoals: goals.getGoalsForCorporation, corporationID, now: () => 1000 }),
    manufacturedEvidence: nativeIndustry.getManufacturingDeliveryEvidence,
    notices: () => ({}), funding: () => ({}), deliveries: () => ({}), itemStore: () => items,
    getOffice: () => null, divisionFlags: () => [115], now: () => 1000 });
  async function pendingDelivery(jobID) {
    const fixture = fakeIndustry();
    fixture.state.nextJobID = jobID;
    const world = setup({ repo: planning, industry: fixture,
      jobOverride: { goalID, nodeKey: `${goalID}/600`, key: `${goalID}/600#0` },
      wages: { pay: async entry => {
        if (wagesPaid.length === 0) {
          savedPlanAtPay = planning.readPersisted("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(`made:v2:${jobID}`)}`);
        }
        wagesPaid.push(entry.key);
        return { success: true, data: { net: 4 } };
      } }, extra: { projectProgress } });
    await world.worker.tick(CORP);
    assert.equal(world.reservations.list(CORP)[0]?.jobID, jobID);

    // The worker fixture advances the installation clock. The delivered job
    // and its exact output go through the production SQLite proof reader.
    const receiptID = `00000000-0000-4000-8000-${String(jobID).padStart(12, "0")}`;
    assert.equal(industry.write("industryJobs", `/jobs/${jobID}`, { jobID, ownerID: CORP, installerID: MEMBER,
      activityID: 1, productTypeID: 600, status: 101, successfulRuns: 1, deliveryReceiptID: receiptID,
      outputLocationID: OFFICE, outputInventoryLocationID: OFFICE, outputFlagID: 117, outputInventoryFlagID: 117 }).success, true);
    assert.equal(store.flushTableSync("industryJobs").success, true);
    const output = items.grantItemsToOwnerLocationIdempotent(CORP, OFFICE, 117,
      [{ itemType: { typeID: 600, name: "Testhull", categoryID: 6, groupID: 25, volume: 10 }, quantity: 1 }],
      { receiptKey: `evejsIndustryOutput:${receiptID}:v2`, receiptMetadata: { domain: "industry", jobID, activityID: 1 } });
    assert.equal(output.durable, true, JSON.stringify(output));
    assert.equal(nativeIndustry.getManufacturingDeliveryEvidence(jobID).data?.deliveryReceiptID, receiptID);
    world.industry.state.clockReady = true;
    return world;
  }

  const jobID = 900, world = await pendingDelivery(jobID);
  const originalRead = store.read, goalRevision = store.getTableMutationRevision("corporationGoals");
  const ownerReads = new Set();
  let malformed = false;
  const refused = t.mock.method(store, "read", (table, path) => {
    if (table !== "corporationGoals") return originalRead(table, path);
    ownerReads.add(path);
    if (!malformed) return { success: false, errorMsg: "READ_ERROR", data: null };
    if (path === "/") return { success: true, data: { goalsByID: null } };
    if (path === "/goalsByID") return { success: true, data: null };
    return { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
  });
  try {
    for (malformed of [false, true]) {
      await world.worker.tick(CORP);
      assert.deepEqual(wagesPaid, [], "an unknown goal read cannot authorize wage settlement");
      assert.equal(world.reservations.list(CORP)[0]?.jobID, jobID);
      assert.equal(store.getTableMutationRevision("corporationGoals"), goalRevision);
      assert.deepEqual(store.readPersisted("corporationGoals", goalPath).data, row);
    }
  } finally { refused.mock.restore(); }
  assert.deepEqual(ownerReads, new Set(["/", goalPath, "/goalsByID"]));
  assert.deepEqual(world.industry.state.delivers, [jobID]);

  // The worker may pay once the persisted plan owns the retry. Goal credit
  // keeps running on its own owner and must be checked at its own SQL fence.
  const goalReceiptKey = `playerCorp:made:v2:${jobID}`;
  const end = Date.now() + 10000;
  let saved;
  do {
    await world.worker.tick(CORP);
    saved = store.readPersisted("corporationGoals", goalPath).data;
    if (wagesPaid.length && saved?.workReceipts?.[goalReceiptKey]) break;
    await new Promise(resolve => setTimeout(resolve, 5));
  } while (Date.now() < end);
  await world.worker.tick(CORP);
  assert.deepEqual(wagesPaid, [`job:${jobID}`]);
  assert.equal(savedPlanAtPay?.success, true);
  assert.equal(savedPlanAtPay.data.protocol, 2);
  assert.deepEqual(savedPlanAtPay.data.intent, {
    corporationID: CORP, characterID: MEMBER, jobID, jobKey: `${goalID}/600#0`, goalID, nodeKey: `${goalID}/600`, typeID: 600, units: 1,
    native: { jobID, ownerID: CORP, installerID: MEMBER, productTypeID: 600, quantity: 1,
      deliveryReceiptID: "00000000-0000-4000-8000-000000000900" },
  });
  assert.equal(world.reservations.list(CORP).length, 0);
  assert.deepEqual(world.industry.state.delivers, [jobID]);
  assert.equal(saved?.currentProgress, 1);
  assert.equal(saved.workReceipts?.[goalReceiptKey]?.credited, 1);

  const { ACTIVE, CLOSED, EXPIRED } = goals.GOAL_STATE;
  const terminalCases = [
    ["matching legacy record", 901, () => {
      const key = `made:${goalID}_600#0:901`;
      assert.equal(planning.write("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(key)}`, { key, done: false }).success, true);
      assert.equal(store.flushTableSync("playerCorpPlanning").success, true);
    }],
    ["closed goal", 902, () => goals.updateGoalState(goalID, goal => ({ ...goal, state: CLOSED }))],
    ["expired goal", 903, () => goals.updateGoalState(goalID, goal => ({ ...goal, state: EXPIRED }))],
    ["overdue goal", 904, () => goals.updateGoalState(goalID, goal => ({ ...goal, state: ACTIVE, dueAtMs: 999 }))],
    ["deleted goal", 905, () => goals.removeGoal(goalID)],
  ];
  for (const [name, id, prepare] of terminalCases) {
    await t.test(`a delivered ${name} releases once and credits nothing`, async () => {
      const next = await pendingDelivery(id);
      prepare();
      const count = wagesPaid.length;
      await next.worker.tick(CORP);
      await next.worker.tick(CORP);
      assert.deepEqual(wagesPaid.slice(count), [`job:${id}`]);
      assert.equal(next.reservations.list(CORP).length, 0);
      assert.deepEqual(next.industry.state.delivers, [id]);
      assert.equal(planning.read("playerCorpPlanning", `/progress/${CORP}/${encodeURIComponent(`made:v2:${id}`)}`).success, false);
      const goal = goals.getGoal(goalID);
      assert.equal(goal?.currentProgress ?? null, id === 905 ? null : 1);
    });
  }
});

test("a free industrialist claims a ready batch, installs it through raw, and delivers it when ready", async () => {
  const { worker, industry, reservations, sessions } = setup();
  const first = await worker.tick(CORP);
  assert.deepEqual(first, { advanced: 0, claimed: 1 });
  assert.equal(industry.state.installs.length, 1);
  const { request, session } = industry.state.installs[0];
  assert.equal(session.characterID, MEMBER);
  assert.deepEqual(request.inputLocation, { itemID: OFFICE, flagID: 115, ownerID: CORP });
  assert.deepEqual(request.outputLocation, { itemID: OFFICE, flagID: 117, ownerID: CORP }, "a ship goes to Assets");
  assert.deepEqual(request.account, [CORP, 1000]);
  assert.equal(request.blueprintID, 801);
  assert.equal(request.activityID, 1);
  assert.equal(request.runs, 1);
  assert.deepEqual(sessions[0], { industry: true, science: false, hangarFlags: [115, 116, 117, 118, 119], walletKey: 1000 });
  const held = reservations.heldBy(CORP, MEMBER);
  assert.equal(held.stage, "installed");
  assert.equal(held.jobID, 900);
  assert.equal(reservations.ledger.isFree(CORP, MEMBER), true, "the member is free while the job runs");
  assert.equal(worker.describeMember(CORP, MEMBER), "building 1 x Testhull for the corp");
  // Not ready yet: nothing happens, and the member claims nothing else.
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1);
  assert.deepEqual(industry.state.delivers, []);
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.deepEqual(industry.state.delivers, [900]);
  assert.equal(reservations.heldBy(CORP, MEMBER), null);
  assert.deepEqual(worker.stats(), { installed: 1, delivered: 1, failed: 0, reprocessed: 0, wages: 0 });
});

test("a restart in 'installing' adopts the job raw already made instead of installing twice", async () => {
  const { worker, industry, reservations } = setup();
  const claimed = reservations.claim({ corporationID: CORP, job: { key: "g1/600#0" }, memberID: MEMBER, board: { jobs: [{
    key: "g1/600#0", nodeKey: "g1/600", typeID: 600, runs: 1, status: "ready", inputs: [], blueprint: { itemID: 801, typeID: 1600 },
  }] } });
  assert.equal(claimed.success, true);
  reservations.update(CORP, "g1/600#0", { stage: "installing", request: { blueprintID: 801 } });
  // raw installed it before the crash.
  industry.state.jobs[950] = { jobID: 950, installerID: MEMBER, status: 1, blueprintID: 801 };
  industry.state.blueprintJob[801] = 950;
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 0);
  assert.equal(reservations.heldBy(CORP, MEMBER).jobID, 950);
});

test("a restart in 'installing' with no job sends raw the saved request again", async () => {
  const { worker, industry, reservations } = setup();
  reservations.claim({ corporationID: CORP, job: { key: "g1/600#0" }, memberID: MEMBER, board: { jobs: [{
    key: "g1/600#0", nodeKey: "g1/600", typeID: 600, runs: 1, status: "ready", inputs: [], blueprint: { itemID: 801, typeID: 1600 },
  }] } });
  const saved = { blueprintID: 801, marker: "same request" };
  reservations.update(CORP, "g1/600#0", { stage: "installing", request: saved });
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1);
  assert.deepEqual(industry.state.installs[0].request, saved);
});

test("a refused install drops the claim, shows the reason, and cools the batch down", async () => {
  const { worker, industry, reservations, setNow } = setup();
  industry.state.refuse = "Missing materials";
  await worker.tick(CORP);
  assert.equal(reservations.heldBy(CORP, MEMBER), null);
  assert.deepEqual(worker.recentFailures(CORP), [{ name: "Testhull", reason: "install refused: Missing materials" }]);
  // Cooling down: not claimed again on the next pass.
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1);
  setNow(1000 + 11 * 60 * 1000);
  industry.state.refuse = null;
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 2);
  assert.deepEqual(worker.recentFailures(CORP), []);
});

test("a member without the job's skills, or a waiting batch, claims nothing", async () => {
  const unskilled = setup({ skills: {} });
  assert.deepEqual(await unskilled.worker.tick(CORP), { advanced: 0, claimed: 0 });
  const waiting = setup({ ready: false });
  assert.deepEqual(await waiting.worker.tick(CORP), { advanced: 0, claimed: 0 });
});

test("a job delivered or gone elsewhere releases the claim", async () => {
  const { worker, industry, reservations } = setup();
  await worker.tick(CORP);
  // The CEO delivered it in the client.
  industry.state.jobs[900].status = 101;
  delete industry.state.blueprintJob[801];
  await worker.tick(CORP);
  assert.equal(industry.state.delivers.length, 0);
  // Released, then the free member claims the batch again (the fake board still lists it).
  assert.equal(reservations.heldBy(CORP, MEMBER).jobID, 901);
});

test("a wrapped raw refusal shows raw's own reason, not 'Wrapped remote exception'", async () => {
  const { worker, industry } = setup();
  // As raw threw it live for a TE install where the HQ has no TE facility.
  industry.state.refuse = Object.assign(new Error("Wrapped remote exception"), {
    name: "MachoWrappedException",
    machoErrorResponse: { payload: { header: [
      { type: "token", value: "eveexceptions.UserError" },
      ["IndustryValidationError", { type: "dict", entries: [["errors", { type: "list", items: [{ type: "tuple", items: [
        { type: "object", name: "util.KeyVal", args: { type: "dict", entries: [["value", 33], ["name", "FACILITY_ACTIVITY"]] } },
        { type: "tuple", items: [] },
      ] }] }]] }],
    ] } },
  });
  await worker.tick(CORP);
  assert.deepEqual(worker.recentFailures(CORP), [{ name: "Testhull", reason: "install refused: IndustryValidationError: FACILITY_ACTIVITY" }]);
});

test("a batch whose install fails keeps its blueprint: the member does not take it to build for sale", async () => {
  const saleJobs = {
    industryStock: () => ({ 34: 5000 }),
    price: (typeID) => ({ 34: 5, 600: 100000 }[typeID] || 0),
    stacksFor: () => [],
    sellProducts: async () => 0,
  };
  const blueprints = [{ itemID: 801, typeID: 1600, isCopy: false, materialEfficiency: 0, timeEfficiency: 0 }];
  const { worker, industry, reservations } = setup({ blueprints, saleJobs, snapshot: true, lab: false });
  industry.state.refuse = "no corp office hangar";
  await worker.tick(CORP);
  assert.equal(industry.state.installs.length, 1, "only the batch install was tried");
  assert.equal(reservations.heldBy(CORP, MEMBER), null);
});

test("with no ready plan job, a free industrialist builds for sale from what the board leaves, and sells it", async () => {
  const sold = [];
  const saleJobs = {
    industryStock: () => ({ 34: 2050 }),
    price: (typeID) => ({ 34: 5, 500: 2000 }[typeID] || 0),
    stacksFor: (corporationID, role) => [{ itemID: 77, typeID: 500, ownerID: CORP, quantity: 10, role }],
    sellProducts: async (request) => {
      sold.push(request);
      return 20000;
    },
  };
  const blueprints = [{ itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
  const { worker, industry, reservations } = setup({ ready: false, blueprints, saleJobs });
  await worker.tick(CORP);
  const held = reservations.heldBy(CORP, MEMBER);
  // The waiting batch keeps its 1,000 Trit; 1,050 are free: ten runs of 100.
  assert.equal(held.kind, "sale");
  assert.equal(held.runs, 10);
  assert.deepEqual(held.items, { 34: 1000 });
  assert.equal(industry.state.installs[0].request.blueprintID, 802);
  assert.equal(worker.describeMember(CORP, MEMBER), "building 10 x Hull Plate to sell for the corp");
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.deepEqual([sold[0].key, sold[0].typeID, sold[0].quantity, sold[0].stacks[0].role], ["job:900", 500, 10, "trade"]);
});

test("a sale job's products are offered with their cost in inputs a unit, their stop price (V-6)", async () => {
  const sold = [];
  const saleJobs = {
    industryStock: () => ({ 34: 2050 }),
    price: (typeID) => ({ 34: 5, 500: 2000 }[typeID] || 0),
    stacksFor: () => [],
    sellProducts: async (request) => { sold.push(request); return 0; },
  };
  const blueprints = [{ itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
  const { worker, industry, reservations } = setup({ ready: false, blueprints, saleJobs });
  await worker.tick(CORP);
  // 100 Tritanium at 5 ISK a plate.
  assert.equal(reservations.heldBy(CORP, MEMBER).unitCost, 500);
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.equal(sold[0].unitCost, 500);
});

test("a sale job installs with the trade division as its output location (V-4)", async () => {
  const saleJobs = {
    industryStock: () => ({ 34: 2050 }),
    price: (typeID) => ({ 34: 5, 500: 2000 }[typeID] || 0),
    stacksFor: () => [],
    sellProducts: async () => 0,
  };
  const blueprints = [{ itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
  const { worker, industry } = setup({ ready: false, blueprints, saleJobs });
  await worker.tick(CORP);
  assert.equal(industry.state.installs[0].request.outputLocation.flagID, 119);
  assert.equal(industry.state.installs[0].request.inputLocation.flagID, 115);
});

test("LU: with the trade division off a sale job's products land where they did before it, and the session has no trade flag", async () => {
  const saleJobs = {
    industryStock: () => ({ 34: 2050 }),
    price: (typeID) => ({ 34: 5, 500: 2000 }[typeID] || 0),
    stacksFor: () => [],
    sellProducts: async () => 0,
  };
  const repo = memRepo();
  // A layout saved before the trade role: trade off.
  repo.write("playerCorpPlanning", `/divisions/${CORP}`, { layout: { industry: 1, blueprints: 2, assets: 3, consumables: 4 } });
  const divisions = createDivisions({ getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: HQ } : null), repo });
  const blueprints = [{ itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
  const { worker, industry, sessions } = setup({ ready: false, blueprints, saleJobs, extra: { divisions } });
  await worker.tick(CORP);
  const { request } = industry.state.installs[0];
  assert.deepEqual(sessions[0].hangarFlags, [115, 116, 117, 118]);
  // Hull Plate (a commodity) lands in Industry, as before the trade division.
  assert.equal(request.outputLocation.flagID, 115);
});

// b32 (order 57, R19 W4): every function on ONE division. The install takes its materials from, and puts its product
// in, that division (one location), and the stand-in's hangar roles are that one division.
test("every function on one division: the install reads and writes that division, the session's hangar flags are that division only", async () => {
  const saleJobs = {
    industryStock: () => ({ 34: 2050 }),
    price: (typeID) => ({ 34: 5, 500: 2000 }[typeID] || 0),
    stacksFor: () => [],
    sellProducts: async () => 0,
  };
  const repo = memRepo();
  repo.write("playerCorpPlanning", `/divisions/${CORP}`, { layout: { industry: 1, blueprints: 1, assets: 1, consumables: 1, trade: 1 } });
  const divisions = createDivisions({ getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: HQ } : null), repo });
  const blueprints = [{ itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
  const { worker, industry, sessions } = setup({ ready: false, blueprints, saleJobs, extra: { divisions } });
  await worker.tick(CORP);
  const { request } = industry.state.installs[0];
  assert.deepEqual([...new Set(sessions[0].hangarFlags)], [115], "one division, whatever the role count");
  assert.equal(request.inputLocation.flagID, 115);
  assert.equal(request.outputLocation.flagID, 115);
});

test("a sale job builds only a product with a seen bid, not one with just a catalog price", async () => {
  const bids = {};
  const saleJobs = {
    industryStock: () => ({ 34: 2050 }),
    price: (typeID) => ({ 34: 5, 500: 2000 }[typeID] || 0),
    bidBook: (corporationID, typeID) => (bids[typeID] === undefined ? null : { bids: [{ price: bids[typeID], quantity: 1000, minVolume: 1 }], holdBelow: 0 }),
    taxRate: () => 0,
    stacksFor: () => [],
    sellProducts: async () => 0,
  };
  const blueprints = [{ itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
  const first = setup({ ready: false, blueprints, saleJobs });
  await first.worker.tick(CORP);
  assert.equal(first.reservations.heldBy(CORP, MEMBER), null, "no bid seen: nothing built for sale");
  bids[500] = 2000;
  const second = setup({ ready: false, blueprints, saleJobs });
  await second.worker.tick(CORP);
  assert.equal(second.reservations.heldBy(CORP, MEMBER).kind, "sale");
});

// 2,050 Trit, 100 per run, Hull Plate input 5 ISK each: ten runs cost 5,000 for 10 plates.
function bookJobs({ bids, holdBelow = 0, tax = 0, trit = 2050 }) {
  return {
    industryStock: () => ({ 34: trit }),
    price: (typeID) => ({ 34: 5, 500: 2000 }[typeID] || 0),
    bidBook: () => ({ bids, holdBelow }),
    taxRate: () => tax,
    stacksFor: () => [],
    sellProducts: async () => 0,
  };
}
const SALE_BLUEPRINTS = [{ itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
async function heldSale(saleJobs) {
  const { worker, reservations } = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs });
  await worker.tick(CORP);
  return reservations.heldBy(CORP, MEMBER);
}

test("a sale job builds only the runs the seen bids would buy: a 3-unit bid is 3 runs", async () => {
  const held = await heldSale(bookJobs({ bids: [{ price: 2000, quantity: 3, minVolume: 1 }] }));
  assert.equal(held.kind, "sale");
  assert.equal(held.runs, 3);
  assert.deepEqual(held.items, { 34: 300 });
});

test("a sale job takes deeper bids too, as the trader walks them", async () => {
  const held = await heldSale(bookJobs({ bids: [{ price: 2000, quantity: 3, minVolume: 1 }, { price: 1500, quantity: 4, minVolume: 1 }] }));
  assert.equal(held.runs, 7);
});

test("a sale job whose bid only buys a fraction of a run builds nothing", async () => {
  const saleJobs = bookJobs({ bids: [{ price: 2000, quantity: 1, minVolume: 1 }] });
  saleJobs.price = (typeID) => ({ 34: 5000, 500: 2000 }[typeID] || 0);
  // One run costs 500,000 in inputs for 2,000 of bid: no margin at any run count.
  assert.equal(await heldSale(saleJobs), null);
});

test("a sale job whose margin sales tax turns negative is skipped", async () => {
  // 10 plates at 2,000 gross 20,000; inputs 5,000. Priced so tax tips it: inputs 19,500.
  const saleJobs = bookJobs({ bids: [{ price: 2000, quantity: 100, minVolume: 1 }] });
  saleJobs.price = (typeID) => ({ 34: 19.5, 500: 2000 }[typeID] || 0);
  assert.equal((await heldSale({ ...saleJobs, taxRate: () => 0 })).kind, "sale");
  assert.equal(await heldSale({ ...saleJobs, taxRate: () => 0.1 }), null);
});

test("a sale job's product is held to its unit cost, not to the 30-day hold line, known or not", async () => {
  const bids = [{ price: 2000, quantity: 100, minVolume: 1 }];
  assert.equal((await heldSale(bookJobs({ bids, holdBelow: 2100 }))).kind, "sale", "over the bid");
  assert.equal((await heldSale(bookJobs({ bids, holdBelow: null }))).kind, "sale", "not known yet");
});

test("a sale job skips a bid whose minimum volume is over the batch", async () => {
  assert.equal(await heldSale(bookJobs({ bids: [{ price: 2000, quantity: 500, minVolume: 50 }] })), null);
});

test("a sale job with no trader to sell it is not built", async () => {
  const saleJobs = bookJobs({ bids: [{ price: 2000, quantity: 100, minVolume: 1 }] });
  assert.equal(await heldSale({ ...saleJobs, taxRate: () => null }), null);
});

test("a sale job counts the same product already unsold in stock against the bids", async () => {
  // 5 plates in stock take 5 of the 8 bid units: 3 runs are left for the new batch.
  const saleJobs = bookJobs({ bids: [{ price: 2000, quantity: 8, minVolume: 1 }] });
  saleJobs.industryStock = () => ({ 34: 2050, 500: 5 });
  assert.equal((await heldSale(saleJobs)).runs, 3);
});

test("a sale job counts the product already in the trade division against the bids (V-3)", async () => {
  // 6 plates in the trade division take 6 of the 8 bid units: 2 runs are left.
  const saleJobs = bookJobs({ bids: [{ price: 2000, quantity: 8, minVolume: 1 }] });
  saleJobs.tradeStock = () => ({ 500: 6 });
  assert.equal((await heldSale(saleJobs)).runs, 2);
});

test("a sale job never takes inputs from the trade division (V-3)", async () => {
  // 1,150 Tritanium in Industry, 1,000 held by the board: one run. The trade
  // division's 100,000 are not inputs.
  const saleJobs = bookJobs({ bids: [{ price: 2000, quantity: 8, minVolume: 1 }], trit: 1150 });
  saleJobs.tradeStock = () => ({ 34: 100000 });
  assert.equal((await heldSale(saleJobs)).runs, 1);
});

test("a sale job counts the sale already planned for another member this pass against the bids", async () => {
  const saleJobs = bookJobs({ bids: [{ price: 2000, quantity: 8, minVolume: 1 }] });
  const blueprints = [
    { itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 },
    { itemID: 804, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 },
  ];
  const members = [MEMBER, MEMBER + 1].map((memberID) => ({ memberID, name: `Free ${memberID}`, career: "industrialist", skills: { [SKILL]: 5 } }));
  const { worker, reservations } = setup({ ready: false, blueprints, saleJobs, members });
  await worker.tick(CORP);
  const sales = reservations.list(CORP).filter((entry) => entry.kind === "sale");
  assert.deepEqual(sales.map((entry) => entry.runs), [8], "the 8 bid units go to one build, the other member gets none");
});

test("the work pass asks saleJobs to learn the bids of the unused blueprints' products", async () => {
  const learned = [];
  const saleJobs = {
    industryStock: () => ({ 34: 2050 }),
    price: () => 1,
    bidBook: () => null,
    learnBids: async (corporationID, typeIDs) => { learned.push([corporationID, typeIDs]); },
    stacksFor: () => [],
    sellProducts: async () => 0,
  };
  const blueprints = [
    { itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 },
    { itemID: 803, typeID: 1500, isCopy: true, materialEfficiency: 0, timeEfficiency: 20 },
  ];
  const { worker } = setup({ ready: false, blueprints, saleJobs });
  await worker.tick(CORP);
  assert.equal(learned.length > 0, true);
  assert.deepEqual(learned[0][1], [500]);
});

test("a sale job leaves the stock kept back alone", async () => {
  const saleJobs = {
    industryStock: () => ({ 34: 2050 }),
    price: (typeID) => ({ 34: 5, 500: 2000 }[typeID] || 0),
    stacksFor: () => [],
    sellProducts: async () => 0,
    // 1,000 for the batch, 650 kept back: 400 free, four runs of 100.
    reserve: (corporationID, stock) => (stock[34] === 2050 ? { 34: 650 } : {}),
  };
  const blueprints = [{ itemID: 802, typeID: 1500, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
  const { worker, reservations } = setup({ ready: false, blueprints, saleJobs });
  await worker.tick(CORP);
  const held = reservations.heldBy(CORP, MEMBER);
  assert.equal(held.kind, "sale");
  assert.equal(held.runs, 4);
});

function fakeWages({ refuse = null } = {}) {
  const paid = [];
  return {
    paid,
    pay: async (request) => {
      if (refuse) return { success: false, errorMsg: refuse };
      paid.push(request);
      return { success: true, data: { net: 900, tax: 100 } };
    },
  };
}

test("a delivered job pays the member's wage, keyed by the job", async () => {
  const wages = fakeWages();
  const { worker, industry } = setup({ wages });
  await worker.tick(CORP);
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.deepEqual(wages.paid, [{ corporationID: CORP, characterID: MEMBER, key: "job:900", what: "building Testhull" }]);
  assert.equal(worker.stats().wages, 900);
});

test("a job delivered before a restart is still paid; a wage the corp cannot pay is shown", async () => {
  const wages = fakeWages({ refuse: "INSUFFICIENT_FUNDS" });
  const { worker, industry } = setup({ wages });
  await worker.tick(CORP);
  // Delivered, then the server stopped before the wage.
  industry.state.jobs[900].status = 101;
  delete industry.state.blueprintJob[801];
  industry.state.delivers.push(900);
  await worker.tick(CORP);
  assert.deepEqual(worker.recentFailures(CORP), [{ name: "Job wages", reason: "corp wallet cannot pay the job wage" }]);
});

const { createReprocessForJobs, pickOreStacks } = require("../src/_secondary/playerCorporations/jobs/reprocessForJobs");

test("ore stacks: the fewest that cover every mineral, or none", () => {
  const quotes = [
    { itemID: 11, recoverables: [{ typeID: 34, client: 400 }] },
    { itemID: 12, recoverables: [{ typeID: 34, client: 900 }, { typeID: 35, client: 10 }] },
    { itemID: 13, recoverables: [{ typeID: 35, client: 300 }] },
  ];
  assert.deepEqual(pickOreStacks({ 34: 800 }, quotes), [12]);
  assert.deepEqual(pickOreStacks({ 34: 1200, 35: 50 }, quotes), [11, 12, 13]);
  assert.deepEqual(pickOreStacks({ 34: 1000, 35: 5 }, quotes), [11, 12]);
  assert.equal(pickOreStacks({ 34: 5000 }, quotes), null);
  assert.equal(pickOreStacks({ 36: 1 }, quotes), null);
  assert.deepEqual(pickOreStacks({}, quotes), []);
});

function reprocessWorld() {
  const items = {
    21: { itemID: 21, typeID: 1230, categoryID: 25, quantity: 1000, ownerID: CORP, locationID: 7000, flagID: 115 },
    22: { itemID: 22, typeID: 1230, categoryID: 25, quantity: 500, ownerID: CORP, locationID: 7000, flagID: 115 },
    23: { itemID: 23, typeID: 34, categoryID: 4, quantity: 10, ownerID: CORP, locationID: 7000, flagID: 115 },
  };
  const calls = [];
  const reprocessing = {
    buildReprocessingQuotesForItems: (session, itemIDs) => ({
      success: true,
      data: { quotesByItemID: new Map(itemIDs.map((id) => [id, { itemID: id, portions: items[id].quantity / 100, recoverables: [{ typeID: 34, client: items[id].quantity * 4 }] }])) },
    }),
    reprocessItems: async (session, options) => {
      calls.push(options);
      for (const id of options.itemIDs) delete items[id];
      return { success: true, data: { processedItemIDs: options.itemIDs } };
    },
  };
  const repo = memRepo();
  const reprocessor = createReprocessForJobs({
    reprocessing: () => reprocessing,
    listItems: (ownerID, locationID, flagID) => {
      assert.deepEqual([ownerID, locationID, flagID], [CORP, 7000, 115]);
      return Object.values(items);
    },
    findItem: (itemID) => items[itemID] || null,
    isMineral: (typeID) => typeID === 34 || typeID === 35,
    repo,
  });
  return { items, calls, reprocessor, repo };
}

const WAITING = { key: "g1/600#0", status: "waiting", reason: "inputs short", blueprint: { itemID: 801 }, waitingFor: [{ typeID: 34, short: 1500 }] };

test("ore is reprocessed only for a batch it makes ready, and a saved intent resumes", async () => {
  const world = reprocessWorld();
  const location = { inventoryLocationID: 7000, flagID: 115 };
  // A batch short of a non-mineral, or one waiting for a blueprint, is not helped.
  assert.equal(world.reprocessor.choose({ corporationID: CORP, session: {}, location,
    jobs: [{ ...WAITING, waitingFor: [{ typeID: 500, short: 4 }] }, { ...WAITING, blueprint: null, reason: "no blueprint" }] }), null);
  // 1500 Trit: stack 22 gives 2000.
  const chosen = world.reprocessor.choose({ corporationID: CORP, session: {}, jobs: [WAITING], location });
  assert.deepEqual(chosen.itemIDs, [22]);
  // More than all the ore gives: untouched.
  assert.equal(world.reprocessor.choose({ corporationID: CORP, session: {}, location,
    jobs: [{ ...WAITING, waitingFor: [{ typeID: 34, short: 7000 }] }] }), null);
  const done = await world.reprocessor.start({ corporationID: CORP, memberID: MEMBER, session: {}, job: WAITING, itemIDs: [22], location });
  assert.equal(done.success, true);
  assert.deepEqual(world.calls, [{ itemIDs: [22], fromLocationID: 7000 }]);
  assert.equal(world.reprocessor.pending(CORP), null);
  // A crash after saving the intent: the resume sends only what is left.
  const repo = world.repo;
  repo.write("playerCorpPlanning", `/reprocessing/${CORP}`, { forJob: "x", memberID: MEMBER, itemIDs: [21, 22], locationID: 7000 });
  const fresh = createReprocessForJobs({
    reprocessing: () => ({ reprocessItems: async (session, options) => { world.calls.push(options); return { success: true, data: { processedItemIDs: options.itemIDs } }; } }),
    listItems: () => [], findItem: (itemID) => world.items[itemID] || null, isMineral: () => true, repo,
  });
  const intent = fresh.pending(CORP);
  assert.deepEqual(intent.itemIDs, [21, 22]);
  assert.equal((await fresh.run(CORP, {}, intent)).success, true);
  assert.deepEqual(world.calls[1], { itemIDs: [21], fromLocationID: 7000 });
  assert.equal(fresh.pending(CORP), null);
});

test("the worker reprocesses for a waiting batch with a free industrialist, then claims it", async () => {
  const seen = [];
  let readyNow = false;
  const reprocessor = {
    pending: () => null,
    choose: (request) => {
      seen.push(["choose", request.location]);
      return readyNow ? null : { job: { key: "g1/600#0" }, itemIDs: [21] };
    },
    start: async (request) => {
      seen.push(["start", request.memberID, request.itemIDs]);
      readyNow = true;
      return { success: true };
    },
  };
  const world = setup({ ready: false, reprocessor });
  // The fake board turns ready once the ore is reprocessed.
  const board = world.planning.getBoard;
  world.planning.getBoard = () => {
    const out = board();
    if (readyNow) for (const job of out.jobs) job.status = "ready";
    return out;
  };
  const result = await world.worker.tick(CORP);
  assert.deepEqual(seen, [["choose", { inventoryLocationID: OFFICE, flagID: 115 }], ["start", MEMBER, [21]]]);
  assert.equal(result.claimed, 1);
  assert.equal(world.industry.state.installs.length, 1);
  assert.equal(world.worker.stats().reprocessed, 1);
});

test("with nothing to build, an industrialist researches ME, then TE, then copies a free BPO the plans use", async () => {
  const bpo = { itemID: 801, typeID: 1600, isCopy: false, inJob: false, materialEfficiency: 0, timeEfficiency: 0 };
  const me = setup({ ready: false, blueprints: [bpo] });
  await me.worker.tick(CORP);
  const { request, session } = me.industry.state.installs[0];
  assert.equal(request.activityID, 4);
  assert.equal(request.runs, 1);
  assert.equal(request.blueprintID, 801);
  assert.deepEqual(request.outputLocation, { itemID: OFFICE, flagID: 116, ownerID: CORP });
  assert.equal(me.sessions[0].science, true);
  assert.equal(session.characterID, MEMBER);
  assert.equal(me.worker.describeMember(CORP, MEMBER), "researching ME on the Testhull blueprint for the corp");

  const te = setup({ ready: false, blueprints: [{ ...bpo, materialEfficiency: 10 }] });
  await te.worker.tick(CORP);
  assert.equal(te.industry.state.installs[0].request.activityID, 3);

  // Researched out, and the plan waits on three batches of it: two copies of the batch's runs.
  const copy = setup({ ready: false, blueprints: [{ ...bpo, materialEfficiency: 10, timeEfficiency: 20 }] });
  const job = copy.planning.getBoard().jobs[0];
  copy.planning.getBoard = () => ({ jobs: [job, { ...job, key: "g1/600#1" }, { ...job, key: "g1/600#2", runs: 2 }], claimed: [],
    blueprints: copy.reservations.list(CORP).length ? [] : [{ ...bpo, materialEfficiency: 10, timeEfficiency: 20 }] });
  await copy.worker.tick(CORP);
  const copied = copy.industry.state.installs[0].request;
  assert.equal(copied.activityID, 5);
  assert.equal(copied.runs, 2);
  assert.equal(copied.licensedRuns, 2);
});

test("science waits for a lab at the HQ, and says so", async () => {
  const bpo = { itemID: 801, typeID: 1600, isCopy: false, inJob: false, materialEfficiency: 0, timeEfficiency: 0 };
  const world = setup({ ready: false, blueprints: [bpo], lab: false });
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 0);
  assert.deepEqual(world.worker.recentFailures(CORP), [{ name: "Blueprint research and copying", reason: "the HQ station has no research or copying facility" }]);
});

// Step 3: an invention batch (raw activity 8) on a T1 copy, with a decryptor.
const INVENTION_JOB = {
  key: "g1/710.1710#0", nodeKey: "g1/710.1710", kind: "invention", activityID: 8, typeID: 710, productTypeID: 1710,
  name: "Blaster II", runs: 3, decryptorTypeID: 30,
  blueprint: { itemID: 851, typeID: 1700, isCopy: true, me: 0, te: 0 },
  inputs: [{ typeID: 20, quantity: 6 }, { typeID: 21, quantity: 6 }, { typeID: 30, quantity: 3 }],
};

test("an invention batch is installed with raw's quoted materials plus the decryptor", async () => {
  const { worker, industry } = setup({ jobOverride: INVENTION_JOB });
  const first = await worker.tick(CORP);
  assert.deepEqual(first, { advanced: 0, claimed: 1 });
  assert.equal(industry.state.quotes.length, 1);
  assert.deepEqual(industry.state.quotes[0].materials, {}, "raw is quoted without the decryptor");
  const { request } = industry.state.installs[0];
  assert.equal(request.activityID, 8);
  assert.equal(request.blueprintID, 851);
  assert.equal(request.blueprintTypeID, 1700);
  assert.equal(request.productTypeID, 1710);
  assert.equal(request.runs, 3);
  assert.equal(request.licensedRuns, 1);
  assert.deepEqual(request.materials, { 20: 6, 21: 6, 30: 3 });
  assert.deepEqual(request.outputLocation, { itemID: OFFICE, flagID: 116, ownerID: CORP }, "invented copies go to Blueprints");
});

test("invention without a decryptor sends no materials and asks raw for no quote", async () => {
  const { worker, industry } = setup({ jobOverride: { ...INVENTION_JOB, decryptorTypeID: undefined } });
  await worker.tick(CORP);
  assert.equal(industry.state.quotes.length, 0);
  assert.deepEqual(industry.state.installs[0].request.materials, {});
});

test("invention waits when the HQ station has no laboratory", async () => {
  const { worker, industry } = setup({ jobOverride: INVENTION_JOB, lab: false });
  assert.deepEqual(await worker.tick(CORP), { advanced: 0, claimed: 0 });
  assert.equal(industry.state.installs.length, 0);
});

test("the no-lab note goes once the HQ has a lab", async () => {
  const world = setup({ jobOverride: INVENTION_JOB, lab: false });
  await world.worker.tick(CORP);
  assert.deepEqual(world.worker.recentFailures(CORP).map((entry) => entry.name), ["Invention"]);
  world.setLab(true);
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 1);
  assert.deepEqual(world.worker.recentFailures(CORP), []);
});

// Other corp work on the worker's queue: a consumer of `type` for `roles` and
// a producer publishing the orders `orders()` gives each pass.
function otherWork(world, { type, roles, kind, orders }) {
  const started = [];
  world.worker.queue.consumer({
    type, roles, kind,
    fit: () => ({ cost: 0 }),
    start: async (corporationID, order, member) => {
      started.push([order.orderID, member.memberID]);
      return { success: true, ref: order.orderID };
    },
    finished: () => false,
  });
  return { started, producer: { tick: (corporationID) => world.worker.queue.publish(corporationID, type, orders()) } };
}

// Producers added after the worker is built (they need its queue).
function later() {
  const list = [];
  return { list, producers: [{ tick: async (corporationID) => { for (const entry of list) await entry.tick(corporationID); } }] };
}

// Work queue step 5: sub first is the queue's own-work rule now (it was
// ownWorkWaiting, for Haulers and couriers only).
test("sub first: a Hauler takes its waiting courier, not a batch; another industrialist builds", async () => {
  const OTHER = 2129000116;
  const members = [
    { memberID: MEMBER, name: "Hauler", career: "industrialist", sub: "hauler", skills: { [SKILL]: 5 } },
    { memberID: OTHER, name: "Trader", career: "industrialist", sub: "trader", skills: { [SKILL]: 5 } },
  ];
  const added = later();
  const world = setup({ members, producers: added.producers });
  const couriers = otherWork(world, { type: "courier", roles: ["hauler"], orders: () => [{ orderID: "courier:7", type: "courier" }] });
  added.list.push(couriers.producer);
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 1);
  assert.equal(world.industry.state.installs[0].session.characterID, OTHER, "the Trader builds");
  assert.deepEqual(couriers.started, [["courier:7", MEMBER]], "the Hauler flies its courier");

  const aloneAdded = later();
  const alone = setup({ members: [members[0]], producers: aloneAdded.producers });
  aloneAdded.list.push(otherWork(alone, { type: "courier", roles: ["hauler"], orders: () => [] }).producer);
  await alone.worker.tick(CORP);
  assert.equal(alone.industry.state.installs[0].session.characterID, MEMBER, "with no courier waiting the Hauler builds too");
});

test("one pass for every type: a Hauler who is also a PI pilot flies its due pickup (high) before a haul (normal) or a build", async () => {
  const members = [{ memberID: MEMBER, name: "Both", career: "industrialist", sub: "hauler", isPiPilot: true, skills: { [SKILL]: 5 } }];
  const added = later();
  const world = setup({ members, producers: added.producers });
  const hauls = otherWork(world, { type: "haul", roles: ["hauler"], orders: () => [{ orderID: "haul:1", type: "haul", priority: "normal", readySinceMs: 1 }] });
  const pickups = otherWork(world, { type: "pi", roles: ["pi"], orders: () => [{ orderID: `pi:${MEMBER}:40000001`, type: "pi", priority: "high", needs: { onlyMemberID: MEMBER } }] });
  // The haul's producer runs first and its order has waited longer: the PI order still wins on score.
  added.list.push(hauls.producer, pickups.producer);
  await world.worker.tick(CORP);
  assert.deepEqual(pickups.started, [[`pi:${MEMBER}:40000001`, MEMBER]]);
  assert.deepEqual(hauls.started, []);
  assert.equal(world.industry.state.installs.length, 0, "a pickup and a haul are its own work: no build");
});

test("priorityOf (Q13): no ship and fuel urgent, replacement with a hull left and refit high, upgrade and second ship high but +1 h, ammo and goals normal, spares low", () => {
  const { priorityOf, LOWER_HIGH_ADJUST_MIN } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
  const of = (plan) => priorityOf(plan, {});
  const ship = (orderKind, grounded) => of({ source: "ship", orderKind, ...(grounded === undefined ? {} : { grounded }) });
  assert.equal(LOWER_HIGH_ADJUST_MIN, -60);
  // A member with no ship it can fly: urgent, whatever the order's kind says.
  assert.equal(ship("starter").priority, "urgent");
  assert.equal(ship("replacement").priority, "urgent", "no flag: the kind decides");
  assert.equal(ship("replacement", true).priority, "urgent");
  assert.equal(ship("upgrade", true).priority, "urgent");
  assert.equal(of({ source: "ship" }).priority, "urgent", "no kind given: as a member with no ship");
  // A hull left: replacement and refit high (+2 h), upgrade and second ship high with -60 (+1 h).
  assert.deepEqual(ship("replacement", false), { priority: "high", reason: "a replacement ship" });
  assert.deepEqual(ship("starter", false), { priority: "high", reason: "a first ship" }, "a starter with a hull it flies now: not an upgrade");
  assert.deepEqual(ship("refit", false), { priority: "high", reason: "a ship refit" });
  assert.deepEqual(ship("refit"), { priority: "high", reason: "a ship refit" });
  assert.deepEqual(ship("upgrade"), { priority: "high", headStartAdjustMin: -60, reason: "a ship upgrade" });
  assert.deepEqual(ship("second"), { priority: "high", headStartAdjustMin: -60, reason: "a second ship" });
  assert.equal(of({ source: "project", goalID: "g1" }).priority, "normal");
  assert.equal(of({ source: "stockpile", goalID: "ammo" }).priority, "normal");
  assert.equal(of({ source: "stockpile", goalID: "fuel" }).priority, "urgent", "fuel batches");
  assert.equal(of({ source: "stockpile", goalID: "stock:600" }).priority, "low");
  // A board job carries the same facts.
  assert.equal(priorityOf({}, { source: "ship", orderKind: "replacement", grounded: false }).priority, "high");
  assert.equal(priorityOf({}, { source: "ship", orderKind: "upgrade", grounded: true }).priority, "urgent");
});

test("the planner publishes ready batches with their priority, filler work per member, and a high deliver order per READY job", async () => {
  const bpo = { itemID: 802, typeID: 1600, isCopy: false, inJob: false, materialEfficiency: 0, timeEfficiency: 0 };
  const urgent = batches(1).map((entry) => ({ ...entry, key: "ship:90000001/600#0", goalID: "ship:90000001", source: "ship", orderKind: "starter" }));
  const world = setup({ jobOverride: { source: "stockpile", goalID: "stock:600" }, extraJobs: urgent, blueprints: [bpo] });
  await world.worker.tick(CORP);
  // The urgent ship batch went first; the spare batch waits (one install per member per pass).
  assert.equal(world.industry.state.installs[0].request.blueprintID, 810);
  const orders = new Map(world.worker.queue.list(CORP).map((order) => [order.orderID, order]));
  assert.equal(orders.get("batch:g1/600#0").priority, "low");
  assert.equal(orders.get("batch:g1/600#0").type, "build");
  assert.equal(orders.get("batch:ship:90000001/600#0").state, "assigned");
  assert.deepEqual([orders.get("filler:research-me/802").type, orders.get("filler:research-me/802").priority, orders.get("filler:research-me/802").needs.onlyMemberID],
    ["science", "filler", MEMBER], "ME research on the free BPO, for that member");
  world.industry.state.clockReady = true;
  await world.worker.tick(CORP);
  // Now: the READY job is delivered (high), so the spare batch waits another pass.
  assert.deepEqual(world.industry.state.delivers, [900]);
  assert.equal(world.industry.state.installs.length, 1);
  const describe = world.worker.queue.describe(CORP);
  assert.deepEqual(describe.orders.filter((order) => order.state === "assigned").map((order) => [order.orderID, order.type, order.priority]),
    [["deliver:ship:90000001/600#0", "deliver", "high"]]);
});

test("the planner publishes a ship batch with the Q13 priority: an upgrade high with a -60 head start adjustment, a replacement with a hull left high, a grounded one urgent", async () => {
  const mk = (id, extra) => batches(1).map((entry) => ({ ...entry, key: `ship:${id}/600#0`, goalID: `ship:${id}`, source: "ship", ...extra }))[0];
  const jobs = [
    mk(90000001, { orderKind: "upgrade", grounded: false }),
    mk(90000002, { orderKind: "replacement", grounded: false }),
    mk(90000003, { orderKind: "replacement", grounded: true }),
  ];
  const world = setup({ jobOverride: { source: "stockpile", goalID: "stock:600" }, extraJobs: jobs });
  await world.worker.tick(CORP);
  const orders = new Map(world.worker.queue.list(CORP).map((order) => [order.orderID, order]));
  const upgrade = orders.get("batch:ship:90000001/600#0");
  assert.deepEqual([upgrade.priority, upgrade.headStartAdjustMin, upgrade.reason], ["high", -60, "a ship upgrade"]);
  const replacement = orders.get("batch:ship:90000002/600#0");
  assert.deepEqual([replacement.priority, replacement.headStartAdjustMin], ["high", undefined]);
  assert.equal(orders.get("batch:ship:90000003/600#0").priority, "urgent");
});

test("member ledger: an industrialist held by another kind claims no batch; the install hold lasts until delivery", async () => {
  const { worker, industry, reservations } = setup();
  const ledger = reservations.ledger;
  // On a courier contract (its ledger hold): no batch.
  assert.equal(ledger.claim(CORP, MEMBER, { kind: "courier", ref: "courier:7" }).success, true);
  assert.deepEqual(await worker.tick(CORP), { advanced: 0, claimed: 0 });
  assert.equal(industry.state.installs.length, 0);
  assert.equal(ledger.holder(CORP, MEMBER).ref, "courier:7");
  ledger.release(CORP, MEMBER, "courier:7");
  // Free again: it claims and installs, held as "install" by the batch's key.
  assert.deepEqual(await worker.tick(CORP), { advanced: 0, claimed: 1 });
  // The install hold lasts only for the install: the job runs on its own.
  assert.equal(reservations.heldBy(CORP, MEMBER).stage, "installed");
  assert.equal(ledger.isFree(CORP, MEMBER), true, "free once installed");
  assert.deepEqual(reservations.active(CORP), [], "an installed claim holds the batch, not the member");
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.equal(industry.state.delivers.length, 1);
  assert.equal(ledger.isFree(CORP, MEMBER), true, "the delivery hold is let go");
});

test("while a claim is being installed the member is held as install by the batch's key", async () => {
  const { worker, reservations } = setup();
  const ledger = reservations.ledger;
  const board = { jobs: [{ key: "g1/600#0", nodeKey: "g1/600", typeID: 600, runs: 1, status: "ready", inputs: [], blueprint: { itemID: 801, typeID: 1600 } }] };
  assert.equal(reservations.claim({ corporationID: CORP, job: { key: "g1/600#0" }, memberID: MEMBER, board }).success, true);
  assert.deepEqual([ledger.holder(CORP, MEMBER).kind, ledger.holder(CORP, MEMBER).ref], ["install", "install:g1/600#0"]);
  assert.deepEqual(reservations.active(CORP).map((entry) => [entry.memberID, entry.ref]), [[MEMBER, "install:g1/600#0"]]);
  assert.equal(worker.describeMember(CORP, MEMBER), "starting 1 x Testhull for the corp");
  reservations.update(CORP, "g1/600#0", { stage: "installing", request: {} });
  assert.equal(ledger.isFree(CORP, MEMBER), false);
  reservations.update(CORP, "g1/600#0", { stage: "installed", jobID: 5 });
  assert.equal(ledger.isFree(CORP, MEMBER), true);
});

// Several batches, each on its own blueprint.
const batches = (count) => Array.from({ length: count }, (_, index) => ({
  key: `g1/600#${index + 1}`, nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, name: "Testhull", runs: 1,
  blueprint: { itemID: 810 + index, typeID: 1600, isCopy: false, me: 0, te: 0 }, inputs: [{ typeID: 34, quantity: 1000 }],
  skills: [{ typeID: SKILL, level: 1 }], status: "ready",
}));
const SLOT_MASS_PRODUCTION = 3387;
const SLOT_ADVANCED_MASS_PRODUCTION = 24625;

test("job slots follow eve.js's rule: 1, plus a level each of Mass Production and Advanced Mass Production", async () => {
  // Pinned to eve.js's industryRestrictions: BASE_SLOT_LIMIT 1, +1 per level of 3387 and 24625 (manufacturing).
  assert.equal(jobSlotLimit({}, 1), 1);
  assert.equal(jobSlotLimit({ [SLOT_MASS_PRODUCTION]: 1 }, 1), 2);
  assert.equal(jobSlotLimit({ [SLOT_MASS_PRODUCTION]: 5 }, 1), 6);
  assert.equal(jobSlotLimit({ [SLOT_MASS_PRODUCTION]: 5, [SLOT_ADVANCED_MASS_PRODUCTION]: 5 }, 1), 11);
  // Research, copying and invention: Laboratory Operation (3406) and Advanced Laboratory Operation (24624).
  assert.equal(jobSlotLimit({ [SLOT_MASS_PRODUCTION]: 5 }, 4), 1);
  assert.equal(jobSlotLimit({ 3406: 2, 24624: 1 }, 5), 4);
  assert.equal(jobSlotLimit({ 3406: 2 }, 1), 1, "a science skill gives no manufacturing slot");
});

async function installsAfter(levels, passes, count = 12) {
  const skills = { [SKILL]: 5, ...(levels ? { [SLOT_MASS_PRODUCTION]: levels } : {}) };
  const world = setup({ ready: false, skills, extraJobs: batches(count) });
  const board = world.planning.getBoard;
  // Every listed batch is ready; the stand-in's own batch is not.
  world.planning.getBoard = () => ({ ...board(), jobs: board().jobs.filter((entry) => entry.key !== "g1/600#0") });
  for (let pass = 0; pass < passes; pass += 1) await world.worker.tick(CORP);
  return world;
}

test("a member runs as many jobs as it has slots, one install per pass, and takes no batch at its limit", async () => {
  for (const [levels, slots] of [[0, 1], [1, 2], [5, 6]]) {
    const world = await installsAfter(levels, 9);
    assert.equal(world.industry.state.installs.length, slots, `Mass Production ${levels}: ${slots} job(s) at once`);
    assert.equal(world.reservations.claimsOf(CORP, MEMBER).length, slots);
    assert.equal(world.reservations.ledger.isFree(CORP, MEMBER), true, "free all the while");
  }
});

// Work queue step 5: a delivery is a "deliver" order, and a member takes one
// order per pass, so the next batch goes in on the pass after the delivery
// (it used to be the same pass).
test("a delivery frees a slot: the member installs the next batch on the next pass", async () => {
  const world = await installsAfter(0, 3);
  assert.equal(world.industry.state.installs.length, 1);
  world.industry.state.clockReady = true;
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.delivers[0], 900);
  assert.equal(world.industry.state.installs.length, 1, "the delivery was this pass's work");
  world.industry.state.clockReady = false;
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 2);
});

test("eve.js's own job count by installer is used for the slots when the runtime gives it", async () => {
  const skills = { [SKILL]: 5 };
  const world = setup({ ready: false, skills, extraJobs: batches(3) });
  const board = world.planning.getBoard;
  world.planning.getBoard = () => ({ ...board(), jobs: board().jobs.filter((entry) => entry.key !== "g1/600#0") });
  // One manufacturing job (activity 1) already runs for the member; research does not count against it.
  world.industry.getJobCountsByInstaller = (installerID) => (installerID === MEMBER ? { 1: 1, 4: 3 } : {});
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 0, "full at 1 of 1");
  world.industry.getJobCountsByInstaller = (installerID) => (installerID === MEMBER ? { 4: 3 } : {});
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 1);
});

test("a READY job is delivered by another free industrialist when the installer is away; the installer is paid", async () => {
  const OTHER = 2129000116;
  const wages = fakeWages();
  const members = [
    { memberID: MEMBER, name: "A", career: "industrialist", skills: { [SKILL]: 5 } },
    { memberID: OTHER, name: "B", career: "industrialist", skills: { [SKILL]: 5 } },
  ];
  const { worker, industry, reservations } = setup({ wages, members });
  // Only the first member installs: the second is held on a courier contract meanwhile.
  assert.equal(reservations.ledger.claim(CORP, OTHER, { kind: "courier", ref: "courier:9" }).success, true);
  await worker.tick(CORP);
  assert.equal(industry.state.installs[0].session.characterID, MEMBER);
  reservations.ledger.release(CORP, OTHER, "courier:9");
  // The installer goes away on a trip; the job is ready.
  assert.equal(reservations.ledger.claim(CORP, MEMBER, { kind: "haul", ref: "haul:3" }).success, true);
  industry.state.clockReady = true;
  industry.state.deliveredBy = [];
  const deliver = industry.deliverIndustryJob;
  industry.deliverIndustryJob = async (session, jobID) => {
    industry.state.deliveredBy.push(session.characterID);
    assert.equal(reservations.ledger.holder(CORP, OTHER).kind, "deliver", "the deliverer is held for the call");
    return deliver(session, jobID);
  };
  await worker.tick(CORP);
  assert.deepEqual(industry.state.deliveredBy, [OTHER]);
  assert.equal(reservations.ledger.isFree(CORP, OTHER), true, "the delivery hold is let go");
  assert.equal(reservations.ledger.holder(CORP, MEMBER).ref, "haul:3", "the installer's trip is untouched");
  assert.deepEqual(wages.paid.map((entry) => [entry.characterID, entry.key]), [[MEMBER, "job:900"]], "the wage goes to the installer");
  assert.deepEqual(reservations.list(CORP), []);
});

test("a READY job nobody is free to deliver waits, and is delivered once somebody is", async () => {
  const { worker, industry, reservations } = setup();
  await worker.tick(CORP);
  assert.equal(reservations.ledger.claim(CORP, MEMBER, { kind: "courier", ref: "courier:1" }).success, true);
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.deepEqual(industry.state.delivers, []);
  assert.equal(reservations.claimsOf(CORP, MEMBER).length, 1, "the claim waits");
  reservations.ledger.release(CORP, MEMBER, "courier:1");
  await worker.tick(CORP);
  assert.deepEqual(industry.state.delivers, [900]);
});

test("only an industrialist in range of the job's station delivers it (no routes known: the station itself)", async () => {
  const HUB = 60000002;
  const OTHER = 2129000116;
  const members = [
    { memberID: MEMBER, name: "A", career: "industrialist", skills: { [SKILL]: 5 } },
    { memberID: OTHER, name: "B", career: "industrialist", skills: { [SKILL]: 5 } },
  ];
  const base = { [MEMBER]: HUB, [OTHER]: HQ };
  const industry = fakeIndustry();
  industry.state.facilities.push(HUB);
  const { worker, reservations } = setup({
    members, industry, baseStationOf: (corporationID, member) => base[member.memberID], jobOverride: { stationID: HUB },
  });
  await worker.tick(CORP);
  assert.equal(industry.state.installs[0].session.characterID, MEMBER);
  assert.equal(reservations.ledger.claim(CORP, MEMBER, { kind: "haul", ref: "haul:2" }).success, true);
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.deepEqual(industry.state.delivers, [], "the other member is based at the HQ, not at the hub");
  reservations.ledger.release(CORP, MEMBER, "haul:2");
  await worker.tick(CORP);
  assert.deepEqual(industry.state.delivers, [900]);
});

// ---- remote work by skill range (work queue phase 2, P2-1) ----
// The HQ's system, a station 2 jumps away (NEAR) and a hub 4 jumps away (HUB).
const RANGE_HUB = 60000004;
const RANGE_NEAR = 60000006;
const SCM = 24268;
const SN = 24270;
const SYSTEM_OF = { [HQ]: 30000142, [RANGE_HUB]: 30000004, [RANGE_NEAR]: 30000006 };
const JUMPS = { "30000142:30000004": 4, "30000142:30000006": 2, "30000006:30000004": 2 };
const rangeDeps = (extra = {}) => ({
  hqStationOf: () => HQ,
  systemOf: (stationID) => SYSTEM_OF[stationID] || 0,
  jumps: (from, to) => JUMPS[`${from}:${to}`] ?? JUMPS[`${to}:${from}`] ?? NaN,
  ...extra,
});
function rangeWorld({ members, base, jobOverride = { stationID: RANGE_HUB }, extra = {}, extraJobs = [] }) {
  const industry = fakeIndustry();
  industry.state.facilities.push(RANGE_HUB, RANGE_NEAR);
  const world = setup({
    members, industry, extraJobs, jobOverride,
    baseStationOf: (corporationID, member) => base[member.memberID] || 0,
    extra: rangeDeps(extra),
  });
  const blockedBy = (orderID) => (world.worker.queue.describe(CORP).orders.find((order) => order.orderID === orderID) || {}).blockedBy || null;
  return { ...world, blockedBy };
}
const industrialistWith = (memberID, skills) => ({ memberID, name: `Ind ${memberID}`, career: "industrialist", skills: { [SKILL]: 5, ...skills } });

test("range: a member 4 jumps away with Supply Chain Management 1 takes the hub's batch, standing at its base; with 0 it does not and the order says why", async () => {
  const near = rangeWorld({ members: [industrialistWith(MEMBER, { [SCM]: 1 })], base: { [MEMBER]: HQ } });
  await near.worker.tick(CORP);
  assert.equal(near.industry.state.installs.length, 1);
  const { session, request } = near.industry.state.installs[0];
  assert.equal(session.stationID, HQ, "the session stands at the member's base");
  assert.equal(request.facilityID, RANGE_HUB, "the request's facility is the batch's station");

  const far = rangeWorld({ members: [industrialistWith(MEMBER, { [SCM]: 0 })], base: { [MEMBER]: HQ } });
  await far.worker.tick(CORP);
  assert.equal(far.industry.state.installs.length, 0);
  assert.equal(far.blockedBy("batch:g1/600#0"), "no free industrialist is within Supply Chain Management range of its station");
});

test("range: the same system is in range at level 0, an unknown route never is", async () => {
  const same = rangeWorld({ members: [industrialistWith(MEMBER, {})], base: { [MEMBER]: HQ }, jobOverride: { stationID: RANGE_HUB },
    extra: { systemOf: (stationID) => (stationID === RANGE_HUB || stationID === HQ ? 30000142 : 0) } });
  await same.worker.tick(CORP);
  assert.equal(same.industry.state.installs.length, 1);
  const lost = rangeWorld({ members: [industrialistWith(MEMBER, { [SCM]: 5 })], base: { [MEMBER]: HQ }, extra: { jumps: () => NaN } });
  await lost.worker.tick(CORP);
  assert.equal(lost.industry.state.installs.length, 0);
  assert.match(lost.blockedBy("batch:g1/600#0"), /Supply Chain Management range/);
});

test("range: copying reads Scientific Networking, not Supply Chain Management", async () => {
  const copy = { stationID: RANGE_HUB, activityID: 5, kind: "copy" };
  const lab = (facilityID) => ({ activities: { 1: {}, 5: {} }, facilityID });
  const noSn = rangeWorld({ members: [industrialistWith(MEMBER, { [SCM]: 5 })], base: { [MEMBER]: HQ }, jobOverride: copy, extra: { facility: lab } });
  await noSn.worker.tick(CORP);
  assert.equal(noSn.industry.state.installs.length, 0);
  assert.equal(noSn.blockedBy("batch:g1/600#0"), "no free industrialist is within Scientific Networking range of its station");
  const withSn = rangeWorld({ members: [industrialistWith(MEMBER, { [SN]: 1 })], base: { [MEMBER]: HQ }, jobOverride: copy, extra: { facility: lab } });
  await withSn.worker.tick(CORP);
  assert.equal(withSn.industry.state.installs.length, 1);
  assert.equal(withSn.industry.state.installs[0].request.activityID, 5);
  assert.equal(withSn.industry.state.installs[0].request.facilityID, RANGE_HUB);
});

test("range: the closest member in range takes the batch", async () => {
  const FAR = 90000101;
  const CLOSE = 90000102;
  const world = rangeWorld({
    members: [industrialistWith(FAR, { [SCM]: 5 }), industrialistWith(CLOSE, { [SCM]: 5 })],
    base: { [FAR]: HQ, [CLOSE]: RANGE_NEAR },
  });
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 1);
  assert.equal(world.industry.state.installs[0].session.characterID, CLOSE, "2 jumps beats 4");
  assert.equal(world.industry.state.installs[0].session.stationID, RANGE_NEAR);
});

test("range: a delivery needs the install's range; the installer out of range is not used, and the job waits", async () => {
  const skills = { [SKILL]: 5, [SCM]: 0 };
  const members = [{ ...industrialistWith(MEMBER, {}), skills }];
  const base = { [MEMBER]: RANGE_HUB };
  const world = rangeWorld({ members, base });
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs[0].session.characterID, MEMBER);
  // The installer moves to the HQ, 4 jumps away, with no Supply Chain Management.
  base[MEMBER] = HQ;
  world.industry.state.clockReady = true;
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.delivers, [], "stranded until someone is in range");
  assert.equal(world.blockedBy("deliver:g1/600#0"), "no free industrialist is within Supply Chain Management range of its station");
  assert.equal(world.reservations.list(CORP).length, 1);
  // It trains Supply Chain Management 1 (range 5): it delivers from the HQ.
  skills[SCM] = 1;
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.delivers, [900]);
  assert.deepEqual(world.reservations.list(CORP), []);
});

test("range: eve.js's FACILITY_DISTANCE is a refused install: cool-down, the member's turn ends, logged loudly with eve.js's numbers", async () => {
  const errors = [];
  let cleared = 0;
  const second = {
    key: "g2/600#0", nodeKey: "g2/600", goalID: "g2", kind: "manufacture", typeID: 600, name: "Testhull", runs: 1, stationID: RANGE_HUB,
    blueprint: { itemID: 802, typeID: 1600, isCopy: false, me: 0, te: 0 }, inputs: [], skills: [{ typeID: SKILL, level: 1 }], status: "ready",
  };
  const world = rangeWorld({
    members: [industrialistWith(MEMBER, { [SCM]: 1, 3387: 2 })], base: { [MEMBER]: HQ }, extraJobs: [second],
    extra: { log: { warn() {}, error: (message) => errors.push(message) }, clearIndustryRangeCache: () => { cleared += 1; } },
  });
  // eve.js's IndustryValidationError, as MachoWrappedException carries it.
  const entry = { items: [{ args: { entries: [["name", "FACILITY_DISTANCE"], ["value", 32]] } }, { items: [4, 0] }] };
  world.industry.state.refuse = Object.assign(new Error("Wrapped remote exception"), {
    machoErrorResponse: { payload: { header: ["IndustryValidationError", ["IndustryValidationError", { entries: [["errors", { items: [entry] }]] }], {}] } },
  });
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 1, "the member's turn is over after the refusal");
  assert.equal(cleared, 1, "eve.js's skill cache is cleared before the member's first install");
  assert.deepEqual(world.reservations.list(CORP), [], "the claim is dropped");
  assert.match(world.worker.recentFailures(CORP)[0].reason, /FACILITY_DISTANCE/);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /RANGE MISMATCH .*FACILITY_DISTANCE \[4, 0\].*4 jumps within 5/);
  // Next pass: the refused batch cools down; the other one is tried, with no new cache clear (same levels).
  world.industry.state.refuse = null;
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 2);
  assert.equal(world.industry.state.installs[1].request.blueprintID, 802);
  assert.equal(cleared, 1);
  assert.equal(world.blockedBy("batch:g1/600#0"), "its install failed lately; it is tried again after a pause");
});

test("range: a FACILITY_DISTANCE refusal for a member out of range since its claim is a warning, not a range mismatch", async () => {
  const errors = [];
  const warnings = [];
  const skills = { [SKILL]: 5, [SCM]: 1 };
  const world = rangeWorld({
    members: [{ ...industrialistWith(MEMBER, {}), skills }], base: { [MEMBER]: HQ },
    extra: { log: { warn: (message) => warnings.push(message), error: (message) => errors.push(message) } },
  });
  const entry = { items: [{ args: { entries: [["name", "FACILITY_DISTANCE"], ["value", 32]] } }, { items: [4, 0] }] };
  const install = world.industry.installIndustryJob;
  world.industry.installIndustryJob = async (session, request) => {
    // The member's skills dropped between the claim and the call.
    skills[SCM] = 0;
    world.industry.state.refuse = Object.assign(new Error("Wrapped remote exception"), {
      machoErrorResponse: { payload: { header: ["IndustryValidationError", ["IndustryValidationError", { entries: [["errors", { items: [entry] }]] }], {}] } },
    });
    return install(session, request);
  };
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 1);
  assert.deepEqual(errors, []);
  assert.ok(warnings.some((message) => /FACILITY_DISTANCE \[4, 0\].*out of range since the claim/.test(message)), warnings.join(" | "));
  assert.deepEqual(world.reservations.list(CORP), [], "still a refused install: the claim is dropped");
});

test("range: deciding who takes copy batches does not re-read every member per batch and member", async () => {
  const copyJob = (index) => ({
    key: `c${index}/600#0`, nodeKey: `c${index}/600`, goalID: `c${index}`, kind: "copy", activityID: 5, typeID: 600, name: "Testhull", runs: 1,
    stationID: RANGE_HUB, blueprint: { itemID: 900 + index, typeID: 1600, isCopy: false, me: 0, te: 0 }, inputs: [], skills: [], status: "ready",
  });
  const readsWith = async (count) => {
    const members = Array.from({ length: count }, (_, index) => industrialistWith(90000001 + index, { [SN]: 1 }));
    let reads = 0;
    const base = Object.fromEntries(members.map((member) => [member.memberID, HQ]));
    const world = rangeWorld({
      members, base, jobOverride: { stationID: RANGE_HUB, activityID: 5, kind: "copy" },
      extraJobs: [copyJob(1), copyJob(2), copyJob(3)],
      extra: { facility: () => ({ activities: { 1: {}, 5: {} } }), readMembers: () => { reads += 1; return members; } },
    });
    await world.worker.tick(CORP);
    return { reads, installs: world.industry.state.installs.length };
  };
  const one = await readsWith(1);
  const six = await readsWith(6);
  assert.equal(six.installs, 4);
  // One read of the rows per install at most; none per (member, batch) fit.
  assert.ok(six.reads - one.reads <= six.installs - one.installs, `${one.reads} reads with one member, ${six.reads} with six`);
});

test("a delivery hold a crash left behind is released by the ledger after a pass", async () => {
  const { worker, reservations } = setup({ ready: false });
  const ledger = reservations.ledger;
  assert.equal(ledger.claim(CORP, MEMBER, { kind: "deliver", ref: "deliver:g1/600#0" }).success, true);
  await worker.tick(CORP);
  assert.equal(ledger.isFree(CORP, MEMBER), false, "seen once: kept for one pass");
  await worker.tick(CORP);
  assert.equal(ledger.isFree(CORP, MEMBER), true);
});

test("a delivery a restart cut off is closed and the job delivered on the next pass", async () => {
  const repo = memRepo();
  const queueRepo = memRepo();
  const makeQueue = ({ ledger, members }) => createWorkQueue({ repo: queueRepo, ledger, members });
  const before = setup({ repo, makeQueue });
  await before.worker.tick(CORP);
  assert.equal(before.industry.state.installs.length, 1);
  before.industry.state.clockReady = true;
  // The deliver call never returns: the server goes down meanwhile.
  let called = false;
  const deliver = before.industry.deliverIndustryJob;
  before.industry.deliverIndustryJob = () => {
    called = true;
    return new Promise(() => {});
  };
  before.worker.tick(CORP);
  for (let i = 0; i < 50 && !called; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(called, true);
  const cutOff = before.worker.queue.describe(CORP).orders.find((order) => order.orderID === "deliver:g1/600#0");
  assert.equal(cutOff && cutOff.state, "assigned", "left assigned by the restart");

  // After the restart: the same records, a new worker and queue.
  const after = setup({ repo, makeQueue, industry: before.industry });
  after.industry.deliverIndustryJob = deliver;
  await after.worker.tick(CORP);
  assert.deepEqual(after.industry.state.delivers, [900], "not stranded behind the assigned order");
  assert.deepEqual(after.reservations.list(CORP), []);
  assert.equal(after.reservations.ledger.isFree(CORP, MEMBER), true, "the cut-off delivery hold is let go");
});

test("member ledger: a member on a fleet op claims no batch and installs nothing", async () => {
  const { worker, industry, reservations } = setup();
  const ledger = reservations.ledger;
  assert.equal(ledger.claim(CORP, MEMBER, { kind: "op", ref: `op:${CORP}-1:${MEMBER}` }).success, true);
  assert.deepEqual(await worker.tick(CORP), { advanced: 0, claimed: 0 });
  assert.equal(industry.state.installs.length, 0);
  assert.equal(ledger.holder(CORP, MEMBER).kind, "op", "its op hold is left alone");
  ledger.release(CORP, MEMBER, `op:${CORP}-1:${MEMBER}`);
  assert.deepEqual(await worker.tick(CORP), { advanced: 0, claimed: 1 }, "free again once the op is over");
});

test("an offline reprocessing service drops the saved intent through abandon, so funded tax is taken back", async () => {
  const seen = [];
  const reprocessor = {
    pending: () => ({ forJob: "g1/600#0", memberID: MEMBER, itemIDs: [21], locationID: OFFICE, taxFunded: true }),
    run: async () => ({ success: false, errorMsg: "REPROCESSING_OFFLINE" }),
    abandon: async (corporationID) => { seen.push(["abandon", corporationID]); },
    clear: () => { seen.push(["clear"]); },
    choose: () => null,
  };
  const world = setup({ ready: false, reprocessor });
  await world.worker.tick(CORP);
  assert.deepEqual(seen, [["abandon", CORP]]);
});

// ---- member schedules (S-3): filler and hand-ins only for online members ----

const scheduleOf = (offline = new Set(), onBreak = new Set()) => ({
  enabled: () => true,
  stateAt: (id) => ({ online: !offline.has(id), onBreak: onBreak.has(id) }),
});

test("filler orders are made only for an online member that is not on a break", async () => {
  const bpo = { itemID: 802, typeID: 1600, isCopy: false, inJob: false, materialEfficiency: 0, timeEfficiency: 0 };
  const fillerIDs = async (schedule) => {
    const world = setup({ jobOverride: { source: "stockpile", goalID: "stock:600" }, blueprints: [bpo], extra: schedule ? { schedule } : {} });
    await world.worker.tick(CORP);
    return world.worker.queue.list(CORP).filter((order) => order.priority === "filler").map((order) => order.orderID);
  };
  assert.deepEqual(await fillerIDs(scheduleOf()), ["filler:research-me/802"], "online: filler as before");
  assert.deepEqual(await fillerIDs(null), ["filler:research-me/802"], "no schedule: unchanged");
  assert.deepEqual(await fillerIDs(scheduleOf(new Set([MEMBER]))), [], "offline: no filler");
  assert.deepEqual(await fillerIDs(scheduleOf(new Set(), new Set([MEMBER]))), [], "on a break: no filler");
});

test("an offline member claims no batch, and the batch waits for it to log on", async () => {
  const offline = new Set([MEMBER]);
  const world = setup({ extra: { schedule: scheduleOf(offline) } });
  assert.deepEqual(await world.worker.tick(CORP), { advanced: 0, claimed: 0 });
  assert.equal(world.industry.state.installs.length, 0);
  offline.clear();
  assert.deepEqual(await world.worker.tick(CORP), { advanced: 0, claimed: 1 });
  assert.equal(world.industry.state.installs.length, 1);
});

test("an installed job keeps running and is delivered by an online industrialist", async () => {
  const offline = new Set();
  const world = setup({ extra: { schedule: scheduleOf(offline) } });
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs.length, 1);
  offline.add(MEMBER);
  world.industry.state.clockReady = true;
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.delivers, [], "the only industrialist is offline: nobody delivers");
  offline.clear();
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.delivers, [900]);
});

test("the project hand-in goes through an online member only", async () => {
  const offline = new Set([MEMBER]);
  const calls = [];
  const projectProgress = { resumeDeliveries: () => {}, deliverForProjects: (request) => calls.push(request.characterID) };
  const world = setup({ ready: false, extra: { projectProgress, schedule: scheduleOf(offline) } });
  await world.worker.tick(CORP);
  assert.deepEqual(calls, [2129000115], "the industrialist is offline: the only online member (the miner here) hands in");
  offline.add(2129000115);
  calls.length = 0;
  await world.worker.tick(CORP);
  assert.deepEqual(calls, [], "nobody online: none this pass");
  offline.clear();
  await world.worker.tick(CORP);
  assert.deepEqual(calls, [MEMBER]);
});

// ---- industry blueprints plan: copies before research, builds from copies ----

const OWN_BPO = { itemID: 801, typeID: 1600, isCopy: false, inJob: false, materialEfficiency: 0, timeEfficiency: 0 };
const hullCopy = (itemID, runs = 1) => ({ itemID, typeID: 1600, isCopy: true, inJob: false, runs, materialEfficiency: 0, timeEfficiency: 0 });
// A batch of a type built from copies that found no copy (the board's "waiting for a copy").
const WAITS_FOR_COPY = { blueprint: null, kind: "manufacture" };
// eve.js's quote with a job time: seconds(request).
function timedIndustry(seconds) {
  const industry = fakeIndustry();
  industry.quoteIndustryJob = (session, request) => {
    industry.state.quotes.push({ ...request, characterID: session.characterID });
    return { success: true, quote: { materialMap: {}, timeInSeconds: seconds(request) } };
  };
  return industry;
}

test("copies before research: an original is copied until its copies cover the waiting batch and a spare, then researched (decision 1)", async () => {
  const none = setup({ ready: false, blueprints: [OWN_BPO], copyable: [1600], jobOverride: WAITS_FOR_COPY });
  await none.worker.tick(CORP);
  const copied = none.industry.state.installs[0].request;
  assert.deepEqual([copied.activityID, copied.blueprintID, copied.runs, copied.licensedRuns], [5, 801, 2, 1], "a copy for the batch and a spare");

  const one = setup({ ready: false, blueprints: [OWN_BPO, hullCopy(803)], copyable: [1600], jobOverride: WAITS_FOR_COPY });
  await one.worker.tick(CORP);
  assert.deepEqual([one.industry.state.installs[0].request.activityID, one.industry.state.installs[0].request.runs], [5, 1], "the batch is covered, the spare is not");

  const enough = setup({ ready: false, blueprints: [OWN_BPO, hullCopy(803), hullCopy(804)], copyable: [1600], jobOverride: WAITS_FOR_COPY });
  await enough.worker.tick(CORP);
  assert.equal(enough.industry.state.installs[0].request.activityID, 4, "enough copies: ME research");

  // Runs any manufacturing claim not yet installed is about to take off a copy are not there for the batch.
  const spent = setup({ ready: false, blueprints: [OWN_BPO, hullCopy(803), hullCopy(804)], copyable: [1600], jobOverride: WAITS_FOR_COPY,
    producers: [{ tick: () => spent.reservations.reserve({ corporationID: CORP, memberID: 2129000999, entry: {
      key: "sale/803", nodeKey: "sale/803", kind: "sale", activityID: 1, typeID: 600, runs: 1, blueprintItemID: 803, blueprintTypeID: 1600, items: {},
    } }) }] });
  await spent.worker.tick(CORP);
  assert.equal(spent.industry.state.installs.find((install) => install.request.blueprintID === 801).request.activityID, 5);
});

test("copies before research: a member who cannot copy leaves the original alone; a type nobody can copy researches as before", async () => {
  const noCopySkill = setup({ ready: false, blueprints: [OWN_BPO], copyable: [1600], jobOverride: WAITS_FOR_COPY, extra: {
    blueprintDefinition: (id) => (id === 1600 ? { productTypeID: 600, activities: {
      research_material: { skills: [{ typeID: SKILL, level: 1 }] }, copying: { skills: [{ typeID: 3402, level: 5 }] },
    } } : null),
  } });
  await noCopySkill.worker.tick(CORP);
  assert.equal(noCopySkill.industry.state.installs.length, 0);
  const legacy = setup({ ready: false, blueprints: [OWN_BPO], jobOverride: WAITS_FOR_COPY });
  await legacy.worker.tick(CORP);
  assert.equal(legacy.industry.state.installs[0].request.activityID, 4);
});

test("research stops at a level whose job would take the member over 24 hours, and the Plans page says so (decision 1)", async () => {
  // eve.js's quote for this member: ME 6 -> 7 takes 31 hours, TE one hour.
  const industry = timedIndustry((request) => (request.activityID === 4 ? 31 * 3600 : 3600));
  const world = setup({ ready: false, blueprints: [{ ...OWN_BPO, materialEfficiency: 6 }], industry });
  await world.worker.tick(CORP);
  assert.equal(world.industry.state.installs[0].request.activityID, 3, "TE instead");
  assert.ok(industry.state.quotes.some((quote) => quote.activityID === 4 && quote.characterID === MEMBER), "quoted for the member");
  assert.deepEqual(world.worker.recentFailures(CORP).find((entry) => /research stopped/.test(entry.reason)),
    { name: "Testhull blueprint", reason: "ME 6, next level 31h: research stopped" });
  // Without a quote: the blueprint's base time and eve.js's level multipliers.
  const baseTime = (materialEfficiency) => setup({ ready: false, blueprints: [{ ...OWN_BPO, materialEfficiency, timeEfficiency: 20 }], extra: {
    blueprintDefinition: (id) => (id === 1600 ? { productTypeID: 600, activities: {
      research_material: { time: 1000, skills: [{ typeID: SKILL, level: 1 }] }, research_time: { time: 1000, skills: [{ typeID: SKILL, level: 1 }] },
    } } : null),
  } });
  // ME 5 -> 6: 1,000 s x 928/21, 12 hours.
  const five = baseTime(5);
  await five.worker.tick(CORP);
  assert.equal(five.industry.state.installs[0].request.activityID, 4);
  // ME 6 -> 7: 1,000 s x 2200/21, 29 hours; TE is done: nothing.
  const six = baseTime(6);
  await six.worker.tick(CORP);
  assert.equal(six.industry.state.installs.length, 0);
  assert.equal(six.worker.recentFailures(CORP)[0].reason, "ME 6, next level about 29h (an estimate): research stopped");
});

test("a bulk copy job is cut at install to fit 24 hours for the member who installs it (decision 2)", async () => {
  // eve.js's quote for the member: 300 s a copy run.
  const industry = timedIndustry((request) => request.runs * request.licensedRuns * 300);
  const copyJob = {
    key: "copies/1900#0", nodeKey: "copies/1900", kind: "copy", activityID: 5, typeID: 900, name: null, runs: 1, licensedRuns: 600,
    blueprint: { itemID: 809, typeID: 1900, isCopy: false, me: 0, te: 0 }, inputs: [], skills: [{ typeID: SKILL, level: 1 }],
    copyFor: { batchRuns: 10, perRun: 100, maxRuns: 600 },
  };
  const world = setup({ jobOverride: copyJob, industry });
  await world.worker.tick(CORP);
  const { request } = industry.state.installs[0];
  assert.deepEqual([request.activityID, request.blueprintID, request.runs, request.licensedRuns], [5, 809, 1, 288]);
  assert.ok(industry.state.quotes.every((quote) => quote.characterID === MEMBER));
  // A copy job for items made 1 per run is installed as listed.
  const unit = timedIndustry(() => 10 * 24 * 3600);
  const small = setup({ jobOverride: { ...copyJob, runs: 3, licensedRuns: 1, copyFor: { batchRuns: 1, perRun: 1, maxRuns: 10 } }, industry: unit });
  await small.worker.tick(CORP);
  assert.deepEqual([unit.state.installs[0].request.runs, unit.state.installs[0].request.licensedRuns], [3, 1]);
});

test("the filler copies the best-ME original of a type once, sized so the spare can take the largest batch", async () => {
  const definition = { productTypeID: 600, maxProductionLimit: 10, activities: {
    research_material: { skills: [{ typeID: SKILL, level: 1 }] }, research_time: { skills: [{ typeID: SKILL, level: 1 }] },
    copying: { skills: [{ typeID: SKILL, level: 1 }] },
  } };
  const extra = { blueprintDefinition: (id) => (id === 1600 ? definition : null) };
  // A 3-run batch is ready on the only copy; nothing waits, but no spare is left.
  const ready = { blueprint: { itemID: 803, typeID: 1600, isCopy: true, me: 0, te: 0 }, runs: 3, kind: "manufacture" };
  const members = [MEMBER, 2129000116, 2129000117].map((memberID) => ({ memberID, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } }));
  const world = setup({ jobOverride: ready, copyable: [1600], extra, members,
    blueprints: [{ ...OWN_BPO, materialEfficiency: 2 }, { ...OWN_BPO, itemID: 805, materialEfficiency: 8 }, hullCopy(803, 3)] });
  await world.worker.tick(CORP);
  const copies = world.industry.state.installs.filter((install) => install.request.activityID === 5);
  assert.equal(copies.length, 1, "one spare is made, not one per member");
  assert.deepEqual([copies[0].request.blueprintID, copies[0].request.runs, copies[0].request.licensedRuns], [805, 1, 3]);
});

test("the filler follows the board's copy rules: copies held for invention do not count, only an original at a copy station is copied", async () => {
  const waiting = { key: "g1/600#0", nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, runs: 1, blueprint: null,
    inputs: [], skills: [{ typeID: SKILL, level: 1 }], status: "waiting" };
  const tick = async (board) => {
    const world = setup({ ready: false });
    world.planning.getBoard = () => (world.reservations.list(CORP).length ? { jobs: [], blueprints: [] } : { jobs: [waiting], claimed: [], copyable: [1600], ...board });
    await world.worker.tick(CORP);
    return world.industry.state.installs.map((install) => [install.request.activityID, install.request.blueprintID]);
  };
  const copies = [hullCopy(803), hullCopy(804)];
  assert.deepEqual(await tick({ blueprints: [OWN_BPO, ...copies] }), [[4, 801]], "a copy for the batch and a spare: research");
  assert.deepEqual(await tick({ blueprints: [OWN_BPO, ...copies], inventionHeld: { 803: 1 } }), [[5, 801]], "one is invention's: copy first");
  // With hubs: the original sits where copies for the builds are not made; it is not copied (nor researched).
  assert.deepEqual(await tick({ blueprints: [{ ...OWN_BPO, stationID: 60003761 }], buildStations: [HQ], copyStations: [HQ] }), []);
});

test("a ready invention batch takes its runs off its copy: the filler copies rather than research", async () => {
  const waiting = { key: "g1/600#0", nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, runs: 1, blueprint: null,
    inputs: [], skills: [{ typeID: SKILL, level: 1 }], status: "waiting" };
  // Nobody here has the invention skill: the batch stays listed, ready on copy 803.
  const invention = { key: "g2/710.1710#0", nodeKey: "g2/710.1710", goalID: "g2", kind: "invention", activityID: 8, typeID: 710, runs: 1,
    blueprint: { itemID: 803, typeID: 1600, isCopy: true, me: 0, te: 0 }, inputs: [], skills: [{ typeID: 99999, level: 5 }], status: "ready" };
  const world = setup({ ready: false });
  world.planning.getBoard = () => (world.reservations.list(CORP).length ? { jobs: [], blueprints: [] }
    : { jobs: [waiting, invention], claimed: [], copyable: [1600], blueprints: [OWN_BPO, hullCopy(803), hullCopy(804)] });
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.installs.map((install) => [install.request.activityID, install.request.blueprintID]), [[5, 801]]);
});

test("the pass works the plans out and claims through the planner's async forms, giving the thread back, with the same install", async () => {
  const tick = () => new Promise((resolve) => setImmediate(resolve));
  const pace = async () => { await tick(); return true; };
  const world = setup({ extra: { pace } });
  const used = { refreshAsync: 0, claimJobAsync: 0 };
  world.planning.refreshAsync = async function refreshAsync(corporationID, options = {}) {
    used.refreshAsync += 1;
    // The pass needs a board that shows what it changed just before.
    assert.equal(options.fresh, true);
    await tick();
    return this.refresh();
  };
  world.planning.claimJobAsync = async function claimJobAsync(request) {
    used.claimJobAsync += 1;
    await tick();
    return this.claimJob(request);
  };
  const first = await world.worker.tick(CORP);
  assert.deepEqual(first, { advanced: 0, claimed: 1 });
  assert.equal(world.industry.state.installs[0].request.blueprintID, 801);
  assert.ok(used.refreshAsync >= 1, "the plans were worked out in steps");
  assert.equal(used.claimJobAsync, 1, "the batch was claimed against them");
  // Same answer as the synchronous planner gives.
  const plain = setup();
  assert.deepEqual(await plain.worker.tick(CORP), first);
  assert.equal(plain.industry.state.installs[0].request.blueprintID, 801);
});

test("a stop and a start while a pass runs leave one timer, armed when the pass is done", async () => {
  const live = new Set();
  let armed = 0;
  const world = setup({ extra: {
    listCorporationIDs: () => [CORP],
    setTimer: (fn) => { armed += 1; const handle = { fn, unref() {} }; live.add(handle); return handle; },
    clearTimer: (handle) => { live.delete(handle); },
  } });
  world.worker.start();
  assert.equal(live.size, 1);
  const [first] = live;
  live.delete(first);
  first.fn(); // the pass starts
  world.worker.stop();
  world.worker.start();
  assert.equal(live.size, 0, "nothing armed while the pass runs");
  for (let i = 0; i < 200 && live.size === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(live.size, 1, "one timer once the pass is done");
  assert.equal(armed, 2);
  world.worker.stop();
});

// ---- demand-driven sale jobs (corp selling v2, V-8) ----

// Sale jobs priced on the pressure curve: Hull Plate (500) from 100 Tritanium
// a run, 1,050 Tritanium free (the waiting batch keeps 1,000 of 2,050).
function curveJobs({ markets, holdBelow = 0, tax = 0, tritPrice = 5, extra = {} }) {
  return {
    industryStock: () => ({ 34: 2050 }),
    price: (typeID) => ({ 34: tritPrice }[typeID] || 0),
    markets: () => ({ holdBelow, markets }),
    taxRate: () => tax,
    stacksFor: () => [],
    sellProducts: async () => 0,
    ...extra,
  };
}
// An anchor of 100M: 1B of depth is 10 units, so each plate sold moves the
// next one's bid. Tritanium at 800,000 makes a run's inputs 80M.
const STEEP = { anchor: 100_000_000, pressure: 0, haulCost: 0 };

test("a sale job builds runs while the next run's units still net more than its inputs and install fee (V-8)", async () => {
  // Units 1-6 bid 100M down to 80.3M; the 7th 77.4M is under 80M.
  const held = await heldSale(curveJobs({ markets: [STEEP], tritPrice: 800_000 }));
  assert.equal(held.runs, 6);
  // A 3M install fee a run: the 6th unit's 80.3M no longer covers 83M.
  const dearer = await heldSale(curveJobs({ markets: [STEEP], tritPrice: 800_000, extra: { installFee: () => 3_000_000 } }));
  assert.equal(dearer.runs, 5);
});

test("units in the trade division or under way sell first: the curve starts at their pressure (V-8)", async () => {
  const held = await heldSale(curveJobs({ markets: [STEEP], tritPrice: 800_000, extra: { tradeStock: () => ({ 500: 3 }) } }));
  assert.equal(held.runs, 3);
});

test("a seen region's bid, after the haul, takes the units home no longer pays for (V-8)", async () => {
  // The region nets its bid less 12M: its first two units (88M, 83.2M) beat 80M.
  const held = await heldSale(curveJobs({ markets: [STEEP, { ...STEEP, haulCost: 12_000_000 }], tritPrice: 800_000 }));
  assert.equal(held.runs, 8);
});

test("a sale unit's cost counts the install fee and the member's wage with its inputs (V-8)", async () => {
  const sold = [];
  const saleJobs = curveJobs({ markets: [{ anchor: 1_000_000, pressure: 0, haulCost: 0 }], extra: {
    installFee: () => 1000,
    sellProducts: async (request) => { sold.push(request); return 0; },
  } });
  const wages = { netOf: () => 4500, pay: async () => ({ success: true, data: { net: 4500, tax: 500 } }) };
  const { worker, industry, reservations } = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs, wages });
  await worker.tick(CORP);
  // Ten runs: 5,000 of Tritanium, 10,000 of fees and a 4,500 wage for 10 plates.
  assert.equal(reservations.heldBy(CORP, MEMBER).unitCost, 1950);
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.equal(sold[0].unitCost, 1950);
});

test("a sale job whose margin does not pay the member's wage is not built (V-8)", async () => {
  // Ten plates at 1,000 for 5,000 of Tritanium: 5,000 of margin before the wage.
  const saleJobs = curveJobs({ markets: [{ anchor: 1000, pressure: 0, haulCost: 0 }] });
  const withWage = (net) => setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs, wages: { netOf: () => net, pay: async () => ({ success: true, data: { net, tax: 0 } }) } });
  const paid = withWage(4000);
  await paid.worker.tick(CORP);
  assert.equal(paid.reservations.heldBy(CORP, MEMBER).runs, 10);
  const unpaid = withWage(6000);
  await unpaid.worker.tick(CORP);
  assert.equal(unpaid.reservations.heldBy(CORP, MEMBER), null);
});

test("a product whose first run no market seen would pay back is noted as squeezed for the scouts; a built one is not (V-10)", async () => {
  const noted = [];
  const squeezed = (corporationID, line) => noted.push({ corporationID, ...line });
  // Inputs 110M a run against a 100M anchor: nothing is built.
  const dear = curveJobs({ markets: [STEEP], tritPrice: 1_100_000, extra: { squeezed } });
  const squeezedOut = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: dear });
  await squeezedOut.worker.tick(CORP);
  assert.equal(squeezedOut.reservations.heldBy(CORP, MEMBER), null);
  assert.equal(noted.length, 1);
  assert.equal(noted[0].typeID, 500);
  assert.equal(noted[0].corporationID, CORP);
  assert.equal(noted[0].units, 10, "the batch the free inputs would make");
  assert.equal(noted[0].unitCost, 110_000_000, "a run's inputs over the units it makes");
  noted.length = 0;
  const cheap = curveJobs({ markets: [STEEP], tritPrice: 800_000, extra: { squeezed } });
  const built = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: cheap });
  await built.worker.tick(CORP);
  assert.ok(built.reservations.heldBy(CORP, MEMBER));
  assert.deepEqual(noted, []);
});

test("a squeezed product's unit cost includes the member's wage over the batch (V-10)", async () => {
  const noted = [];
  const dear = curveJobs({ markets: [STEEP], tritPrice: 1_100_000, extra: { squeezed: (corporationID, line) => noted.push(line) } });
  const world = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: dear, wages: { netOf: () => 50_000_000, pay: async () => ({ success: true, data: { net: 0, tax: 0 } }) } });
  await world.worker.tick(CORP);
  assert.equal(noted[0].unitCost, 110_000_000 + 5_000_000, "10 units: a unit's inputs plus a tenth of 50M");
});

test("a product that turns profitable has its squeezed note withdrawn (V-10)", async () => {
  const cleared = [];
  const cheap = curveJobs({ markets: [STEEP], tritPrice: 800_000, extra: { unsqueezed: (corporationID, typeID) => cleared.push([corporationID, typeID]) } });
  const world = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: cheap });
  await world.worker.tick(CORP);
  assert.deepEqual(cleared, [[CORP, 500]]);
});

// A second product, 700 (Hull Bolt) from blueprint 1700; 500 takes an hour a
// run, 700 six minutes.
function twoProducts() {
  const recipe = (blueprintTypeID, time) => ({ blueprintTypeID, activities: { manufacturing: { time, materials: [{ typeID: 34, quantity: 100 }], skills: [{ typeID: SKILL, level: 1 }] } } });
  return {
    staticData: {
      getType: (typeID) => ({ ...TYPES, 700: { typeID: 700, name: "Hull Bolt", categoryID: 17 } })[typeID] || null,
      getBlueprintForProduct: (typeID) => ({ 600: recipe(1600, 3600), 500: recipe(1500, 3600), 700: recipe(1700, 360) })[typeID] || null,
    },
    blueprintDefinition: (blueprintTypeID) => ({ 1500: { productTypeID: 500, activities: {} }, 1700: { productTypeID: 700, activities: {} } })[blueprintTypeID] || null,
  };
}

test("of two sale candidates the best profit per build hour wins, not the bigger margin (V-8)", async () => {
  // 500: 10 x (1,000 - 500) = 5,000 over 8 h; 700: 10 x (900 - 500) = 4,000 over 48 min.
  const saleJobs = curveJobs({ markets: [] });
  saleJobs.markets = (corporationID, typeID) => ({ holdBelow: 0, markets: [{ anchor: typeID === 500 ? 1000 : 900, pressure: 0, haulCost: 0 }] });
  const blueprints = [...SALE_BLUEPRINTS, { itemID: 805, typeID: 1700, isCopy: false, materialEfficiency: 0, timeEfficiency: 20 }];
  const { worker, reservations } = setup({ ready: false, blueprints, saleJobs, extra: twoProducts() });
  await worker.tick(CORP);
  const held = reservations.heldBy(CORP, MEMBER);
  assert.equal(held.typeID, 700);
  assert.equal(held.blueprintItemID, 805);
});

test("a blueprint copy builds for sale up to its runs left; a copy in a job does not (V-8)", async () => {
  const saleJobs = curveJobs({ markets: [{ anchor: 1000, pressure: 0, haulCost: 0 }] });
  const copy = { itemID: 803, typeID: 1500, isCopy: true, runs: 3, materialEfficiency: 0, timeEfficiency: 0 };
  const free = setup({ ready: false, blueprints: [copy], saleJobs });
  await free.worker.tick(CORP);
  const held = free.reservations.heldBy(CORP, MEMBER);
  assert.equal(held.runs, 3);
  assert.equal(free.industry.state.installs[0].request.blueprintID, 803);
  assert.equal(free.industry.state.installs[0].request.licensedRuns, 3);
  const busy = setup({ ready: false, blueprints: [{ ...copy, inJob: true }], saleJobs });
  await busy.worker.tick(CORP);
  assert.equal(busy.reservations.heldBy(CORP, MEMBER), null);
});

test("copy planning counts the runs a sale job is about to use off a copy (V-8)", async () => {
  const bpo = { itemID: 801, typeID: 1600, isCopy: false, inJob: false, materialEfficiency: 10, timeEfficiency: 20 };
  const copy = { itemID: 803, typeID: 1600, isCopy: true, runs: 1, materialEfficiency: 0, timeEfficiency: 0 };
  const copyRuns = async (saleOnCopy) => {
    const held = {};
    // A sale claim another member made on the copy, not installed yet.
    const producers = saleOnCopy ? [{ tick: () => held.reservations.reserve({ corporationID: CORP, memberID: 2129000999, entry: {
      key: "sale/803", nodeKey: "sale/803", kind: "sale", activityID: 1, typeID: 600, runs: 1, blueprintItemID: 803, blueprintTypeID: 1600, items: {},
    } }) }] : [];
    const made = setup({ ready: false, blueprints: [bpo, copy], producers });
    held.reservations = made.reservations;
    const job = made.planning.getBoard().jobs[0];
    made.planning.getBoard = () => ({ jobs: [job, { ...job, key: "g1/600#1" }, { ...job, key: "g1/600#2" }], claimed: [], blueprints: [bpo, copy] });
    await made.worker.tick(CORP);
    return made.industry.state.installs.find((install) => install.request.activityID === 5).request.runs;
  };
  // Three batches wait: one copy on hand means one more; its run spent on a sale, two.
  assert.equal(await copyRuns(false), 1);
  assert.equal(await copyRuns(true), 2);
});

test("a trade hub away from the HQ: its haul cuts the runs and joins the unit cost (V-8)", async () => {
  // The only buyer is a hub 12M of haul away: units net 88M, 83.2M, 78.9M...
  // against 80M of inputs a run: two runs, each plate's cost 80M + 12M.
  const held = await heldSale(curveJobs({ markets: [{ ...STEEP, haulCost: 12_000_000, carried: true }], tritPrice: 800_000 }));
  assert.equal(held.runs, 2);
  assert.equal(held.unitCost, 92_000_000);
});

// ---- corp selling v2, V-9: the cost ledger and sale material goals ----

const { createCostLedger } = require("../src/_secondary/playerCorporations/market/costLedger");
const { createSaleGoals } = require("../src/_secondary/playerCorporations/market/saleGoals");

// Hull Plate on the steep curve (STEEP): the demand takes 6 runs at 80M of
// Tritanium a run. 1,300 Tritanium, the waiting batch holds 1,000: 3 runs free.
function goalJobs({ target = 1e12, trit = 1300 } = {}) {
  const goals = createSaleGoals({ now: () => 1000 });
  const saleJobs = curveJobs({ markets: [STEEP], tritPrice: 800_000, extra: { industryStock: () => ({ 34: trit }), goals, goalTarget: () => target } });
  return { goals, saleJobs };
}

test("a product the demand still takes beyond the free stock raises a sale goal for its inputs, never the product (V-9)", async () => {
  const { goals, saleJobs } = goalJobs();
  const { worker, reservations } = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs });
  await worker.tick(CORP);
  // Free stock first: three runs are built now; the next three need a goal.
  assert.equal(reservations.heldBy(CORP, MEMBER).runs, 3);
  const [goal] = goals.list(CORP);
  assert.deepEqual({ goalID: goal.goalID, productTypeID: goal.productTypeID, runs: goal.runs, items: goal.items },
    { goalID: "sale:802", productTypeID: 500, runs: 3, items: { 34: 300 } });
  assert.equal(goals.list(CORP).length, 1);
});

test("sale goals are raised only while the sale pipeline's expected profit is under the target (V-9)", async () => {
  const raisedWith = async (target) => {
    const { goals, saleJobs } = goalJobs({ target });
    const { worker } = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs });
    await worker.tick(CORP);
    return goals.list(CORP).length;
  };
  assert.equal(await raisedWith(1e12), 1);
  // The three runs built from free stock already expect more profit than this.
  assert.equal(await raisedWith(1_000_000), 0);
  assert.equal(await raisedWith(0), 0, "no costs: no goals");
});

test("the stock a sale goal brought in is not held by a waiting board batch (V-9)", async () => {
  // 1,000 Tritanium, all of it the waiting batch's: nothing to build for sale,
  // unless 300 of it is a sale goal's.
  const built = async (saleHeld) => {
    const made = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [STEEP], tritPrice: 800_000, extra: { industryStock: () => ({ 34: 1000 }) } }) });
    const board = made.planning.getBoard;
    made.planning.getBoard = () => ({ ...board(), ...(saleHeld ? { saleHeld } : {}) });
    await made.worker.tick(CORP);
    return made.reservations.heldBy(CORP, MEMBER);
  };
  assert.equal(await built(null), null);
  assert.equal((await built({ 34: 300 })).runs, 3);
});

test("wages and install fees go into the cost ledger, a sale build's as the sale pipeline's (V-9)", async () => {
  const run = async (options) => {
    const costLedger = createCostLedger({ now: () => 1000 });
    const industry = fakeIndustry();
    const install = industry.installIndustryJob;
    industry.installIndustryJob = async (session, request) => {
      const done = await install(session, request);
      industry.state.jobs[done.data.jobID].totalCost = 2500;
      return done;
    };
    const { worker } = setup({ ...options, industry, wages: fakeWages(), extra: { costLedger } });
    await worker.tick(CORP);
    industry.state.clockReady = true;
    await worker.tick(CORP);
    await worker.tick(CORP);
    return costLedger.totals(CORP);
  };
  assert.deepEqual(await run({}), { sale: 0, other: 3400, total: 3400, byKind: { fee: 2500, wage: 900 } });
  // The sale build is delivered and the member installs the next one: two fees, one wage.
  const sale = await run({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [{ anchor: 1000, pressure: 0, haulCost: 0 }] }) });
  assert.deepEqual(sale, { sale: 5900, other: 0, total: 5900, byKind: { fee: 5000, wage: 900 } });
});

test("a sale goal short of minerals is reprocessed for like a waiting batch, its tax the sale pipeline's (V-9)", async () => {
  const seen = [];
  const reprocessor = {
    pending: () => null,
    choose: (request) => {
      const job = request.jobs.find((entry) => entry.source === "sale");
      seen.push(job ? job.key : null);
      return job ? { job, itemIDs: [21] } : null;
    },
    start: async (request) => {
      seen.push(request.sale);
      return { success: true };
    },
  };
  const world = setup({ ready: false, reprocessor });
  const board = world.planning.getBoard;
  world.planning.getBoard = () => ({ ...board(), saleNeeds: [{ goalID: "sale:802", name: "For sale: Hull Plate", waitingFor: [{ typeID: 34, short: 300 }] }] });
  await world.worker.tick(CORP);
  assert.deepEqual(seen.slice(0, 2), ["sale:802/reprocess", true]);
});

test("the sale board lists the claimed sale build with its unit profit, and the pick's skipped candidates with a word (V-11)", async () => {
  const cheap = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [STEEP], tritPrice: 800_000 }) });
  await cheap.worker.tick(CORP);
  const board = cheap.worker.saleBoard(CORP);
  assert.equal(board.building.length, 1);
  assert.equal(board.building[0].typeID, 500);
  assert.equal(board.building[0].units, 6);
  assert.ok(board.building[0].net > 80_000_000 && board.building[0].unitProfit > 0, "the bid it serves and a profit each");
  assert.deepEqual(board.skipped, []);
  assert.ok(board.pipeline >= 0);

  // Inputs 110M a run against a 100M anchor: skipped as pressured, never built.
  const dear = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [STEEP], tritPrice: 1_100_000 }) });
  await dear.worker.tick(CORP);
  assert.deepEqual(dear.worker.saleBoard(CORP).skipped.map((entry) => [entry.typeID, entry.why]), [[500, "pressured"]]);
  assert.equal(dear.worker.saleBoard(CORP).building.length, 0);

  // No market at all: no bid. No inputs: inputs.
  const noBid = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [] }) });
  await noBid.worker.tick(CORP);
  assert.equal(noBid.worker.saleBoard(CORP).skipped[0].why, "no bid");
  const held = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [STEEP], tritPrice: 800_000, holdBelow: 1e12 }) });
  await held.worker.tick(CORP);
  assert.equal(held.worker.saleBoard(CORP).building.length, 1, "a hold line over the bid skips nothing");
  const none = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: { ...curveJobs({ markets: [STEEP], tritPrice: 800_000 }), industryStock: () => ({ 34: 3 }) } });
  await none.worker.tick(CORP);
  assert.equal(none.worker.saleBoard(CORP).skipped[0].why, "inputs");
});

test("delivered work retains its reservation until project planning owns the retry, then settles wages once", async () => {
  const calls = [], paid = [];
  let retryOwned = false;
  const projectProgress = {
    handoffManufactured: request => { calls.push(request); return { status: "pending", retryOwned }; },
    resumeManufactured: () => {}, resumeDeliveries: () => {}, deliverForProjects: () => {},
  };
  const world = setup({ wages: { pay: async request => { paid.push(request); return { success: true, data: { net: 4 } }; } }, extra: { projectProgress } });
  await world.worker.tick(CORP);
  world.industry.state.clockReady = true;
  await world.worker.tick(CORP);
  assert.deepEqual(world.industry.state.delivers, [900]);
  assert.equal(world.reservations.list(CORP).length, 1, "actual delivery cannot discard an unowned retry");
  assert.equal(paid.length, 0, "settlement waits before the first keyed wage call");
  assert.ok(calls.length >= 1);
  assert.equal(Object.hasOwn(calls[0].job, "units"), false, "today's recipe quantity is not source proof");
  assert.equal(calls[0].job.jobID, 900);
  retryOwned = true;
  await world.worker.tick(CORP);
  assert.equal(world.reservations.list(CORP).length, 0, "durable project owner permits handoff without waiting for the goal");
  assert.equal(paid.length, 1);
  await world.worker.tick(CORP);
  assert.equal(paid.length, 1);
});

test("a refused or throwing project handoff never releases a previously delivered industry claim", async () => {
  for (const mode of ["refused", "throw"]) {
    const projectProgress = {
      handoffManufactured: () => { if (mode === "throw") throw Error("CONTROLLED_HANDOFF_THROW"); return { status: "refused", retryOwned: false }; },
      resumeManufactured: () => {}, resumeDeliveries: () => {}, deliverForProjects: () => {},
    };
    const world = setup({ extra: { projectProgress } });
    await world.worker.tick(CORP);
    world.industry.state.jobs[900].status = 101;
    await world.worker.tick(CORP);
    assert.equal(world.reservations.list(CORP).length, 1, mode);
    assert.deepEqual(world.industry.state.delivers, []);
  }
});

test("a project gone before its job is delivered frees the claim and pays the wage once", async () => {
  let paid = 0;
  const projectProgress = { handoffManufactured: () => ({ status: "irrelevant", credited: 0, retryOwned: false, errorMsg: "PROJECT_MANUFACTURING_GOAL_GONE" }),
    resumeManufactured() {}, resumeDeliveries() {}, deliverForProjects() {} };
  const world = setup({ wages: { pay: async () => { paid += 1; return { success: true, data: { net: 4 } }; } }, extra: { projectProgress } });
  await world.worker.tick(CORP);
  world.industry.state.clockReady = true;
  await world.worker.tick(CORP);
  assert.equal(world.reservations.list(CORP).length, 0);
  assert.equal(paid, 1);
});

test("manufacturing recovery is pumped once even when every courier is offline", async () => {
  const calls = [], offline = new Set([MEMBER, 2129000115]);
  const projectProgress = {
    resumeManufactured: () => calls.push("manufacture"),
    resumeDeliveries: () => calls.push("delivery"), deliverForProjects: () => calls.push("handin"),
    resume: () => assert.fail("mixed resume must not double-pump manufacturing"),
  };
  const world = setup({ ready: false, extra: { projectProgress, schedule: scheduleOf(offline) } });
  await world.worker.tick(CORP);
  assert.deepEqual(calls, ["manufacture"]);
  calls.length = 0; offline.clear();
  await world.worker.tick(CORP);
  assert.deepEqual(calls, ["manufacture", "delivery", "handin"]);
});

test("a completed zero-credit project handoff releases a delivered job and pays its job wage once", async () => {
  let paid = 0;
  const projectProgress = { handoffManufactured: () => ({ status: "complete", credited: 0, retryOwned: true }),
    resumeManufactured() {}, resumeDeliveries() {}, deliverForProjects() {} };
  const world = setup({ wages: { pay: async () => { paid += 1; return { success: true, data: { net: 4 } }; } }, extra: { projectProgress } });
  await world.worker.tick(CORP);
  world.industry.state.clockReady = true;
  await world.worker.tick(CORP);
  assert.equal(world.reservations.list(CORP).length, 0);
  assert.equal(paid, 1);
  await world.worker.tick(CORP);
  assert.equal(paid, 1);
});

// #623 (b32): a refused install keeps WHY it is blocked, from the error's name and numbers (never its text).
function refusalOf(name, values) {
  const entry = { items: [{ args: { entries: [["name", name], ["value", 1]] } }, { items: values }] };
  return Object.assign(new Error("Wrapped remote exception"), {
    machoErrorResponse: { payload: { header: ["IndustryValidationError", ["IndustryValidationError", { entries: [["errors", { items: [entry] }]] }], {}] } },
  });
}

test("blocked jobs: an ACCOUNT_FUNDS refusal is kept as an ISK block on the wallet the install paid from", async () => {
  const world = rangeWorld({ members: [industrialistWith(MEMBER, { [SCM]: 1 })], base: { [MEMBER]: RANGE_HUB } });
  world.industry.state.refuse = refusalOf("ACCOUNT_FUNDS", [64210, 1250000]);
  await world.worker.tick(CORP);
  const failure = world.worker.recentFailures(CORP)[0];
  assert.deepEqual(failure.block, { kind: "isk", accountKey: 1000, balance: 64210, needed: 1250000 });
});

test("blocked jobs: a MISSING_MATERIAL refusal names the item; the custody race (0,0,0,0) and other refusals are no block", async () => {
  const world = rangeWorld({ members: [industrialistWith(MEMBER, { [SCM]: 1 })], base: { [MEMBER]: RANGE_HUB } });
  world.industry.state.refuse = refusalOf("MISSING_MATERIAL", [35, 4810, 2100, 2710]);
  await world.worker.tick(CORP);
  assert.deepEqual(world.worker.recentFailures(CORP)[0].block, { kind: "mat", typeID: 35, required: 4810, available: 2100 });
  const race = rangeWorld({ members: [industrialistWith(MEMBER, { [SCM]: 1 })], base: { [MEMBER]: RANGE_HUB } });
  race.industry.state.refuse = refusalOf("MISSING_MATERIAL", [0, 0, 0, 0]);
  await race.worker.tick(CORP);
  assert.equal(race.worker.recentFailures(CORP)[0].block, undefined);
});

test("job fees: the install pays from the wallet the layout names (Division 3 = 1002); without a layout the master wallet", async () => {
  const roles = [];
  const chosen = rangeWorld({
    members: [industrialistWith(MEMBER, { [SCM]: 1 })], base: { [MEMBER]: RANGE_HUB },
    extra: { walletLayout: { keyFor: (corp, role) => { roles.push(role); return 1002; } } },
  });
  await chosen.worker.tick(CORP);
  assert.deepEqual(chosen.industry.state.installs[0].request.account, [CORP, 1002]);
  assert.deepEqual([...new Set(roles)], ["jobFees"]);
  const plain = rangeWorld({ members: [industrialistWith(MEMBER, { [SCM]: 1 })], base: { [MEMBER]: RANGE_HUB } });
  await plain.worker.tick(CORP);
  assert.deepEqual(plain.industry.state.installs[0].request.account, [CORP, 1000]);
});

// ---- one stop for goods built for sale: the planner's side ----

const { stopFor: stopOfStance } = require("../src/_secondary/playerCorporations/market/stance");
// The stop by a corp's stance, as surplusSales.saleStop with nothing on hand.
const stanceStop = (stance) => (corporationID, typeID, { unitCost }) => stopOfStance({ stance, unitCost });

test("the planner builds to the stop the trader sells to: the unit cost at the stance's margin, whatever the hold line", async () => {
  // A 1,095,820 bid nets 1,046,727 at 4.48% tax; ten plates at 1,000,000 of inputs each.
  const build = (stance) => {
    const saleJobs = bookJobs({ bids: [{ price: 1_095_820, quantity: 100, minVolume: 1 }], holdBelow: 1_097_040, tax: 0.0448 });
    saleJobs.price = (typeID) => ({ 34: 10_000 }[typeID] || 0);
    return heldSale({ ...saleJobs, stop: stanceStop(stance) });
  };
  assert.equal((await build("steady")).unitCost, 1_000_000, "the hold line above the bid does not count");
  assert.equal(await build("cautious"), null, "the trader would hold it at 1,050,000: not built");
});

test("every unit of a sale build clears the stop its whole batch will have, so none is built to be held", async () => {
  // A 5M wage on 80M plates: six plates cost 80.83M each and the 6th bids
  // 80.3M; five cost 81M and the 5th bids 83.5M.
  const saleJobs = curveJobs({ markets: [STEEP], tritPrice: 800_000 });
  const { worker, reservations } = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs, wages: { netOf: () => 5_000_000, pay: async () => ({ success: true, data: { net: 0, tax: 0 } }) } });
  await worker.tick(CORP);
  const held = reservations.heldBy(CORP, MEMBER);
  assert.equal(held.runs, 5);
  assert.equal(held.unitCost, 81_000_000);
});

test("a sale build asks the stop for the batch it plans, and a stop raised by dearer units on hand builds less", async () => {
  const asked = [];
  const saleJobs = curveJobs({ markets: [STEEP], tritPrice: 800_000, extra: { stop: (corporationID, typeID, request) => {
    asked.push([corporationID, typeID, request]);
    return { hold: false, cost: 90_000_000, margin: 1 };
  } } });
  const held = await heldSale(saleJobs);
  assert.deepEqual(asked[0], [CORP, 500, { unitCost: 80_000_000, units: 6 }], "the six runs the curve pays for first");
  assert.equal(held.runs, 3, "100M, 95.2M and 90.9M clear 90M");
});

test("sale goals and the pipeline use the stop too: no goal for units the trader would hold, and held units expect no profit", async () => {
  const goals = createSaleGoals({ now: () => 1000 });
  const jobs = (stance) => curveJobs({ markets: [STEEP], tritPrice: 960_000, extra: { industryStock: () => ({ 34: 1000 }), goals, goalTarget: () => 1e12, stop: stanceStop(stance) } });
  const raised = async (stance) => {
    const { worker } = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: jobs(stance) });
    await worker.tick(CORP);
    return goals.list(CORP).length;
  };
  // A plate costs 96M against a 100M bid: Cautious asks 100.8M.
  assert.equal(await raised("steady"), 1);
  assert.equal(await raised("cautious"), 0);
  // Units on hand at 120M, over every bid: held, so neither profit nor loss; the cheap claim beside them counts.
  const onHand = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [STEEP], holdBelow: 1e12, extra: { tradeStock: () => ({ 500: 2 }), unitCost: () => 120_000_000 } }) });
  assert.equal(onHand.worker.saleBoard(CORP).pipeline, 0);
  const known = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [STEEP], holdBelow: 1e12, extra: { tradeStock: () => ({ 500: 1 }), unitCost: () => 60_000_000 } }) });
  assert.ok(Math.abs(known.worker.saleBoard(CORP).pipeline - 40_000_000) < 1, "a known cost: the hold line over the bid does not count");
  const unknown = setup({ ready: false, blueprints: SALE_BLUEPRINTS, saleJobs: curveJobs({ markets: [STEEP], holdBelow: null, extra: { tradeStock: () => ({ 500: 1 }) } }) });
  assert.equal(unknown.worker.saleBoard(CORP).pipeline, 0, "no cost and no hold line known: nothing expected");
});

test("a squeezed product's note carries what a unit must net to be built (its stop)", async () => {
  const noted = [];
  const dear = curveJobs({ markets: [STEEP], tritPrice: 1_100_000, extra: { squeezed: (corporationID, line) => noted.push(line), stop: stanceStop("cautious") } });
  await heldSale(dear);
  assert.equal(noted[0].unitCost, 110_000_000);
  assert.equal(noted[0].stop, 115_500_000);
});

// ---- W1 wages fix: an owed wage is not a failure and is finished by the next pass ------------------------------------------------------------------------------------
test("W1: an OWED wage (the wallet answer was ambiguous) is no 'Job wages' failure; the next pass finishes it and books it once", async () => {
  const owed = [];
  let retried = false;
  const wages = {
    paid: [],
    pay: async (request) => { owed.push(request.key); return { success: false, retry: true, errorMsg: "PLAYER_CORP_WAGE_PENDING" }; },
    // the retry answers only for a wage that was actually asked (and left owed) before it, once
    retryOwed: async () => { if (!owed.length || retried) return []; retried = true; return [{ key: owed[0], net: 900, sale: false }]; },
  };
  const { worker, industry } = setup({ wages });
  await worker.tick(CORP);
  industry.state.clockReady = true;
  await worker.tick(CORP);
  assert.deepEqual(owed, ["job:900"], "the job's wage was asked once");
  assert.deepEqual(worker.recentFailures(CORP), [], "an owed wage is not shown as a blocked 'Job wages'");
  assert.equal(worker.stats().wages, 0, "not booked while owed");
  await worker.tick(CORP);
  assert.equal(worker.stats().wages, 900, "the retry booked the wage");
  await worker.tick(CORP);
  assert.equal(worker.stats().wages, 900, "once");
});

test("W1 (R34 W-c): a corp at the owed-wage cap is handed no new work until its wages are settled", async () => {
  const wages = { paid: [], pay: async () => ({ success: true, data: { net: 900, tax: 100 } }), backlogged: () => true, retryOwed: async () => [] };
  const { worker } = setup({ wages });
  await worker.tick(CORP);
  assert.deepEqual(worker.stats(), { installed: 0, delivered: 0, failed: 0, reprocessed: 0, wages: 0 }, "nothing was handed out, so nothing was installed");
});
