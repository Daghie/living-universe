"use strict";

require("./helpers/testEnv")();

// Per-corp career ladders (playerCorporations/careers), read from the corp's own
// "[Auto Corp] <Occupation> <N>" skill plans and saved fittings: steps,
// training order, the upgrade gate and the warnings the LU Corp window shows
// the CEO. A small fake item world stands in for eve.js;
// test/realData.test.js checks against a real tree.

const test = require("node:test");
const assert = require("node:assert/strict");

const { COMMON_PILOT_SKILL_LEVELS, createDoctrineLite } = require("../src/_secondary/playerCorporations/adapters/doctrineLite");
const { FULLY_TRAINED_EXTRA } = require("../src/_secondary/playerCorporations/careers/fittingSkills");
const { createSkillTraining } = require("../src/_secondary/playerCorporations/playerCorpTraining");
const { createAutoCorpFits } = require("../src/_secondary/playerCorporations/careers/autoCorpFits");
const { createCorpLadders, stepsOf } = require("../src/_secondary/playerCorporations/careers/corpLadders");
const { createCorpSkillPlans } = require("../src/_secondary/playerCorporations/careers/corpSkillPlans");
const { PI_TRACK, parseStepName, stepName } = require("../src/_secondary/playerCorporations/careers/occupations");

const SKILL = 16;
const SHIP = 6;
const MODULE = 7;
const CHARGE = 8;
const CORP_A = 98000001;
const CORP_B = 98000002;
const CEO_A = 90000001;

// typeID -> { name, categoryID, groupID, rank?, requires: [[skill, level]], attributes }
const TYPES = {
  1001: { name: "Spaceship Command", categoryID: SKILL, rank: 1, requires: [] },
  1002: { name: "Mining Frigate", categoryID: SKILL, rank: 2, requires: [[1001, 1]] },
  1003: { name: "Mining", categoryID: SKILL, rank: 1, requires: [] },
  1004: { name: "CPU Management", categoryID: SKILL, rank: 1, requires: [] },
  1005: { name: "Mining Barge", categoryID: SKILL, rank: 4, requires: [[1003, 4]] },
  1006: { name: "Small Hybrid Turret", categoryID: SKILL, rank: 1, requires: [] },
  1007: { name: "Astrogeology", categoryID: SKILL, rank: 3, requires: [[1003, 3]] },
  2001: { name: "Venture", categoryID: SHIP, requires: [[1002, 1]] },
  2002: { name: "Retriever", categoryID: SHIP, requires: [[1005, 1]] },
  3001: { name: "Miner I", categoryID: MODULE, requires: [[1003, 1]] },
  3002: { name: "Strip Miner I", categoryID: MODULE, requires: [[1003, 4], [1005, 1]] },
  3003: { name: "Light Neutron Blaster I", categoryID: MODULE, requires: [[1006, 1]], attributes: { 604: 85 } },
  3004: { name: "Survey Scanner I", categoryID: MODULE, requires: [[1007, 1]] },
  4001: { name: "Antimatter Charge S", categoryID: CHARGE, groupID: 85, requires: [] },
  5001: { name: "Hobgoblin I", categoryID: 18, requires: [] },
  6001: { name: "Synth Blue Pill Booster", categoryID: 20, groupID: 303, requires: [] },
  6002: { name: "Heavy Water", categoryID: 4, groupID: 423, requires: [] },
  6003: { name: "Optimal Range Script", categoryID: CHARGE, groupID: 907, requires: [] },
  6004: { name: "Templar I", categoryID: 87, requires: [] },
  3005: { name: "Light Ion Blaster I", categoryID: MODULE, requires: [[1006, 1]], attributes: { 604: 85 } },
};

// The common pilot skills every doctrine names (luFleetCore's
// COMMON_PILOT_SKILL_LEVELS), as a real registry carries them.
{
  let next = 1900;
  const known = new Set(Object.values(TYPES).map((row) => row.name));
  for (const name of [...Object.keys(COMMON_PILOT_SKILL_LEVELS), ...Object.keys(FULLY_TRAINED_EXTRA)]) {
    if (!known.has(name)) TYPES[next++] = { name, categoryID: SKILL, rank: 1, requires: [] };
  }
}

function fakeWorld() {
  const itemTypeRegistry = {
    listItemTypes: () => Object.entries(TYPES).map(([typeID, row]) => ({ typeID: Number(typeID), name: row.name, published: true })),
    resolveItemByTypeID: (typeID) => {
      const row = TYPES[typeID];
      return row ? { typeID: Number(typeID), name: row.name, categoryID: row.categoryID, groupID: row.groupID || 0 } : null;
    },
  };
  const liveFittingState = {
    getRequiredSkillRequirements: (typeID) => ((TYPES[typeID] && TYPES[typeID].requires) || [])
      .map(([skillTypeID, level]) => ({ skillTypeID, level })),
    getTypeAttributeValue: (typeID, name) => (name === "skillTimeConstant" ? (TYPES[typeID] && TYPES[typeID].rank) || 1 : 0),
    getTypeDogmaAttributes: (typeID) => (TYPES[typeID] && TYPES[typeID].attributes) || {},
  };
  const POINTS = [0, 250, 1415, 8000, 45255, 256000];
  const skillTrainingMath = {
    normalizeSkillRank: (rank) => Number(rank) || 1,
    getPrimaryAttributeID: () => 165,
    getSecondaryAttributeID: () => 166,
    normalizeCharacterAttributes: () => ({ 165: 20, 166: 20 }),
    getGlobalTrainingSpeedMultiplier: () => 1,
    getSkillPointsForLevel: (rank, level) => POINTS[Math.max(0, Math.min(5, level))] * rank,
    getSkillLevelForPoints: (rank, points) => {
      let level = 0;
      for (let next = 1; next <= 5; next += 1) if (points >= POINTS[next] * rank) level = next;
      return level;
    },
  };
  const doctrine = createDoctrineLite({ itemTypeRegistry, liveFittingState });
  const typeName = (typeID) => (TYPES[typeID] ? TYPES[typeID].name : null);
  const training = createSkillTraining({ skillTrainingMath, liveFittingState, typeName });
  return { itemTypeRegistry, liveFittingState, doctrine, training };
}

function memoryPlans() {
  const byCorp = new Map();
  return {
    byCorp,
    listCorpPlans: (corporationID) => byCorp.get(corporationID) || [],
    // As raw's corpSkillPlanState: returns the plan record, throws on refusal,
    // stores requirements as [{ typeID, level }].
    createCorpPlan: (corporationID, plan) => {
      const list = byCorp.get(corporationID) || [];
      if (list.length >= 100) throw Object.assign(new Error("capacity"), { code: "CORP_SKILL_PLAN_CAPACITY_REACHED" });
      const record = {
        planID: `plan-${list.length + 1}`,
        name: plan.name,
        description: plan.description,
        requirements: plan.requirements.map(([typeID, level]) => ({ typeID, level })),
      };
      list.push(record);
      byCorp.set(corporationID, list);
      return record;
    },
  };
}

function plan(name, requirements) {
  return { name, requirements: requirements.map(([typeID, level]) => ({ typeID, level })) };
}

function build(options = {}) {
  const world = fakeWorld();
  const fittings = options.fittings || {};
  const fits = createAutoCorpFits({
    getOwnerFittings: (ownerID) => fittings[ownerID] || {},
    resolveItem: (typeID) => world.itemTypeRegistry.resolveItemByTypeID(typeID),
    typeAttributes: (typeID) => world.liveFittingState.getTypeDogmaAttributes(typeID),
    refreshMs: 0,
  });
  const rawPlans = options.rawPlans || memoryPlans();
  if (options.plans) rawPlans.byCorp.set(CORP_A, options.plans);
  const memory = {};
  // The examples are made once; most tests set their own plans.
  if (!options.examples) memory["/examplesCreated/" + CORP_A] = { atMs: 1 };
  const plans = createCorpSkillPlans({
    listCorpPlans: rawPlans.listCorpPlans,
    createCorpPlan: rawPlans.createCorpPlan,
    repo: { read: (key) => memory[key] || null, write: (key, value) => { memory[key] = value; return { success: true }; } },
    refreshMs: 0,
  });
  const corporations = {
    [CORP_A]: { corporationID: CORP_A, ceoID: CEO_A, isNPC: false },
    [CORP_B]: { corporationID: CORP_B, ceoID: 0, isNPC: false },
  };
  const ladders = createCorpLadders({
    doctrineAuthoring: options.wrapDoctrine ? options.wrapDoctrine(world.doctrine) : world.doctrine,
    fits,
    plans: options.noPlans ? null : plans,
    training: world.training,
    getCorporationRecord: (id) => corporations[id] || null,
    ...(options.fitOnline ? { fitOnline: options.fitOnline } : {}),
    ...(options.holdProfile ? { holdProfile: options.holdProfile } : {}),
    ...(options.minesOf ? { minesOf: options.minesOf } : {}),
  });
  return { ...world, fits, plans, rawPlans, ladders, memory, fittings };
}

function fitting(fittingID, name, shipTypeID, fitData) {
  return { fittingID, name, shipTypeID, fitData };
}

const VENTURE_FIT = [[3001, 27, 1], [3004, 19, 1]];
const RETRIEVER_FIT = [[3002, 27, 1]];

test("plan and fit names read as occupation steps; text after the number is a label", () => {
  assert.deepEqual(parseStepName("[Auto Corp] Miner 3 Covetor"), { key: "miner", sub: false, word: "Miner", step: 3, label: "Covetor" });
  assert.deepEqual(parseStepName("  [auto corp]   fleet  logistics 2 "), { key: "logistics", sub: false, word: "fleet logistics", step: 2, label: "" });
  assert.equal(parseStepName("[Auto Corp] All 1").key, "all");
  assert.equal(parseStepName("[Auto Corp] Salvager 1").sub, true);
  assert.deepEqual(parseStepName("[Auto Corp] Minor 2"), { unknown: true, word: "Minor", step: 2, label: "" });
  // Not a step: no number, a step 0, another prefix.
  assert.equal(parseStepName("[Auto Corp] Venture"), null);
  assert.equal(parseStepName("[Auto Corp] Miner 0"), null);
  assert.equal(parseStepName("Miner 1"), null);
  assert.equal(stepName("logistics", 4), "[Auto Corp] Fleet Logistics 4");
  assert.equal(stepName("all", 1), "[Auto Corp] All 1");
});

test("a step is its plan plus its fit: the fit's ship is the hull, the plans add their skills", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        7: fitting(7, "[Auto Corp] Miner 1", 2001, VENTURE_FIT),
        8: fitting(8, "[Auto Corp] Miner 2 Retriever", 2002, RETRIEVER_FIT),
        // Not steps: ignored.
        9: fitting(9, "[Auto Corp] Venture", 2001, [[3003, 27, 1]]),
        11: fitting(11, "My Venture", 2001, [[3003, 27, 1]]),
      },
    },
    plans: [
      plan("[Auto Corp] All 1", [[1004, 2]]),
      plan("[Auto Corp] Miner 1", [[1003, 2]]),
      plan("[Auto Corp] Miner 2", [[1007, 2]]),
    ],
  });
  const [venture, retriever] = ladders.getLadder("miner", CORP_A);
  assert.equal(venture.rungID, "miner_1");
  assert.equal(venture.fit.fittingID, 7);
  assert.equal(venture.hullTypeID, 2001);
  assert.equal(venture.label, "Miner 1 (Venture)");
  assert.equal(venture.closed, null);
  assert.deepEqual(venture.modules.map((entry) => entry.typeID).sort(), [3001, 3004]);
  const required = (rung) => Object.fromEntries(rung.requirements.map((entry) => [entry.typeID, entry.level]));
  // All 1 and Miner 1, and the fit's own with their prerequisites: Mining
  // Frigate (Spaceship Command) for the hull, Astrogeology (Mining III) for
  // the scanner.
  assert.deepEqual(required(venture), { 1001: 1, 1002: 1, 1003: 3, 1004: 2, 1007: 1 });
  assert.equal(retriever.label, "Miner 2 Retriever");
  assert.equal(retriever.hullTypeID, 2002);
  // Step 2 keeps step 1's plan skills and adds its own: Astrogeology II.
  // The strip miner asks for Mining IV and Mining Barge I.
  assert.deepEqual(required(retriever), { 1003: 4, 1004: 2, 1005: 1, 1007: 2 });
  // Another corp's ladder does not see corp A's names.
  assert.deepEqual(ladders.getLadder("miner", CORP_B), []);
});

