"use strict";

// The one place a fleet gets cut into roles.
//
// The cut used to exist twice -- once in the live supervisor, once in the
// harness that measures it -- so it could only be tested through one of its two
// copies, and a disagreement between them was invisible from either side. This
// suite tests the shared derivation directly.
//
// What has to hold:
//
//   hulls land in the bucket their movement plan names
//   a hull with no plan holds no slot and joins no wing
//   slots and wing indexes are the hull's place in its own role's set
//   the role is stored, not re-derived from slot-map membership
//   the seed callback sees each hull's place in the caller's list

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert");
const path = require("path");

const {
  buildFleetRoster,
  rosterRoleOf,
  DEFAULT_ROLE,
} = require(path.join(__dirname, "../src/_secondary/allianceAi/fleetRoster"));

// A stand-in for what resolveFleetMovementPlan answers. Only `role` matters to
// the sort; the band fields ride through untouched.
function planOf(role) {
  return { role, orbitDistanceMeters: 12_000 };
}

function rosterOf(rolesByID) {
  const ids = Object.keys(rolesByID).map(Number);
  return buildFleetRoster(ids, (entityID) => {
    const role = rolesByID[entityID];
    return role === null ? null : planOf(role);
  });
}

test("hulls land in the bucket their plan names", () => {
  const roster = rosterOf({
    101: "sniper",
    102: "brawler",
    103: "logi",
    104: "sniper",
  });

  assert.deepEqual(roster.sniperIDs, [101, 104]);
  assert.deepEqual(roster.brawlerIDs, [102]);
  assert.deepEqual(roster.logiIDs, [103]);
  assert.deepEqual(roster.memberIDs, [101, 102, 103, 104]);
  assert.equal(roster.plans.size, 4);
});

test("a slot is the hull's place in its own role's set, not in the fleet", () => {
  const roster = rosterOf({
    101: "sniper",
    102: "logi",
    103: "sniper",
    104: "logi",
  });

  assert.deepEqual(roster.lineSlots, { 101: 0, 103: 1 });
  assert.deepEqual(roster.logiSlots, { 102: 0, 104: 1 });
});

test("a hull with no plan holds no slot and joins no wing", () => {
  const roster = rosterOf({
    101: "sniper",
    102: null,
    103: "brawler",
  });

  assert.deepEqual(roster.memberIDs, [101, 103], "the dead hull is not a member");
  assert.deepEqual(roster.sniperIDs, [101]);
  assert.deepEqual(roster.brawlerIDs, [103], "and is not defaulted into the melee");
  assert.equal(roster.wingIndexByEntityID[102], undefined);
  assert.equal(rosterRoleOf(roster, 102), DEFAULT_ROLE, "it reads as the default");
});

test("only brawlers are cut into wings", () => {
  const roster = rosterOf({
    101: "sniper",
    102: "brawler",
    103: "logi",
    104: "brawler",
  });

  assert.equal(roster.wings.length, 1);
  assert.deepEqual(roster.wings[0].memberIDs, [102, 104]);
  assert.equal(roster.wingIndexByEntityID[102], 0);
  assert.equal(roster.wingIndexByEntityID[104], 0);
  assert.equal(roster.wingIndexByEntityID[101], undefined, "the line does not fly a wing");
  assert.equal(roster.wingIndexByEntityID[103], undefined);
});

test("the role is held once and read back, not re-derived", () => {
  const roster = rosterOf({ 101: "sniper", 102: "brawler", 103: "logi" });

  assert.deepEqual(roster.roleByEntityID, { 101: "sniper", 102: "brawler", 103: "logi" });
  assert.equal(rosterRoleOf(roster, 101), "sniper");
  assert.equal(rosterRoleOf(roster, 103), "logi");
  assert.equal(rosterRoleOf(roster, 999), DEFAULT_ROLE, "a hull outside the fleet");
  assert.equal(rosterRoleOf(null, 101), DEFAULT_ROLE, "a fleet that has not engaged");
});

test("an unreadable role is the default rather than a bucket of its own", () => {
  const roster = buildFleetRoster([101, 102], (entityID) => (
    entityID === 101 ? planOf("interceptor") : planOf("sniper")
  ));

  assert.deepEqual(roster.brawlerIDs, [101]);
  assert.deepEqual(roster.sniperIDs, [102]);
  assert.equal(roster.idsByRole.interceptor, undefined);
});

test("the plan callback sees each hull's place in the caller's list", () => {
  const seen = [];
  buildFleetRoster([101, 0, 102, -3, 103], (entityID, index, total) => {
    seen.push({ entityID, index, total });
    return planOf("brawler");
  });

  assert.deepEqual(seen, [
    { entityID: 101, index: 0, total: 3 },
    { entityID: 102, index: 1, total: 3 },
    { entityID: 103, index: 2, total: 3 },
  ], "non-positive IDs are dropped before the count is taken");
});

test("an empty fleet is a roster, not a throw", () => {
  const roster = buildFleetRoster();

  assert.deepEqual(roster.memberIDs, []);
  assert.deepEqual(roster.sniperIDs, []);
  assert.deepEqual(roster.wings, []);
  assert.equal(roster.plans.size, 0);
});
