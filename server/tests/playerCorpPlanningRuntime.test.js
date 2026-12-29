"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  NOTICE_GOALS,
  PLANNING_TABLE,
  STOCKPILE_TREE_DEPTH_CAP,
  TREE_DEPTH_CAP,
  createMemberReader,
  createPlanning,
  withPlans,
} = require("../src/_secondary/playerCorporations/planner/planningRuntime");

const CORP = 98000001;
const CEO = 90000001;

// The planner test's item world, smaller: minerals 34/35/36; 500 Hull Plate
// <- BP 1500 (100 Trit, 50 Pye); 600 Testhull <- BP 1600 (4 Hull Plate,
// 1000 Trit, 10 Mex).
const NAMES = { 34: "Trit", 35: "Pye", 36: "Mex", 500: "Hull Plate", 600: "Testhull" };
const RECIPES = {
  500: { bp: 1500, mats: [[34, 100], [35, 50]] },
  600: { bp: 1600, mats: [[500, 4], [34, 1000], [36, 10]] },
};
const SKILL = 3380;
const staticData = Object.freeze({
  getBlueprintForProduct(typeID) {
    const recipe = RECIPES[typeID];
    if (!recipe) return null;
    return {
      blueprintTypeID: recipe.bp,
      activities: {
        manufacturing: {
          time: 100,
          materials: recipe.mats.map(([id, quantity]) => ({ typeID: id, quantity })),
          products: [{ typeID, quantity: 1 }],
          skills: [{ typeID: SKILL, level: 1 }],
        },
      },
    };
  },
  getType: (typeID) => (NAMES[typeID] ? { typeID, name: NAMES[typeID], groupID: 1, categoryID: 1 } : null),
  isMineral: (typeID) => [34, 35, 36].includes(typeID),
  isInventedBlueprint: () => false,
  outOfScopeReason: () => null,
});

// Goals: contributionConfig is a key the fake proto root decodes, into the
// snake_case shape the game's reflection-built root gives.
const { deliverItem, manufactureItem, newerItems } = require("./helpers/playerCorp/goalConfig");
const CONFIGS = {
  hull: deliverItem([600]),
  makeHull: manufactureItem([600]),
  plate: deliverItem([500]),
  group: newerItems(37, { groups: [25] }),
};
const config = (key) => CONFIGS[key];
const goalRow = (goalID, name, key, desiredProgress, extra = {}) => ({
  goalID, name, corporationID: CORP, state: 1, desiredProgress, currentProgress: 0, contributionConfig: config(key), ...extra,
});

function memoryRepo() {
  const tables = {};
  return {
    tables,
    read(table, path) {
      const value = (tables[table] || {})[path];
      return value === undefined ? { success: false } : { success: true, data: JSON.parse(JSON.stringify(value)) };
    },
    write(table, path, value) {
      (tables[table] = tables[table] || {})[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
  };
}

function setup(overrides = {}) {
  const state = {
    nowMs: 1_000_000,
    goals: [goalRow("g1", "Hulls", "hull", 1), goalRow("g2", "Plates", "plate", 4), goalRow("g3", "Any ore", "group", 10)],
    items: { 500: 4, 34: 1000, 36: 10 },
    blueprints: [{ itemID: 1, typeID: 1500, isCopy: false, runs: -1 }, { itemID: 2, typeID: 1600, isCopy: false, runs: -1 }],
    members: [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } }],
    mails: [],
    goalReads: 0,
    repo: overrides.repo || memoryRepo(),
    mailResult: { success: true },
  };
  const planning = createPlanning({
    listGoals: (corporationID) => {
      state.goalReads += 1;
      assert.equal(corporationID, CORP);
      if (state.goals instanceof Error) throw state.goals;
      return state.goals;
    },
    corpStock: {
      read: () => {
        if (state.items instanceof Error) throw state.items;
        return { items: { ...state.items }, ...(state.onHand ? { onHand: { ...state.onHand } } : {}), ...(state.kitOnHand ? { kitOnHand: { ...state.kitOnHand } } : {}), ...(state.byFlag ? { byFlag: JSON.parse(JSON.stringify(state.byFlag)) } : {}), ...(state.kitFlags ? { kitFlags: [...state.kitFlags] } : {}), blueprints: state.blueprints.map((entry) => ({ ...entry })), stationID: 1, note: null };
      },
    },
    staticData,
    readMembers: () => state.members,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, corporationName: "Test <Corp>", ceoID: CEO, stationID: 1 } : null),
    sendMail: (mail) => {
      state.mails.push(mail);
      return state.mailResult;
    },
    repo: state.repo,
    now: () => state.nowMs,
    refreshMs: 60_000,
    ...overrides,
  });
  return { planning, state };
}

const blueprintsWithout = (typeID, list) => list.filter((entry) => entry.typeID !== typeID);

test("describe returns the window contract, JSON-safe, unsupported goals listed with their reason", () => {
  const { planning } = setup();
  const plans = planning.describe(CORP);
  assert.deepEqual(JSON.parse(JSON.stringify(plans)), plans);
  assert.deepEqual(Object.keys(plans).sort(), ["blockedNotices", "blueprints", "centers", "ceoBlockers", "combatMissions", "divisionWarnings", "divisions", "explore", "funding", "goals", "jobs", "notice", "shipBuying", "stockpile", "updatedAt", "wage", "walletLayout"]);
  // Members may not buy ships from the market until it works on the real market.
  assert.deepEqual(plans.shipBuying, { enabled: false, available: false });
  assert.equal(plans.divisions, null, "no division layout without lib/jobs/divisions");
  assert.deepEqual([plans.divisionWarnings, plans.walletLayout, plans.blockedNotices], [null, null, null], "the Settings reads are null while their pieces are not running (b32)");
  assert.equal(plans.wage, null, "no job wage without lib/jobs/wages");
  assert.equal(plans.explore, null, "no explorer range without lib/explore/exploreSettings");
  assert.equal(plans.combatMissions, null, "no combat mission settings without missions/combatMissionSettings (b34)");
  assert.equal(plans.centers, null, "no centers without lib/centers/operationCenters");
  // No stockpile rung reader here: the stockpile is empty at the default count.
  assert.deepEqual(plans.stockpile, { spares: 2, goals: [] });
  assert.equal(plans.notice, null);
  assert.equal(plans.updatedAt, 1_000_000);
  assert.deepEqual(plans.goals.map((goal) => Object.keys(goal).sort())[0],
    ["goalID", "kind", "name", "plan", "quantity", "reason", "source", "status", "typeID", "typeName"]);
  const [hulls, plates, any] = plans.goals;
  assert.equal(hulls.source, "project");
  assert.equal(hulls.kind, "deliver");
  assert.equal(hulls.typeName, "Testhull");
  assert.equal(hulls.status, "ready");
  assert.equal(hulls.plan.goal, undefined);
  assert.deepEqual(Object.keys(hulls.plan).sort(), ["bill", "blockers", "ceoBlockers", "estimates", "status", "tree"]);
  assert.equal(any.status, "unsupported");
  assert.equal(any.kind, "unsupported");
  assert.match(any.reason, /group/);
  assert.equal(any.plan, null);
  // Zero fields dropped from tree nodes.
  const plate = hulls.plan.tree.children.find((node) => node.typeID === 500);
  assert.equal(plate.short, undefined);
  assert.equal(plate.inStock, 4);
  assert.equal(plates.status, "short");
});

test("stock is shared: a later goal does not count what an earlier goal claimed", () => {
  const { planning } = setup();
  const [hulls, plates] = planning.describe(CORP).goals;
  // Hulls took the 4 Hull Plates and all the Trit and Mex.
  assert.equal(hulls.plan.tree.children.find((node) => node.typeID === 500).inStock, 4);
  assert.equal(plates.plan.tree.inStock, undefined);
  assert.equal(plates.plan.tree.short, 4);
  assert.equal(plates.plan.tree.runs, 4);
  const trit = plates.plan.bill.find((row) => row.typeID === 34);
  assert.deepEqual(trit, { typeID: 34, name: "Trit", needed: 400, inStock: 0, short: 400 });
  assert.match(plates.reason, /short/);
});

test("CEO blockers are deduplicated across goals and name every goal", () => {
  const { planning, state } = setup();
  state.items = {};
  state.blueprints = blueprintsWithout(1500, state.blueprints);
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.ceoBlockers.map((entry) => [entry.code, entry.typeID, entry.goals]), [
    ["NO_BLUEPRINT", 500, ["Hulls", "Plates"]],
  ]);
  assert.equal(plans.goals[0].status, "blocked");
  assert.match(plans.goals[0].reason, /no blueprint for Hull Plate/);
});

test("blueprints to buy: components first, priced at the HQ, total; the mail names the price once known", async () => {
  const asked = [];
  const prices = { 1500: { price: 5000, source: "market" }, 1600: { price: 1000, source: "catalog" } };
  const { planning, state } = setup({ blueprintPrice: async (typeID, corporationID) => {
    asked.push([typeID, corporationID]);
    return prices[typeID] || null;
  } });
  state.items = {};
  state.blueprints = [];
  let plans = planning.refresh(CORP);
  // Hull Plate is a Testhull component (and the Plates goal's item): first.
  assert.deepEqual(plans.blueprints.items.map((item) => [item.blueprintTypeID, item.name, item.component, item.goals, item.price]), [
    [1500, "Hull Plate Blueprint", true, ["Hulls", "Plates"], null],
    [1600, "Testhull Blueprint", false, ["Hulls"], null],
  ]);
  assert.equal(plans.blueprints.unpriced, 2);
  await planning.priceBlueprints(CORP);
  plans = planning.blueprintsToBuy(CORP);
  assert.deepEqual(plans.items.map((item) => [item.blueprintTypeID, item.price, item.source]), [[1500, 5000, "market"], [1600, 1000, "catalog"]]);
  assert.deepEqual([plans.total, plans.unpriced], [6000, 0]);
  assert.equal(asked.length, 2);
  await planning.priceBlueprints(CORP);
  assert.equal(asked.length, 2, "priced within the hour: not asked again");
  // The blocker clears and comes back: the new mail carries the price.
  state.blueprints = [{ itemID: 2, typeID: 1600, isCopy: false, runs: -1 }];
  planning.refresh(CORP);
  state.blueprints = [];
  planning.refresh(CORP);
  assert.match(state.mails[state.mails.length - 1].body, /Testhull.*blueprint about 1,000 ISK by the catalog price/);
});

test("a new CEO blocker is mailed once, also across a restart; it is mailed again after it clears and returns", () => {
  const repo = memoryRepo();
  const first = setup({ repo });
  first.state.items = {};
  first.state.blueprints = blueprintsWithout(1500, first.state.blueprints);
  first.planning.refresh(CORP);
  assert.equal(first.state.mails.length, 1);
  const [mail] = first.state.mails;
  assert.equal(mail.ceoID, CEO);
  assert.equal(mail.corporationID, CORP);
  assert.match(mail.title, /1 new blocker/);
  assert.match(mail.body, /Test &lt;Corp&gt;/);
  assert.match(mail.body, /Hulls, Plates/);
  first.planning.refresh(CORP);
  assert.equal(first.state.mails.length, 1);
  assert.deepEqual(repo.tables[PLANNING_TABLE][`/announced/${CORP}`].keys, ["NO_BLUEPRINT:500"]);

  // Restart: a new runtime over the same table does not mail again.
  const second = setup({ repo });
  second.state.items = {};
  second.state.blueprints = blueprintsWithout(1500, second.state.blueprints);
  second.planning.refresh(CORP);
  assert.equal(second.state.mails.length, 0);
  // A second blocker: only it is mailed.
  second.state.blueprints = [];
  second.planning.refresh(CORP);
  assert.equal(second.state.mails.length, 1);
  assert.match(second.state.mails[0].body, /Testhull/);
  assert.doesNotMatch(second.state.mails[0].body, /Hull Plate:/);
  // Cleared, then back: mailed again.
  second.state.blueprints = setup().state.blueprints;
  second.planning.refresh(CORP);
  assert.deepEqual(repo.tables[PLANNING_TABLE][`/announced/${CORP}`].keys, []);
  second.state.blueprints = blueprintsWithout(1500, second.state.blueprints);
  second.planning.refresh(CORP);
  assert.equal(second.state.mails.length, 2);
});