test("a step without its own fit flies the last fit below it; one with no fit at all is closed", () => {
  const { ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Industrial 1", 2001, [[3001, 27, 1]]) } },
    plans: [
      plan("[Auto Corp] Industrial 1", [[1004, 1]]),
      plan("[Auto Corp] Industrial 2", [[1004, 3]]),
      plan("[Auto Corp] Miner 1", [[1003, 1]]),
    ],
  });
  const [first, second] = ladders.getLadder("industrialist", CORP_A);
  assert.equal(second.fit.fittingID, 1);
  assert.equal(second.inheritedFit, true);
  assert.equal(second.hullTypeID, first.hullTypeID);
  assert.equal(second.closed, null);
  const [miner] = ladders.getLadder("miner", CORP_A);
  assert.equal(miner.closed.reason, "NO_FIT");
  assert.equal(miner.closed.detail, "[Auto Corp] Miner 1");
  assert.equal(miner.hullTypeID, null);
});

test("steps run from 1 without gaps; the setup lists what the names leave unclear", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] Miner 1", 2001, VENTURE_FIT),
        // Two fits of one step: Miner steps take both (variants), others the oldest.
        2: fitting(2, "[Auto Corp] Combat 1", 2001, VENTURE_FIT),
        5: fitting(5, "[Auto Corp] Combat 1 spare", 2001, VENTURE_FIT),
        3: fitting(3, "[Auto Corp] Miner 3", 2002, RETRIEVER_FIT),
        4: fitting(4, "[Auto Corp] Minor 2", 2002, RETRIEVER_FIT),
      },
    },
    plans: [
      plan("[Auto Corp] Miner 1", []),
      plan("[Auto Corp] Miner 1 again", []),
      plan("[Auto Corp] Explorr 1", []),
    ],
  });
  // Miner 2 is missing: step 3 is not used.
  assert.deepEqual(ladders.getLadder("miner", CORP_A).map((rung) => rung.rungID), ["miner_1"]);
  // The oldest of two fits for one step wins.
  assert.equal(ladders.getLadder("combat", CORP_A)[0].fit.fittingID, 2);
  const setup = ladders.describeSetup(CORP_A);
  assert.equal(setup.occupations.miner.steps, 1);
  assert.deepEqual(setup.occupations.miner.unused, [3]);
  assert.deepEqual(setup.occupations.miner.duplicateFits, []);
  assert.deepEqual(setup.occupations.combat.duplicateFits, [{ step: 1, names: ["[Auto Corp] Combat 1", "[Auto Corp] Combat 1 spare"] }]);
  assert.deepEqual(setup.duplicatePlans, [{ key: "miner", step: 1, names: ["[Auto Corp] Miner 1", "[Auto Corp] Miner 1 again"] }]);
  assert.deepEqual(setup.unknownFits.map((entry) => entry.word), ["Minor"]);
  assert.deepEqual(setup.unknownPlans.map((entry) => entry.word), ["Explorr"]);
});

test("charges in the fit's cargo load into the module that takes them", () => {
  const { fits } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Combat 1", 2001, [[3003, 27, 1], [3003, 28, 1], [4001, 5, 200]]) } },
  });
  assert.deepEqual(fits.stepFits(CORP_A).map((entry) => entry.parsed.key), ["combat"]);
  const fit = fits.describe(CORP_A, 1);
  assert.deepEqual(fit.modules, ["Light Neutron Blaster I x2"]);
  assert.deepEqual(fit.charges, { "Light Neutron Blaster I": "Antimatter Charge S x100" });
});

test("saving a new fit or plan rebuilds that corp's ladder and tells listeners", () => {
  const built = build({ plans: [plan("[Auto Corp] Miner 1", [])] });
  const changed = [];
  built.ladders.onChange((corporationID) => changed.push(corporationID));
  assert.equal(built.ladders.getLadder("miner", CORP_A)[0].closed.reason, "NO_FIT");
  built.fittings[CORP_A] = { 3: fitting(3, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1]]) };
  assert.equal(built.ladders.getLadder("miner", CORP_A)[0].closed, null);
  assert.deepEqual(changed, [CORP_A]);
  assert.equal(built.ladders.listHullDoctrines(CORP_A).length, 1);
  built.rawPlans.byCorp.get(CORP_A).push(plan("[Auto Corp] Miner 2", [[1003, 2]]));
  assert.equal(built.ladders.getLadder("miner", CORP_A).length, 2);
  assert.deepEqual(changed, [CORP_A, CORP_A]);
});

test("the upgrade gate decides, and a closed step never opens", () => {
  const { ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] Fleet Logistics 1", [])],
  });
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner" };
  const [venture] = ladders.getLadder("miner", CORP_A);
  const [logi] = ladders.getLadder("logistics", CORP_A);
  assert.deepEqual(ladders.canUpgrade(member, venture), { allowed: true, reason: null });
  assert.equal(ladders.canUpgrade(member, logi).reason, "NO_FIT");
  const asked = [];
  ladders.setUpgradeGate((request) => {
    asked.push(request.rung.rungID);
    return { allowed: false, reason: "CORP_CANNOT_SUPPLY" };
  });
  assert.equal(ladders.canUpgrade(member, venture).reason, "CORP_CANNOT_SUPPLY");
  assert.deepEqual(asked, ["miner_1"]);
});

test("empty example plans are created once, for a corp with a player CEO", () => {
  const rawPlans = memoryPlans();
  rawPlans.byCorp.set(CORP_A, [plan("[Auto Corp] Miner 1", [[1003, 1]])]);
  const built = build({ rawPlans, examples: true });
  built.ladders.getLadder("miner", CORP_B); // no CEO: nothing created
  assert.equal(built.rawPlans.byCorp.get(CORP_B), undefined);
  built.ladders.getLadder("miner", CORP_A);
  const created = built.rawPlans.byCorp.get(CORP_A).slice(1);
  assert.deepEqual(created.map((entry) => entry.name), [
    "[Auto Corp] All 1",
    "[Auto Corp] Combat 1",
    "[Auto Corp] Fleet Logistics 1",
    "[Auto Corp] Explorer 1",
    "[Auto Corp] Industrial 1",
    "[Auto Corp] Salvager 1",
    "[Auto Corp] Mining Logistics 1",
    "[Auto Corp] Combat Supply Hauler 1",
    "[Auto Corp] Tackle 1",
    "[Auto Corp] Scout 1",
    "[Auto Corp] Hauler 1",
    "[Auto Corp] Trader 1",
    "[Auto Corp] Scientist 1",
  ]);
  // Empty: the CEO fills them. The existing Miner 1 is left alone.
  assert.ok(created.every((entry) => entry.requirements.length === 0));
  assert.equal(built.rawPlans.byCorp.get(CORP_A)[0].requirements.length, 1);
  // The CEO deletes one; a restart does not bring it back.
  built.rawPlans.byCorp.set(CORP_A, built.rawPlans.byCorp.get(CORP_A).filter((entry) => entry.name !== "[Auto Corp] Trader 1"));
  const again = build({ rawPlans: built.rawPlans, examples: true });
  Object.assign(again.memory, built.memory);
  again.ladders.getLadder("miner", CORP_A);
  assert.equal(again.rawPlans.byCorp.get(CORP_A).length, 13);
});

test("rename 15 Dec 2026: a corp whose example plan carries the old Combat Logistics word keeps it, and the ladder still maps it", () => {
  const rawPlans = memoryPlans();
  rawPlans.byCorp.set(CORP_A, [plan("[Auto Corp] Combat Logistics 1", [[1005, 1]])]);
  const built = build({ rawPlans, examples: true });
  built.ladders.getLadder("miner", CORP_A); // creates the corp's examples
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "combat" };
  assert.ok(built.ladders.trainingPlan(member, {}).some((entry) => entry.typeID === 1005),
    "a combat pilot trains the old-named plan as its Combat Supply Hauler step 1 (real parse, no alias list here)");
  const names = built.rawPlans.byCorp.get(CORP_A).map((entry) => entry.name);
  assert.ok(names.includes("[Auto Corp] Combat Logistics 1"), "the old plan is kept");
  assert.ok(!names.includes("[Auto Corp] Combat Supply Hauler 1"), "no second example is made beside it");
  assert.equal(names.length, 14, "old plan + the 13 other examples, each created once");
});

test("members train All 1, their occupation 1, All 2, their occupation 2, prerequisites first", () => {
  const built = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1]]) } },
    plans: [
      plan("[Auto Corp] Miner 2", [[1005, 1]]),
      plan("[Auto Corp] All 2", [[1004, 2]]),
      plan("[Auto Corp] Miner 1", [[1002, 1]]),
      plan("[Auto Corp] All 1", [[1004, 1]]),
      plan("[Auto Corp] Combat 1", [[1006, 1]]),
    ],
  });
  const { training, ladders } = built;
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner" };
  const entries = ladders.trainingPlan(member, {});
  const steps = training.buildOrderedPlan({}, entries).map((step) => `${training.skillName(step.typeID)} ${step.level}`);
  assert.deepEqual(steps, [
    "CPU Management 1",
    "Spaceship Command 1", "Mining Frigate 1",
    "CPU Management 2",
    // Mining Barge needs Mining IV, which trains first.
    "Mining 1", "Mining 2", "Mining 3", "Mining 4", "Mining Barge 1",
  ]);
  // Settling for a long time trains the whole plan, and then stops.
  const ladder = ladders.getLadder("miner", CORP_A);
  const settled = training.settle({}, 0, ladder, 365 * 24 * 3600 * 1000, (skills) => ladders.trainingPlan(member, skills));
  assert.equal(training.levelOf(settled.skills, 1005), 1);
  assert.equal(training.levelOf(settled.skills, 1004), 2);
  assert.equal(training.levelOf(settled.skills, 1006), 0);
});

test("a Fleet Logistics pilot also trains its Salvager steps, after each logistics step", () => {
  const { ladders } = build({
    plans: [
      plan("[Auto Corp] Salvager 1", [[1006, 1]]),
      plan("[Auto Corp] Fleet Logistics 1", [[1004, 1]]),
      plan("[Auto Corp] All 1", [[1001, 1]]),
    ],
  });
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "logistics" };
  assert.deepEqual(ladders.trainingPlan(member, {}).map((entry) => entry.typeID), [1001, 1004, 1006]);
  assert.deepEqual(ladders.listBranches("logistics"), ["salvage"]);
  // Item 87 A2: the logistics second ships are branches of their careers too.
  assert.deepEqual(ladders.listBranches("miner"), ["miningCommand"]);
  assert.deepEqual(ladders.listBranches("combat"), ["combatCommand", "tackle", "scout"]);
});

test("PI plans train last at each step, after All, the occupation, its sub and its branches", () => {
  const { ladders, training } = build({
    plans: [
      plan("[Auto Corp] PI 2", [[1007, 1]]),
      plan("[Auto Corp] PI 1", [[1006, 1]]),
      plan("[Auto Corp] Salvager 1", [[1005, 1]]),
      plan("[Auto Corp] Fleet Logistics 1", [[1004, 1]]),
      plan("[Auto Corp] All 1", [[1001, 1]]),
      plan("[Auto Corp] All 2", [[1003, 1]]),
    ],
  });
  const logi = { characterID: 9000001, corporationID: CORP_A, careerRole: "logistics" };
  assert.deepEqual(ladders.trainingPlan(logi, {}).map((entry) => entry.typeID), [1001, 1004, 1005, 1006, 1003, 1007]);
  // Every career trains PI, not only second-ship ones.
  const miner = { characterID: 9000002, corporationID: CORP_A, careerRole: "miner" };
  assert.deepEqual(ladders.trainingPlan(miner, {}).map((entry) => entry.typeID), [1001, 1006, 1003, 1007]);
  const names = training.buildOrderedPlan({}, ladders.trainingPlan(miner, {})).map((step) => `${training.skillName(step.typeID)} ${step.level}`);
  assert.deepEqual(names.slice(0, 2), ["Spaceship Command 1", "Small Hybrid Turret 1"]);
  // PI is not an occupation: no ladder, not a branch.
  assert.deepEqual(ladders.listBranches("logistics"), ["salvage"]);
  assert.deepEqual(ladders.getLadder("pi", CORP_A), []);
  assert.equal(ladders.listCareers().includes("pi"), false);
});

