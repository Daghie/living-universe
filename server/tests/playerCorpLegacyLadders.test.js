"use strict";

require("./helpers/testEnv")();

// The upgrade into Dynamic Corp (#485 review H2): a corp that already had
// members keeps its v0.3.2 ladders, written once as its own [Auto Corp]
// fits and plans (careers/legacyLadders), and a member with nothing to train
// keeps its training time instead of losing it (playerCorpTraining settle).
// A small fake item world stands in for eve.js, as in playerCorpCareers.test.js.

const test = require("node:test");
const assert = require("node:assert/strict");

const { COMMON_PILOT_SKILL_LEVELS, createDoctrineLite } = require("../src/_secondary/playerCorporations/adapters/doctrineLite");
const { createSkillTraining } = require("../src/_secondary/playerCorporations/playerCorpTraining");
const { createAutoCorpFits } = require("../src/_secondary/playerCorporations/careers/autoCorpFits");
const { createCorpLadders, rungOfHull } = require("../src/_secondary/playerCorporations/careers/corpLadders");
const { createCorpSkillPlans } = require("../src/_secondary/playerCorporations/careers/corpSkillPlans");
const { LEGACY_STEPS, createLegacyLadders } = require("../src/_secondary/playerCorporations/careers/legacyLadders");
const { withMergedSub } = require("../src/_secondary/playerCorporations/playerCorpMemberService");

const SKILL = 16;
const SHIP = 6;
const MODULE = 7;
const CHARGE = 8;
const OLD_CORP = 98000001;
const NEW_CORP = 98000002;
const CEO = 90000001;
const DAY_MS = 24 * 3600 * 1000;

// Every name the v0.3.2 ladders use, plus the common pilot skills. Each hull
// and module needs one skill of its own, so a step's plan is never empty.
const TYPES = {};
const BY_NAME = {};
function add(name, categoryID, requires = []) {
  const typeID = 1000 + Object.keys(TYPES).length;
  TYPES[typeID] = { name, categoryID, rank: 1, requires };
  BY_NAME[name] = typeID;
  return typeID;
}
for (const name of Object.keys(COMMON_PILOT_SKILL_LEVELS)) add(name, SKILL);
for (const name of ["Mining Barge", "Industry", "Mass Production", "Advanced Industry", "Advanced Mass Production"]) add(name, SKILL);
for (const specs of Object.values(LEGACY_STEPS)) {
  for (const spec of specs) {
    if (!spec.hull) continue;
    if (!BY_NAME[spec.hull]) add(spec.hull, SHIP, [[add(`${spec.hull} Skill`, SKILL), 1]]);
    for (const entry of spec.modules) {
      const name = entry.replace(/\s*x\d+$/, "");
      if (!BY_NAME[name]) add(name, MODULE, [[add(`${name} Skill`, SKILL), 1]]);
    }
    for (const entry of Object.values(spec.charges || {})) {
      const name = entry.replace(/\s*x\d+$/, "");
      if (!BY_NAME[name]) add(name, CHARGE);
    }
  }
}