test("a repo gameStore refuses still plans and dedupes mail in memory, with a warning", () => {
  const warnings = [];
  const refusing = {
    read() { throw new Error("GAMESTORE_PROCESS_OWNERSHIP_VIOLATION"); },
    write() { throw new Error("GAMESTORE_PROCESS_OWNERSHIP_VIOLATION"); },
  };
  const { planning, state } = setup({ repo: refusing, log: { warn: (message) => warnings.push(message) } });
  state.blueprints = blueprintsWithout(1500, state.blueprints);
  const plans = planning.refresh(CORP);
  assert.equal(plans.notice, null);
  assert.equal(plans.goals[1].status, "blocked");
  assert.equal(state.mails.length, 1);
  planning.refresh(CORP);
  assert.equal(state.mails.length, 1);
  assert.ok(warnings.some((message) => /OWNERSHIP_VIOLATION/.test(message)));
});

test("a failed mail is retried on the next refresh", () => {
  const { planning, state } = setup();
  state.blueprints = blueprintsWithout(1500, state.blueprints);
  state.mailResult = { success: false, errorMsg: "MAIL_DOWN" };
  planning.refresh(CORP);
  assert.equal(state.mails.length, 1);
  state.mailResult = { success: true };
  planning.refresh(CORP);
  assert.equal(state.mails.length, 2);
  planning.refresh(CORP);
  assert.equal(state.mails.length, 2);
});

test("describe serves the cache while fresh and refreshes lazily once stale", () => {
  const { planning, state } = setup();
  planning.describe(CORP);
  state.nowMs += 59_000;
  planning.describe(CORP);
  assert.equal(state.goalReads, 1);
  state.nowMs += 2_000;
  const plans = planning.describe(CORP);
  assert.equal(state.goalReads, 2);
  assert.equal(plans.updatedAt, state.nowMs);
  assert.equal(planning.describe(0), null);
});

test("refresh never throws: unreadable projects or stock become the notice and send no mail", () => {
  const { planning, state } = setup();
  state.goals = new Error("no such table");
  const plans = planning.refresh(CORP);
  assert.equal(plans.notice, NOTICE_GOALS);
  assert.deepEqual(plans.goals, []);
  state.goals = setup().state.goals;
  state.items = new Error("item store down");
  state.blueprints = [];
  const noStock = planning.refresh(CORP);
  assert.match(noStock.notice, /hangar could not be read/);
  assert.equal(noStock.goals[0].status, "unsupported");
  assert.equal(noStock.goals[0].plan, null);
  assert.equal(state.mails.length, 0);
  const broken = setup({ buildPlan: () => { throw new Error("boom"); } });
  const failed = broken.planning.refresh(CORP);
  assert.match(failed.goals[0].reason, /planning failed: boom/);
});

test("the tree is cut at the depth cap with a hidden-children count", () => {
  function chain(depth) {
    return { typeID: depth + 1, name: null, needed: 1, inStock: 0, short: 1, runs: 1, blueprint: null, blockers: [],
      children: depth < 10 ? [chain(depth + 1)] : [] };
  }
  const fakePlan = () => ({ goal: {}, status: "ready", tree: chain(0), bill: [], blockers: [], ceoBlockers: [], estimates: {} });
  const { planning } = setup({ buildPlan: fakePlan });
  let node = planning.refresh(CORP).goals[0].plan.tree;
  let levels = 1;
  while (node.children) {
    node = node.children[0];
    levels += 1;
  }
  assert.equal(levels, TREE_DEPTH_CAP);
  assert.equal(node.hiddenChildren, 1);
});

test("the timer refreshes known and member corporations, one pass at a time", async () => {
  let scheduled = null;
  const { planning, state } = setup({
    setTimer: (fn) => { scheduled = fn; return { unref() {} }; },
    clearTimer: () => { scheduled = null; },
    listCorporationIDs: () => [CORP],
  });
  planning.start();
  assert.equal(typeof scheduled, "function");
  const pass = scheduled;
  scheduled = null;
  pass();
  // The pass works in steps (refreshAsync); the next is armed once it is done.
  assert.equal(scheduled, null);
  for (let i = 0; i < 50 && !scheduled; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(state.goalReads, 1);
  assert.equal(typeof scheduled, "function");
  planning.stop();
  assert.equal(scheduled, null);
});

test("withPlans adds plans to a successful describeCorporation only", () => {
  const service = Object.freeze({
    describeCorporation: (request) => (request.corporationID === CORP
      ? { success: true, data: { corporationID: CORP, members: [] } }
      : { success: false, errorMsg: "PLAYER_CORP_REQUIRED" }),
    listMembers: () => [],
  });
  const planning = { describe: (id) => ({ updatedAt: 1, notice: null, ceoBlockers: [], goals: [], id }) };
  const wrapped = withPlans(service, planning);
  assert.equal(withPlans(service, planning), wrapped);
  assert.equal(typeof wrapped.listMembers, "function");
  assert.equal(wrapped.describeCorporation({ corporationID: CORP }).data.plans.id, CORP);
  assert.deepEqual(wrapped.describeCorporation({ corporationID: 5 }), { success: false, errorMsg: "PLAYER_CORP_REQUIRED" });
  assert.equal(withPlans(service, null), service);
  assert.equal(withPlans(null, planning), null);
  const throwing = withPlans(service, { describe: () => { throw new Error("x"); } });
  assert.equal(throwing.describeCorporation({ corporationID: CORP }).data.plans, null);
});

test("members are read as settled skill levels by typeID", () => {
  const training = {
    settle: (skills) => ({ skills: { ...skills, 3380: 256000 } }),
    levelOf: (skills, typeID) => (Number(skills[typeID]) >= 256000 ? 5 : Number(skills[typeID]) > 0 ? 1 : 0),
  };
  const read = createMemberReader({
    listMembers: () => [
      { characterID: 7, careerRole: "industrialist", skills: { 3380: 8000, 3387: 250 }, pilot: { characterName: "Ann" },
        activeHullID: "h2", hangar: [{ hullID: "h1", typeID: 648 }, { hullID: "h2", typeID: 1944 }] },
      { characterID: 8, careerRole: "miner", skills: {}, movement: { kind: "relocating" } },
    ],
    training,
    ladders: { getLadder: () => [] },
  });
  assert.deepEqual(read(CORP), [
    { memberID: 7, name: "Ann", career: "industrialist", sub: null, skills: { 3380: 5, 3387: 1 }, shipTypeID: 1944, docked: true,
      homeStationID: null, activeHullID: "h2", hulls: [] },
    { memberID: 8, name: "8", career: "miner", sub: null, skills: { 3380: 5 }, shipTypeID: null, docked: false,
      homeStationID: null, activeHullID: null, hulls: [] },
  ]);
});

test("a PI pilot read by the member reader has the pi role in the work queue", () => {
  const { professionsOf } = require("../src/_secondary/playerCorporations/jobs/workQueue");
  const training = { settle: (skills) => ({ skills }), levelOf: (skills, typeID) => Number(skills[typeID]) || 0 };
  const read = createMemberReader({
    listMembers: () => [
      { characterID: 7, careerRole: "industrialist", skills: { 2505: 4 }, pilot: { characterName: "Ann" } },
      { characterID: 8, careerRole: "industrialist", skills: {}, pilot: { characterName: "Bob" } },
    ],
    training,
    ladders: { getLadder: () => [], piStep: (member, skills) => (skills[2505] ? 1 : 0) },
  });
  const [pilot, other] = read(CORP);
  assert.equal(pilot.isPiPilot, true);
  assert.deepEqual(professionsOf(pilot), { roles: ["industrialist", "pi"], own: ["pi"] });
  assert.equal("isPiPilot" in other, false);
  assert.deepEqual(professionsOf(other).roles, ["industrialist"]);
});

// ---- the default stockpile ----

// A Testhull rung fitted with one Hull Plate "module" that loads Pye "charges".
const HULL_RUNG = Object.freeze({
  index: 0, rungID: "miner_1", hullTypeID: 600, hullName: "Testhull", fit: { fittingID: 9, name: "[Auto Corp] Miner 1" },
  closed: null, modules: [{ typeID: 500, quantity: 1 }], charges: [{ typeID: 35, moduleTypeIDs: [500], quantityPerModule: 5 }],
});

function stockpileSetup(overrides = {}) {
  const calls = { rungs: 0 };
  const built = setup({
    listStockpileRungs: () => {
      calls.rungs += 1;
      return [{ careerRole: "miner", rung: HULL_RUNG }];
    },
    ...overrides,
  });
  return { ...built, calls };
}

test("the stockpile is planned after every goal, against the stock the goals left", () => {
  const { planning, state } = stockpileSetup();
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  state.items = { 600: 2, 500: 2, 35: 10, 34: 5000, 36: 50 };
  const plans = planning.refresh(CORP);
  assert.equal(plans.goals[0].plan.tree.inStock, 1);
  const [kit] = plans.stockpile.goals;
  assert.equal(plans.stockpile.spares, 2);
  assert.equal(kit.source, "stockpile");
  assert.equal(kit.kind, "deliver");
  assert.equal(kit.goalID, "stock:600:f9");
  assert.equal(kit.fit, "[Auto Corp] Miner 1");
  // The goal took one of the two hulls first.
  assert.equal(kit.have, 1);
  assert.equal(kit.quantity, 2);
  assert.deepEqual(kit.plan.tree.children.map((node) => [node.typeID, node.needed]), [[600, 2], [500, 2], [35, 10]]);
  assert.equal(kit.plan.tree.children[0].inStock, 1);
  // Building the second hull needs plates the stock no longer has.
  assert.equal(kit.status, "short");
  assert.match(kit.reason, /short/);
  assert.deepEqual(JSON.parse(JSON.stringify(plans)), plans);
});

test("stockpile blockers join the CEO list as spares, and its trees are cut shallower", () => {
  const { planning, state } = stockpileSetup();
  state.goals = [];
  state.items = {};
  state.blueprints = blueprintsWithout(1600, state.blueprints);
  const plans = planning.refresh(CORP);
  const [kit] = plans.stockpile.goals;
  assert.equal(kit.status, "blocked");
  assert.deepEqual(plans.ceoBlockers.map((entry) => [entry.code, entry.typeID, entry.goals]), [
    ["NO_BLUEPRINT", 600, ["Spare Testhull"]],
  ]);
  let depth = 1;
  let node = kit.plan.tree;
  while (node.children) {
    node = node.children[node.children.length > 1 ? 1 : 0];
    depth += 1;
  }
  assert.ok(depth <= STOCKPILE_TREE_DEPTH_CAP);
  assert.equal(kit.plan.blockers.filter((entry) => entry.code === "MATERIALS_SHORT" && entry.typeID == null).length, 1);
});

test("the upgrade gate allows a kit in stock or producible, blocks with what is missing, and reads only the cache", () => {
  const { planning, state, calls } = stockpileSetup();
  state.goals = [];
  const request = { corporationID: CORP, characterID: 5, careerRole: "miner", rung: HULL_RUNG };
  // Nothing cached yet: allowed, as before the planner.
  assert.deepEqual(planning.upgradeGate(request), { allowed: true, reason: null });
  state.items = {};
  planning.refresh(CORP);
  assert.deepEqual(planning.upgradeGate(request), { allowed: true, reason: null });
  state.blueprints = blueprintsWithout(1600, state.blueprints);
  planning.refresh(CORP);
  const blocked = planning.upgradeGate(request);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.reason, "CORP_CANNOT_SUPPLY");
  assert.match(blocked.detail, /no blueprint for Testhull/);
  // In stock now (hull and its module) wins over the blocker.
  state.items = { 600: 1, 500: 1 };
  planning.refresh(CORP);
  assert.equal(planning.upgradeGate(request).allowed, true);
  // The gate never reads stock or rungs.
  const reads = calls.rungs;
  for (let index = 0; index < 50; index += 1) planning.upgradeGate(request);
  assert.equal(calls.rungs, reads);
  // A rung no plan covers is allowed.
  assert.equal(planning.upgradeGate({ ...request, rung: { hullTypeID: 12345 } }).allowed, true);
});

