"use strict";

require("./helpers/testEnv")({ durableFenceQueue: true });
const { test, after } = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const store = require("../src/gameStore");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { manufactureItem } = require("./helpers/playerCorp/goalConfig");

async function until(read, ready, label) {
  const end = Date.now() + 10000; let result;
  while (Date.now() < end) {
    result = read(); if (ready(result)) return result;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  assert.fail(`${label}: ${JSON.stringify(result)}`);
}

test("native installation, actual output and the completed project retain one durable manufacturing identity", { skip: !reference.available && reference.reason }, async () => {
  const MEMBER = 140000111, HQ = 60003760, TYPE = 587, GOAL = "18111801-4f50-4162-8374-95a6b7c8d9e0";
  for (const name of ["characters", "walletAuthorityState", "corporationRuntime", "factions", "dungeonRuntimeState"]) store.ensureTable(name);
  assert.equal(store.write("characters", `/${MEMBER}`, { characterID: MEMBER, characterName: "Project manufacturing tester",
    stationID: HQ, homeStationID: HQ, corporationID: 1000169, raceID: 2, bloodlineID: 4 }).success, true);
  const corps = require("../src/services/corporation/corporationState");
  const created = corps.createCustomCorporation(MEMBER, "Project manufacturing test corporation", {
    stationID: HQ, foundingOperationID: "native-manufacturing-project-regression",
  });
  assert.equal(created.success, true);
  const corpID = created.data.corporationID;
  const goalRepo = createTableRepository("service:corporation", { strict: true });
  assert.equal(goalRepo.write("corporationGoals", `/goalsByID/${GOAL}`, {
    goalID: GOAL, corporationID: corpID, createdByCharacterID: MEMBER, createdAtMs: 1000, name: "Manufacture two Rifters",
    state: 1, desiredProgress: 2, currentProgress: 0, contributors: {}, contributionConfig: manufactureItem([TYPE]),
  }).success, true);
  require("../src/services/skills/skillState").ensureCharacterPublishedSkills(MEMBER);
  const wallet = require("../src/services/corporation/corpWalletState");
  assert.equal((await wallet.setCorporationWalletDivisionBalanceAsync(corpID, 1000, 100000000,
    { reason: "Isolated native project fixture funds" }, { actionKey: "native-project-fixture-funds" })).success, true);
  const industry = require("../src/services/industry/industryRuntimeState"), items = require("../src/services/inventory/itemStore");
  const definition = require("../src/services/industry/industryStaticData").getBlueprintDefinitionByProductTypeID(TYPE);
  assert.ok(definition);
  const roles = (1n << 63n) - 1n;
  const session = { characterID: MEMBER, charid: MEMBER, characterName: "Project manufacturing tester", corporationID: corpID, corpid: corpID,
    stationID: HQ, stationid: HQ, solarsystemid2: 30000142, roles, corprole: roles, rolesAtHQ: roles, rolesAtAll: roles, sendNotification() {} };
  const locations = industry.resolveFacilityLocations(HQ, corpID, null, session);
  const input = locations.find(row => row.flagID === 115), output = locations.find(row => row.flagID === 117);
  assert.ok(input); assert.ok(output);
  const blueprint = items.grantItemsToOwnerLocation(corpID, input.itemID, input.flagID,
    [{ itemType: definition.blueprintTypeID, quantity: 1, options: { singleton: 1 } }]);
  assert.equal(blueprint.success, true);
  const materialGrant = items.grantItemsToOwnerLocation(corpID, input.itemID, input.flagID,
    definition.activities.manufacturing.materials.map(row => ({ itemType: row.typeID, quantity: row.quantity * 2 + 10 })));
  assert.equal(materialGrant.success, true);
  const installed = await industry.installIndustryJob(session, { activityID: 1, blueprintID: blueprint.data.items[0].itemID, facilityID: HQ, runs: 2,
    inputLocation: { itemID: input.itemID, flagID: input.flagID, ownerID: corpID },
    outputLocation: { itemID: output.itemID, flagID: output.flagID, ownerID: corpID }, account: [corpID, 1000] });
  assert.equal(installed.success, true);
  const jobID = installed.data.jobID;
  assert.equal(items.findItemById(blueprint.data.items[0].itemID).locationID, require("../src/services/industry/industryConstants").INDUSTRY_INSTALLED_LOCATION_ID, "native industry owns the installed blueprint");
  // Advance through the owner's explicit ready API: this is native production
  // completion/delivery coverage, not a real-time wait for the blueprint timer.
  assert.equal(industry.markIndustryJobReady(jobID).success, true);
  assert.equal(industry.deliverIndustryJob(session, jobID).success, true);
  const proof = industry.getManufacturingDeliveryEvidence(jobID);
  assert.equal(proof.durable, true);
  assert.equal(proof.data.quantity, 2);
  assert.equal(proof.data.ownerID, corpID);
  assert.equal(proof.data.installerID, MEMBER);
  const balance = wallet.getCorporationWalletBalance(corpID, 1000);
  assert.equal(balance, 100000000 - installed.data.quote.totalCost, "real installation cost was charged once");
  const hulls = () => items.listContainerItems(corpID, output.itemID).filter(row => row.typeID === TYPE && row.flagID === output.flagID)
    .reduce((sum, row) => sum + Number(row.stacksize ?? row.quantity), 0);
  assert.equal(hulls(), 2);
  const goals = require("../src/services/corporation/corpGoalsState");
  const { listProjectGoals } = require("../src/_secondary/playerCorporations/planner/projectGoals");
  const { createProjectProgress } = require("../src/_secondary/playerCorporations/jobs/projectProgress");
  const deps = {
    manufacturedEvidence: id => industry.getManufacturingDeliveryEvidence(id), goals: () => goals,
    notices: () => require("../src/services/corporation/corpGoalNotices"), funding: () => require("../src/services/corporation/corpGoalFunding"),
    deliveries: () => require("../src/services/corporation/corpGoalDeliveries"), itemStore: () => items,
    listProjectGoals: corporationID => listProjectGoals({ listGoals: goals.getGoalsForCorporation, corporationID }),
    getOffice: () => null, divisionFlags: () => [115, 117], repo: createTableRepository("service:playerCorporations", { strict: true }),
  };
  // Omit a recipe quantity. Admission must derive it from the native manifest.
  const request = { corporationID: corpID, characterID: MEMBER, job: { key: `${GOAL}/${TYPE}#0`, goalID: GOAL,
    nodeKey: `${GOAL}/${TYPE}`, typeID: TYPE, jobID } };
  const progress = createProjectProgress(deps);
  const result = await until(() => progress.handoffManufactured(request), row => row.status === "complete", "native project credit");
  assert.equal(result.credited, 2);
  const saved = store.readPersisted("corporationGoals", `/goalsByID/${GOAL}`).data;
  assert.equal(saved.currentProgress, 2); assert.equal(saved.state, goals.GOAL_STATE.COMPLETED);
  assert.equal(Object.keys(saved.workReceipts).length, 1);
  assert.deepEqual(deps.listProjectGoals(corpID), [], "completed project is no longer in active planning");
  const fresh = createProjectProgress(deps), replay = fresh.handoffManufactured(request);
  assert.equal(replay.replayed, true); assert.equal(replay.credited, 2);
  assert.equal(fresh.creditManufactured(request), 0);
  assert.equal(goals.getGoal(GOAL).currentProgress, 2);
  assert.equal(wallet.getCorporationWalletBalance(corpID, 1000), balance);
  assert.equal(hulls(), 2);
});

after(async () => { await store.shutdown(); require("../src/gameStore/sqliteStore").close(); });
