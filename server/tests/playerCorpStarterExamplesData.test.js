"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? require("./helpers/referenceData").requireTables(["typeDogma", "skillTypes", "industryBlueprints"]) : reference.reason;
const gameStore = require("../src/gameStore");
const fitting = require("../src/services/fitting/liveFittingState");
const registry = require("../src/services/inventory/itemTypeRegistry");
const fittingStore = require("../src/_secondary/fitting/fittingStore");
const planState = require("../src/services/skills/plans/corpSkillPlanState");
const blueprintData = require("../src/services/industry/industryStaticData");
const author = require("../src/space/npc/governance/doctrineAuthoring");
const { createDoctrineLite } = require("../src/_secondary/playerCorporations/adapters/doctrineLite");
const { createSkillTraining } = require("../src/_secondary/playerCorporations/playerCorpTraining");
const { createAutoCorpFits } = require("../src/_secondary/playerCorporations/careers/autoCorpFits");
const { createCorpSkillPlans } = require("../src/_secondary/playerCorporations/careers/corpSkillPlans");
const { createStarterExamples, STARTER_STEPS } = require("../src/_secondary/playerCorporations/careers/starterExamples");
const { createCorpLadders } = require("../src/_secondary/playerCorporations/careers/corpLadders");
const { createFitOnline } = require("../src/_secondary/playerCorporations/careers/fitOnline");

const CORP = 98010001;
const CEO = 140100001;

function setup(realDoctrine = false) {
  const doctrine = realDoctrine ? author : createDoctrineLite({ itemTypeRegistry: registry, liveFittingState: fitting });
  const training = createSkillTraining({ skillTrainingMath: require("../src/services/skills/training/skillTrainingMath"), liveFittingState: fitting });
  const fits = createAutoCorpFits({ getOwnerFittings: fittingStore.getOwnerFittings, resolveItem: registry.resolveItemByTypeID, typeAttributes: fitting.getTypeDogmaAttributes, refreshMs: 0 });
  const writer = createStarterExamples({
    doctrine, training, fits,
    getOwnerFittings: fittingStore.getOwnerFittings,
    saveFitting: (corpID, fit) => fittingStore.saveFitting(corpID, fit, "corporation"),
    listCorpPlans: planState.listCorpPlans, createCorpPlan: planState.createCorpPlan,
    slotFlagFor: (typeID, fitted, moduleTypeID) => fitting.selectAutoFitFlagForType({ typeID }, fitted, moduleTypeID),
    durable: () => gameStore.flushTablesSync(["savedFittings", "corpSkillPlans"]),
  });
  gameStore.ensureTable("playerCorpCareers");
  const plans = createCorpSkillPlans({
    listCorpPlans: planState.listCorpPlans, createCorpPlan: planState.createCorpPlan,
    seedExamples: (corpID) => writer.seed(corpID), refreshMs: 0,
    repo: { read: (key) => gameStore.read("playerCorpCareers", key).data || null, write: (key, value) => gameStore.write("playerCorpCareers", key, value) },
  });
  const online = createFitOnline({ buildShipResourceState: fitting.buildShipResourceState });
  const ladders = createCorpLadders({ doctrineAuthoring: doctrine, fits, plans, training, fitOnline: online,
    getCorporationRecord: () => ({ ceoID: CEO }), isPlayerCharacter: () => true });
  return { doctrine, training, fits, plans, writer, online, ladders };
}