test("a rung without a saved fit stocks the hull alone and the gate names the missing fit", () => {
  const bare = { ...HULL_RUNG, fit: null, modules: [], charges: [], closed: { reason: "NO_FIT", detail: "[Auto Corp] Miner 1" } };
  const { planning, state } = setup({ listStockpileRungs: () => [{ rung: bare }] });
  state.goals = [];
  state.items = {};
  state.blueprints = [];
  const [kit] = planning.refresh(CORP).stockpile.goals;
  assert.equal(kit.fit, null);
  assert.match(kit.reason, /no saved \[Auto Corp\] Miner 1 fit/);
  assert.deepEqual(kit.plan.tree.children.map((node) => node.typeID), [600]);
  const verdict = planning.upgradeGate({ corporationID: CORP, rung: bare });
  assert.equal(verdict.allowed, false);
  assert.match(verdict.detail, /no saved \[Auto Corp\] Miner 1 fit/);
  assert.equal(verdict.reason, "CORP_CANNOT_SUPPLY");
});

test("the spare count persists in the planning table, CEO only; 0 turns the stockpile off", () => {
  const repo = memoryRepo();
  const first = stockpileSetup({ repo });
  first.state.goals = [];
  assert.equal(first.planning.getStockpileSpares(CORP), 2);
  assert.equal(first.planning.setStockpileSpares({ corporationID: CORP, characterID: 5, spares: 3 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(first.planning.setStockpileSpares({ corporationID: CORP, characterID: CEO, spares: -1 }).errorMsg,
    "PLAYER_CORP_STOCKPILE_SPARES_INVALID");
  assert.equal(first.planning.setStockpileSpares({ corporationID: CORP, characterID: CEO, spares: 2.5 }).success, false);
  assert.deepEqual(first.planning.setStockpileSpares({ corporationID: CORP, characterID: CEO, spares: 3 }),
    { success: true, data: { spares: 3 } });
  assert.equal(repo.tables[PLANNING_TABLE][`/stockpile/${CORP}`].spares, 3);
  assert.equal(first.planning.describe(CORP).stockpile.goals[0].quantity, 3);

  // Restart: read back from the table.
  const second = stockpileSetup({ repo });
  second.state.goals = [];
  assert.equal(second.planning.getStockpileSpares(CORP), 3);
  second.planning.setStockpileSpares({ corporationID: CORP, characterID: CEO, spares: 0 });
  const off = second.planning.refresh(CORP);
  assert.deepEqual(off.stockpile, { spares: 0, goals: [] });
  assert.equal(second.calls.rungs, 0);
  assert.equal(second.planning.upgradeGate({ corporationID: CORP, rung: HULL_RUNG }).allowed, true);
});

test("the job board: claim a ready batch, see it taken, release it; divisions in the payload", () => {
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: 1 } : null);
  const reservations = createReservations({});
  const divisions = createDivisions({ getCorporationRecord });
  const { planning, state } = setup({ reservations, divisions });
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  let plans = planning.describe(CORP);
  assert.deepEqual(plans.divisions, { industry: 1, blueprints: 2, assets: 3, consumables: 4, trade: 5 });
  assert.deepEqual(plans.jobs, {
    ready: 1, waiting: 0, claimed: 0,
    lines: [{ name: "Testhull", runs: 1, status: "ready", goal: "Hulls" }],
    minerals: [],
    materials: [],
    components: [],
  });
  const [job] = planning.getBoard(CORP).jobs;
  assert.equal(job.key, "g1/600#0");
  assert.equal(planning.claimJob({ corporationID: CORP, jobKey: "nope", memberID: 1 }).errorMsg, "JOB_NOT_FOUND");
  const claimed = planning.claimJob({ corporationID: CORP, jobKey: job.key, memberID: 1 });
  assert.equal(claimed.success, true);
  plans = planning.describe(CORP);
  assert.deepEqual(plans.jobs.lines, [{ name: "Testhull", runs: 1, status: "claimed", member: "Ind" }]);
  assert.equal(plans.jobs.claimed, 1);
  assert.equal(planning.getBoard(CORP).jobs.length, 0);
  assert.equal(planning.releaseJob({ corporationID: CORP, jobKey: job.key }).data.released, true);
  assert.equal(planning.refresh(CORP).jobs.ready, 1);
  // The CEO renumbers a division; the cached plans are dropped.
  assert.equal(planning.setDivisionLayout({ corporationID: CORP, characterID: 5, layout: { industry: 6 } }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(planning.setDivisionLayout({ corporationID: CORP, characterID: CEO, layout: { industry: 6 } }).success, true);
  assert.equal(planning.describe(CORP).divisions.industry, 6);
  const off = setup().planning;
  assert.equal(off.claimJob({ corporationID: CORP, jobKey: job.key, memberID: 1 }).errorMsg, "JOB_RESERVATIONS_OFF");
  assert.equal(off.setDivisionLayout({ corporationID: CORP, characterID: CEO, layout: {} }).errorMsg, "PLAYER_CORP_DIVISIONS_OFF");
});

test("the job board goes once the needs are gone: no member claims an old batch", () => {
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  const reservations = createReservations({});
  const { planning, state } = setup({ reservations });
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  planning.refresh(CORP);
  const [job] = planning.getBoard(CORP).jobs;
  assert.ok(job, "a batch while the project is open");
  // The CEO closes the last project: nothing needs stock any more.
  state.goals = [];
  planning.refresh(CORP);
  assert.equal(planning.getBoard(CORP), null);
  assert.equal(planning.claimJob({ corporationID: CORP, jobKey: job.key, memberID: 1 }).errorMsg, "JOB_BOARD_UNAVAILABLE");
  // A failed run leaves no board either.
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  planning.refresh(CORP);
  assert.ok(planning.getBoard(CORP));
  state.goals = new Error("no such table");
  planning.refresh(CORP);
  assert.equal(planning.getBoard(CORP), null);
});

test("refreshAsync drops the job board as refresh does, and keeps the old one up while it works", async () => {
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  let yields = 0;
  const pace = async () => { yields += 1; await new Promise((resolve) => setImmediate(resolve)); return true; };
  const { planning, state } = setup({ reservations: createReservations({}), pace });
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  await planning.refreshAsync(CORP);
  const board = planning.getBoard(CORP);
  assert.ok(board && board.jobs.length, "a batch while the project is open");
  state.goals = [];
  const running = planning.refreshAsync(CORP);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(planning.getBoard(CORP), board, "members still claim from the last board while the run gives the thread back");
  await running;
  assert.equal(planning.getBoard(CORP), null, "no needs: no board");
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  await planning.refreshAsync(CORP);
  assert.ok(planning.getBoard(CORP));
  state.goals = new Error("no such table");
  await planning.refreshAsync(CORP);
  assert.equal(planning.getBoard(CORP), null, "a failed run leaves none");
  assert.ok(yields > 3);
});

test("a Manufacture project counts its own running job's output and does not plan those units again", () => {
  // The job built for the project is installed: corpStock counts its 1 hull
  // as incoming, but the project only progresses when the job is delivered.
  const installed = { key: "g1/600#0", nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, runs: 1,
    blueprintTypeID: 1600, items: {}, memberID: 1, stage: "installed", jobID: 7 };
  const entries = [installed];
  const reservations = { list: () => entries.map((entry) => ({ ...entry })) };
  const { planning, state } = setup({ reservations });
  state.goals = [goalRow("g1", "Make hulls", "makeHull", 1)];
  state.items = { 600: 1, 500: 4, 34: 1000, 36: 10 };
  let plans = planning.refresh(CORP);
  let [goal] = plans.goals;
  assert.equal(goal.kind, "manufacture");
  assert.equal(goal.status, "ready");
  assert.equal(goal.plan.tree.inStock, 1);
  assert.equal(goal.plan.tree.short, undefined);
  assert.equal(goal.plan.tree.runs, undefined);
  assert.deepEqual(planning.getBoard(CORP).jobs, []);

  // With two wanted, only the second is planned.
  state.goals = [goalRow("g1", "Make hulls", "makeHull", 2)];
  plans = planning.refresh(CORP);
  [goal] = plans.goals;
  assert.equal(goal.plan.tree.inStock, 1);
  assert.equal(goal.plan.tree.short, 1);
  // Batch #0 is the installed job's key until it is released: the new batch is #1.
  assert.deepEqual(planning.getBoard(CORP).jobs.map((job) => [job.key, job.runs]), [["g1/600#1", 1]]);

  // Only the project's own installed top-node jobs count: a claim not yet
  // installed (the board skips it), another goal's job or a hull in the
  // hangar do not.
  state.goals = [goalRow("g1", "Make hulls", "makeHull", 1)];
  entries[0] = { ...installed, stage: "claimed" };
  entries.push({ ...installed, key: "g9/600#0", nodeKey: "g9/600", goalID: "g9" });
  [goal] = planning.refresh(CORP).goals;
  assert.equal(goal.plan.tree.inStock, undefined);
  assert.equal(goal.plan.tree.short, 1);
});

test("a Manufacture project's running output is held back from the ship orders planned before it", () => {
  const installed = { key: "g1/600#0", nodeKey: "g1/600", goalID: "g1", kind: "manufacture", typeID: 600, runs: 1,
    blueprintTypeID: 1600, items: {}, memberID: 1, stage: "installed", jobID: 7 };
  const { planning, state } = orderSetup([{ characterID: 12, memberName: "G", kind: "replacement", placedAtMs: 1, rung: HULL_RUNG }],
    { reservations: { list: () => [{ ...installed }] } });
  state.goals = [goalRow("g1", "Make hulls", "makeHull", 1)];
  // The 1 hull is the project's running job's output.
  state.items = { 600: 1, 500: 1, 35: 5 };
  const plans = planning.refresh(CORP);
  const hull = plans.shipOrders[0].plan.tree.children[0];
  assert.equal(hull.typeID, 600);
  assert.equal(hull.inStock || 0, 0, "the order does not take the project's hull");
  assert.equal(plans.goals[0].status, "ready");
  assert.equal(plans.goals[0].plan.tree.inStock, 1);
});

test("with a division layout, batches start only from the Industry division; install failures are shown", () => {
  const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: 1 } : null);
  const blueprints = [{ itemID: 1, typeID: 1500, isCopy: false, runs: -1 }, { itemID: 2, typeID: 1600, isCopy: false, runs: -1 }];
  const items = { 500: 4, 34: 1000, 36: 10 };
  let byFlag = { 115: {}, 116: { ...items } };
  const { planning, state } = setup({
    divisions: createDivisions({ getCorporationRecord }),
    reservations: createReservations({}),
    corpStock: { read: () => ({ items, onHand: items, byFlag, blueprints, stationID: 1, note: null }) },
    jobFailures: () => [{ name: "Testhull", reason: "install refused: no" }],
  });
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  let plans = planning.refresh(CORP);
  assert.equal(plans.jobs.ready, 0, "the inputs sit in division 2");
  assert.deepEqual(plans.jobs.failed, [{ name: "Testhull", reason: "install refused: no" }]);
  byFlag = { 115: { ...items } };
  plans = planning.refresh(CORP);
  assert.equal(plans.jobs.ready, 1);
});

// b32 (order 57, R19 W4): with Industry, Blueprints and Assets on one division, the board starts a batch from what that
// division holds: the Industry flag points at it, and its stock counts once (one ready batch, not two).
test("with Industry, Blueprints and Assets on one division the batch starts from that division's stock, once", () => {
  const { createDivisions } = require("../src/_secondary/playerCorporations/jobs/divisions");
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: 1 } : null);
  const blueprints = [{ itemID: 1, typeID: 1500, isCopy: false, runs: -1 }, { itemID: 2, typeID: 1600, isCopy: false, runs: -1 }];
  const items = { 500: 4, 34: 1000, 36: 10 };
  const divisions = createDivisions({ getCorporationRecord });
  assert.equal(divisions.setLayout({ corporationID: CORP, characterID: CEO, layout: { industry: 2, blueprints: 2, assets: 2 } }).success, true);
  const { planning, state } = setup({
    divisions,
    reservations: createReservations({}),
    corpStock: { read: () => ({ items, onHand: items, byFlag: { 116: { ...items } }, blueprints, stationID: 1, note: null }) },
  });
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  const plans = planning.refresh(CORP);
  assert.equal(plans.jobs.ready, 1, "the inputs sit in the shared division 2, which is the Industry division now");
  assert.equal(plans.jobs.lines.length, 1);
});