test("without PI plans the training order is unchanged", () => {
  const { ladders } = build({
    plans: [
      plan("[Auto Corp] Miner 1", [[1003, 1]]),
      plan("[Auto Corp] All 1", [[1001, 1]]),
      plan("[Auto Corp] Miner 2", [[1005, 1]]),
    ],
  });
  const miner = { characterID: 9000002, corporationID: CORP_A, careerRole: "miner" };
  assert.deepEqual(ladders.trainingPlan(miner, {}).map((entry) => entry.typeID), [1001, 1003, 1005]);
  assert.equal(ladders.isPiPilot(miner, {}), false);
  assert.equal(ladders.piStep(miner, {}), 0);
});

test("PI plans and fits parse as the PI track", () => {
  assert.deepEqual(parseStepName("[Auto Corp] PI 2 Epithal"), { key: "pi", sub: false, track: true, word: "PI", step: 2, label: "Epithal" });
  assert.equal(parseStepName("[auto corp] pi 1").key, "pi");
  assert.equal(stepName("pi", 3), "[Auto Corp] PI 3");
  assert.equal(PI_TRACK.word, "PI");
  assert.equal(PI_TRACK.secondShip, true);
  const { plans, fits } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] PI 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] PI 1", [[1006, 1]]), plan("[Auto Corp] PI 2", [[1007, 1]])],
  });
  assert.deepEqual([...plans.stepPlans(CORP_A).byKey.get("pi").keys()], [1, 2]);
  assert.deepEqual(plans.stepPlans(CORP_A).unknown, []);
  assert.deepEqual(fits.stepFits(CORP_A).map((entry) => entry.parsed.key), ["pi"]);
});

test("a member is a PI pilot once PI 1 is met; the PI step is the highest met", () => {
  const { ladders, training } = build({
    plans: [
      plan("[Auto Corp] PI 1", [[1006, 2], [1003, 1]]),
      plan("[Auto Corp] PI 2", [[1007, 1]]),
      plan("[Auto Corp] PI 3", [[1005, 1]]),
    ],
  });
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner" };
  // Skills are skill points by type; seedSkills gives exactly a level's points.
  const lv = (levels) => training.seedSkills([Object.entries(levels).map(([typeID, level]) => ({ typeID: Number(typeID), level }))]);
  assert.equal(ladders.isPiPilot(member, lv({ 1006: 2 })), false);
  assert.equal(ladders.piStep(member, lv({ 1006: 2 })), 0);
  const pi1 = lv({ 1006: 2, 1003: 1 });
  assert.equal(ladders.isPiPilot(member, pi1), true);
  assert.equal(ladders.piStep(member, pi1), 1);
  assert.equal(ladders.piStep(member, lv({ 1006: 2, 1003: 1, 1007: 1 })), 2);
  // PI 3 met without PI 2 is not step 3: steps count up with no gap.
  assert.equal(ladders.piStep(member, lv({ 1006: 2, 1003: 1, 1005: 1 })), 1);
  assert.equal(ladders.piStep(member, lv({ 1006: 2, 1003: 1, 1007: 1, 1005: 1 })), 3);
  assert.equal(ladders.piStep(null, pi1), 0);
  assert.equal(ladders.piStep({ corporationID: CORP_B, careerRole: "miner" }, pi1), 0);
});

test("duplicate PI plans are warned about as in use", () => {
  const { ladders } = build({ plans: [plan("[Auto Corp] PI 1", [[1006, 1]]), plan("[Auto Corp] PI 1 Again", [[1007, 1]])] });
  const dup = ladders.setupWarnings(CORP_A).filter((entry) => entry.kind === "DUPLICATE_PLAN" && entry.key === "pi");
  assert.equal(dup.length, 1);
  assert.equal(dup[0].inUse, true);
});

test("an empty PI 1 plan makes nobody a PI pilot", () => {
  const { ladders } = build({ plans: [plan("[Auto Corp] PI 1", [])] });
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner" };
  assert.equal(ladders.isPiPilot(member, {}), false);
});

test("setup warnings: no PI plan, then PI_NO_FIT and PI_EMPTY_PLAN, and none when PI is set up", () => {
  // Owner 8 Dec: the missing PI plan is a blocker he must see, not silence.
  const none = build({ plans: [plan("[Auto Corp] All 1", [[1001, 1]])] });
  const missing = none.ladders.setupWarnings(CORP_A).filter((entry) => entry.key === "pi");
  assert.deepEqual(missing.map((entry) => `${entry.kind}:${entry.step}`), ["PI_NO_PLAN:1"]);
  assert.equal(missing[0].message, "No [Auto Corp] PI 1 plan; nobody can become a PI pilot");
  assert.match(missing[0].fix, /\[Auto Corp\] PI 1/);
  assert.equal(missing[0].inUse, true);

  const warned = build({ plans: [plan("[Auto Corp] PI 1", []), plan("[Auto Corp] PI 2", [[1007, 1]])] });
  const found = warned.ladders.setupWarnings(CORP_A).filter((entry) => entry.key === "pi");
  assert.deepEqual(found.map((entry) => `${entry.kind}:${entry.step}`), ["PI_NO_FIT:1", "PI_EMPTY_PLAN:1"]);
  assert.equal(found[0].message, "No [Auto Corp] PI 1 fit; PI pilots have no PI ship");
  assert.match(found[0].fix, /\[Auto Corp\] PI 1/);
  assert.match(found[1].message, /PI 1 has no skills yet; nobody is a PI pilot/);
  assert.equal(found.every((entry) => entry.inUse), true);
  // Shown in the Ladders page payload with the other warnings, on one plain
  // reason line with the PI pilots the member service read (name and PI step;
  // a 0 step is no pilot).
  const page = warned.ladders.describeLadderSetup(CORP_A, {
    piPilots: [{ name: "Ann", step: 2 }, { name: "Bob", step: 0 }, { name: "", step: 1 }],
  });
  assert.equal(page.warnings.some((entry) => entry.kind === "PI_NO_FIT"), true);
  assert.equal(page.piLine, "No [Auto Corp] PI 1 fit; PI pilots have no PI ship; PI pilots: Ann (step 2)");
  assert.equal(warned.ladders.describeLadderSetup(CORP_A).piLine, "No [Auto Corp] PI 1 fit; PI pilots have no PI ship");
  // More than three: the first three by name and the rest counted.
  const many = warned.ladders.describeLadderSetup(CORP_A, {
    piPilots: [{ name: "Ann", step: 2 }, { name: "Bob", step: 1 }, { name: "Cid", step: 1 }, { name: "Dee", step: 1 }],
  });
  assert.match(many.piLine, /PI pilots: Ann \(step 2\), Bob \(step 1\), Cid \(step 1\) and 1 more$/);
  // No plan: the line says so, and there is no pilot to name.
  assert.equal(none.ladders.describeLadderSetup(CORP_A).piLine,
    "No [Auto Corp] PI 1 plan; nobody can become a PI pilot");

  // A PI 1 fit and a plan with skills clear both.
  const fine = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] PI 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] PI 1", [[1006, 1]])],
  });
  assert.deepEqual(fine.ladders.setupWarnings(CORP_A).filter((entry) => entry.key === "pi"), []);
  // PI is not an unknown word.
  assert.deepEqual(fine.ladders.describeSetup(CORP_A).unknownFits, []);
  assert.deepEqual(fine.ladders.describeSetup(CORP_A).pi.fitSteps, [1]);
});

test("with no skills in any plan a member trains toward its next step", () => {
  const { ladders, training } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] Miner 1", []), plan("[Auto Corp] All 1", [])],
  });
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner" };
  assert.equal(ladders.trainingPlan(member, {}), null);
  const ladder = ladders.getLadder("miner", CORP_A);
  const steps = training.stepsFor({}, ladder, (skills) => ladders.trainingPlan(member, skills));
  assert.deepEqual(steps.map((step) => step.typeID).sort(), [1001, 1002, 1003]);
});

test("the CEO is warned about no ladder, a step with no fit and a fit skill no plan lists", () => {
  const built = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, VENTURE_FIT) } },
  });
  const { ladders, rawPlans, training } = built;
  const explorer = { characterID: 9000002, corporationID: CORP_A, careerRole: "explorer" };
  assert.deepEqual(ladders.careerWarnings(explorer, {}).map((warning) => warning.kind), ["NO_STEPS"]);
  assert.match(ladders.careerWarnings(explorer, {})[0].message, /\[Auto Corp\] Explorer 1/);
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner" };
  // Plans that leave out Astrogeology, which the Miner 1 fit's scanner needs.
  rawPlans.byCorp.set(CORP_A, [
    plan("[Auto Corp] All 1", [[1004, 2]]),
    plan("[Auto Corp] Miner 1", [[1002, 1], [1003, 1]]),
    plan("[Auto Corp] Miner 2", [[1003, 2]]),
  ]);
  let warnings = ladders.careerWarnings(member, {});
  assert.deepEqual(warnings.map((warning) => warning.kind), ["SKILL_NOT_IN_PLAN"]);
  assert.match(warnings[0].message, /Astrogeology I/);
  assert.match(warnings[0].message, /\[Auto Corp\] Miner 1/);
  // Miner 2 has a plan and inherits the Venture fit: no warning for it.
  const skills = training.seedSkills([ladders.getLadder("miner", CORP_A)[0].requirements]);
  assert.deepEqual(ladders.careerWarnings(member, skills).map((warning) => warning.kind), []);
  // A Fleet Logistics pilot whose Salvager step has no fit.
  rawPlans.byCorp.get(CORP_A).push(plan("[Auto Corp] Fleet Logistics 1", []), plan("[Auto Corp] Salvager 1", []));
  const logi = { characterID: 9000003, corporationID: CORP_A, careerRole: "logistics" };
  const logiWarnings = ladders.careerWarnings(logi, {});
  assert.deepEqual(logiWarnings.map((warning) => warning.kind), ["NO_FIT", "NO_FIT"]);
  assert.equal(logiWarnings[1].message, "Wants a Salvager ship, no [Auto Corp] Salvager 1 fit saved");
});

test("hauler members read as industrialists", () => {
  const { ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Industrial 1", 2001, [[3001, 27, 1]]) } },
  });
  assert.deepEqual(ladders.getLadder("hauler", CORP_A).map((rung) => rung.rungID), ["industrialist_1"]);
});

test("a member orders its next ship only when the step is open and the gate allows it", () => {
  const { createMemberShips } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
  const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
  const built = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] Miner 1", []), plan("[Auto Corp] Miner 2", [])],
    noPlans: false,
  });
  const { ladders, training } = built;
  const ships = createMemberShips({
    store: { getMember: () => null, saveMember: () => ({ success: true }) },
    ladders,
    training,
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: { resolve: () => null },
    projectSkills: (member) => member.skills,
    publish: () => {},
    DeadlineQueue,
  });
  const ladder = ladders.getLadder("miner", CORP_A);
  const skills = training.seedSkills([ladder[0].requirements, [{ typeID: 1003, level: 4 }, { typeID: 1005, level: 1 }]]);
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner", skills, hangar: [] };
  // No ship yet: a starter order for the highest step it flies with a fit;
  // Miner 2 flies Miner 1's Venture fit.
  let wanted = ships.wantedOrder(member);
  assert.equal(wanted.kind, "starter");
  assert.equal(wanted.rung.rungID, "miner_2");
  assert.equal(wanted.rung.hullTypeID, 2001);
  // Having lost one, it is a replacement.
  assert.equal(ships.wantedOrder({ ...member, lossCount: 1 }).kind, "replacement");
  // Flying the Venture: Miner 2 flies the same Venture with the same fit, so
  // the ship only moves up to that step (no order).
  const owning = { ...member, hangar: [{ hullID: "h1", typeID: 2001 }], activeHullID: "h1" };
  wanted = ships.wantedOrder(owning);
  assert.equal(wanted.kind, "restep");
  assert.equal(wanted.rung.rungID, "miner_2");
  wanted = ships.wantedOrder({ ...owning, hangar: [{ hullID: "h1", typeID: 2001, rungID: "miner_2" }] });
  assert.equal(wanted.kind, null);
  assert.equal(wanted.reason, "NO_HULL_ABOVE");
  // The planner says the corp can't supply anything: a member with no ship
  // still orders the Venture (its order shows what blocks it) ...
  ladders.setUpgradeGate(() => ({ allowed: false, reason: "CORP_CANNOT_SUPPLY" }));
  wanted = ships.wantedOrder(member);
  assert.equal(wanted.kind, "starter");
  assert.equal(wanted.rung.hullTypeID, 2001);
  // ... and one flying the Venture waits to move up to a Miner 2 Retriever.
  built.fittings[CORP_A][2] = fitting(2, "[Auto Corp] Miner 2", 2002, RETRIEVER_FIT);
  wanted = ships.wantedOrder(owning);
  assert.equal(wanted.kind, null);
  assert.equal(wanted.reason, "CORP_CANNOT_SUPPLY");
  ladders.setUpgradeGate(() => ({ allowed: true, reason: null }));
  wanted = ships.wantedOrder(owning);
  assert.equal(wanted.kind, "upgrade");
  assert.equal(wanted.rung.hullTypeID, 2002);
});

