"use strict";

require("./helpers/testEnv")();

// A CEO adds a skill to an earlier skill plan: members who still fly the ship
// they hold keep flying it (the fit's own skills are what flying needs); only
// moving up waits for the plans up to that step.

const test = require("node:test");
const assert = require("node:assert/strict");

const { CORP, CHAR, NEW_PLAN_SKILL, rung, setup, hull } = require("./helpers/playerCorp/skillPlanShips");


test("a skill added to All 1 does not ground a member flying its step 2 ship", () => {
  const rungs = [
    rung(0, 603, [[3300, 1]], [[NEW_PLAN_SKILL, 1]]),
    rung(1, 621, [[3330, 3]], [[NEW_PLAN_SKILL, 1]]),
    rung(2, 622, [[3331, 4]], [[NEW_PLAN_SKILL, 1]]),
  ];
  const { ships, rows } = setup({
    rungs,
    member: { hangar: [hull(621, "combat_2")], activeHullID: `${CHAR}-621`, skills: { 3300: 1, 3330: 3, 3331: 4 } },
  });
  // It lacks the skill the CEO just added to All 1.
  assert.equal(ships.hasFlyableHull(rows.get(CHAR)), true, "still flies the ship it holds");
  const wanted = ships.wantedOrder(rows.get(CHAR), 5_000);
  assert.notEqual(wanted.kind, "replacement", "no replacement order");
  assert.equal(wanted.kind, null);
  assert.equal(wanted.reason, "NOT_TRAINED", "moving up waits until the plan skill is trained");
});

test("moving up is offered once the new plan skill is trained", () => {
  const rungs = [rung(0, 603, [[3300, 1]], [[NEW_PLAN_SKILL, 1]]), rung(1, 621, [[3330, 3]], [[NEW_PLAN_SKILL, 1]])];
  const { ships, rows } = setup({
    rungs,
    member: { hangar: [hull(603, "combat_1")], skills: { 3300: 1, 3330: 3, [NEW_PLAN_SKILL]: 1 } },
  });
  const wanted = ships.wantedOrder(rows.get(CHAR), 5_000);
  assert.ok(wanted.kind, "an upgrade or restep is wanted");
  assert.equal(wanted.rung.index, 1);
});

test("renumbering plans leaves a held hull flyable", () => {
  // Old step 2 became step 3; a new step 2 on another hull needs a skill the member lacks.
  const rungs = [rung(0, 603, [[3300, 1]]), rung(1, 700, [[3400, 5]]), rung(2, 621, [[3330, 3]])];
  const { ships, rows } = setup({
    rungs,
    member: { hangar: [hull(621, "combat_2")], skills: { 3300: 1, 3330: 3 } },
  });
  assert.equal(ships.hasFlyableHull(rows.get(CHAR)), true);
  assert.notEqual(ships.wantedOrder(rows.get(CHAR), 5_000).kind, "replacement");
});

test("a lost ship is replaced at the step the member held, not step 1", () => {
  const rungs = [
    rung(0, 603, [[3300, 1]], [[NEW_PLAN_SKILL, 1]]),
    rung(1, 621, [[3330, 3]], [[NEW_PLAN_SKILL, 1]]),
    rung(2, 622, [[3331, 4]], [[NEW_PLAN_SKILL, 1]]),
  ];
  const { ships, rows } = setup({
    rungs,
    member: { hangar: [], lossCount: 1, maxHeldRungIndex: 1, skills: { 3300: 1, 3330: 3, 3331: 4 } },
  });
  const wanted = ships.wantedOrder(rows.get(CHAR), 5_000);
  assert.equal(wanted.kind, "replacement");
  assert.equal(wanted.rung.index, 1);
});

// ---- the step a member held ----

const EDITED = () => [
  rung(0, 603, [[3300, 1]], [[NEW_PLAN_SKILL, 1]]),
  rung(1, 621, [[3330, 3]], [[NEW_PLAN_SKILL, 1]]),
  rung(2, 622, [[3331, 4]], [[NEW_PLAN_SKILL, 1]]),
];
const SKILLS = { 3300: 1, 3330: 3, 3331: 4 };

function lose(ships, rows) {
  const lost = ships.recordLoss(rows.get(CHAR), {});
  assert.equal(lost.success, true, lost.errorMsg);
  return lost.data ? lost.data.member || lost.data : rows.get(CHAR);
}