// b32 (R19 CB-2): the cached plans carry the wallet layout and the blocked-mail switch; a Save must not show old values.
test("setWalletLayout and setBlockedNotices drop the cached plans, so the Settings page reads the new values at once", () => {
  const { createWalletLayout } = require("../src/_secondary/playerCorporations/jobs/walletLayout");
  const { createBlockedNotices } = require("../src/_secondary/playerCorporations/jobs/blockedNotices");
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: 1 } : null);
  const walletLayout = createWalletLayout({ getCorporationRecord });
  const blockedNotices = createBlockedNotices({ getCorporationRecord, failuresOf: () => [], send: () => ({ success: true }) });
  const { planning } = setup({ walletLayout, blockedNotices });
  assert.equal(planning.describe(CORP).walletLayout.layout.wages, 1000);
  assert.equal(planning.describe(CORP).blockedNotices.on, true);
  assert.equal(planning.setWalletLayout({ corporationID: CORP, characterID: CEO, layout: { wages: 1002 } }).success, true);
  assert.equal(planning.describe(CORP).walletLayout.layout.wages, 1002, "not the cached 1000");
  assert.equal(planning.setBlockedNotices({ corporationID: CORP, characterID: CEO, on: false }).success, true);
  assert.equal(planning.describe(CORP).blockedNotices.on, false, "not the cached true");
});

test("ammo targets are planned after the stockpile and put on the job board", () => {
  const { planning, state } = setup({ ammoTargets: () => [{ typeID: 500, quantity: 6 }] });
  state.goals = [];
  state.items = { 500: 2, 34: 1000, 35: 1000 };
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.ammo, [{ typeID: 500, name: "Hull Plate", target: 6, have: 2, short: 4 }]);
  const jobs = planning.getBoard(CORP).jobs;
  assert.ok(jobs.length > 0 && jobs.every((job) => job.goalID === "ammo" && job.typeID === 500));
  assert.equal(jobs.reduce((sum, job) => sum + job.runs, 0), 4);
});

test("sale goals are planned last as inputs only: the board holds their amounts and lists what each lacks (V-9)", () => {
  const { planning, state } = setup({
    listSaleGoals: () => [{ goalID: "sale:802", name: "For sale: Hull Plate", items: { 34: 700, 35: 50 } }],
    ammoTargets: () => [{ typeID: 500, quantity: 6 }],
  });
  state.goals = [];
  state.items = { 34: 1200, 35: 50 };
  planning.refresh(CORP);
  const board = planning.getBoard(CORP);
  assert.deepEqual(board.saleHeld, { 34: 600 }, "only what the pool covers after ammo is held");
  // Ammo (6 plates: 600 of the 1,200 Tritanium, 300 Pyerite) is planned
  // first; the goal's 700 Tritanium and 50 Pyerite get what is left.
  assert.deepEqual(board.saleNeeds, [{ goalID: "sale:802", name: "For sale: Hull Plate", waitingFor: [{ typeID: 34, short: 100 }, { typeID: 35, short: 50 }] }]);
  assert.ok(board.jobs.every((job) => job.goalID !== "sale:802"), "no batch builds a mineral, and never the product");
  assert.deepEqual(board.minerals.find((row) => row.typeID === 34).short, 100, "the shortfall reaches the miners");
});

// ---- ship orders (members never buy ships; the corp builds them) ----

function orderSetup(orders, overrides = {}) {
  const built = setup({ listShipOrders: () => orders.map((order) => ({ ...order })), ...overrides });
  return built;
}

test("ship orders are planned before every project: members with no ship first, then upgrades", () => {
  const orders = [
    { characterID: 11, memberName: "Upgrader", kind: "upgrade", placedAtMs: 1, rung: HULL_RUNG },
    { characterID: 12, memberName: "Grounded", kind: "replacement", placedAtMs: 5, rung: HULL_RUNG },
  ];
  const { planning, state } = orderSetup(orders);
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  // One hull and one module: only the first order gets them.
  state.items = { 600: 1, 500: 1, 35: 5 };
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.shipOrders.map((row) => [row.goalID, row.orderKind, row.ready]), [
    ["ship:12", "replacement", true],
    ["ship:11", "upgrade", false],
  ]);
  const [first, second] = plans.shipOrders;
  assert.equal(first.name, "Ship for Grounded: Testhull");
  assert.equal(first.source, "ship");
  assert.equal(first.status, "ready");
  assert.equal(first.fit, "[Auto Corp] Miner 1");
  assert.equal(second.status, "short");
  // The project came after both orders: no hull left for it.
  assert.equal(plans.goals[0].plan.tree.inStock || 0, 0);
  assert.deepEqual(planning.shipOrderStatus(CORP, 12), { ready: true, status: "ready", reason: null, hullTypeID: 600 });
  assert.equal(planning.shipOrderStatus(CORP, 11).ready, false);
  assert.equal(planning.shipOrderStatus(CORP, 99), null);
  // The orders' builds are on the job board.
  const shipJobs = planning.getBoard(CORP).jobs.filter((job) => job.source === "ship");
  assert.ok(shipJobs.length > 0);
  assert.ok(shipJobs.every((job) => job.goalID === "ship:11" && job.goalName === "Ship for Upgrader: Testhull"));
  assert.deepEqual(JSON.parse(JSON.stringify(plans)), plans);
});

test("a Short spare-kit row says what is short and who took the hulls; the numbers are unchanged", () => {
  const FIT_B = Object.freeze({ ...HULL_RUNG, rungID: "miner_2", fit: { fittingID: 10, name: "[Auto Corp] Miner 2" } });
  const orders = [{ characterID: 12, memberName: "Grounded", kind: "replacement", placedAtMs: 1, rung: HULL_RUNG }];
  const { planning, state } = orderSetup(orders, {
    listStockpileRungs: () => [{ careerRole: "miner", rung: HULL_RUNG }, { careerRole: "miner", rung: FIT_B }],
  });
  state.goals = [];
  // 20 hulls: the order takes 1, the first fit 10, so the second fit finds 9 of 10.
  state.items = { 600: 20, 500: 100, 35: 100 };
  assert.equal(planning.setStockpileSpares({ corporationID: CORP, characterID: CEO, spares: 10 }).success, true);
  const plans = planning.refresh(CORP);
  const [first, second] = plans.stockpile.goals;
  // The planning result is what it was: same have and quantity as before the change.
  assert.deepEqual([first.have, first.quantity, first.status], [10, 10, "ready"]);
  assert.deepEqual([second.have, second.quantity, second.status], [9, 10, "short"]);
  assert.equal(first.shortParts, undefined);
  assert.deepEqual(second.shortParts, [{
    typeID: 600, name: "Testhull", role: "hull", needed: 10, have: 9, short: 1,
    takenBy: [{ who: "Ship for Grounded: Testhull", qty: 1 }, { who: "Spare Testhull ([Auto Corp] Miner 1)", qty: 10 }],
  }]);
  assert.deepEqual(JSON.parse(JSON.stringify(plans)), plans);
});

test("a Short spare-kit row says when its hulls sit in a division the kit does not read", () => {
  const { planning, state } = stockpileSetup();
  state.goals = [];
  // Hangar 1 (flag 115) holds the 2 hulls; the kit reads Hangar 3 and 4 (flags 117, 118).
  state.items = { 600: 2, 500: 2, 35: 10 };
  state.kitOnHand = { 500: 2, 35: 10 };
  state.kitFlags = [117, 118];
  state.byFlag = { 115: { 600: 2 }, 117: { 500: 2, 35: 10 } };
  const [kit] = planning.refresh(CORP).stockpile.goals;
  // The plan counts every division (numbers as before); the row still names the other hangar.
  assert.equal(kit.have, 2);
  assert.equal(kit.shortParts, undefined);
  // Hulls gone from the plan's reach entirely: short, with the hint.
  state.items = { 500: 2, 35: 10 };
  state.byFlag = { 115: { 600: 2 }, 117: { 500: 2, 35: 10 } };
  const [short] = planning.refresh(CORP).stockpile.goals;
  const hull = (short.shortParts || []).find((part) => part.typeID === 600);
  assert.ok(hull, "the hull line is short");
  assert.deepEqual([hull.elsewhere, hull.reads], [[{ division: 1, qty: 2 }], [3, 4]]);
});

test("a Short order row says when its hulls sit in a division the kit does not read", () => {
  const orders = [{ characterID: 12, memberName: "Grounded", kind: "replacement", placedAtMs: 1, rung: HULL_RUNG }];
  const { planning, state } = orderSetup(orders);
  state.goals = [];
  // 20 hulls in Hangar 1 (flag 115); kits are taken from Hangar 3 and 4 (flags 117, 118) only.
  state.items = { 600: 20, 500: 5, 35: 50 };
  state.kitOnHand = { 500: 5, 35: 50 };
  state.kitFlags = [117, 118];
  state.byFlag = { 115: { 600: 20 }, 117: { 500: 5, 35: 50 } };
  const [row] = planning.refresh(CORP).shipOrders;
  assert.equal(row.ready, false);
  assert.deepEqual(row.shortParts, [{
    typeID: 600, name: "Testhull", role: "hull", needed: 1, have: 0, short: 1, takenBy: [],
    elsewhere: [{ division: 1, qty: 20 }], reads: [3, 4],
  }]);
  // Moved into a division it reads: ready, no short parts.
  state.kitOnHand = { 600: 20, 500: 5, 35: 50 };
  state.byFlag = { 117: { 600: 20, 500: 5, 35: 50 } };
  const [moved] = planning.refresh(CORP).shipOrders;
  assert.equal(moved.ready, true);
  assert.equal(moved.shortParts, undefined);
});

test("charges never hold a ship order back; the hull and every module do", () => {
  const { planning, state } = orderSetup([{ characterID: 12, memberName: "G", kind: "starter", placedAtMs: 1, rung: HULL_RUNG }]);
  state.goals = [];
  state.items = { 600: 1, 500: 1 };
  assert.equal(planning.refresh(CORP).shipOrders[0].ready, true);
  state.items = { 600: 1, 35: 5 };
  assert.equal(planning.refresh(CORP).shipOrders[0].ready, false);
});

test("a ship order is ready only from what is in the hangar, not from a hull still in a running job", () => {
  const orders = [
    { characterID: 12, memberName: "G", kind: "replacement", placedAtMs: 1, rung: HULL_RUNG },
    { characterID: 11, memberName: "U", kind: "upgrade", placedAtMs: 5, rung: HULL_RUNG },
  ];
  const { planning, state } = orderSetup(orders);
  state.goals = [];
  // Stock counts the hull a running job will deliver; the hangar does not have it yet.
  state.items = { 600: 1, 500: 1 };
  state.onHand = { 500: 1 };
  assert.deepEqual(planning.refresh(CORP).shipOrders.map((row) => row.ready), [false, false]);
  assert.equal(planning.shipOrderStatus(CORP, 12).ready, false, "the member does not travel for it");
  // One hull in the hangar, one in a job: only the first order is ready.
  state.items = { 600: 2, 500: 2 };
  state.onHand = { 600: 1, 500: 2 };
  assert.deepEqual(planning.refresh(CORP).shipOrders.map((row) => row.ready), [true, false]);
  state.onHand = { 600: 2, 500: 2 };
  assert.deepEqual(planning.refresh(CORP).shipOrders.map((row) => row.ready), [true, true]);
});

test("a module the CEO keeps outside the kit divisions is not the kit's: the order builds it, then is ready", () => {
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  const { planning, state } = orderSetup([{ characterID: 12, memberName: "G", kind: "replacement", placedAtMs: 1, rung: HULL_RUNG }], { reservations: createReservations({}) });
  state.goals = [];
  // Hull in Assets; the one Hull Plate (the fit's module) sits in division 5.
  state.items = { 600: 1, 500: 1, 34: 1000, 35: 1000 };
  state.onHand = { 600: 1, 500: 1, 34: 1000, 35: 1000 };
  state.kitOnHand = { 600: 1, 35: 1000 }; // the charges sit in Consumables
  const plans = planning.refresh(CORP);
  assert.equal(plans.shipOrders[0].ready, false, "the member does not travel for the CEO's module");
  const builds = planning.getBoard(CORP).jobs.filter((job) => job.goalID === "ship:12" && job.typeID === 500);
  assert.equal(builds.reduce((sum, job) => sum + job.runs, 0), 1, "the module is built");
  // Built into Assets: the kit is whole.
  state.items = { 600: 1, 500: 2, 34: 900, 35: 950 };
  state.onHand = { ...state.items };
  state.kitOnHand = { 600: 1, 500: 1, 35: 950 };
  assert.equal(planning.refresh(CORP).shipOrders[0].ready, true);
});