test("setup warnings tell the CEO, once per occupation, what the saved names leave stuck", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] Miner 1", 2001, VENTURE_FIT),
        2: fitting(2, "[Auto Corp] Industrial 1", 2001, VENTURE_FIT),
        6: fitting(6, "[Auto Corp] Industrial 1 spare", 2001, VENTURE_FIT),
        3: fitting(3, "[Auto Corp] Miner 2 Retriever", 2002, RETRIEVER_FIT),
        4: fitting(4, "[Auto Corp] Miner 4", 2002, RETRIEVER_FIT),
        5: fitting(5, "[Auto Corp] Minor 2", 2002, RETRIEVER_FIT),
      },
    },
    plans: [
      plan("[Auto Corp] All 1", [[1001, 3]]),
      plan("[Auto Corp] All 2", []),
      plan("[Auto Corp] Miner 1", [[1002, 1], [1003, 1]]),
      plan("[Auto Corp] Combat 1", [[1006, 1]]),
      plan("[Auto Corp] Explorr 1", []),
    ],
  });
  const warnings = ladders.setupWarnings(CORP_A);
  const of = (kind, key) => warnings.filter((entry) => entry.kind === kind && (key === undefined || entry.key === key));
  // Miner 2's fit has no plan, and nothing up to it lists Mining Barge or Astrogeology.
  assert.deepEqual(of("FIT_WITHOUT_PLAN", "miner").map((entry) => entry.step), [2]);
  assert.match(of("FIT_WITHOUT_PLAN", "miner")[0].message, /Miner 2 has a fit but no skill plan/);
  assert.deepEqual(of("SKILL_NOT_IN_PLAN", "miner").map((entry) => entry.step), [1, 2]);
  assert.match(of("SKILL_NOT_IN_PLAN", "miner")[0].message, /Astrogeology I/);
  assert.match(of("SKILL_NOT_IN_PLAN", "miner")[1].message, /Mining Barge I/);
  // Miner 3 is missing, so Miner 4 is not used.
  assert.equal(of("GAP", "miner")[0].message, "Miner 3 is missing; Miner 4 is not used");
  assert.match(of("DUPLICATE_FIT", "industrialist")[0].message, /Two Industrial 1 fits; using the oldest/);
  assert.equal(of("DUPLICATE_FIT", "miner").length, 0);
  // Combat 1 has a plan and no fit: combat pilots have no ship.
  assert.equal(of("NO_FIT", "combat")[0].message, "Combat 1 has no fit; Combat pilots have no ship");
  // No step 1 at all.
  assert.equal(of("NO_STEPS", "explorer")[0].message, "No Explorer 1 plan or fit; Explorer pilots have no ladder");
  // Every miner climbs the Mining Logistics second ship now (item 87 A2), so the
  // sub with no ladder is in use and reported.
  assert.equal(of("NO_STEPS", "miningCommand")[0].inUse, true);
  assert.equal(of("NO_STEPS", "trader")[0].inUse, true);
  assert.equal(of("NO_STEPS", "salvage")[0].inUse, true);
  assert.deepEqual(of("UNKNOWN_WORD").map((entry) => entry.message).sort(),
    ['"[Auto Corp] Explorr 1": no occupation "Explorr"', '"[Auto Corp] Minor 2": no occupation "Minor"']);
  assert.equal(of("EMPTY_PLAN", "all")[0].message, "[Auto Corp] All 2 has no skills yet");
  // The fake world knows the Magic 14 skills a real registry has among the
  // common pilot skills; the All plans list only Spaceship Command.
  assert.equal(of("MAGIC_14")[0].message, "The All plans leave out CPU Management, Power Grid Management, Capacitor Management, " +
    "Capacitor Systems Operation, Shield Management, Shield Operation, Navigation, Evasive Maneuvering");
  // Every warning says what to do.
  assert.ok(warnings.every((entry) => entry.fix && entry.message));
  // The Ladders page: All plans, per-step plan and fit, and the Help words.
  const page = ladders.describeLadderSetup(CORP_A);
  assert.deepEqual(page.allPlans, [{ step: 1, name: "[Auto Corp] All 1", skills: 1 }, { step: 2, name: "[Auto Corp] All 2", skills: 0 }]);
  assert.ok(page.words.some((entry) => entry.word === "Salvager" && entry.of === "Fleet Logistics" && entry.inUse));
  const miner = ladders.describeCareers(CORP_A).find((career) => career.role === "miner");
  assert.deepEqual(miner.ladder.map((rung) => [rung.step, rung.plan, rung.planSkills, rung.fit]), [
    [1, "[Auto Corp] Miner 1", 2, "[Auto Corp] Miner 1"],
    [2, null, 0, "[Auto Corp] Miner 2 Retriever"],
  ]);
  // Item 87 A2 (secondShip): every miner climbs Mining Logistics, so it is in use.
  assert.deepEqual(miner.subs.map((sub) => [sub.key, sub.inUse]), [["miningCommand", true]]);
});

// The typeIDs of the Magic 14 skills the fake world carries.
function magic14InWorld() {
  const { MAGIC_14 } = require("../src/_secondary/playerCorporations/careers/occupations");
  return MAGIC_14.map((name) => Number(Object.keys(TYPES).find((id) => TYPES[id].name === name)) || 0).filter(Boolean);
}

test("a clean setup gives no setup warnings", () => {
  const { ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, VENTURE_FIT) } },
    plans: [
      // Every Magic 14 skill the fake world knows.
      plan("[Auto Corp] All 1", [[1001, 3], [1004, 3], ...magic14InWorld().filter((typeID) => typeID !== 1001 && typeID !== 1004).map((typeID) => [typeID, 1])]),
      plan("[Auto Corp] Miner 1", [[1002, 1], [1003, 1], [1007, 1]]),
    ],
  });
  const miner = ladders.setupWarnings(CORP_A).filter((entry) => entry.key === "miner" || entry.key === "all");
  assert.deepEqual(miner, []);
});

test("an industrial pilot trains its own sub after its occupation at each step; subs are shared out evenly", () => {
  const { pickSubOccupation, pickOneSubsOf } = require("../src/_secondary/playerCorporations/careers/occupations");
  assert.deepEqual(pickOneSubsOf("industrialist"), ["hauler", "trader", "scientist"]);
  assert.equal(pickSubOccupation("industrialist", null, {}), "hauler");
  assert.equal(pickSubOccupation("industrialist", null, { hauler: 2, trader: 1, scientist: 1 }), "trader");
  assert.equal(pickSubOccupation("industrialist", "scientist", { scientist: 9 }), "scientist", "a valid sub is kept");
  assert.equal(pickSubOccupation("industrialist", "salvage", {}), "hauler", "a sub of another occupation is replaced");
  assert.equal(pickSubOccupation("miner", "hauler", {}), null, "miners are given none");
  const { ladders, training } = build({
    plans: [
      plan("[Auto Corp] All 1", [[1001, 1]]),
      plan("[Auto Corp] Industrial 1", [[1004, 1]]),
      plan("[Auto Corp] Trader 1", [[1003, 1]]),
      plan("[Auto Corp] Hauler 1", [[1006, 1]]),
      plan("[Auto Corp] All 2", [[1001, 2]]),
      plan("[Auto Corp] Trader 2", [[1003, 2]]),
    ],
  });
  const member = { characterID: 9000004, corporationID: CORP_A, careerRole: "industrialist", subOccupation: "trader" };
  const steps = training.buildOrderedPlan({}, ladders.trainingPlan(member, {}))
    .map((step) => `${training.skillName(step.typeID)} ${step.level}`);
  assert.deepEqual(steps, ["Spaceship Command 1", "CPU Management 1", "Mining 1", "Spaceship Command 2", "Mining 2"]);
  // A sub of another occupation adds nothing.
  const miner = { characterID: 9000005, corporationID: CORP_A, careerRole: "miner", subOccupation: "trader" };
  assert.deepEqual(ladders.trainingPlan(miner, {}).map((entry) => entry.typeID), [1001, 1001]);
});

test("sub first orders members by sub without dropping anyone", () => {
  const { bySubFirst, ownerOfJobKind } = require("../src/_secondary/playerCorporations/careers/subFirst");
  const members = [{ memberID: 1, sub: "trader" }, { memberID: 2, sub: "scientist" }, { memberID: 3, sub: null }, { memberID: 4, sub: "scientist" }];
  assert.deepEqual(bySubFirst(members, "scientist").map((member) => member.memberID), [2, 4, 1, 3]);
  assert.deepEqual(bySubFirst(members, "hauler").map((member) => member.memberID), [1, 2, 3, 4]);
  assert.equal(ownerOfJobKind("invention"), "scientist");
  assert.equal(ownerOfJobKind("manufacture"), null);
});

test("fit must online: eve.js's sums with the pilot's skills decide; the CEO hears when the plans can't make a fit online", () => {
  const { createFitOnline } = require("../src/_secondary/playerCorporations/careers/fitOnline");
  // A fake eve.js: each module costs 60 CPU, the hull gives 100, +25% at CPU Management (1004) V.
  const seen = [];
  const fitOnline = createFitOnline({
    buildShipResourceState: (charID, ship, options) => {
      seen.push(options);
      const cpuLevel = (options.skillMap.get(1004) || {}).skillLevel || 0;
      return {
        cpuLoad: 60 * options.fittedItems.length, cpuOutput: 100 * (1 + 0.05 * cpuLevel),
        powerLoad: 1, powerOutput: 10, upgradeLoad: 0, upgradeCapacity: 400,
      };
    },
  });
  // Two Miner I (120 CPU): onlines at CPU Management IV (120), not III (115).
  const TWO_MINERS = [[3001, 27, 1], [3001, 28, 1]];
  const at = (level) => new Map(level ? [[1004, level]] : []);
  const result = fitOnline.check({ hullTypeID: 2001, slots: [[3001, 27], [3001, 28]], levels: at(3) });
  assert.deepEqual([result.ok, result.reason, result.detail], [false, "NOT_ENOUGH_CPU", "CPU 120/115 tf"]);
  assert.equal(fitOnline.check({ hullTypeID: 2001, slots: [[3001, 27], [3001, 28]], levels: at(4) }).ok, true);
  // eve.js is given the fit on no ship, with no database reads.
  assert.deepEqual(seen[0].hiddenModifierItems, []);
  assert.equal(seen[0].includeActiveImplantModifiers, false);
  assert.equal(seen[0].fittedItems.length, 2);
  const { ladders, training } = build({
    fitOnline,
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, TWO_MINERS) } },
    plans: [plan("[Auto Corp] All 1", [[1001, 1], [1004, 3]]), plan("[Auto Corp] Miner 1", [[1002, 1], [1003, 1]])],
  });
  const setup = ladders.setupWarnings(CORP_A).filter((entry) => entry.kind === "FIT_WONT_ONLINE");
  assert.equal(setup.length, 1);
  assert.equal(setup[0].message,
    "[Auto Corp] Miner 1 needs more CPU than its skill plans give. It uses 120 tf; a pilot trained through Miner 1 has 115 tf.");
  assert.equal(setup[0].fix, "Add CPU Management IV (gives 120 tf) to [Auto Corp] Miner 1, or swap a module: Miner I uses 60 tf (x2).");
  // A pilot trained for Miner 1 at CPU Management III is told why it has no ship.
  const rung = ladders.getLadder("miner", CORP_A)[0];
  const skills = training.seedSkills([rung.requirements]);
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner" };
  assert.equal(ladders.fitOnlines(member, rung, skills).ok, false);
  const warning = ladders.careerWarnings(member, skills).find((entry) => entry.kind === "FIT_WONT_ONLINE");
  assert.equal(warning.message, "Trained for Miner 1 (Venture), but can't online its fit yet: needs 120 tf of CPU, has 115 tf.");
  assert.equal(warning.fix, "Training CPU Management IV (gives 120 tf) fixes it.");
  assert.equal(ladders.fitOnlines(member, rung, skills, { explain: true }).fix, warning.fix);
  // A plain probe (the order filters) skips the advice search.
  assert.equal(ladders.fitOnlines(member, rung, skills).fix, undefined);
  const better = training.seedSkills([rung.requirements, [{ typeID: 1004, level: 4 }]]);
  assert.equal(ladders.fitOnlines(member, rung, better).ok, true);
  // Without a check wired nothing is held back.
  const plain = build({ fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, TWO_MINERS) } } }).ladders;
  assert.equal(plain.fitOnlines(member, plain.getLadder("miner", CORP_A)[0], {}).ok, true);
});

