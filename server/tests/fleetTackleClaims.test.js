"use strict";

// Who each tackler chases, decided without anybody telling it.
//
// Effort 2's tackle role spreads a fleet's tacklers across the enemy so that
// two of them do not pin the same hull while three others fly free. The FC
// does not assign them: it broadcasts one primary and nothing else, and an
// assignment that came down the order channel would die with the FC.
//
// So every tackler computes the whole assignment itself, from facts all of
// them can see, and reads its own answer out of it. No messages, no election,
// no state carried between passes. What has to hold:
//
//   the fleet's called primary is claimed before anything else
//   two tacklers never claim the same enemy while spare enemies exist
//   every tackler reaches the same assignment from the same inputs
//   the assignment survives the FC dying, because it never read the FC
//   more tacklers than enemies doubles up rather than leaving hulls idle
//
// The role AI spec on the roadmap is the design authority.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { resolveTackleClaims } = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetTackleClaims"),
);

test("the fleet's called primary is claimed first", () => {
  // Whatever the entity IDs happen to sort to, the hull the FC called is the
  // one the first tackler holds down. A primary nobody can point is a primary
  // that warps out of the fight the fleet is trying to win.
  const claims = resolveTackleClaims({
    tacklerIDs: [500, 501, 502],
    hostileIDs: [9001, 9002, 9003, 9004],
    primaryTargetID: 9003,
  });
  assert.equal(claims[500], 9003);
});

test("no two tacklers claim the same enemy while there are enemies to spare", () => {
  const claims = resolveTackleClaims({
    tacklerIDs: [500, 501, 502, 503],
    hostileIDs: [9001, 9002, 9003, 9004, 9005],
    primaryTargetID: 9003,
  });
  const claimed = Object.values(claims);
  assert.equal(claimed.length, 4, "every tackler gets a claim");
  assert.equal(new Set(claimed).size, 4, `doubled up: ${claimed.join(", ")}`);
});

test("the deal does not depend on the order the enemy swept back", () => {
  // This is the whole no-messages guarantee. Each tackler runs this against
  // its own sweep of the grid, and a scene iterates its entities in whatever
  // order it likes -- so a deal that trusted the caller's order would hand two
  // tacklers different answers and both of them would be right.
  const tacklerIDs = [500, 501, 502];
  const primaryTargetID = 9002;
  const first = resolveTackleClaims({
    tacklerIDs,
    hostileIDs: [9004, 9001, 9003, 9002],
    primaryTargetID,
  });
  const second = resolveTackleClaims({
    tacklerIDs,
    hostileIDs: [9002, 9003, 9004, 9001],
    primaryTargetID,
  });
  assert.deepEqual(first, second);
});

test("more tacklers than enemies doubles up rather than benching anyone", () => {
  const claims = resolveTackleClaims({
    tacklerIDs: [500, 501, 502, 503, 504],
    hostileIDs: [9001, 9002],
    primaryTargetID: 9002,
  });
  assert.deepEqual(claims, {
    500: 9002,
    501: 9001,
    502: 9002,
    503: 9001,
    504: 9002,
  });
});

test("no enemy left, no claim -- rather than a claim on nothing", () => {
  assert.deepEqual(
    resolveTackleClaims({ tacklerIDs: [500], hostileIDs: [], primaryTargetID: 9001 }),
    {},
  );
});

// The first live fight with tacklers in it: they spent it holding the enemy's
// tacklers, which is four frigates removed from a fight neither of them changes.
// Points go where they are worth spending -- the enemy's logi, then their line --
// and killing tackle is a role of its own that does not exist yet.

const rolesOf = (byEntityID) => (entityID) => byEntityID[entityID] || "brawler";

test("the enemy's logi are pinned before their line, and their line before their brawlers", () => {
  const claims = resolveTackleClaims({
    tacklerIDs: [500, 501, 502],
    hostileIDs: [9001, 9002, 9003, 9004],
    primaryTargetID: 0,
    roleFor: rolesOf({ 9001: "brawler", 9002: "sniper", 9003: "logi", 9004: "sniper" }),
  });
  assert.deepEqual(claims, { 500: 9003, 501: 9002, 502: 9004 });
});

test("no tackler is spent on an enemy tackler while anything else stands", () => {
  const claims = resolveTackleClaims({
    tacklerIDs: [500, 501, 502],
    hostileIDs: [9001, 9002, 9003],
    primaryTargetID: 0,
    roleFor: rolesOf({ 9001: "tackle", 9002: "tackle", 9003: "sniper" }),
  });
  // Two of the three double up on the one hull worth pinning rather than
  // taking the free frigates -- the deal wraps, and the wrap must not reach
  // them.
  assert.deepEqual(claims, { 500: 9003, 501: 9003, 502: 9003 });
});

test("enemy tacklers are pinned once they are all that is left", () => {
  const claims = resolveTackleClaims({
    tacklerIDs: [500, 501],
    hostileIDs: [9001, 9002],
    primaryTargetID: 0,
    roleFor: () => "tackle",
  });
  assert.deepEqual(claims, { 500: 9001, 501: 9002 });
});

test("a primary the deal dropped does not drag the deal back to it", () => {
  // The line may call an enemy frigate -- its own tiering puts tackle in the
  // melee tier. A point spent on that frigate is still a point off the hull
  // that matters, so the call does not override the value order here.
  const claims = resolveTackleClaims({
    tacklerIDs: [500],
    hostileIDs: [9001, 9002],
    primaryTargetID: 9001,
    roleFor: rolesOf({ 9001: "tackle", 9002: "sniper" }),
  });
  assert.deepEqual(claims, { 500: 9002 });
});

test("a primary that survived the value order is still claimed first", () => {
  const claims = resolveTackleClaims({
    tacklerIDs: [500, 501],
    hostileIDs: [9001, 9002],
    primaryTargetID: 9002,
    roleFor: rolesOf({ 9001: "logi", 9002: "sniper" }),
  });
  assert.equal(claims[500], 9002, "the fleet's call beats the value order");
  assert.equal(claims[501], 9001, "and the logi is covered next");
});

test("a primary that is already dead does not displace the deal", () => {
  // The FC's call outlives the hull it named by up to one supervisor tick. A
  // primary no longer on the hostile list is simply not there to deal first.
  const claims = resolveTackleClaims({
    tacklerIDs: [500, 501],
    hostileIDs: [9001, 9002],
    primaryTargetID: 9009,
  });
  assert.deepEqual(claims, { 500: 9001, 501: 9002 });
});