test("a ship order for a rung with no saved fit is a NO_FIT blocker for the CEO, mailed once", () => {
  const bare = { ...HULL_RUNG, fit: null, modules: [], charges: [], closed: { reason: "NO_FIT", detail: "[Auto Corp] Miner 1" } };
  const { planning, state } = orderSetup([{ characterID: 12, memberName: "G", kind: "replacement", placedAtMs: 1, rung: bare }]);
  state.goals = [];
  const plans = planning.refresh(CORP);
  assert.equal(plans.shipOrders[0].status, "blocked");
  assert.equal(plans.shipOrders[0].ready, false);
  assert.deepEqual(plans.ceoBlockers.map((entry) => [entry.code, entry.typeID, entry.goals]), [
    ["NO_FIT", 600, ["Ship for G: Testhull"]],
  ]);
  assert.equal(state.mails.length, 1);
  planning.refresh(CORP);
  assert.equal(state.mails.length, 1);
});

test("a ship order the corp cannot build names the blocker under the order", () => {
  const { planning, state } = orderSetup([{ characterID: 12, memberName: "G", kind: "replacement", placedAtMs: 1, rung: HULL_RUNG }]);
  state.goals = [];
  state.items = {};
  state.blueprints = blueprintsWithout(1600, state.blueprints);
  const plans = planning.refresh(CORP);
  assert.equal(plans.shipOrders[0].status, "blocked");
  assert.deepEqual(plans.ceoBlockers.map((entry) => [entry.code, entry.typeID, entry.goals]), [
    ["NO_BLUEPRINT", 600, ["Ship for G: Testhull"]],
  ]);
});

test("a refit order needs no hull and none of the modules its ship already carries", () => {
  const refitRung = { ...HULL_RUNG, rungID: "miner_2", fit: { fittingID: 10, name: "[Auto Corp] Miner 2" },
    modules: [{ typeID: 500, quantity: 2 }], charges: [] };
  const { planning, state } = orderSetup([
    { characterID: 12, memberName: "G", kind: "refit", placedAtMs: 1, rung: refitRung, fromRung: HULL_RUNG },
  ]);
  state.goals = [];
  // No hull in stock and one module: the ship carries one, the refit needs one more.
  state.items = { 500: 1 };
  let plans = planning.refresh(CORP);
  assert.equal(plans.shipOrders[0].name, "Refit for G: [Auto Corp] Miner 2");
  assert.equal(plans.shipOrders[0].ready, true);
  state.items = {};
  plans = planning.refresh(CORP);
  assert.equal(plans.shipOrders[0].ready, false);
  assert.ok(planning.getBoard(CORP).jobs.filter((job) => job.goalID === "ship:12").every((job) => job.typeID !== 600),
    "no hull is built for a refit");
});

// Step 3: a T2 goal (710 <- invented BP 1710, from T1 BP 1500's item 500).
const inventionStatic = Object.freeze({
  ...staticData,
  getBlueprintForProduct: (typeID) => (typeID === 710 ? {
    blueprintTypeID: 1710,
    activities: { manufacturing: { time: 100, materials: [{ typeID: 34, quantity: 10 }], products: [{ typeID: 710, quantity: 1 }], skills: [{ typeID: SKILL, level: 1 }] } },
  } : staticData.getBlueprintForProduct(typeID)),
  getType: (typeID) => staticData.getType(typeID) || ({ 710: { typeID, name: "Plate II", groupID: 1, categoryID: 1 }, 20: { typeID, name: "Datacore", groupID: 333, categoryID: 17 } }[typeID] || null),
  isInventedBlueprint: (blueprintTypeID) => blueprintTypeID === 1710,
  getInvention: (blueprintTypeID) => (blueprintTypeID !== 1710 ? null : {
    blueprintTypeID: 1500, productTypeID: 1710, product: 710, inventedFromProduct: 500, time: 100,
    materials: [{ typeID: 20, quantity: 2 }], skills: [{ typeID: SKILL, level: 1 }],
    baseProbability: 0.5, runsPerCopy: 1, copyLimit: 10, copying: { time: 10, materials: [], skills: [{ typeID: SKILL, level: 1 }] },
  }),
  isDatacore: (typeID) => typeID === 20,
});

test("a plan that invents: NO_LAB names the nearest lab, the board keeps the datacores invention uses", () => {
  const labCalls = [];
  const { planning, state } = setup({
    staticData: inventionStatic,
    inventionLab: (corporationID) => {
      labCalls.push(corporationID);
      return { offers: false, nearest: { stationID: 60000001, name: "Lab Station", jumps: 2 } };
    },
  });
  CONFIGS.t2 = deliverItem([710]);
  state.goals = [goalRow("g9", "T2 plates", "t2", 1)];
  state.items = { 20: 1, 34: 1000 };
  state.members = [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL]: 5, 3402: 5 } }];
  planning.refresh(CORP);
  const plans = planning.describe(CORP);
  const lab = plans.ceoBlockers.find((entry) => entry.code === "NO_LAB");
  assert.ok(lab, JSON.stringify(plans.ceoBlockers));
  assert.match(lab.reason, /nearest is Lab Station \(2 jumps\)/);
  assert.deepEqual(lab.goals, ["T2 plates"]);
  assert.deepEqual(labCalls, [CORP]);
  // chance 0.5 x (1 + 5/30) = 0.5833: 1 success needs 2 attempts, 2 datacores each.
  assert.deepEqual(planning.getBoard(CORP).inventionInputs, { 20: 4 });
  // Science V brings datacores: the short one is not a CEO blocker.
  assert.ok(!plans.ceoBlockers.some((entry) => entry.code === "NO_DATACORE_SOURCE"));
  delete CONFIGS.t2;
});

test("without Science V a short datacore is NO_DATACORE_SOURCE; a lab at the HQ is no blocker", () => {
  const { planning, state } = setup({ staticData: inventionStatic, inventionLab: () => ({ offers: true, nearest: null }) });
  CONFIGS.t2 = deliverItem([710]);
  state.goals = [goalRow("g9", "T2 plates", "t2", 1)];
  state.items = { 34: 1000 };
  planning.refresh(CORP);
  const plans = planning.describe(CORP);
  const codes = plans.ceoBlockers.map((entry) => entry.code);
  assert.ok(codes.includes("NO_DATACORE_SOURCE"), JSON.stringify(codes));
  assert.ok(!codes.includes("NO_LAB"));
  delete CONFIGS.t2;
});

test("a fit with a named module the corp has not looted blocks the step, so its members fly the step below; looted, it opens", () => {
  const NAMED = 730;
  const namedData = Object.freeze({
    ...staticData,
    getType: (typeID) => (typeID === NAMED ? { typeID, name: "Named Plate", groupID: 1, categoryID: 7 } : staticData.getType(typeID)),
    isLootOnly: (typeID) => typeID === NAMED,
  });
  const NAMED_RUNG = Object.freeze({ ...HULL_RUNG, modules: [{ typeID: NAMED, quantity: 1 }], charges: [] });
  const { planning, state } = stockpileSetup({ staticData: namedData, listStockpileRungs: () => [{ careerRole: "miner", rung: NAMED_RUNG }] });
  state.goals = [];
  state.items = { 34: 100000, 35: 100000, 36: 100000 };
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.ceoBlockers.map((entry) => [entry.code, entry.typeID]), [["NO_SOURCE", NAMED]]);
  const request = { corporationID: CORP, characterID: 5, careerRole: "miner", rung: NAMED_RUNG };
  const blocked = planning.upgradeGate(request);
  assert.equal(blocked.allowed, false);
  assert.match(blocked.detail, /Named Plate can't be built, only looted/);
  // Loot brought one: the kit is in stock and the step opens.
  state.items = { ...state.items, 600: 1, [NAMED]: 1 };
  planning.refresh(CORP);
  assert.equal(planning.upgradeGate(request).allowed, true);
});

test("a loot-only item in cargo is named to the CEO but never holds the step", () => {
  const NAMED = 730;
  const namedData = Object.freeze({
    ...staticData,
    getType: (typeID) => (typeID === NAMED ? { typeID, name: "Navy Ammo", groupID: 1, categoryID: 8 } : staticData.getType(typeID)),
    isLootOnly: (typeID) => typeID === NAMED,
  });
  const CARGO_RUNG = Object.freeze({ ...HULL_RUNG, charges: [], cargo: [{ typeID: NAMED, quantity: 100 }] });
  const { planning, state } = stockpileSetup({ staticData: namedData, listStockpileRungs: () => [{ careerRole: "miner", rung: CARGO_RUNG }] });
  state.goals = [];
  state.items = { 34: 100000, 35: 100000, 36: 100000 };
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.ceoBlockers.map((entry) => [entry.code, entry.typeID]), [["NO_SOURCE", NAMED]]);
  assert.deepEqual(planning.upgradeGate({ corporationID: CORP, characterID: 5, careerRole: "miner", rung: CARGO_RUNG }), { allowed: true, reason: null });
});

test("a refit order needs none of the drones its ship already carries", () => {
  const DRONE = 730;
  const droneData = Object.freeze({
    ...staticData,
    getType: (typeID) => (typeID === DRONE ? { typeID, name: "Test Drone", groupID: 1, categoryID: 18 } : staticData.getType(typeID)),
  });
  const fromRung = { ...HULL_RUNG, drones: [{ typeID: DRONE, quantity: 2 }] };
  const refitRung = { ...fromRung, rungID: "miner_2", fit: { fittingID: 10, name: "[Auto Corp] Miner 2" },
    modules: [{ typeID: 500, quantity: 2 }], charges: [] };
  const { planning, state } = orderSetup([
    { characterID: 12, memberName: "G", kind: "refit", placedAtMs: 1, rung: refitRung, fromRung },
  ], { staticData: droneData });
  state.goals = [];
  // One module in stock, no drones: the ship keeps its module and both drones.
  state.items = { 500: 1 };
  const plans = planning.refresh(CORP);
  assert.equal(plans.shipOrders[0].ready, true);
});