test("fitsOnGrid: a corp's step for a hull onlines its fit or not with a member's own levels", () => {
  const { createFitOnline } = require("../src/_secondary/playerCorporations/careers/fitOnline");
  const fitOnline = createFitOnline({
    buildShipResourceState: (charID, ship, options) => {
      const cpuLevel = (options.skillMap.get(1004) || {}).skillLevel || 0;
      return {
        cpuLoad: 60 * options.fittedItems.length, cpuOutput: 100 * (1 + 0.05 * cpuLevel),
        powerLoad: 1, powerOutput: 10, upgradeLoad: 0, upgradeCapacity: 400,
      };
    },
  });
  const { ladders } = build({
    fitOnline,
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1], [3001, 28, 1]]) } },
    plans: [plan("[Auto Corp] All 1", [[1001, 1], [1004, 3]]), plan("[Auto Corp] Miner 1", [[1002, 1], [1003, 1]])],
  });
  assert.equal(ladders.fitsOnGrid(CORP_A, 2001, new Map([[1004, 3]])).ok, false);
  assert.equal(ladders.fitsOnGrid(CORP_A, 2001, new Map([[1004, 4]])).ok, true);
  assert.equal(ladders.fitsOnGrid(CORP_A, 999999, new Map([[1004, 5]])), null, "no step flies that hull");
});

test("a step carries its fit's drone bay", () => {
  const { ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Combat 1", 2001, [[3003, 27, 1], [5001, 87, 2]]) } },
  });
  const [step] = ladders.getLadder("combat", CORP_A);
  assert.equal(step.closed, null);
  assert.deepEqual(step.drones, [{ typeID: 5001, quantity: 2 }]);
});

test("a step carries everything its fit holds in cargo and its fighter bay", () => {
  const { ladders, fits } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Combat 1", 2001, [
      [3003, 27, 1], [3003, 28, 1], [4001, 5, 200], [6001, 5, 2], [6002, 5, 50], [6003, 5, 1], [3004, 5, 1], [6004, 158, 3],
    ]) } },
  });
  const fit = fits.describe(CORP_A, 1);
  assert.deepEqual(fit.cargoLines.map((line) => [line.typeID, line.count]), [[4001, 200], [6001, 2], [6002, 50], [6003, 1], [3004, 1]]);
  assert.deepEqual(fit.fighterLines.map((line) => [line.typeID, line.count]), [[6004, 3]]);
  // A spare module that only rides along in cargo needs no skill.
  assert.ok(!fit.itemTypeIDs.includes(3004));
  const [step] = ladders.getLadder("combat", CORP_A);
  assert.equal(step.closed, null);
  assert.deepEqual(step.cargo, [
    { typeID: 4001, quantity: 200 }, { typeID: 6001, quantity: 2 }, { typeID: 6002, quantity: 50 },
    { typeID: 6003, quantity: 1 }, { typeID: 3004, quantity: 1 },
  ]);
  assert.deepEqual(step.fighters, [{ typeID: 6004, quantity: 3 }]);
  // The module loads stay the doctrine's charges (ammo use reads them).
  assert.deepEqual(step.charges.map((entry) => [entry.typeID, entry.quantityPerModule]), [[4001, 100]]);
});

test("one ammo in cargo goes to every gun type that fires it", () => {
  const { fits, ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Combat 1", 2001, [[3003, 27, 1], [3005, 28, 1], [3005, 29, 1], [4001, 5, 300]]) } },
  });
  const fit = fits.describe(CORP_A, 1);
  assert.deepEqual(fit.charges, { "Light Neutron Blaster I": "Antimatter Charge S x100", "Light Ion Blaster I": "Antimatter Charge S x100" });
  const [step] = ladders.getLadder("combat", CORP_A);
  assert.deepEqual(step.charges.map((entry) => [entry.typeID, entry.moduleTypeIDs]).sort((a, b) => a[1][0] - b[1][0]), [[4001, [3003]], [4001, [3005]]]);
});

// ---- plain fit messages and fix advice ----

const { describeRefusal } = require("../src/_secondary/playerCorporations/careers/fitMessages");
const { createFitAdvice } = require("../src/_secondary/playerCorporations/careers/fitAdvice");
const { createFitOnline } = require("../src/_secondary/playerCorporations/careers/fitOnline");

// Each fitted module costs 60 CPU; the hull gives 100, +5% per CPU Management
// (1004) level; power grid 10 + 1 per Weapon Upgrades (1101) level; each
// Miner I (3001) takes 5 power grid.
function fakeResources() {
  return createFitOnline({
    buildShipResourceState: (charID, ship, options) => {
      const level = (typeID) => (options.skillMap.get(typeID) || {}).skillLevel || 0;
      const modules = options.fittedItems.length;
      return {
        cpuLoad: 60 * modules, cpuOutput: 100 * (1 + 0.05 * level(1004)),
        powerLoad: 5 * modules, powerOutput: 10 + level(1101), upgradeLoad: 0, upgradeCapacity: 400,
      };
    },
  });
}

test("a doctrine refusal reads as a plain sentence for each code, with no ids or JSON", () => {
  const ctx = { fitName: "[Auto Corp] Hauler 1", hullName: "Badger", typeName: (typeID) => ({ 3001: "Miner I" }[typeID] || null) };
  const refuse = (errorMsg, data = {}) => describeRefusal(Object.assign(new Error(`x ${errorMsg} {"a":1}`), { data: { errorMsg, ...data } }), ctx);
  const power = refuse("NPC_DOCTRINE_POWER_EXCEEDED", { doctrineID: "player_corp_career_1_hauler_1_f28", powerLoad: 180, powerOutput: 158 });
  assert.equal(power.message, "[Auto Corp] Hauler 1 can't be flown by anyone: even with all fitting skills at V it needs 180 MW of power grid and the Badger has 158 MW.");
  assert.equal(power.resource, "power");
  assert.equal(refuse("NPC_DOCTRINE_CPU_EXCEEDED", { cpuLoad: 500, cpuOutput: 450 }).message,
    "[Auto Corp] Hauler 1 can't be flown by anyone: even with all fitting skills at V it needs 500 tf of CPU and the Badger has 450 tf.");
  assert.match(refuse("NPC_DOCTRINE_CALIBRATION_EXCEEDED", { upgradeLoad: 450, upgradeCapacity: 400 }).message, /450 of calibration and the Badger has 400\./);
  assert.equal(refuse("NPC_DOCTRINE_TURRET_LIMIT_EXCEEDED", { turretCount: 4, turretHardpoints: 3 }).message,
    "[Auto Corp] Hauler 1 has 4 turrets; the Badger has 3 turret hardpoints.");
  assert.equal(refuse("NPC_DOCTRINE_LAUNCHER_LIMIT_EXCEEDED", { launcherCount: 1, launcherHardpoints: 0 }).message,
    "[Auto Corp] Hauler 1 has 1 launcher; the Badger has 0 launcher hardpoints.");
  assert.equal(refuse("NPC_DOCTRINE_SHIP_RESTRICTION_FAILED", { typeID: 3001 }).message,
    "[Auto Corp] Hauler 1 has Miner I, which can't be fitted to the Badger.");
  assert.match(refuse("NPC_DOCTRINE_MODULE_TYPE_NOT_FOUND", { typeID: 12345 }).message, /has an item this server doesn't know/);
  for (const code of ["NON_MODULE_IN_FIT", "SPECIAL_GRADE_FORBIDDEN", "EXPLICIT_SLOT_INVALID", "EXPLICIT_SLOT_OCCUPIED", "NO_FREE_SLOT", "T2_LIMIT_EXCEEDED",
    "RARITY_BUDGET_EXCEEDED", "CHARGE_INCOMPATIBLE", "DRONE_BAY_CAPACITY_EXCEEDED", "DRONE_BANDWIDTH_EXCEEDED"]) {
    const entry = refuse(`NPC_DOCTRINE_${code}`, { typeID: 3001, techTwoModuleCount: 2, maximum: 1 });
    assert.match(entry.message, /^\[Auto Corp\] Hauler 1 /, code);
    assert.doesNotMatch(entry.message + entry.fix, /NPC_|[{}]|\d{5}/, code);
    assert.ok(entry.fix, code);
  }
  // Anything else: a fallback sentence, no raw text.
  const other = describeRefusal(new Error("boom {\"a\":1}"), ctx);
  assert.equal(other.message, "[Auto Corp] Hauler 1 can't be used by corp members; details are in the server log.");
});

test("fit advice: the smallest skill change, else the cheapest pair, and the heaviest modules", () => {
  const names = { 1004: "CPU Management", 1101: "Weapon Upgrades", 3001: "Miner I", 3002: "Strip Miner I" };
  const advice = createFitAdvice({
    fitOnline: fakeResources(),
    itemTypeIDByName: (name) => Number(Object.keys(names).find((id) => names[id] === name)) || 0,
    itemNameByTypeID: (typeID) => names[typeID] || null,
  });
  const fit = { hullTypeID: 2001, slots: [[3001, 27], [3001, 28]] };
  // 120 CPU against 100 * (1 + 0.05 L): CPU Management IV is the smallest change (115 at III, 120 at IV).
  const cpu = advice.advise({ ...fit, levels: new Map([[1004, 3]]), reason: "NOT_ENOUGH_CPU" });
  assert.deepEqual(cpu.skill, { typeID: 1004, name: "CPU Management", level: 4, effect: "gives 120 tf" });
  assert.equal(cpu.pair, null);
  assert.deepEqual(cpu.heavy, [{ typeID: 3001, name: "Miner I", uses: 60, count: 2 }]);
  // Both limits short: CPU 180 vs 100..125 and power 15 vs 10..15. CPU alone can't do it at V; no single skill, so a pair.
  const three = { hullTypeID: 2001, slots: [[3001, 27], [3001, 28], [3002, 29]] };
  const short = advice.advise({ ...three, levels: new Map(), reason: "NOT_ENOUGH_CPU", requirementTypeIDs: [1101] });
  assert.equal(short.skill, null);
  // Nothing helps when even all fitting skills at V are not enough.
  assert.equal(short.pair, null);
  assert.equal(short.heavy.length, 2);
  // Without the check wired there is no advice.
  assert.equal(createFitAdvice({}).advise({ ...fit, levels: new Map(), reason: "NOT_ENOUGH_CPU" }), null);
});

test("fit advice: a fit short of CPU and power grid gets one skill for each, the fewest skill points first", () => {
  const names = { 1004: "CPU Management", 1101: "Weapon Upgrades", 1102: "Energy Grid Upgrades" };
  // CPU 100 * (1 + 0.05 L1004); power grid 10 + L1101 + 2 * L1102; each module 60 CPU and 7 MW.
  const fitOnline = createFitOnline({
    buildShipResourceState: (charID, ship, options) => {
      const level = (typeID) => (options.skillMap.get(typeID) || {}).skillLevel || 0;
      const modules = options.fittedItems.length;
      return {
        cpuLoad: 60 * modules, cpuOutput: 100 * (1 + 0.05 * level(1004)),
        powerLoad: 7 * modules, powerOutput: 10 + level(1101) + 2 * level(1102), upgradeLoad: 0, upgradeCapacity: 400,
      };
    },
  });
  const advice = createFitAdvice({
    fitOnline,
    itemTypeIDByName: (name) => Number(Object.keys(names).find((id) => names[id] === name)) || 0,
    itemNameByTypeID: (typeID) => names[typeID] || null,
  });
  // 120 tf / 14 MW against 100 tf / 13 MW (Weapon Upgrades III): CPU
  // Management IV, and one more MW. Weapon Upgrades IV and Energy Grid
  // Upgrades I each give it in one level; I is far fewer skill points.
  const fit = { hullTypeID: 2001, slots: [[3001, 27], [3001, 28]] };
  const both = advice.advise({ ...fit, levels: new Map([[1101, 3]]), reason: "NOT_ENOUGH_CPU" });
  assert.equal(both.skill, null);
  assert.deepEqual(both.pair.map((entry) => [entry.name, entry.level]), [["CPU Management", 4], ["Energy Grid Upgrades", 1]]);
});

test("a fit that needs more than level I skills give is not closed; one nobody could fly is, in plain words", () => {
  const seen = [];
  const built = [];
  const wrapDoctrine = (doctrine) => ({
    ...doctrine,
    defineDoctrine: (spec) => {
      seen.push(spec);
      if (spec.hull === "Retriever") {
        throw Object.assign(new Error("player_corp_career_x is not a legal fit: NPC_DOCTRINE_POWER_EXCEEDED {\"powerLoad\":180}"),
          { data: { errorMsg: "NPC_DOCTRINE_POWER_EXCEEDED", powerLoad: 180, powerOutput: 158 } });
      }
      const result = doctrine.defineDoctrine(spec);
      built.push(result);
      return result;
    },
  });
  const { ladders } = build({
    wrapDoctrine,
    fitOnline: fakeResources(),
    fittings: { [CORP_A]: {
      1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1], [3001, 28, 1]]),
      2: fitting(2, "[Auto Corp] Miner 2", 2002, [[3002, 27, 1]]),
    } },
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Miner 1", [[1002, 1]]), plan("[Auto Corp] Miner 2", [[1005, 1]])],
  });
  const [first, second] = ladders.getLadder("miner", CORP_A);
  // Doctrines are checked for a fully trained pilot, not a level I one.
  assert.ok(seen.length >= 2);
  for (const spec of seen) assert.deepEqual(spec.pilotSkills, { floor: 5, extra: FULLY_TRAINED_EXTRA });
  // The pilot it is checked with has every skill the fit uses and the common
  // fitting skills (CPU Management among them) at V.
  assert.ok(built.length >= 1);
  for (const doctrine of built) {
    assert.ok(doctrine.pilotSkills.length > 0);
    for (const skill of doctrine.pilotSkills) assert.equal(skill.level, 5, skill.name);
    assert.ok(doctrine.pilotSkills.some((skill) => skill.name === "CPU Management"));
  }
  assert.equal(first.closed, null);
  assert.equal(second.closed.reason, "FIT_REFUSED");
  assert.equal(second.closed.detail, "[Auto Corp] Miner 2 can't be flown by anyone: even with all fitting skills at V it needs 180 MW of power grid and the Retriever has 158 MW.");
  assert.equal(second.closed.fix, "Swap a module for a lighter one: Strip Miner I uses 5 MW.");
  const warning = ladders.setupWarnings(CORP_A).find((entry) => entry.kind === "FIT_REFUSED");
  assert.equal(warning.message, second.closed.detail);
  assert.equal(warning.fix, second.closed.fix);
  for (const entry of ladders.setupWarnings(CORP_A)) assert.doesNotMatch(`${entry.message} ${entry.fix}`, /NPC_DOCTRINE|player_corp_career|[{}]/);
});