test("a lost ship is replaced at the step its hull stood for after a restep, with no step recorded", () => {
  // A restep rewrites the hull's rungID only; the member row never saw the step.
  const { ships, rows } = setup({
    rungs: EDITED(),
    member: { hangar: [hull(622, "combat_3")], activeHullID: `${CHAR}-622`, skills: SKILLS },
  });
  lose(ships, rows);
  const after = rows.get(CHAR);
  assert.equal(after.maxHeldRungIndex, 2);
  assert.equal(after.maxHeldRungCareer, "combat");
  const wanted = ships.wantedOrder(after, 5_000);
  assert.equal(wanted.kind, "replacement");
  assert.equal(wanted.rung.index, 2);
});

test("a lost ship refitted to a higher step is replaced at that step", () => {
  // A refit keeps the ship and rewrites its rungID; an old record of step 1 stays below it.
  const { ships, rows } = setup({
    rungs: EDITED(),
    member: { hangar: [hull(621, "combat_2")], activeHullID: `${CHAR}-621`, maxHeldRungIndex: 0, maxHeldRungCareer: "combat", skills: SKILLS },
  });
  lose(ships, rows);
  assert.equal(rows.get(CHAR).maxHeldRungIndex, 1);
  assert.equal(ships.wantedOrder(rows.get(CHAR), 5_000).rung.index, 1);
});

test("a member from before the step was recorded keeps its step when it loses its ship", () => {
  const { ships, rows } = setup({
    rungs: EDITED(),
    member: { hangar: [hull(621, "combat_2")], activeHullID: `${CHAR}-621`, skills: SKILLS },
  });
  assert.equal(rows.get(CHAR).maxHeldRungIndex, undefined);
  lose(ships, rows);
  assert.equal(rows.get(CHAR).maxHeldRungIndex, 1);
});

test("a loss never lowers the recorded step", () => {
  const { ships, rows } = setup({
    rungs: EDITED(),
    member: { hangar: [hull(603, "combat_1")], activeHullID: `${CHAR}-603`, maxHeldRungIndex: 2, maxHeldRungCareer: "combat", skills: SKILLS },
  });
  lose(ships, rows);
  assert.equal(rows.get(CHAR).maxHeldRungIndex, 2);
});

test("taking a hull records the step and its career; a career change starts the record again", () => {
  const rungs = EDITED();
  const { ships } = setup({ rungs, member: {} });
  const row = { characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active", hangar: [], skills: SKILLS };
  const first = ships.withStartingHulls(row, [hull(621, "combat_2")], 5_000);
  assert.equal(first.maxHeldRungIndex, 1);
  assert.equal(first.maxHeldRungCareer, "combat");
  // A lower hull taken later does not lower it.
  const lower = ships.withStartingHulls(first, [{ ...hull(603, "combat_1"), hullID: "other" }], 5_000);
  assert.equal(lower.maxHeldRungIndex, 1);
  // Another career: the old step says nothing about the new ladder, so it starts again from the hull taken.
  const moved = ships.withStartingHulls({ ...lower, careerRole: "miner", hangar: [] }, [{ ...hull(603, "combat_1"), hullID: "third" }], 5_000);
  assert.equal(moved.maxHeldRungCareer, "miner");
  assert.equal(moved.maxHeldRungIndex, 0);
});

test("a step whose fit needs no skills is flown on the fit, not the plan's skills", () => {
  const rungs = [rung(0, 603, [], [[NEW_PLAN_SKILL, 1]]), rung(1, 621, [], [[NEW_PLAN_SKILL, 1]])];
  const { ships, rows } = setup({
    rungs,
    member: { hangar: [hull(621, "combat_2")], activeHullID: `${CHAR}-621`, maxHeldRungIndex: 1, maxHeldRungCareer: "combat", skills: {} },
  });
  assert.equal(ships.hasFlyableHull(rows.get(CHAR)), true);
  // Lost: the held step counts as met on its (empty) fit skills, so the order is for step 2, not step 1.
  lose(ships, rows);
  const wanted = ships.wantedOrder(rows.get(CHAR), 5_000);
  assert.equal(wanted.kind, "replacement");
  assert.equal(wanted.rung.index, 1);
});

test("a fit whose skills were never read (unknown ship) is flown on the plan's skills", () => {
  const { flightRequirements } = require("../src/_secondary/playerCorporations/careers/rungSkills");
  const plan = [[NEW_PLAN_SKILL, 1]];
  const unread = { ...rung(0, 603, [], plan), fitRequirements: null, closed: { reason: "FIT_REFUSED" } };
  assert.deepEqual(flightRequirements(unread), unread.requirements);
  assert.deepEqual(flightRequirements({ ...unread, fitRequirements: [] }), []);
  const { ships, rows } = setup({
    rungs: [unread],
    member: { hangar: [hull(603, "combat_1")], activeHullID: `${CHAR}-603`, skills: {} },
  });
  assert.equal(ships.hasFlyableHull(rows.get(CHAR)), false, "nothing known about the fit: the plan's skills still apply");
});
