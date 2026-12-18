"use strict";

// What a hull is worth as the object of somebody's attention.
//
// Two roles spend scarce attention every pass -- a tackler holds one hull down,
// a logi holds its reps on one hull -- and both used to spend it on whichever
// hull geometry put in front of them. The first live fight with either role in
// it showed what that looks like: tacklers pinning the enemy's tacklers, and a
// rep wing nursing a frigate.
//
// So this is the one ordering both of them read, and what has to hold of it is
// the ordering itself plus the two properties the callers rest on: every caller
// reaches the same list from the same hulls whatever order they arrived in, and
// the weight is derived from the same table as the order so a role cannot rank
// one way for points and the other way for reps.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const value = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetTargetValue"),
);

test("a commander outranks logi, logi the line, the line tackle", () => {
  const ordered = ["commander", "logi", "sniper", "brawler", "tackle"];
  for (let index = 1; index < ordered.length; index += 1) {
    assert.ok(
      value.roleValueOf(ordered[index - 1]) > value.roleValueOf(ordered[index]),
      `${ordered[index - 1]} is worth more than ${ordered[index]}`,
    );
  }
});

test("a role nobody recognises is worth what a line hull is worth", () => {
  // A fleet that has not engaged has no roster and every hull in it reads as
  // the default. Valuing those at zero would have a logi wing ignore its own
  // side for the first pass of a fight.
  assert.equal(value.roleValueOf("ewar"), value.roleValueOf("brawler"));
  assert.equal(value.roleValueOf(undefined), value.roleValueOf("brawler"));
});

test("tackle is the one role nobody spends attention on", () => {
  assert.equal(value.isLowValueRole("tackle"), true);
  for (const role of ["commander", "logi", "sniper", "brawler"]) {
    assert.equal(value.isLowValueRole(role), false, `${role} is worth attention`);
  }
});

test("the ordering is the same list whatever order the hulls arrived in", () => {
  // The whole no-messages guarantee for tackle claims: every tackler computes
  // the assignment itself off its own sweep of the grid, and a scene iterates
  // its entities in whatever order it likes.
  const roleFor = (entityID) => ({
    9001: "tackle",
    9002: "sniper",
    9003: "logi",
    9004: "sniper",
  })[entityID];
  const expected = [9003, 9002, 9004, 9001];
  assert.deepEqual(value.orderByValue([9001, 9002, 9003, 9004], roleFor), expected);
  assert.deepEqual(value.orderByValue([9004, 9001, 9003, 9002], roleFor), expected);
});

test("hulls of equal worth are ordered by entity ID, and duplicates collapse", () => {
  assert.deepEqual(
    value.orderByValue([9003, 9001, 9002, 9002], () => "sniper"),
    [9001, 9002, 9003],
  );
});

test("the weight is a fraction of the top value, never zero and never over one", () => {
  assert.equal(value.valueWeightOf("commander"), 1);
  for (const role of ["logi", "sniper", "brawler", "tackle"]) {
    const weight = value.valueWeightOf(role);
    assert.ok(weight > 0 && weight < 1, `${role} weighs ${weight}`);
  }
});

test("the weight agrees with the ordering rather than being tuned beside it", () => {
  const roles = ["commander", "logi", "sniper", "brawler", "tackle"];
  for (let index = 1; index < roles.length; index += 1) {
    assert.ok(
      value.valueWeightOf(roles[index - 1]) > value.valueWeightOf(roles[index]),
      `${roles[index - 1]} weighs more than ${roles[index]}`,
    );
  }
});