test("the fully-trained check includes rigging skills no rig requires: a fit that only fits with one is not refused", () => {
  // Stands in for the CPU check: this fit has 13 tf too much unless the pilot has
  // Drones Rigging V, a skill none of its items requires.
  const wrapDoctrine = (doctrine) => ({
    ...doctrine,
    defineDoctrine: (spec) => {
      const result = doctrine.defineDoctrine(spec);
      const rigging = result.pilotSkills.find((skill) => skill.name === "Drones Rigging");
      if (!rigging || rigging.level < 5) {
        throw Object.assign(new Error("NPC_DOCTRINE_CPU_EXCEEDED"),
          { data: { errorMsg: "NPC_DOCTRINE_CPU_EXCEEDED", cpuLoad: 418, cpuOutput: 405 } });
      }
      return result;
    },
  });
  const { ladders } = build({
    wrapDoctrine,
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Miner 1", [[1002, 1]])],
  });
  assert.equal(ladders.getLadder("miner", CORP_A)[0].closed, null);
  // Every fitting rigging skill is added at V.
  for (const name of ["Drones Rigging", "Launcher Rigging", "Energy Weapon Rigging", "Hybrid Weapon Rigging", "Projectile Weapon Rigging",
    "Electronic Superiority Rigging", "Armor Rigging", "Shield Rigging", "Astronautics Rigging", "Electronics Upgrades"]) {
    assert.equal(FULLY_TRAINED_EXTRA[name], 5, name);
  }
});

test("a registry that lacks one rigging skill does not close the ladder: only known names are passed", () => {
  const MISSING = "Astronautics Rigging";
  const specs = [];
  const wrapDoctrine = (doctrine) => ({
    ...doctrine,
    itemTypeIDByName: (name, context) => {
      if (name === MISSING) throw new Error(`no published item named "${name}"`);
      return doctrine.itemTypeIDByName(name, context);
    },
    // As the real implementations: an unknown extra skill name throws.
    defineDoctrine: (spec) => {
      specs.push(spec);
      if (Object.keys(spec.pilotSkills.extra || {}).includes(MISSING)) throw new Error(`no published item named "${MISSING}"`);
      return doctrine.defineDoctrine(spec);
    },
  });
  const { ladders } = build({
    wrapDoctrine,
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Miner 1", [[1002, 1]])],
  });
  assert.equal(ladders.getLadder("miner", CORP_A)[0].closed, null);
  assert.ok(specs.length >= 1);
  const { [MISSING]: _left, ...rest } = FULLY_TRAINED_EXTRA;
  for (const spec of specs) assert.deepEqual(spec.pilotSkills, { floor: 5, extra: rest });
});

test("fit advice names a rigging skill when a drone rig's CPU drawback is what is short", () => {
  const { createFitOnline } = require("../src/_secondary/playerCorporations/careers/fitOnline");
  const names = { 1210: "Drones Rigging", 3001: "Miner I" };
  // The fit uses 418 tf; the hull gives 400 tf, and 10 more per Drones Rigging level.
  const fitOnline = createFitOnline({
    buildShipResourceState: (charID, ship, options) => {
      const level = (typeID) => (options.skillMap.get(typeID) || {}).skillLevel || 0;
      return {
        cpuLoad: 418, cpuOutput: 400 + 10 * level(1210),
        powerLoad: 0, powerOutput: 100, upgradeLoad: 0, upgradeCapacity: 400,
      };
    },
  });
  const advice = createFitAdvice({
    fitOnline,
    itemTypeIDByName: (name) => Number(Object.keys(names).find((id) => names[id] === name)) || 0,
    itemNameByTypeID: (typeID) => names[typeID] || null,
  });
  const result = advice.advise({ hullTypeID: 2001, slots: [[3001, 27]], levels: new Map(), reason: "NOT_ENOUGH_CPU" });
  assert.deepEqual(result.skill, { typeID: 1210, name: "Drones Rigging", level: 2, effect: "gives 420 tf" });
});

test("a sub's plan check counts the Industrial plans too", () => {
  const fitOnline = fakeResources();
  const fittings = { [CORP_A]: { 1: fitting(1, "[Auto Corp] Hauler 1", 2001, [[3001, 27, 1], [3001, 28, 1]]) } };
  // CPU Management IV (120 tf for the two modules) is in Industrial 1 only.
  const withParent = build({
    fitOnline, fittings,
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Industrial 1", [[1004, 4]]), plan("[Auto Corp] Hauler 1", [[1002, 1]])],
  });
  assert.deepEqual(withParent.ladders.setupWarnings(CORP_A).filter((entry) => entry.kind === "FIT_WONT_ONLINE"), []);
  const without = build({
    fitOnline, fittings,
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Hauler 1", [[1002, 1]])],
  });
  const warnings = without.ladders.setupWarnings(CORP_A).filter((entry) => entry.kind === "FIT_WONT_ONLINE");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /^\[Auto Corp\] Hauler 1 needs more CPU than its skill plans give\. It uses 120 tf; a pilot trained through Hauler 1 has 100 tf\./);
  assert.match(warnings[0].fix, /^Add CPU Management IV \(gives 120 tf\) to \[Auto Corp\] Hauler 1/);
});

test("a Salvager's plan check counts the Fleet Logistics plans too", () => {
  const fitOnline = fakeResources();
  const fittings = { [CORP_A]: { 1: fitting(1, "[Auto Corp] Salvager 1", 2001, [[3001, 27, 1], [3001, 28, 1]]) } };
  // CPU Management IV (120 tf for the two modules) is in Fleet Logistics 1 only.
  const withParent = build({
    fitOnline, fittings,
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Fleet Logistics 1", [[1003, 1], [1004, 4]]), plan("[Auto Corp] Salvager 1", [[1002, 1]])],
  });
  const salvage = (warnings) => warnings.filter((entry) => entry.key === "salvage" && (entry.kind === "FIT_WONT_ONLINE" || entry.kind === "SKILL_NOT_IN_PLAN"));
  assert.deepEqual(salvage(withParent.ladders.setupWarnings(CORP_A)), []);
  // The Salvager step needs the Logistics plan's skills, as its pilots train them first.
  const [step] = withParent.ladders.getBranchLadder("salvage", CORP_A);
  assert.ok(step.requirements.some((entry) => entry.typeID === 1004 && entry.level === 4));
  const without = build({
    fitOnline, fittings,
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Salvager 1", [[1002, 1]])],
  });
  const warnings = salvage(without.ladders.setupWarnings(CORP_A)).filter((entry) => entry.kind === "FIT_WONT_ONLINE");
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /^\[Auto Corp\] Salvager 1 needs more CPU than its skill plans give\./);
});

test("a member's ladder entries carry the step, hull, fit and what closes it", () => {
  const built = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] Miner 1", []), plan("[Auto Corp] Miner 2", [])],
    noPlans: false,
  });
  const { ladders, training } = built;
  const ladder = ladders.getLadder("miner", CORP_A);
  const described = training.describe(training.seedSkills([ladder[0].requirements]), ladder);
  assert.equal(described.ladder.length, 2);
  const [one, two] = described.ladder;
  assert.deepEqual([one.step, one.fit, one.inheritedFit, one.closed], [1, "[Auto Corp] Miner 1", false, null]);
  assert.equal(typeof one.hullName, "string");
  // Step 2 has a plan and no fit of its own: it flies the fit below it.
  assert.deepEqual([two.step, two.fit, two.inheritedFit], [2, "[Auto Corp] Miner 1", true]);
  assert.equal(described.qualifiedRung.step, 2);
  assert.equal(described.nextRung, null);
});

// Hull 2001 (Venture) stands in for a Tayra and 2002 (Retriever) for a Kryos.
const HOLDS = { 2001: [{ key: "cargo", flagID: 5, m3: 7300 }], 2002: [{ key: "mineral", flagID: 136, m3: 50000 }, { key: "cargo", flagID: 5, m3: 550 }] };
const holdProfile = { holdsOf: (typeID) => HOLDS[typeID] || [] };

function haulerFits() {
  return {
    [CORP_A]: {
      1: fitting(1, "[Auto Corp] Hauler 1", 2001, VENTURE_FIT),
      6: fitting(6, "[Auto Corp] Hauler 3 Kryos", 2002, RETRIEVER_FIT),
      5: fitting(5, "[Auto Corp] Hauler 3 Tayra", 2001, VENTURE_FIT),
    },
  };
}