test("the plans carry the explorer range, and setting it drops the cached plans", () => {
  const { createExploreSettings } = require("../src/_secondary/playerCorporations/explore/exploreSettings");
  const repo = memoryRepo();
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null);
  const { planning } = setup({ repo, exploreSettings: createExploreSettings({ getCorporationRecord, repo }) });
  assert.deepEqual(planning.describe(CORP).explore, { jumps: 1, maxSystems: 6 });
  assert.equal(planning.setExploreSettings({ corporationID: CORP, characterID: CEO + 1, jumps: 2 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(planning.setExploreSettings({ corporationID: CORP, characterID: CEO, jumps: 2 }).success, true);
  assert.deepEqual(planning.describe(CORP).explore, { jumps: 2, maxSystems: 6 });
});

test("the plans carry the combat mission range and top level, and setting them drops the cached plans (b34)", () => {
  const { createCombatMissionSettings } = require("../src/_secondary/playerCorporations/missions/combatMissionSettings");
  const repo = memoryRepo();
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null);
  const { planning } = setup({ repo, combatMissionSettings: createCombatMissionSettings({ getCorporationRecord, repo }) });
  assert.deepEqual(planning.describe(CORP).combatMissions, { rangeJumps: 5, maxLevel: 4 });
  assert.equal(planning.setCombatMissionSettings({ corporationID: CORP, characterID: CEO + 1, rangeJumps: 5 }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(planning.setCombatMissionSettings({ corporationID: CORP, characterID: CEO, rangeJumps: 5 }).success, true);
  assert.deepEqual(planning.describe(CORP).combatMissions, { rangeJumps: 5, maxLevel: 4 });
});

test("the plans carry the centers, setting one drops the cached plans, a lost office is a CEO blocker mailed once", () => {
  const { createOperationCenters } = require("../src/_secondary/playerCorporations/centers/operationCenters");
  const repo = memoryRepo();
  const offices = [{ officeID: 1, stationID: 1 }, { officeID: 2, stationID: 2 }];
  const stations = { 1: { stationID: 1, stationName: "Home", solarSystemID: 10 }, 2: { stationID: 2, stationName: "Away", solarSystemID: 11 } };
  const centers = createOperationCenters({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: 1 } : null),
    getCorporationOffices: () => offices,
    getStationByID: (id) => stations[id] || null,
    getSolarSystem: (id) => ({ solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 }),
    repo,
  });
  const { planning, state } = setup({ repo, centers });
  const first = planning.describe(CORP).centers;
  assert.deepEqual([first.list.length, first.blockers.length, first.options.length], [1, 0, 2]);
  assert.equal(planning.setCenter({ corporationID: CORP, characterID: CEO + 1, stationID: 2, roles: ["mining"] }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.equal(planning.setCenter({ corporationID: CORP, characterID: CEO, stationID: 2, roles: ["mining"] }).success, true);
  assert.equal(planning.describe(CORP).centers.list.length, 2);
  assert.equal(planning.setSecurityFloor({ corporationID: CORP, characterID: CEO, kind: "combat", hullClass: "frigate", floor: 0.2 }).success, true);
  assert.equal(planning.describe(CORP).centers.floors.combat.frigate, 0.2);
  offices.pop();
  const plans = planning.refresh(CORP);
  const lost = plans.ceoBlockers.filter((entry) => entry.code === "CENTER_NO_OFFICE");
  assert.deepEqual(lost.map((entry) => entry.typeID), [2]);
  assert.equal(state.mails.length, 1);
  assert.match(state.mails[0].body, /Mining base center Away has no corp office/);
  planning.refresh(CORP);
  assert.equal(state.mails.length, 1, "mailed once");
  assert.equal(planning.removeCenter({ corporationID: CORP, characterID: CEO, stationID: 2 }).success, true);
  assert.equal(planning.describe(CORP).centers.list.length, 1);
});

test("a structure center's service going offline is a CEO blocker mailed once, again after it came back (S2)", () => {
  const { createOperationCenters } = require("../src/_secondary/playerCorporations/centers/operationCenters");
  const { createPlaces } = require("../src/_secondary/playerCorporations/places");
  const repo = memoryRepo();
  const STRUCT = 1030000000001;
  const live = { states: { 1: 1, 3: 1, 21: 1 } };
  const places = createPlaces({
    worldData: {
      getStationByID: (id) => (id === 1 ? { stationID: 1, stationName: "Home", solarSystemID: 10 } : null),
      getStructureByID: (id) => (id === STRUCT ? { structureID: STRUCT, name: "Acme - Raitaru", solarSystemID: 10, state: 110, serviceStates: live.states } : null),
    },
  });
  const centers = createOperationCenters({
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO, stationID: 1 } : null),
    getCorporationOffices: () => [{ officeID: 1, stationID: 1 }, { officeID: 2, stationID: STRUCT }],
    getStationByID: (id) => places.placeByID(id),
    getSolarSystem: (id) => ({ solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 }),
    repo,
  });
  const { planning, state } = setup({ repo, centers });
  assert.equal(planning.setCenter({ corporationID: CORP, characterID: CEO, stationID: STRUCT, roles: ["manufacturing"] }).success, true);
  planning.refresh(CORP);
  assert.equal(state.mails.length, 0, "online: no notice");
  live.states = { 1: 1, 3: 1, 21: 2 };
  const plans = planning.refresh(CORP);
  const offline = plans.ceoBlockers.filter((entry) => entry.code === "CENTER_SERVICE_OFFLINE");
  assert.deepEqual(offline.map((entry) => entry.typeID), [STRUCT * 10 + 1]);
  assert.equal(state.mails.length, 1);
  assert.match(state.mails[0].body, /Acme - Raitaru: the manufacturing service is offline\. Its jobs move to the HQ until it is back\./);
  planning.refresh(CORP);
  planning.refresh(CORP);
  assert.equal(state.mails.length, 1, "mailed once while it stays offline");
  live.states = { 1: 1, 3: 1, 21: 1 };
  assert.equal(planning.refresh(CORP).ceoBlockers.filter((entry) => entry.code === "CENTER_SERVICE_OFFLINE").length, 0, "cleared when it is back");
  live.states = { 1: 1, 3: 1, 21: 2 };
  planning.refresh(CORP);
  assert.equal(state.mails.length, 2, "mailed again for the next episode");
});

test("without centers the center calls say so", () => {
  const { planning } = setup();
  for (const call of ["setCenter", "setSecurityFloor", "removeCenter"]) {
    assert.equal(planning[call]({ corporationID: CORP, characterID: CEO }).errorMsg, "PLAYER_CORP_CENTERS_OFF");
  }
});

test("ship orders carry grounded: the reader's word, else the order kind; the board jobs carry it too", () => {
  const orders = [
    { characterID: 11, memberName: "A", kind: "replacement", grounded: false, placedAtMs: 1, rung: HULL_RUNG },
    { characterID: 12, memberName: "B", kind: "replacement", placedAtMs: 2, rung: HULL_RUNG },
    { characterID: 13, memberName: "C", kind: "upgrade", grounded: true, placedAtMs: 3, rung: HULL_RUNG },
    { characterID: 14, memberName: "D", kind: "upgrade", placedAtMs: 4, rung: HULL_RUNG },
  ];
  const { planning, state } = orderSetup(orders);
  state.goals = [];
  state.items = { 35: 500 };
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.shipOrders.map((row) => [row.goalID, row.grounded]),
    [["ship:12", true], ["ship:13", true], ["ship:11", false], ["ship:14", false]], "grounded members first");
  const jobs = planning.getBoard(CORP).jobs.filter((job) => job.source === "ship");
  assert.ok(jobs.length > 0);
  for (const job of jobs) assert.equal(job.grounded, plans.shipOrders.find((row) => row.goalID === job.goalID).grounded);
});

// ---- industry blueprints plan ----

// 900 Test Ammo <- BP 1900, 100 a run; 650 Gunboat <- BP 1650, 200 Test Ammo and 1,000 Trit. Max 600 runs a copy.
const BULK_RECIPES = { ...RECIPES, 900: { bp: 1900, per: 100, mats: [[34, 30], [35, 10]] }, 650: { bp: 1650, mats: [[900, 200], [34, 1000]] } };
const bulkStatic = Object.freeze({
  ...staticData,
  getBlueprintForProduct(typeID) {
    const recipe = BULK_RECIPES[typeID];
    if (!recipe) return null;
    return {
      blueprintTypeID: recipe.bp,
      maxProductionLimit: 600,
      activities: {
        manufacturing: {
          time: 100,
          materials: recipe.mats.map(([id, quantity]) => ({ typeID: id, quantity })),
          products: [{ typeID, quantity: recipe.per || 1 }],
          skills: [{ typeID: SKILL, level: 1 }],
        },
      },
    };
  },
  getType: (typeID) => ({ 900: { typeID, name: "Test Ammo", groupID: 1, categoryID: 8 }, 650: { typeID, name: "Gunboat", groupID: 1, categoryID: 6 } }[typeID]
    || staticData.getType(typeID)),
});
CONFIGS.gunboat = manufactureItem([650]);
const BULK_BLUEPRINTS = [1500, 1600, 1650, 1900].map((typeID, index) => ({ itemID: index + 1, typeID, isCopy: false, runs: -1 }));

function bulkSetup(overrides = {}) {
  const built = setup({ staticData: bulkStatic, ammoTargets: () => [{ typeID: 900, quantity: 1000 }], ...overrides });
  built.state.goals = [];
  built.state.blueprints = BULK_BLUEPRINTS;
  return built;
}
const ammoJobs = (planning) => planning.getBoard(CORP).jobs.filter((job) => job.goalID === "ammo");

test("ammo at or above half its target is not built; the row says it restocks below half (decision 3)", () => {
  for (const have of [600, 500]) {
    const { planning, state } = bulkSetup();
    state.items = { 900: have, 34: 100000, 35: 100000 };
    const plans = planning.refresh(CORP);
    assert.deepEqual(plans.ammo, [{ typeID: 900, name: "Test Ammo", target: 1000, have, short: 1000 - have, restockBelow: 500, restockWaits: true }]);
    assert.equal(ammoJobs(planning).length, 0);
  }
});

test("ammo under half its target is built up to the target, never fewer than ten runs (decision 3)", () => {
  const { planning, state } = bulkSetup();
  state.items = { 900: 400, 34: 100000, 35: 100000 };
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.ammo, [{ typeID: 900, name: "Test Ammo", target: 1000, have: 400, short: 600, restockBelow: 500 }]);
  // 600 short is 6 runs; at least 10, in one batch.
  assert.deepEqual(ammoJobs(planning).map((job) => job.runs), [10]);
  // A big shortfall still batches by ten runs or more.
  const big = bulkSetup({ ammoTargets: () => [{ typeID: 900, quantity: 4000 }] });
  big.state.items = { 34: 100000, 35: 100000 };
  big.planning.refresh(CORP);
  assert.deepEqual(ammoJobs(big.planning).map((job) => job.runs), [10, 10, 10, 10]);
});

test("ammo a ship is built from is not a stock goal: built to need, no restock line (decision 3)", () => {
  const { planning, state } = bulkSetup({ ammoTargets: null });
  state.goals = [goalRow("g9", "Gunboats", "gunboat", 1)];
  state.items = { 34: 100000, 35: 100000 };
  planning.refresh(CORP);
  const ammo = planning.getBoard(CORP).jobs.filter((job) => job.typeID === 900);
  assert.deepEqual(ammo.map((job) => [job.goalID, job.runs]), [["g9", 1], ["g9", 1]], "200 rounds: 2 runs, not 10");
});

test("a blueprint a member can copy at a station with copying builds from copies; the board orders the copy (decision 2)", () => {
  const copying = { maxProductionLimit: 10, activities: { copying: { time: 60, skills: [{ typeID: SKILL, level: 1 }] } } };
  const build = (overrides) => {
    const built = setup({ blueprintDefinition: () => copying, stationOffers: (stationID, activityID) => stationID === 1 && activityID === 5, ...overrides });
    built.state.goals = [goalRow("g1", "Hulls", "hull", 1)];
    built.planning.refresh(CORP);
    return built.planning.getBoard(CORP);
  };
  const board = build({});
  assert.deepEqual(board.copyable, [1500, 1600]);
  // The goal's own copy job (below) is not this decision's: read g1's jobs.
  const g1 = board.jobs.filter((job) => job.goalID === "g1");
  assert.deepEqual(g1.map((job) => [job.kind, job.status, job.reason || null]),
    [["manufacture", "waiting", "waiting for a copy"], ["copy", "ready", null]]);
  assert.deepEqual([g1[1].runs, g1[1].licensedRuns, g1[1].blueprint.itemID, g1[1].goalID], [2, 1, 2, "g1"]);
  // Owner decision (2 Dec): the other copying original at the hub gets the
  // default goal of ten copies straight away (the hull's original is taken by
  // g1's copy this pass, so no goal job for it until that original is free).
  const goalCopy = board.jobs.find((job) => job.source === "copygoal");
  assert.deepEqual([goalCopy.copyGoal, goalCopy.runs, goalCopy.blueprint.itemID],
    [{ stationID: 1, blueprintTypeID: 1500, goal: 10 }, 5, 1], "five copies a job, ten the goal");
  // No copying where the original sits, or nobody with the skills: the original builds.
  for (const overrides of [{ stationOffers: () => false }, { readMembers: () => [{ memberID: 1, name: "Ind", career: "industrialist", skills: {} }] }]) {
    const fallback = build(overrides);
    assert.equal(fallback.copyable, undefined);
    assert.deepEqual(fallback.jobs.map((job) => [job.kind, job.blueprint && job.blueprint.itemID]), [["manufacture", 2]]);
  }
});

test("a bulk refill goes on to the full target while its running batches' output already lifts the stock over half (decision 3)", () => {
  const { planning, state } = bulkSetup({ ammoTargets: () => [{ typeID: 900, quantity: 4000 }] });
  state.items = { 900: 1000, 34: 100000, 35: 100000 };
  planning.refresh(CORP);
  assert.deepEqual(ammoJobs(planning).map((job) => job.runs), [10, 10, 10], "under half: 3,000 rounds to build");
  // One batch is installed: corp stock counts its 1,000 rounds as on the way. 2,000 is half, but the refill goes on.
  state.items = { ...state.items, 900: 2000 };
  const plans = planning.refresh(CORP);
  assert.deepEqual(ammoJobs(planning).map((job) => job.runs), [10, 10]);
  assert.equal(plans.ammo[0].restockWaits, undefined);
  // A restart keeps the refill going (the latch is saved).
  const restarted = bulkSetup({ ammoTargets: () => [{ typeID: 900, quantity: 4000 }], repo: state.repo });
  restarted.state.items = { 900: 3000, 34: 100000, 35: 100000 };
  restarted.planning.refresh(CORP);
  assert.deepEqual(ammoJobs(restarted.planning).map((job) => job.runs), [10]);
  // The target is reached: the latch clears, and 3,000 later (over half) builds nothing.
  state.items = { ...state.items, 900: 4000 };
  planning.refresh(CORP);
  assert.equal(ammoJobs(planning).length, 0);
  state.items = { ...state.items, 900: 3000 };
  const after = planning.refresh(CORP);
  assert.equal(ammoJobs(planning).length, 0);
  assert.equal(after.ammo[0].restockWaits, true);
});