function fakeWorld() {
  const itemTypeRegistry = {
    listItemTypes: () => Object.entries(TYPES).map(([typeID, row]) => ({ typeID: Number(typeID), name: row.name, published: true })),
    resolveItemByTypeID: (typeID) => {
      const row = TYPES[typeID];
      return row ? { typeID: Number(typeID), name: row.name, categoryID: row.categoryID, groupID: 0 } : null;
    },
  };
  const liveFittingState = {
    getRequiredSkillRequirements: (typeID) => ((TYPES[typeID] && TYPES[typeID].requires) || [])
      .map(([skillTypeID, level]) => ({ skillTypeID, level })),
    getTypeAttributeValue: (typeID, name) => (name === "skillTimeConstant" ? 1 : 0),
    getTypeDogmaAttributes: () => ({}),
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

// What one world keeps across starts: the corp's fittings and plans, and the
// careers table.
function savedWorld() {
  return { fittings: {}, plans: {}, careers: {}, nextFittingID: 1 };
}

// One server start over a saved world.
function start(saved, options = {}) {
  const world = fakeWorld();
  const fits = createAutoCorpFits({
    getOwnerFittings: (ownerID) => saved.fittings[ownerID] || {},
    resolveItem: (typeID) => world.itemTypeRegistry.resolveItemByTypeID(typeID),
    refreshMs: 0,
  });
  const createCorpPlan = (corporationID, plan) => {
    const list = saved.plans[corporationID] || (saved.plans[corporationID] = []);
    if (options.planLimit && (!options.limitCorp || options.limitCorp === corporationID) && list.length >= options.planLimit) throw new Error("capacity");
    const record = { name: plan.name, requirements: plan.requirements.map(([typeID, level]) => ({ typeID, level })) };
    list.push(record);
    return record;
  };
  const repo = {
    read: (key) => saved.careers[key] || null,
    write: (key, value) => { if (options.order) options.order.push(`stamp:${JSON.stringify(Object.values(value.corps || {}).map((corp) => corp.done))}`); saved.careers[key] = value; return { success: true }; },
  };
  const plans = createCorpSkillPlans({
    listCorpPlans: (corporationID) => saved.plans[corporationID] || [],
    createCorpPlan,
    repo,
    refreshMs: 0,
  });
  const saveFitting = (ownerID, fitting) => {
    if (options.killAfterFits && Object.keys(saved.fittings[ownerID] || {}).length >= options.killAfterFits) throw new Error("killed");
    const fittingID = saved.nextFittingID++;
    saved.fittings[ownerID] = { ...(saved.fittings[ownerID] || {}), [fittingID]: { fittingID, ...fitting } };
    return { success: true, data: { fittingID } };
  };
  // Every module takes the next free high slot (27..34), as the engine would.
  const slotFlagFor = (shipTypeID, fitted) => {
    const used = new Set(fitted.map((entry) => entry.flagID));
    for (let flagID = 27; flagID <= 34; flagID += 1) if (!used.has(flagID)) return flagID;
    return null;
  };
  const legacy = createLegacyLadders({ doctrine: world.doctrine, saveFitting, slotFlagFor, fits, plans, createCorpPlan, repo,
    ...(options.durable ? { durable: options.durable } : {}) });
  const corporations = {
    [OLD_CORP]: { corporationID: OLD_CORP, ceoID: CEO, isNPC: false },
    [NEW_CORP]: { corporationID: NEW_CORP, ceoID: CEO + 1, isNPC: false },
  };
  const ladders = createCorpLadders({
    doctrineAuthoring: world.doctrine,
    fits,
    plans,
    training: world.training,
    getCorporationRecord: (id) => corporations[id] || null,
  });
  return { ...world, fits, plans, legacy, ladders };
}

const typeIDOf = (name) => BY_NAME[name];
const hullsOf = (ladder) => ladder.map((rung) => rung.hullName);

test("a corp with members keeps its old ladders as [Auto Corp] fits and plans, every step open", () => {
  const saved = savedWorld();
  const { legacy, ladders } = start(saved);
  const stamp = legacy.seedExisting([OLD_CORP]);
  assert.equal(stamp.schemaVersion, 1);
  assert.equal(stamp.corps[OLD_CORP].done, true);
  assert.equal(stamp.corps[OLD_CORP].refused, undefined);

  assert.deepEqual(hullsOf(ladders.getLadder("miner", OLD_CORP)), ["Venture", "Retriever", "Covetor", "Hulk"]);
  assert.deepEqual(hullsOf(ladders.getLadder("combat", OLD_CORP)), ["Merlin", "Cormorant", "Caracal", "Drake", "Raven"]);
  assert.deepEqual(hullsOf(ladders.getLadder("logistics", OLD_CORP)), ["Bantam", "Osprey"]);
  assert.deepEqual(hullsOf(ladders.getLadder("explorer", OLD_CORP)), ["Heron", "Buzzard"]);
  // Old haulers are industrialists now and fly the Hauler steps.
  assert.deepEqual(hullsOf(ladders.getBranchLadder("hauler", OLD_CORP)), ["Badger", "Bustard", "Charon"]);
  for (const career of ["miner", "combat", "logistics", "explorer"]) {
    for (const rung of ladders.getLadder(career, OLD_CORP)) assert.equal(rung.closed, null, `${rung.rungID} is open`);
  }
  // A combat step's fit keeps its ammo: 3 blasters x 100 rounds.
  const merlin = saved.fittings[OLD_CORP][Object.keys(saved.fittings[OLD_CORP])
    .find((id) => saved.fittings[OLD_CORP][id].name === "[Auto Corp] Combat 1")];
  assert.deepEqual(merlin.fitData.filter(([, flagID]) => flagID === 5), [[typeIDOf("Antimatter Charge S"), 5, 300]]);
  // Ops are crewed from the steps' doctrines.
  assert.ok(ladders.getLadder("combat", OLD_CORP).every((rung) => rung.doctrineID));
});

test("a member already in a Hulk stays on the Hulk step, not sent back to the Venture", () => {
  const saved = savedWorld();
  const { legacy, ladders } = start(saved);
  legacy.seedExisting([OLD_CORP]);
  const ladder = ladders.getLadder("miner", OLD_CORP);
  const rung = rungOfHull(ladder, { typeID: typeIDOf("Hulk") });
  assert.equal(rung.step, 4);
});

test("members train the old rung skills: the Covetor step still asks Mining Barge V", () => {
  const saved = savedWorld();
  const { legacy, ladders, training } = start(saved);
  legacy.seedExisting([OLD_CORP]);
  const member = { characterID: 9000001, corporationID: OLD_CORP, careerRole: "miner" };
  const covetor = ladders.getLadder("miner", OLD_CORP)[2];
  assert.ok(covetor.requirements.some((entry) => entry.typeID === typeIDOf("Mining Barge") && entry.level === 5));
  const settled = training.settle({}, 0, ladders.getLadder("miner", OLD_CORP), 365 * DAY_MS,
    (skills) => ladders.trainingPlan(member, skills));
  assert.ok(training.levelOf(settled.skills, typeIDOf("Venture Skill")) >= 1, "the first step's hull skill trained");
  // An old hauler, now an industrialist, trains the old industrial skills.
  const hauler = { characterID: 9000002, corporationID: OLD_CORP, careerRole: "hauler", subOccupation: "hauler" };
  const entries = ladders.trainingPlan(hauler, {});
  assert.ok(entries.some((entry) => entry.typeID === typeIDOf("Industry")));
  assert.ok(entries.some((entry) => entry.typeID === typeIDOf("Badger Skill")));
});

test("once per world: a later corp and a CEO's own steps are left alone", () => {
  const saved = savedWorld();
  // The CEO already saved a Miner 1 plan of their own.
  saved.plans[OLD_CORP] = [{ name: "[Auto Corp] Miner 1", requirements: [{ typeID: typeIDOf("Mining Barge"), level: 1 }] }];
  const first = start(saved);
  first.legacy.seedExisting([OLD_CORP]);
  const mine = saved.plans[OLD_CORP].filter((entry) => /Miner 1$/.test(entry.name));
  assert.equal(mine.length, 1);
  assert.deepEqual(mine[0].requirements, [{ typeID: typeIDOf("Mining Barge"), level: 1 }]);
  const counts = { plans: saved.plans[OLD_CORP].length, fits: Object.keys(saved.fittings[OLD_CORP]).length };

  // The next start: nothing again, not even for a corp founded since.
  const second = start(saved);
  assert.equal(second.legacy.seedExisting([OLD_CORP, NEW_CORP]), null);
  assert.equal(saved.plans[OLD_CORP].length, counts.plans);
  assert.equal(Object.keys(saved.fittings[OLD_CORP]).length, counts.fits);
  assert.equal(saved.plans[NEW_CORP], undefined);
  assert.equal(second.ladders.getLadder("miner", NEW_CORP).filter((rung) => !rung.closed).length, 0);
});

test("a corp refused at its plan limit stays pending and only it is retried on the next start", () => {
  const saved = savedWorld();
  const first = start(saved, { planLimit: 5, limitCorp: OLD_CORP });
  const stamp = first.legacy.seedExisting([OLD_CORP, NEW_CORP]);
  assert.equal(stamp.corps[OLD_CORP].done, false);
  assert.ok(stamp.corps[OLD_CORP].refused.length > 0);
  assert.equal(stamp.corps[NEW_CORP].done, true);
  const other = { plans: saved.plans[NEW_CORP].length, fits: Object.keys(saved.fittings[NEW_CORP]).length, atMs: stamp.corps[NEW_CORP].atMs };
  // The next start (room made): only the refused corp, only what is missing, then done.
  const second = start(saved);
  const again = second.legacy.seedExisting([]);
  assert.equal(again.corps[OLD_CORP].done, true);
  assert.equal(again.corps[NEW_CORP].atMs, other.atMs, "the finished corp is not tried again");
  assert.equal(saved.plans[NEW_CORP].length, other.plans);
  assert.equal(Object.keys(saved.fittings[NEW_CORP]).length, other.fits);
  const names = saved.plans[OLD_CORP].map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, "no plan twice");
  assert.equal(start(saved).legacy.seedExisting([]), null);
});

test("a start killed mid-seed writes nothing twice and finishes on the next start", () => {
  const saved = savedWorld();
  const first = start(saved, { killAfterFits: 3 });
  assert.throws(() => first.legacy.seedExisting([OLD_CORP]), /killed/);
  assert.equal(Object.keys(saved.fittings[OLD_CORP]).length, 3);
  const second = start(saved);
  assert.equal(second.legacy.seedExisting([]).corps[OLD_CORP].done, true);
  const fitNames = Object.values(saved.fittings[OLD_CORP]).map((entry) => entry.name);
  assert.equal(new Set(fitNames).size, fitNames.length, "no fit twice");
  const names = saved.plans[OLD_CORP].map((entry) => entry.name);
  assert.equal(new Set(names).size, names.length, "no plan twice");
  assert.deepEqual(hullsOf(second.ladders.getLadder("miner", OLD_CORP)), ["Venture", "Retriever", "Covetor", "Hulk"]);
});

test("a corp is stamped done only after its fits and plans are on disk", () => {
  const saved = savedWorld();
  const order = [];
  let flushOk = false;
  const durable = () => { order.push("flush"); return { success: flushOk, errorMsg: "busy" }; };
  const first = start(saved, { durable, order }).legacy.seedExisting([OLD_CORP]);
  assert.equal(first.corps[OLD_CORP].done, false, "not on disk: not done");
  assert.deepEqual(order, ["stamp:[false]", "flush", "stamp:[false]"]);
  flushOk = true;
  order.length = 0;
  const second = start(saved, { durable, order }).legacy.seedExisting([]);
  assert.equal(second.corps[OLD_CORP].done, true);
  assert.deepEqual(order, ["flush", "stamp:[true]"], "the flush comes before the done stamp");
  const fitNames = Object.values(saved.fittings[OLD_CORP]).map((entry) => entry.name);
  assert.equal(new Set(fitNames).size, fitNames.length, "no fit twice");
});

test("a stored hauler keeps hauling as its Hauler sub, never handed Trader or Scientist", () => {
  const hauler = { characterID: 1, corporationID: OLD_CORP, careerRole: "hauler" };
  assert.equal(withMergedSub(hauler).subOccupation, "hauler");
  // Three old haulers: all three on Hauler, none spread by head count.
  const three = [1, 2, 3].map((characterID) => withMergedSub({ characterID, corporationID: OLD_CORP, careerRole: "hauler" }));
  assert.deepEqual(three.map((member) => member.subOccupation), ["hauler", "hauler", "hauler"]);
  const { pickSubOccupation } = require("../src/_secondary/playerCorporations/careers/occupations");
  assert.equal(pickSubOccupation("industrialist", three[2].subOccupation, { hauler: 2 }), "hauler", "kept as valid when subs are picked");
  // A sub already set, and other careers, are left as they are.
  const trader = { ...hauler, subOccupation: "trader" };
  assert.equal(withMergedSub(trader), trader);
  const miner = { characterID: 2, corporationID: OLD_CORP, careerRole: "miner" };
  assert.equal(withMergedSub(miner), miner);
});

test("with no ladder and no plan the training clock waits instead of running out", () => {
  const { training } = start(savedWorld());
  const settled = training.settle({}, 1_000, [], 10 * DAY_MS, () => null);
  assert.equal(settled.trainedThroughMs, 1_000);
  assert.deepEqual(settled.skills, {});
});