test("two Hauler 3 fits give two rungs with distinct ids and no DUPLICATE_FIT", () => {
  const { ladders } = build({ fittings: haulerFits(), plans: [plan("[Auto Corp] Hauler 2", [])] });
  const rungs = ladders.getBranchLadder("hauler", CORP_A);
  assert.deepEqual(rungs.map((rung) => rung.rungID), ["hauler_1_f1", "hauler_2_f1", "hauler_3_f5", "hauler_3_f6"]);
  assert.deepEqual(rungs.map((rung) => rung.index), [0, 1, 2, 2]);
  assert.deepEqual(rungs.map((rung) => rung.variantOf), [1, 2, 3, 3]);
  assert.equal(rungs[1].inheritedFit, true);
  assert.deepEqual(rungs.slice(2).map((rung) => rung.label), ["Hauler 3 Tayra", "Hauler 3 Kryos"]);
  assert.ok(rungs.every((rung) => rung.branchID === "hauler"));
  assert.deepEqual(ladders.describeSetup(CORP_A).occupations.hauler.duplicateFits, []);
  assert.equal(ladders.setupWarnings(CORP_A).some((w) => w.kind === "DUPLICATE_FIT" && w.key === "hauler"), false);
});

test("two Industrial 3 fits still give DUPLICATE_FIT", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] Industrial 1", 2001, VENTURE_FIT),
        2: fitting(2, "[Auto Corp] Industrial 2", 2001, VENTURE_FIT),
        3: fitting(3, "[Auto Corp] Industrial 3 A", 2001, VENTURE_FIT),
        4: fitting(4, "[Auto Corp] Industrial 3 B", 2002, RETRIEVER_FIT),
      },
    },
  });
  const rungs = ladders.getLadder("industrialist", CORP_A);
  assert.deepEqual(rungs.map((rung) => rung.rungID), ["industrialist_1", "industrialist_2", "industrialist_3"]);
  const dup = ladders.setupWarnings(CORP_A).filter((w) => w.kind === "DUPLICATE_FIT");
  assert.equal(dup.length, 1);
  assert.match(dup[0].message, /Two Industrial 3 fits; using the oldest/);
});

test("an empty Hauler 4 inherits both variants", () => {
  const { ladders } = build({ fittings: haulerFits(), plans: [plan("[Auto Corp] Hauler 2", []), plan("[Auto Corp] Hauler 4", [])] });
  const four = ladders.getBranchLadder("hauler", CORP_A).filter((rung) => rung.step === 4);
  assert.deepEqual(four.map((rung) => rung.rungID), ["hauler_4_f5", "hauler_4_f6"]);
  assert.ok(four.every((rung) => rung.inheritedFit && rung.index === 3));
  assert.deepEqual(four.map((rung) => rung.label), ["Hauler 4 (Venture)", "Hauler 4 (Retriever)"]);
});

test("SAME_HOLDS fires for two cargo-only hulls of one step, once, as a note", () => {
  const same = {
    [CORP_A]: {
      1: fitting(1, "[Auto Corp] Hauler 1 A", 2001, VENTURE_FIT),
      2: fitting(2, "[Auto Corp] Hauler 1 B", 2001, VENTURE_FIT),
    },
  };
  const plans = () => [plan("[Auto Corp] Hauler 2", [])];
  const same1 = (built) => built.ladders.setupWarnings(CORP_A).filter((w) => w.kind === "SAME_HOLDS");
  const warned = same1(build({ fittings: same, plans: plans(), holdProfile }));
  assert.equal(warned.length, 1);
  assert.equal(warned[0].step, 1);
  assert.equal(warned[0].info, true);
  const other = { [CORP_A]: { 1: same[CORP_A][1], 2: fitting(2, "[Auto Corp] Hauler 1 B", 2002, RETRIEVER_FIT) } };
  assert.equal(same1(build({ fittings: other, plans: plans(), holdProfile })).length, 0);
  assert.equal(same1(build({ fittings: same, plans: plans() })).length, 0);
});

test("SAME_HOLDS gives one note for three same-hold fits of a step", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] Hauler 1 A", 2001, VENTURE_FIT),
        2: fitting(2, "[Auto Corp] Hauler 1 B", 2001, VENTURE_FIT),
        3: fitting(3, "[Auto Corp] Hauler 1 C", 2001, VENTURE_FIT),
      },
    },
    plans: [plan("[Auto Corp] Hauler 2", [])],
    holdProfile,
  });
  const found = ladders.setupWarnings(CORP_A).filter((w) => w.kind === "SAME_HOLDS");
  assert.equal(found.length, 1);
  assert.equal(found[0].rungID, "hauler_1_f2");
  assert.match(found[0].message, /^Hauler 1: the \w+, the \w+ and the \w+ have the same holds \(cargo\)/);
});

test("a lone Hauler fit with no label takes its step plan's label", () => {
  const { ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Hauler 1", 2001, VENTURE_FIT) } },
    plans: [plan("[Auto Corp] Hauler 1 Basics", [])],
  });
  const rungs = ladders.getBranchLadder("hauler", CORP_A);
  assert.equal(rungs.length, 1);
  assert.equal(rungs[0].label, "Hauler 1 Basics");
});

test("SKILL_NOT_IN_PLAN runs per variant", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] Hauler 1 A", 2001, VENTURE_FIT),
        2: fitting(2, "[Auto Corp] Hauler 1 B", 2002, RETRIEVER_FIT),
      },
    },
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Hauler 1", [[1002, 1], [1003, 3], [1007, 1]])],
  });
  const found = ladders.setupWarnings(CORP_A).filter((w) => w.kind === "SKILL_NOT_IN_PLAN" && w.key === "hauler");
  assert.equal(found.length, 1);
  assert.match(found[0].message, /^Hauler 1 \(Retriever\) needs .*Mining Barge I/);
});

test("stepsOf groups rungs by step", () => {
  const groups = stepsOf([{ step: 1 }, { step: 2 }, { step: 2 }, { index: 2 }]);
  assert.deepEqual(groups.map((g) => g.step), [1, 2, 3]);
  assert.deepEqual(groups.map((g) => g.rungs.length), [1, 2, 1]);
});

test("the Ladders page lists each Hauler variant's holds", () => {
  const { ladders } = build({ fittings: haulerFits(), plans: [plan("[Auto Corp] Hauler 2", [])], holdProfile });
  const industrial = ladders.describeCareers(CORP_A).find((career) => career.role === "industrialist");
  const hauler = industrial.subs.find((sub) => sub.key === "hauler");
  assert.equal(hauler.variants, true);
  const byRung = Object.fromEntries(hauler.ladder.map((rung) => [rung.rungID, rung]));
  assert.equal(byRung.hauler_3_f6.holds, "mineral 50,000, cargo 550");
  assert.equal(byRung.hauler_3_f5.holds, "cargo 7,300");
  const miner = ladders.describeCareers(CORP_A).find((career) => career.role === "miner");
  assert.ok(miner.ladder.every((rung) => !("holds" in rung)));
});

test("branchesFor lists second-ship subs and a Hauler pilot's own sub", () => {
  const { ladders } = build({ fittings: haulerFits(), plans: [plan("[Auto Corp] Hauler 2", [])] });
  assert.deepEqual(ladders.branchesFor({ careerRole: "industrialist", subOccupation: "hauler" }), ["hauler"]);
  assert.deepEqual(ladders.branchesFor({ careerRole: "industrialist", subOccupation: "trader" }), []);
  assert.deepEqual(ladders.branchesFor({ careerRole: "logistics" }), ["salvage"]);
  assert.deepEqual(ladders.branchesFor({}), []);
});

test("a Hauler pilot is warned about its Hauler ship, never its Industrial one", () => {
  const { ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Industrial 1", 2001, VENTURE_FIT) } },
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Hauler 1", [])],
  });
  const member = { characterID: 9000004, corporationID: CORP_A, careerRole: "industrialist", subOccupation: "hauler" };
  const warnings = ladders.careerWarnings(member, {});
  assert.deepEqual(warnings.map((warning) => warning.kind), ["NO_FIT"]);
  assert.equal(warnings[0].message, "Wants a Hauler ship, no [Auto Corp] Hauler 1 fit saved");
  // A Trader pilot of the same corp still hears about its Industrial ship.
  const trader = { ...member, subOccupation: "trader" };
  assert.ok(ladders.careerWarnings(trader, {}).some((warning) => warning.kind === "SKILL_NOT_IN_PLAN"));
});

test("a Hauler pilot with no Industrial ladder is not told it has no ladder", () => {
  const { ladders } = build({ fittings: { [CORP_A]: {} }, plans: [plan("[Auto Corp] Hauler 1", [])] });
  const member = { characterID: 9000004, corporationID: CORP_A, careerRole: "industrialist", subOccupation: "hauler" };
  assert.deepEqual(ladders.getLadder("industrialist", CORP_A), []);
  const warnings = ladders.careerWarnings(member, {});
  assert.deepEqual(warnings.map((warning) => warning.kind), ["NO_FIT"]);
  assert.equal(warnings[0].branchID, "hauler");
  assert.deepEqual(ladders.careerWarnings({ ...member, subOccupation: "trader" }, {}).map((warning) => warning.kind), ["NO_STEPS"]);
});

// ---- Miner variants (ice and gas mining, step 3): a Miner step may have several fits ----

test("a Miner step with one fit is one rung as before: miner_N, no variantOf", () => {
  const { ladders } = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] Miner 1", 2001, VENTURE_FIT), 2: fitting(2, "[Auto Corp] Miner 2", 2002, RETRIEVER_FIT) } },
    plans: [plan("[Auto Corp] Miner 3", [])],
  });
  const rungs = ladders.getLadder("miner", CORP_A);
  assert.deepEqual(rungs.map((rung) => rung.rungID), ["miner_1", "miner_2", "miner_3"]);
  assert.ok(rungs.every((rung) => !("variantOf" in rung)));
  assert.deepEqual(rungs.map((rung) => rung.label), ["Miner 1 (Venture)", "Miner 2 (Retriever)", "Miner 3 (Retriever)"]);
  assert.equal(rungs[2].inheritedFit, true);
});

test("a Miner step with several fits gives one rung per fit; an empty step above carries them all", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] Miner 1", 2001, VENTURE_FIT),
        6: fitting(6, "[Auto Corp] Miner 2 Ice", 2002, RETRIEVER_FIT),
        5: fitting(5, "[Auto Corp] Miner 2", 2002, RETRIEVER_FIT),
      },
    },
    plans: [plan("[Auto Corp] Miner 3", [])],
  });
  const rungs = ladders.getLadder("miner", CORP_A);
  assert.deepEqual(rungs.map((rung) => rung.rungID), ["miner_1", "miner_2_f5", "miner_2_f6", "miner_3_f5", "miner_3_f6"]);
  assert.deepEqual(rungs.map((rung) => rung.index), [0, 1, 1, 2, 2]);
  assert.deepEqual(rungs.map((rung) => rung.variantOf || null), [null, 2, 2, 3, 3]);
  assert.deepEqual(rungs.map((rung) => rung.label), ["Miner 1 (Venture)", "Miner 2 (Retriever)", "Miner 2 Ice", "Miner 3 (Retriever)", "Miner 3 (Retriever)"]);
  assert.ok(rungs.slice(3).every((rung) => rung.inheritedFit));
  // Variants are not duplicates, and two Retrievers that mine different things are not a mistake.
  assert.deepEqual(ladders.describeSetup(CORP_A).occupations.miner.duplicateFits, []);
  const kinds = ladders.setupWarnings(CORP_A).filter((w) => w.key === "miner").map((w) => w.kind);
  assert.ok(!kinds.includes("DUPLICATE_FIT") && !kinds.includes("SAME_HOLDS"));
  // Each variant fit has its own doctrine.
  const ids = ladders.listHullDoctrines(CORP_A).filter((entry) => entry.careerRole === "miner").map((entry) => entry.rungID);
  assert.deepEqual(ids, ["miner_1", "miner_2_f5", "miner_2_f6", "miner_3_f5", "miner_3_f6"]);
});

// Fake module families: 3002 an ore strip miner, 3005 an ice harvester.
const MINES_BY_MODULE = { 3001: "ore", 3002: "ore", 3005: "ice" };
const fakeMinesOf = ({ modules }) => new Set((modules || []).map((m) => MINES_BY_MODULE[m.typeID]).filter(Boolean));
const RETRIEVER_ICE_FIT = [[3005, 27, 1]];