test("a spare kit's bulk charges are restocked like ammo, with a row saying so (decision 3)", () => {
  const AMMO_RUNG = Object.freeze({ ...HULL_RUNG, charges: [{ typeID: 900, moduleTypeIDs: [500], quantityPerModule: 500 }] });
  const { planning, state } = stockpileSetup({ staticData: bulkStatic, listStockpileRungs: () => [{ careerRole: "miner", rung: AMMO_RUNG }] });
  state.goals = [];
  state.blueprints = BULK_BLUEPRINTS;
  state.items = { 600: 2, 500: 2, 900: 600, 34: 100000, 35: 100000, 36: 100000 };
  const plans = planning.refresh(CORP);
  assert.deepEqual(plans.cargo, [{ typeID: 900, name: "Test Ammo (Spare Testhull)", target: 1000, have: 600, short: 400, restockBelow: 500, restockWaits: true }]);
  assert.ok(planning.getBoard(CORP).jobs.every((job) => job.typeID !== 900));
});

test("a refill latch survives a pass whose ammo targets could not be read (decision 3)", () => {
  const targets = { fail: false };
  const ammoTargets = () => {
    if (targets.fail) throw new Error("ammo use unreadable");
    return [{ typeID: 900, quantity: 4000 }];
  };
  const { planning, state } = bulkSetup({ ammoTargets });
  state.items = { 900: 1000, 34: 100000, 35: 100000 };
  planning.refresh(CORP);
  targets.fail = true;
  planning.refresh(CORP);
  assert.deepEqual(state.repo.tables.playerCorpPlanning[`/restocking/${CORP}`].keys, ["ammo:900"], "kept: the line was not looked at");
  targets.fail = false;
  state.items = { ...state.items, 900: 2000 };
  planning.refresh(CORP);
  assert.deepEqual(ammoJobs(planning).map((job) => job.runs), [10, 10], "the refill goes on to the target");
  // A read that no longer lists the line drops its latch.
  const gone = bulkSetup({ ammoTargets: () => [], repo: state.repo });
  gone.planning.refresh(CORP);
  assert.deepEqual(state.repo.tables.playerCorpPlanning[`/restocking/${CORP}`].keys, []);
});

test("a refill latch the store refused is written again on the next pass, and an unreadable latch row is never overwritten (decision 3)", () => {
  const store = memoryRepo();
  const faults = { write: false, read: false };
  const repo = {
    tables: store.tables,
    read: (table, path) => {
      if (faults.read && path.startsWith("/restocking/")) throw new Error("store busy");
      return store.read(table, path);
    },
    write: (table, path, value) => (faults.write && path.startsWith("/restocking/") ? { success: false, errorMsg: "WRITE_REFUSED" } : store.write(table, path, value)),
  };
  const latch = () => (store.tables.playerCorpPlanning || {})[`/restocking/${CORP}`];
  const { planning, state } = bulkSetup({ ammoTargets: () => [{ typeID: 900, quantity: 4000 }], repo });
  state.items = { 900: 1000, 34: 100000, 35: 100000 };
  faults.write = true;
  planning.refresh(CORP);
  assert.equal(latch(), undefined, "refused");
  faults.write = false;
  planning.refresh(CORP);
  assert.deepEqual(latch().keys, ["ammo:900"], "the next pass writes it although nothing changed");
  // A fresh runtime whose first read fails leaves the saved latch alone and reads again next pass.
  const restarted = bulkSetup({ ammoTargets: () => [{ typeID: 900, quantity: 4000 }], repo });
  restarted.state.items = { 900: 2500, 34: 100000, 35: 100000 };
  faults.read = true;
  restarted.planning.refresh(CORP);
  assert.deepEqual(latch().keys, ["ammo:900"], "not overwritten by an unread set");
  faults.read = false;
  restarted.planning.refresh(CORP);
  assert.ok(ammoJobs(restarted.planning).length > 0, "2,500 of 4,000 is above half, but the read latch keeps the refill going");
});

test("ammo short only by stock on its way from another office reads as on the way, not as waiting to restock (decision 3)", () => {
  const deliveries = {
    begin: () => ({ has: (typeID) => typeID === 900, cover: (typeID, wanted) => ({ qty: wanted, parts: [{ qty: wanted, stationID: 60000002 }] }), commit: () => null }),
    sync: () => null,
  };
  const { planning, state } = bulkSetup({ deliveries });
  state.items = { 900: 300, 34: 100000, 35: 100000 };
  const [row] = planning.refresh(CORP).ammo;
  assert.deepEqual([row.have, row.short, row.restockWaits], [300, 700, undefined]);
  assert.match(row.onTheWay, /Test Ammo/);
  assert.equal(ammoJobs(planning).length, 0);
});

test("the board gets the server's job time factor, and a setting that cannot be read counts as 1", () => {
  const { planning, state } = bulkSetup({ jobTimeFactor: () => 2 });
  state.items = { 34: 100000, 35: 100000 };
  planning.refresh(CORP);
  assert.equal(planning.getBoard(CORP).jobs.length > 0, true);
  const broken = bulkSetup({ jobTimeFactor: () => { throw new Error("no config"); } });
  broken.state.items = { 34: 100000, 35: 100000 };
  broken.planning.refresh(CORP);
  assert.equal(broken.planning.getBoard(CORP).jobs.length > 0, true);
});

// The plans worked out in steps (refreshAsync), giving the thread back between them.
const sansTime = (plans) => JSON.parse(JSON.stringify({ ...plans, updatedAt: 0 }));
const yieldingPace = () => {
  let count = 0;
  const pace = async () => { count += 1; await new Promise((resolve) => setImmediate(resolve)); return true; };
  pace.count = () => count;
  return pace;
};

test("refreshAsync works out the same plans and board as refresh, in steps", async () => {
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  const pace = yieldingPace();
  const straight = setup({ reservations: createReservations({}) });
  const stepped = setup({ reservations: createReservations({}), pace });
  const a = straight.planning.refresh(CORP);
  const b = await stepped.planning.refreshAsync(CORP);
  assert.deepEqual(sansTime(b), sansTime(a));
  assert.deepEqual(stepped.planning.getBoard(CORP).jobs, straight.planning.getBoard(CORP).jobs);
  assert.ok(pace.count() > 3, "it gave the thread back between steps");
});

test("a second refreshAsync joins the running one; a refresh meanwhile supersedes it before it writes", async () => {
  const pace = yieldingPace();
  const { planning, state } = setup({ pace });
  const first = planning.refreshAsync(CORP);
  assert.equal(planning.refreshAsync(CORP), first, "one run per corp");
  await new Promise((resolve) => setImmediate(resolve));
  // A refresh (the window, a claim) while the run waits: the goals changed.
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  const fresh = planning.refresh(CORP);
  const reads = state.goalReads;
  const resolved = await first;
  assert.equal(resolved, fresh, "the superseded run resolves the newer plans");
  assert.equal(planning.describe(CORP), fresh, "and wrote nothing over them");
  assert.equal(state.goalReads, reads);
  assert.deepEqual(fresh.goals.map((goal) => goal.goalID), ["g1"]);
});

test("claimJobAsync claims a ready batch as claimJob does, and not one another member took meanwhile", async () => {
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  const reservations = createReservations({});
  const { planning, state } = setup({ reservations, pace: yieldingPace() });
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  planning.refresh(CORP);
  const [job] = planning.getBoard(CORP).jobs;
  // Another member claims the batch (claimJob) while this claim's plans are worked out.
  const claiming = planning.claimJobAsync({ corporationID: CORP, jobKey: job.key, memberID: 1 });
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(planning.claimJob({ corporationID: CORP, jobKey: job.key, memberID: 2 }).success, true);
  const late = await claiming;
  assert.equal(late.success, false);
  assert.deepEqual(reservations.list(CORP).map((entry) => [entry.key, entry.memberID]), [[job.key, 2]]);
  // Released, it is claimed through claimJobAsync like through claimJob.
  planning.releaseJob({ corporationID: CORP, jobKey: job.key });
  const claimed = await planning.claimJobAsync({ corporationID: CORP, jobKey: job.key, memberID: 1 });
  assert.equal(claimed.success, true);
  assert.deepEqual(reservations.list(CORP).map((entry) => [entry.key, entry.memberID]), [[job.key, 1]]);
  assert.equal(planning.getBoard(CORP).jobs.length, 0, "the board after the claim no longer offers it");
});

test("readMembers settles each member once within a pass, afresh outside one", async () => {
  let settles = 0;
  const members = [{ characterID: 90000001, careerRole: "industrialist", skills: { 3380: { points: 1 } }, trainedThroughMs: 5 }];
  const read = createMemberReader({
    listMembers: () => members.map((member) => JSON.parse(JSON.stringify(member))),
    training: { settle: (skills) => { settles += 1; return { skills }; }, levelOf: () => 1 },
    ladders: null,
  });
  read(CORP);
  read(CORP);
  assert.equal(settles, 2, "outside a pass every read settles");
  await read.during(async () => {
    read(CORP);
    await new Promise((resolve) => setImmediate(resolve));
    const again = read(CORP);
    again[0].skills[3380] = 9; // a reader's copy is its own
    assert.equal(read(CORP)[0].skills[3380], 1);
    // Settled by the mod meanwhile: read afresh.
    members[0].trainedThroughMs = 6;
    read(CORP);
  });
  assert.equal(settles, 4, "once per pass, and again after the member changed");
  read(CORP);
  assert.equal(settles, 5);
});


test("refreshAsync fresh waits out a run that began before it and works the plans out again", async () => {
  const pace = yieldingPace();
  const { planning, state } = setup({ pace });
  state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  const early = planning.refreshAsync(CORP);
  await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setImmediate(resolve));
  // The caller changes something the plans read (here the goals), then wants a board that shows it.
  state.goals = [goalRow("g2", "Plates", "plate", 4)];
  const joined = planning.refreshAsync(CORP);
  const fresh = planning.refreshAsync(CORP, { fresh: true });
  assert.equal(joined, early, "without fresh, the run under way is joined");
  assert.deepEqual((await early).goals.map((goal) => goal.goalID), ["g1"]);
  assert.deepEqual((await fresh).goals.map((goal) => goal.goalID), ["g2"]);
  assert.deepEqual(planning.describe(CORP).goals.map((goal) => goal.goalID), ["g2"]);
});

test("each pass keeps its own settled members; a read outside every pass settles afresh while passes run", async () => {
  let settles = 0;
  const members = [{ characterID: 90000001, careerRole: "industrialist", skills: { 3380: { points: 1 } }, trainedThroughMs: 5 }];
  const read = createMemberReader({
    listMembers: () => members.map((member) => JSON.parse(JSON.stringify(member))),
    training: { settle: (skills) => { settles += 1; return { skills }; }, levelOf: () => 1 },
    ladders: null,
  });
  let finishB = null;
  const b = read.during(async () => {
    read(CORP);
    await new Promise((resolve) => { finishB = resolve; });
    read(CORP);
  });
  await read.during(async () => {
    read(CORP);
    read(CORP);
  });
  assert.equal(settles, 2, "pass B and pass A settled once each");
  // B still runs: a read outside any pass is not served from B's settled members.
  read(CORP);
  read(CORP);
  assert.equal(settles, 4);
  finishB();
  await b;
  assert.equal(settles, 4, "B's second read was its own");
});

test("a timer or promise a pass started reads members afresh once the pass is over", async () => {
  let settles = 0;
  const members = [{ characterID: 90000001, careerRole: "industrialist", skills: { 3380: { points: 1 } }, trainedThroughMs: 5 }];
  const read = createMemberReader({
    listMembers: () => members.map((member) => JSON.parse(JSON.stringify(member))),
    training: { settle: (skills) => { settles += 1; return { skills }; }, levelOf: () => 1 },
    ladders: null,
  });
  let late = null;
  await read.during(async () => {
    read(CORP);
    // A hold's timer armed inside the pass (it carries the pass's async context).
    late = new Promise((resolve) => setTimeout(() => {
      read(CORP);
      read(CORP);
      resolve();
    }, 5));
  });
  assert.equal(settles, 1);
  await late;
  assert.equal(settles, 3, "after the pass every read settles, none is served from the ended pass");
  // And the ended pass is no outer pass: a pass the timer starts keeps its own members.
  await new Promise((resolve) => setTimeout(() => {
    read.during(async () => { read(CORP); read(CORP); }).then(resolve);
  }, 1));
  assert.equal(settles, 4);
});