test("real T1 starter fits and ordered plans seed through the actual saved-fitting/plan services with only the Combat Logistics second-ship gap", { skip }, () => {
  const f = setup();
  // Owner 8 Dec: the missing PI plan is a visible blocker; the starter examples
  // cover the occupations, not the optional PI track. Item 87 A2 (secondShip):
  // every combat pilot climbs Combat Logistics, and the starter pack predates the
  // sub, so a fresh corp also reports that one in-use gap. Exactly these two.
  const warnings = f.ladders.setupWarnings(CORP);
  assert.deepEqual(warnings.map((entry) => [entry.key, entry.kind]),
    [["combatCommand", "NO_STEPS"], ["pi", "PI_NO_PLAN"]]);
  assert.equal(warnings.find((entry) => entry.key === "combatCommand").inUse, true);
  const saved = fittingStore.getOwnerFittings(CORP);
  const plans = planState.listCorpPlans(CORP);
  assert.equal(Object.keys(saved).length, 12);
  assert.equal(plans.length, 13);
  const all = plans.find((p) => p.name === "[Auto Corp] All 1");
  const industrial = plans.find((p) => p.name === "[Auto Corp] Industrial 1");
  const manufacturingLevels = f.training.expandTargets([...all.requirements, ...industrial.requirements]);
  for (const spec of STARTER_STEPS) {
    const record = Object.values(saved).find((p) => p.name === `[Auto Corp] ${spec.key === "miningCommand" ? "Mining Logistics" : ({ miner: "Miner", combat: "Combat", logistics: "Fleet Logistics", explorer: "Explorer", industrialist: "Industrial", salvage: "Salvager", hauler: "Hauler", trader: "Trader", scientist: "Scientist", tackle: "Tackle", scout: "Scout" })[spec.key]} 1`);
    assert.ok(record, spec.key);
    const plan = plans.find((p) => p.name === record.name);
    const described = f.fits.describe(CORP, record.fittingID);
    const targets = f.training.expandTargets([...all.requirements, ...plan.requirements]);
    const state = f.online.check({ hullTypeID: record.shipTypeID, slots: described.slots, levels: targets });
    assert.equal(state.ok, true, `${record.name}: ${state.detail}`);
    const planned = new Map();
    for (const entry of plan.requirements) {
      assert.equal(entry.level, (planned.get(entry.typeID) || 0) + 1, "every level is explicit");
      for (const prerequisite of fitting.getRequiredSkillRequirements(entry.typeID)) assert.ok((planned.get(prerequisite.skillTypeID) || 0) >= prerequisite.level, "prerequisite before dependent skill");
      planned.set(entry.typeID, entry.level);
    }
    for (const [typeID, flagID] of record.fitData) {
      if (!fitting.isShipFittingFlag(flagID)) continue;
      assert.equal(fitting.getTypeAttributeValue(typeID, "techLevel"), 1, registry.resolveItemByTypeID(typeID).name);
      assert.equal(fitting.getTypeAttributeValue(typeID, "metaLevel") || 0, 0, "basic manufactureable modules, no named drops");
    }
    author.defineDoctrine({ doctrineID: `starter_test_${spec.key}`, role: spec.key === "miner" ? "miner" : "combat", equipmentBand: "elite", hull: spec.hull,
      modules: described.modules, charges: described.charges, drones: described.drones,
      pilotSkills: { floor: 1, common: false, droneSkills: false, extra: Object.fromEntries([...targets].map(([typeID, level]) => [f.doctrine.itemNameByTypeID(typeID), level])) } });
    if (spec.key === "miner") {
      assert.ok(record.fitData.some(([typeID]) => typeID === f.doctrine.itemTypeIDByName("Miner I")));
      assert.ok(!record.fitData.some(([typeID]) => typeID === f.doctrine.itemTypeIDByName("Miner II")));
      assert.ok(state.cpu[0] < state.cpu[1]);
    }
    if (spec.key === "miningCommand") continue; // Not an active LU work track yet.
    for (const typeID of new Set([record.shipTypeID, ...record.fitData.map(([type]) => type)])) {
      const recipe = blueprintData.getBlueprintDefinitionByProductTypeID(typeID);
      assert.ok(recipe && recipe.activities.manufacturing, `manufacturing recipe for ${registry.resolveItemByTypeID(typeID).name}`);
      for (const skill of recipe.activities.manufacturing.skills || []) assert.ok((manufacturingLevels.get(skill.typeID) || 0) >= skill.level, "industrial plan can manufacture the starter kit");
    }
  }
  assert.equal(gameStore.flushTablesSync(["savedFittings", "corpSkillPlans", "playerCorpCareers"]).success, true);
  const { DatabaseSync } = require("node:sqlite");
  assert.ok(process.env.EVEJS_TEST_STORE_ROOT, "only the attested test database may be opened");
  const db = new DatabaseSync(path.join(process.env.EVEJS_TEST_STORE_ROOT, "gamestore.sqlite"), { readOnly: true });
  try {
    const storedPlans = JSON.parse(db.prepare("SELECT json FROM corpSkillPlans WHERE key=?").get(String(CORP)).json);
    assert.equal(Object.keys(storedPlans.plans).length, 13, "plans survive the persistence flush");
    assert.ok(db.prepare("SELECT json FROM savedFittings WHERE key=?").get(`owners\u001f${CORP}`), "the corporation fitting owner is durable");
  } finally { db.close(); }
});

// E scout role fix: the ladders author every step's doctrine through the REAL shared validators (as a live world
// does); the fake doctrine of the other rows never applied the fleetRole allow-list, so Scout was refused on a
// real corp. Every starter example, every occupation and sub, must come out with 0 refused rungs.
test("all starter examples seed and build every ladder rung through the real doctrine authoring with 0 refused", { skip }, () => {
  const f = setup(true);
  const { SUB_OCCUPATIONS, OCCUPATIONS } = require("../src/_secondary/playerCorporations/careers/occupations");
  for (const occupation of [...Object.values(OCCUPATIONS), ...Object.values(SUB_OCCUPATIONS)]) {
    if (occupation.fleetRole) {
      const valid = author.FLEET_ROLE_VALUES.includes(occupation.fleetRole);
      assert.ok(valid || occupation.fleetRole === "scout", `${occupation.word}: op role ${occupation.fleetRole} is not a doctrine role`);
    }
  }
  const CORP_V1 = 98010077;
  const refused = [];
  let rungs = 0;
  const ids = [];
  for (const career of f.ladders.listCareers()) {
    const groups = [f.ladders.getLadder(career, CORP_V1), ...f.ladders.listBranches(career).map((b) => f.ladders.getBranchLadder(b, CORP_V1))];
    for (const group of groups) for (const rung of group) { rungs += 1; ids.push(rung.rungID); if (rung.closed) refused.push(`${rung.rungID}: ${rung.closed.reason} ${rung.closed.detail}`); }
  }
  assert.deepEqual(ids, ["miner_1", "miningCommand_1", "combat_1", "tackle_1", "scout_1", "logistics_1", "salvage_1", "explorer_1", "industrialist_1"]);
  assert.equal(rungs, 9);
  const forScout = f.ladders.getBranchLadder("scout", CORP_V1);
  assert.ok(forScout.length > 0 && !forScout[0].closed, "Scout step 1 builds");
  assert.deepEqual(refused, [], "0 refused rungs of any kind");
});