test("SAME_MINES notes two Miner fits of one step that mine the same, never different ones", () => {
  const twoOre = build({
    fittings: { [CORP_A]: {
      5: fitting(5, "[Auto Corp] Miner 1", 2002, RETRIEVER_FIT),
      6: fitting(6, "[Auto Corp] Miner 1 B", 2002, RETRIEVER_FIT),
    } },
    plans: [plan("[Auto Corp] Miner 2", [])],
    minesOf: fakeMinesOf,
  });
  const found = twoOre.ladders.setupWarnings(CORP_A).filter((w) => w.kind === "SAME_MINES");
  assert.equal(found.length, 1);
  assert.equal(found[0].info, true);
  assert.equal(found[0].step, 1);
  assert.match(found[0].message, /Miner 1: the .* and the .* both mine ore; one is probably a mistake/);
  const oreAndIce = build({
    fittings: { [CORP_A]: {
      5: fitting(5, "[Auto Corp] Miner 1", 2002, RETRIEVER_FIT),
      6: fitting(6, "[Auto Corp] Miner 1 Ice", 2002, RETRIEVER_ICE_FIT),
    } },
    plans: [plan("[Auto Corp] Miner 2", [])],
    minesOf: fakeMinesOf,
  });
  assert.equal(oreAndIce.ladders.setupWarnings(CORP_A).filter((w) => w.kind === "SAME_MINES").length, 0);
  // The window's career row: one line per fit, each saying what it mines.
  const miner = oreAndIce.ladders.describeCareers(CORP_A).find((career) => career.role === "miner");
  assert.equal(miner.variants, true);
  assert.deepEqual(miner.ladder.filter((rung) => rung.step === 1).map((rung) => rung.mines), ["mines ore", "mines ice"]);
  // Without minesOf (eve.js check unavailable): no note, no text.
  const plain = build({ fittings: { [CORP_A]: { 5: fitting(5, "[Auto Corp] Miner 1", 2002, RETRIEVER_FIT), 6: fitting(6, "[Auto Corp] Miner 1 B", 2002, RETRIEVER_FIT) } } });
  assert.equal(plain.ladders.setupWarnings(CORP_A).filter((w) => w.kind === "SAME_MINES").length, 0);
  assert.ok(plain.ladders.describeCareers(CORP_A).find((c) => c.role === "miner").ladder.every((rung) => !("mines" in rung)));
});

test("a single Miner fit after a step with several is one rung again", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] Miner 1 Ore", 2001, VENTURE_FIT),
        2: fitting(2, "[Auto Corp] Miner 1 Gas", 2001, VENTURE_FIT),
        3: fitting(3, "[Auto Corp] Miner 2", 2002, RETRIEVER_FIT),
      },
    },
  });
  assert.deepEqual(ladders.getLadder("miner", CORP_A).map((rung) => rung.rungID), ["miner_1_f1", "miner_1_f2", "miner_2"]);
});

test("SKILL_NOT_IN_PLAN names the Miner variant whose fit needs the skill", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] Miner 1", 2001, VENTURE_FIT),
        2: fitting(2, "[Auto Corp] Miner 1 Barge", 2002, RETRIEVER_FIT),
      },
    },
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] Miner 1", [[1002, 1], [1003, 3], [1007, 1]])],
  });
  const found = ladders.setupWarnings(CORP_A).filter((w) => w.kind === "SKILL_NOT_IN_PLAN" && w.key === "miner");
  assert.equal(found.length, 1);
  assert.equal(found[0].rungID, "miner_1_f2");
  assert.match(found[0].message, /^Miner 1 \(Retriever\) needs .*Mining Barge I/);
});

test("the PI ship types are the hulls of the corp's PI fits", () => {
  const { ladders } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] PI 1", 2001, [[3001, 27, 1]]),
        2: fitting(2, "[Auto Corp] PI 2", 2002, [[3001, 27, 1]]),
      },
      [CORP_B]: {},
    },
    plans: [plan("[Auto Corp] PI 1", [[1006, 1]])],
  });
  assert.deepEqual([...ladders.piHullTypeIDs(CORP_A)].sort(), [2001, 2002]);
  assert.deepEqual([...ladders.piHullTypeIDs(CORP_B)], []);
  assert.deepEqual([...ladders.piHullTypeIDs(0)], []);
});

test("PI phase 5: the PI ship is a branch of PI pilots only, one step per [Auto Corp] PI N fit", () => {
  const { ladders, training } = build({
    fittings: {
      [CORP_A]: {
        1: fitting(1, "[Auto Corp] PI 1", 2001, [[3001, 27, 1]]),
        2: fitting(2, "[Auto Corp] PI 2", 2002, [[3001, 27, 1]]),
      },
    },
    plans: [plan("[Auto Corp] All 1", [[1001, 1]]), plan("[Auto Corp] PI 1", [[1006, 1]]), plan("[Auto Corp] PI 2", [[1007, 1]])],
  });
  const member = { characterID: 9000001, corporationID: CORP_A, careerRole: "miner" };
  const lv = (levels) => training.seedSkills([Object.entries(levels).map(([typeID, level]) => ({ typeID: Number(typeID), level }))]);
  const pilot = lv({ 1001: 1, 1006: 1 });
  // Not a PI branch without skills, nor for a member who is not a PI pilot
  // (the Mining Logistics second ship is always a miner's branch, item 87 A2).
  assert.deepEqual(ladders.branchesFor(member), ["miningCommand"]);
  assert.deepEqual(ladders.branchesFor(member, lv({ 1001: 1 })), ["miningCommand"]);
  assert.deepEqual(ladders.branchesFor(member, pilot), ["miningCommand", "pi"]);
  assert.deepEqual(ladders.branchesFor({ ...member, careerRole: "logistics" }, pilot), ["salvage", "pi"]);
  assert.equal(ladders.branchWord("pi"), "PI");
  const rungs = ladders.getBranchLadder("pi", CORP_A);
  assert.deepEqual(rungs.map((rung) => [rung.rungID, rung.branchID, rung.hullTypeID]), [["pi_1", "pi", 2001], ["pi_2", "pi", 2002]]);
  // Step 2 needs PI 1's and PI 2's skills (and All's) on top of the hull's.
  assert.deepEqual(rungs[1].requirements.filter((entry) => [1001, 1006, 1007].includes(entry.typeID)).map((entry) => entry.typeID).sort(), [1001, 1006, 1007]);
  assert.deepEqual(ladders.getBranchLadder("pi", CORP_B), []);
});

// E scout role fix: the corp career doctrine of a ladder step goes through the REAL shared doctrine validation
// (doctrineAuthoring.defineDoctrine's fleet-field check); the fake doctrine of these tests never saw it, so the
// Scout step ("fleetRole: scout" is an op slot role, not a doctrine role) was refused on a real world.
test("Scout and Tackle ladder steps author through the real doctrine validation; Scout is not refused", () => {
  const author = require("../src/space/npc/governance/doctrineAuthoring");
  const { DOCTRINE_FLEET_ROLES } = require("../src/_secondary/playerCorporations/careers/occupations");
  assert.deepEqual([...DOCTRINE_FLEET_ROLES], [...author.FLEET_ROLE_VALUES], "the corp side list is the shared validator's list");
  // The validator must bite: an unknown role is refused with its reason.
  assert.throws(() => author.defineDoctrine({ doctrineID: "probe", fleetRole: "scout" }), (e) => e.details && e.details.reason === "UNKNOWN_FLEET_ROLE" || /not one of/.test(e.message));
  const seen = [];
  const wrapDoctrine = (lite) => Object.freeze({
    ...lite,
    defineDoctrine: (spec) => {
      seen.push({ doctrineID: spec.doctrineID, fleetRole: spec.fleetRole });
      // Real validation of the fleet fields (runs before the item registry is consulted when there is none).
      if (spec.fleetRole !== undefined) author.defineDoctrine({ doctrineID: spec.doctrineID, fleetRole: spec.fleetRole });
      return lite.defineDoctrine(spec);
    },
  });
  const { ladders, fits } = build({
    wrapDoctrine,
    fittings: { [CORP_A]: {
      1: fitting(1, "[Auto Corp] Tackle 1", 2001, VENTURE_FIT),
      2: fitting(2, "[Auto Corp] Scout 1", 2001, VENTURE_FIT),
    } },
  });
  ladders.getLadder("combat", CORP_A);
  const scout = seen.find((entry) => /_scout_1_/.test(entry.doctrineID));
  const tackle = seen.find((entry) => /_tackle_1_/.test(entry.doctrineID));
  assert.ok(scout && tackle, "both steps reached the doctrine authoring: " + JSON.stringify(seen));
  assert.equal(scout.fleetRole, undefined, "Scout carries no doctrine role (its op slot role stays on the sub)");
  assert.equal(tackle.fleetRole, "tackle");
  const branches = ladders.listBranches("combat");
  assert.ok(branches.includes("scout") && branches.includes("tackle"));
  for (const key of ["scout", "tackle"]) {
    const rungs = ladders.getBranchLadder(key, CORP_A);
    assert.ok(rungs.length > 0, `${key} ladder has a rung`);
    assert.equal(rungs[0].closed || null, null, `${key} step 1 is not refused: ${JSON.stringify(rungs[0].closed)}`);
  }
  void fits;
});

// Owner playtest 15 Dec, item 3: describeLadderSetup always carries a PI row.
test("the PI row: blocked with its reason, none without pilots, running with last and next pickup", () => {
  const summary = { planets: [
    { pilot: "Ann", name: "Sky I", flying: false, nextPickupAt: 5000, last: { at: 1000, carried: 20, tax: 3 } },
    { pilot: "Bob", name: "Sky II", flying: false, nextPickupAt: 9000, last: { at: 2000, carried: 7, tax: 0 } },
  ], trips: [], notes: [] };
  const blocked = build({ plans: [plan("[Auto Corp] PI 1", [[1006, 1]])] });
  const row = blocked.ladders.describeLadderSetup(CORP_A, { piPilots: [{ name: "Ann", step: 2 }], piSummary: summary, now: 4000 }).piRow;
  assert.equal(row.state, "blocked");
  assert.match(row.reason, /No \[Auto Corp\] PI 1 fit/);
  assert.deepEqual(row.pilots, [{ name: "Ann", step: 2 }]);
  assert.deepEqual(row.last, { at: 2000, carried: 7, tax: 0, pilot: "Bob", planet: "Sky II" });
  assert.deepEqual(row.next, { at: 5000, pilot: "Ann", planet: "Sky I", due: false });
  const overdue = blocked.ladders.describeLadderSetup(CORP_A, { piPilots: [{ name: "Ann", step: 2 }], piSummary: summary, now: 6000 }).piRow;
  assert.equal(overdue.next.due, true);

  const noPlan = build({ plans: [plan("[Auto Corp] All 1", [[1001, 1]])] }).ladders.describeLadderSetup(CORP_A).piRow;
  assert.equal(noPlan.state, "blocked", "no PI plan is a blocker with its reason");
  assert.match(noPlan.reason, /No \[Auto Corp\] PI 1 plan/);
  assert.deepEqual(noPlan.pilots, []);
  assert.equal(noPlan.last, null);
  assert.equal(noPlan.next, null);

  const fine = build({
    fittings: { [CORP_A]: { 1: fitting(1, "[Auto Corp] PI 1", 2001, [[3001, 27, 1]]) } },
    plans: [plan("[Auto Corp] PI 1", [[1006, 1]])],
  });
  const idle = fine.ladders.describeLadderSetup(CORP_A, { piSummary: { planets: [], trips: [], notes: [] } }).piRow;
  assert.equal(idle.state, "none");
  assert.equal(idle.reason, null);
  const live = fine.ladders.describeLadderSetup(CORP_A, { piPilots: [{ name: "Ann", step: 1 }], piSummary: summary, now: 4000 });
  assert.equal(live.piLine, null);
  assert.equal(live.piRow.state, "running");
  assert.equal(live.piRow.reason, null);
  assert.deepEqual(live.piRow.pilots, [{ name: "Ann", step: 1 }]);
  assert.equal(live.piRow.next.planet, "Sky I");
});