test("stock that moves while refreshAsync gives the thread back never leaves a batch ready on materials gone", async () => {
  let calls = 0;
  let moveAt = 0;
  const pace = async () => {
    calls += 1;
    await new Promise((resolve) => setImmediate(resolve));
    // A sale takes the Tritanium after the stock was read, before the board.
    if (calls === moveAt) world.state.items = { 500: 4, 36: 10 };
    return true;
  };
  const { createReservations } = require("../src/_secondary/playerCorporations/jobs/reservations");
  const world = setup({ reservations: createReservations({}), pace });
  world.state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  const statuses = () => (world.planning.getBoard(CORP) || { jobs: [] }).jobs.map((job) => [job.key, job.status]);
  // With the Tritanium on hand the hull's batch is ready.
  await world.planning.refreshAsync(CORP);
  const full = statuses();
  assert.ok(full.some(([, status]) => status === "ready"), JSON.stringify(full));
  // Moved partway: the board shows the stock as it is now, as a straight refresh on it does.
  world.state.items = { 500: 4, 34: 1000, 36: 10 };
  moveAt = calls + 6;
  await world.planning.refreshAsync(CORP);
  const stepped = statuses();
  world.planning.refresh(CORP);
  assert.deepEqual(stepped, statuses());
  assert.notDeepEqual(stepped, full, "the move changed the board");
});

test("stock that keeps moving under refreshAsync gets its plans worked out in one go", async () => {
  let flip = false;
  let world = null;
  const pace = async () => {
    await new Promise((resolve) => setImmediate(resolve));
    flip = !flip;
    world.state.items = flip ? { 500: 4, 36: 10 } : { 500: 4, 34: 1000, 36: 10 };
    return true;
  };
  world = setup({ pace });
  world.state.goals = [goalRow("g1", "Hulls", "hull", 1)];
  const plans = await world.planning.refreshAsync(CORP);
  assert.ok(plans && plans.goals.length === 1, "plans came of it");
  const stepped = world.planning.getBoard(CORP);
  world.planning.refresh(CORP);
  assert.deepEqual(stepped && stepped.jobs.map((job) => job.status), world.planning.getBoard(CORP).jobs.map((job) => job.status));
});

test("a stop and a start while the plans' pass runs leave one timer, armed when the pass is done", async () => {
  const live = new Set();
  const pace = async () => { await new Promise((resolve) => setImmediate(resolve)); return true; };
  const { planning } = setup({
    pace,
    setTimer: (fn) => { const handle = { fn, unref() {} }; live.add(handle); return handle; },
    clearTimer: (handle) => { live.delete(handle); },
    listCorporationIDs: () => [CORP],
  });
  planning.start();
  const [first] = live;
  live.delete(first);
  first.fn(); // the pass starts and gives the thread back
  planning.stop();
  planning.start();
  assert.equal(live.size, 0, "nothing armed while the pass runs");
  for (let i = 0; i < 200 && live.size === 0; i += 1) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(live.size, 1, "one timer once the pass is done");
  planning.stop();
});

// refreshAsync runs one run per corp, not one at a time: two corps' stepped
// runs interleave, so whatever a run keeps between its steps (the PI source
// its goals are planned with) must stay its own.
test("two corps' stepped runs that interleave each work out the plans their own straight run does", async () => {
  const OTHER = 98000002;
  const PI_MEX = 36; // read as a PI good here: short, it is planned only where a PI pilot makes it
  const twoCorps = (pace) => createPlanning({
    listGoals: (corporationID) => [goalRow("g1", "Hulls", "hull", 1, { corporationID })],
    // No Mex in stock: the hull's 10 Mex are short in both corps.
    corpStock: {
      read: () => ({
        items: { 500: 4, 34: 1000 },
        blueprints: [{ itemID: 1, typeID: 1500, isCopy: false, runs: -1 }, { itemID: 2, typeID: 1600, isCopy: false, runs: -1 }],
        stationID: 1,
        note: null,
      }),
    },
    staticData: { ...staticData, isPiGood: (typeID) => typeID === PI_MEX },
    readMembers: () => [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } }],
    getCorporationRecord: (id) => ({ corporationID: id, corporationName: `Corp ${id}`, ceoID: CEO, stationID: 1 }),
    // CORP's PI pilots make Mex; OTHER has none.
    pi: {
      begin: (corporationID) => ({
        canMake: (typeID) => corporationID === CORP && typeID === PI_MEX,
        finish: () => ({ targets: [], planets: [] }),
      }),
    },
    repo: memoryRepo(),
    now: () => 1_000_000,
    refreshMs: 60_000,
    ...(pace ? { pace } : {}),
  });
  const straight = twoCorps(null);
  const alone = { [CORP]: straight.refresh(CORP), [OTHER]: straight.refresh(OTHER) };
  const noPiSource = (plans) => JSON.stringify(plans).includes("NO_PI_SOURCE");
  assert.equal(noPiSource(alone[CORP]), false, "CORP's PI pilots make the Mex");
  assert.equal(noPiSource(alone[OTHER]), true, "OTHER has no one to make it");
  const pace = yieldingPace();
  const stepped = twoCorps(pace);
  const [mine, theirs] = await Promise.all([stepped.refreshAsync(CORP), stepped.refreshAsync(OTHER)]);
  assert.deepEqual(sansTime(mine), sansTime(alone[CORP]));
  assert.deepEqual(sansTime(theirs), sansTime(alone[OTHER]));
  assert.deepEqual(stepped.getBoard(CORP), straight.getBoard(CORP));
  assert.deepEqual(stepped.getBoard(OTHER), straight.getBoard(OTHER));
  assert.ok(pace.count() > 6, "both runs gave the thread back between their steps");
});

// The same for the industry blueprints plan's run state: the blueprints built
// from copies (decision 2) and the refill latches (decision 3) are a run's
// own, set at one step and read and written at later ones.
test("two corps' interleaved stepped runs keep their own copyable blueprints and refill latches", async () => {
  const OTHER = 98000002;
  const copying = { maxProductionLimit: 10, activities: { copying: { time: 60, skills: [{ typeID: SKILL, level: 1 }] } } };
  const stationOf = (corporationID) => (corporationID === CORP ? 1 : 2);
  const twoCorps = (pace) => {
    const repo = memoryRepo();
    // CORP's ammo refill is under way (latched); OTHER has none.
    repo.write(PLANNING_TABLE, `/restocking/${CORP}`, { keys: ["ammo:900"], updatedAtMs: 1 });
    const planning = createPlanning({
      listGoals: (corporationID) => [goalRow("g1", "Hulls", "hull", 1, { corporationID })],
      // Both hold 2,000 of 4,000 rounds: half, so only a latched line builds.
      corpStock: {
        read: (corporationID) => ({
          items: { 500: 4, 34: 100000, 35: 100000, 36: 100, 900: 2000 },
          blueprints: BULK_BLUEPRINTS.map((entry) => ({ ...entry })),
          stationID: stationOf(corporationID),
          note: null,
        }),
      },
      staticData: bulkStatic,
      ammoTargets: () => [{ typeID: 900, quantity: 4000 }],
      // Only CORP's HQ offers copying: its blueprints build from copies.
      blueprintDefinition: () => copying,
      stationOffers: (stationID, activityID) => stationID === 1 && activityID === 5,
      readMembers: () => [{ memberID: 1, name: "Ind", career: "industrialist", skills: { [SKILL]: 5 } }],
      getCorporationRecord: (id) => ({ corporationID: id, corporationName: `Corp ${id}`, ceoID: CEO, stationID: stationOf(id) }),
      repo,
      now: () => 1_000_000,
      refreshMs: 60_000,
      ...(pace ? { pace } : {}),
    });
    return { planning, repo };
  };
  const latches = (repo) => Object.fromEntries([CORP, OTHER].map((id) => [id, (repo.tables[PLANNING_TABLE][`/restocking/${id}`] || { keys: null }).keys]));
  const ammoOf = (board) => (board ? board.jobs.filter((job) => job.goalID === "ammo").length : 0);

  const straight = twoCorps(null);
  const alone = { [CORP]: straight.planning.refresh(CORP), [OTHER]: straight.planning.refresh(OTHER) };
  // The two corps differ in both, or the row would prove nothing.
  assert.ok((straight.planning.getBoard(CORP).copyable || []).length > 0, "CORP builds from copies");
  assert.equal(straight.planning.getBoard(OTHER).copyable, undefined, "OTHER builds from originals");
  assert.ok(ammoOf(straight.planning.getBoard(CORP)) > 0, "CORP's latched refill builds");
  assert.equal(ammoOf(straight.planning.getBoard(OTHER)), 0, "OTHER at half builds nothing");

  const pace = yieldingPace();
  const stepped = twoCorps(pace);
  const [mine, theirs] = await Promise.all([stepped.planning.refreshAsync(CORP), stepped.planning.refreshAsync(OTHER)]);
  assert.ok(pace.count() > 6, "both runs gave the thread back between their steps");
  assert.deepEqual(sansTime(mine), sansTime(alone[CORP]));
  assert.deepEqual(sansTime(theirs), sansTime(alone[OTHER]));
  assert.deepEqual(stepped.planning.getBoard(CORP), straight.planning.getBoard(CORP));
  assert.deepEqual(stepped.planning.getBoard(OTHER), straight.planning.getBoard(OTHER));
  assert.deepEqual(latches(stepped.repo), latches(straight.repo), "each corp's latches saved as its own run left them");
  assert.deepEqual(latches(stepped.repo)[OTHER] || [], [], "no latch of CORP's written to OTHER");
});

// THU#1 S2 (17 Dec): the 02:27:42Z TickGap named ONE 13.3 s 'playerCorp.refreshAll:step'. The first planSteps step now names its reads
// (goals / orders / rungs / funding) so the watchdog and the TickGap name the slow one. Names only: the plan is unchanged.
test("THU#1 S2: the first planSteps step names step:goals/orders/rungs/funding in the ledger, and the plan is identical", () => {
  const ledger = require("../src/utils/mainThreadBlockLedger");
  const real = ledger.measurePhase, seen = [];
  const extra = { listShipOrders: () => [], listStockpileRungs: () => [] };
  const plain = setup(extra).planning.describe(CORP);
  ledger.measurePhase = (phase, table, fn) => { seen.push(`${phase}:${table}`); return real(phase, table, fn); };
  let named;
  try { named = setup(extra).planning.describe(CORP); } finally { ledger.measurePhase = real; }
  for (const name of ["step:goals", "step:orders", "step:rungs", "step:funding"]) {
    assert.ok(seen.includes(`playerCorp.refreshAll:${name}`), `${name} named: ${JSON.stringify(seen)}`);
  }
  assert.deepEqual(named, plain, "naming the slices changes nothing in the plan");
});

test("the plans carry the hauler routes, and the CEO's choice drops the cached plans (C97)", () => {
  const { createHaulRoutes } = require("../src/_secondary/playerCorporations/playerCorpHaulRoutes");
  const repo = memoryRepo();
  const getCorporationRecord = (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null);
  const none = () => assert.fail("a setting asks no map");
  const haulRoutes = createHaulRoutes({ getCorporationRecord, repo, topology: none, isHighSec: none, isNullSec: none, dangerMap: none });
  const { planning } = setup({ repo, haulRoutes });
  assert.deepEqual(planning.describe(CORP).haulRoutes, { style: "safer" });
  assert.equal(planning.setHaulRoutes({ corporationID: CORP, characterID: CEO + 1, style: "shorter" }).errorMsg, "PLAYER_CORP_NOT_CEO");
  assert.deepEqual(planning.describe(CORP).haulRoutes, { style: "safer" });
  assert.equal(planning.setHaulRoutes({ corporationID: CORP, characterID: CEO, style: "shorter" }).success, true);
  assert.deepEqual(planning.describe(CORP).haulRoutes, { style: "shorter" });
  const off = setup();
  assert.equal("haulRoutes" in off.planning.describe(CORP), false, "without the setting nothing is sent");
  assert.equal(off.planning.setHaulRoutes({ corporationID: CORP, characterID: CEO, style: "shorter" }).errorMsg, "PLAYER_CORP_HAUL_ROUTES_OFF");
});
