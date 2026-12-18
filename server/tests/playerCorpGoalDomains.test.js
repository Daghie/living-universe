"use strict";

// Corporation Projects from LU Corp members' work. The engine's goal modules
// must be domains of modApi (issue #519): without them runtimeAccess reports
// them MISSING, the project-progress job is never wired and no goal notice is
// sent. Runs the stock corpGoalsState, corpGoalDeliveries and corpGoalNotices
// through the runtimeAccess keys and the planner's own project reader, with
// only the item store and the public gateway faked.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const engine = require("../src/modApi");
const { GAME_MODULES, game } = require("../src/_secondary/playerCorporations/runtimeAccess");
const { createProjectProgress } = require("../src/_secondary/playerCorporations/jobs/projectProgress");
const { listProjectGoals } = require("../src/_secondary/playerCorporations/planner/projectGoals");
const { createTableRepository } = require("../src/gameStore/tableRepository");
const { setPublicGateway } = require("../src/_secondary/express/publicGatewayNotices");
const { deliverItem } = require("./helpers/playerCorp/goalConfig");

const CORP = 98000001;
const MEMBER = 90000001;
const OTHER_MEMBER = 90000002;
const TYPE_ID = 34;
const OFFICE = { officeID: 500, officeFolderID: 501, itemID: 502, stationID: 60003760 };
const GOAL_ID = "0b1c2d3e-4f50-4162-8374-95a6b7c8d9e0";

// Saved before any test runs, so before corpGoalsState first reads (and
// caches) its table.
const saved = createTableRepository("service:corporation", { strict: true }).write("corporationGoals", `/goalsByID/${GOAL_ID}`, {
  goalID: GOAL_ID,
  corporationID: CORP,
  createdByCharacterID: MEMBER,
  createdAtMs: 1000,
  name: "Deliver tritanium",
  desiredProgress: 5,
  currentProgress: 0,
  state: 1,
  contributionConfig: deliverItem([TYPE_ID]),
  deliverItem: { typeID: TYPE_ID, officeID: 0 },
  contributors: {},
});

test("every engine module playerCorporations uses is a modApi domain at the same path", () => {
  // pathOf only: requiring all of them is the probe's job at startup.
  for (const [key, entry] of Object.entries(GAME_MODULES)) {
    const resolved = engine.pathOf(key);
    assert.ok(resolved, `${key} is a modApi domain`);
    assert.equal(resolved, path.join(__dirname, "../src", entry.path), `${key} resolves to ${entry.path}`);
  }
});

test("the corporation goal modules load with the symbols playerCorporations calls", () => {
  for (const key of ["corpGoalsState", "corpGoalDeliveries", "corpGoalNotices", "corpGoalFunding"]) {
    const loaded = game(key);
    assert.deepEqual(GAME_MODULES[key].symbols.filter((symbol) => !(symbol in loaded)), [], `${key} has every symbol`);
  }
});

test("a member's delivery moves a Corporation Project and sends its goal notices", () => {
  assert.ok(saved.success, "goal saved");

  const sent = [];
  setPublicGateway({ publishGatewayNotice: (name, payload, target) => sent.push({ name, target }) });

  const items = { 1: { itemID: 1, typeID: TYPE_ID, quantity: 3, singleton: 0, categoryID: 4, flagID: 117, locationID: 500, ownerID: CORP } };
  const moves = [];
  const progress = createProjectProgress({
    goals: () => game("corpGoalsState"),
    notices: () => game("corpGoalNotices"),
    deliveries: () => game("corpGoalDeliveries"),
    funding: () => game("corpGoalFunding"),
    itemStore: () => ({
      listContainerItems: (ownerID, locationID) => (locationID === 500 ? Object.values(items) : []),
      moveItemToLocationIdempotent: (itemID, locationID, flagID, quantity) => {
        moves.push({ itemID, flagID, quantity });
        return { success: true };
      },
    }),
    // As wiring.js reads the corp's projects.
    listProjectGoals: (corporationID) => listProjectGoals({
      listGoals: (corpID) => game("corpGoalsState").getGoalsForCorporation(corpID),
      corporationID,
    }),
    getOffice: () => OFFICE,
    divisionFlags: () => [115, 116, 117],
    now: () => 1000,
  });

  assert.equal(progress.deliverForProjects({ corporationID: CORP, characterID: MEMBER }), 3);
  assert.deepEqual(moves, [{ itemID: 1, flagID: 184, quantity: 3 }]);
  let goal = game("corpGoalsState").getGoal(GOAL_ID);
  assert.equal(goal.currentProgress, 3);
  assert.equal(goal.contributors[String(MEMBER)].progress, 3);
  assert.deepEqual(sent, [
    { name: "eve_public.goal.contribution.api.ContributedNotice", target: { character: MEMBER } },
    { name: "eve_public.goal.api.ProgressedNotice", target: { corporation: CORP } },
  ]);

  // A second member delivering the rest completes the project, credited to
  // that member only, and sends the completed notice.
  items[1].quantity = 2;
  sent.length = 0;
  assert.equal(progress.deliverForProjects({ corporationID: CORP, characterID: OTHER_MEMBER }), 2);
  assert.deepEqual(moves[1], { itemID: 1, flagID: 184, quantity: 2 });
  goal = game("corpGoalsState").getGoal(GOAL_ID);
  assert.equal(goal.state, game("corpGoalsState").GOAL_STATE.COMPLETED);
  assert.equal(goal.contributors[String(MEMBER)].progress, 3, "the first member's contribution is untouched");
  assert.equal(goal.contributors[String(OTHER_MEMBER)].progress, 2);
  assert.deepEqual(sent, [
    { name: "eve_public.goal.contribution.api.ContributedNotice", target: { character: OTHER_MEMBER } },
    { name: "eve_public.goal.api.ProgressedNotice", target: { corporation: CORP } },
    { name: "eve_public.goal.api.CompletedNotice", target: { corporation: CORP } },
  ]);
});
