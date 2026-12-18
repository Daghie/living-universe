"use strict";

// Who a fleet's logi reps.
//
// The engine's assistance lane already locks and cycles remote reps on the
// friendly with the highest need, grid-wide, and that part works. Two things
// were wrong for a fleet fight: the sweep is faction-wide rather than fleet
// scoped, so a logi wing reps whatever ambient hull happens to be scratched;
// and nothing reads the fight. A player fleet's logi rep the ship the enemy is
// shooting, because that pilot broadcasts for reps -- and the enemy's own FC
// call is the cheapest honest simulation of that broadcast available.
//
// So the ladder is:
//
//   1. a friendly of ours that an enemy FC has called -- the worst off of them
//      when two enemy fleets have called two different ones
//   2. failing that, the worst off of our own fleet
//   3. failing that, nobody -- which leaves a logi with nothing to do rather
//      than sending it chasing a scratch across the grid
//
// Rejected: the FC broadcasting rep targets down the order channel. It
// replaces targeting that already works with a slower, untuned one.
//
// The role AI spec on the roadmap is the design authority.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { resolveLogiTarget } = require(
  path.join(repoRoot, "server/src/_secondary/allianceAi/fleetLogiTargeting"),
);

// Need is the engine's own ratio: 0 is untouched, 1 is about to die.
function needsOf(byEntityID) {
  return (entityID) => Number(byEntityID[entityID]) || 0;
}

test("the friendly the enemy called is the one repped", () => {
  // 802 is worse off, and it is not the one being shot. Repping it is the
  // grid-wide sweep's answer and the reason logi used to look asleep.
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801, 802],
    enemyCalledTargetIDs: [801],
    needRatioFor: needsOf({ 800: 0.1, 801: 0.3, 802: 0.7 }),
  });
  assert.equal(target, 801);
});

test("two enemy fleets calling two of ours: rep whichever is worse off", () => {
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801, 802],
    enemyCalledTargetIDs: [800, 802],
    needRatioFor: needsOf({ 800: 0.2, 801: 0.9, 802: 0.5 }),
  });
  assert.equal(target, 802, "801 is worse off but nobody is shooting it");
});

test("no call to read, and the sweep falls back to our own worst off", () => {
  // The enemy FC is dead, or the thing shooting us is a rat with no FC at all.
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801, 802],
    enemyCalledTargetIDs: [],
    needRatioFor: needsOf({ 800: 0.2, 801: 0.9, 802: 0.5 }),
  });
  assert.equal(target, 801);
});

test("a call naming a hull outside this fleet is not a call we can act on", () => {
  // The enemy called somebody else's ship -- another alliance's, or one of
  // ours that died between their pass and ours. Fall through, do not rep a
  // hull we have no business repping.
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801],
    enemyCalledTargetIDs: [9_999],
    needRatioFor: needsOf({ 800: 0.2, 801: 0.9 }),
  });
  assert.equal(target, 801);
});

test("a called hull at full health falls through to whoever actually needs it", () => {
  // The call is fresh and the damage has not landed yet. Cycling a rep onto an
  // undamaged hull is a wasted cycle the engine would refuse anyway.
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801],
    enemyCalledTargetIDs: [800],
    needRatioFor: needsOf({ 800: 0, 801: 0.4 }),
  });
  assert.equal(target, 801);
});

// Need alone was the wrong ranking, and the first fight with logi in it is what
// says so: the hull furthest down in a mixed fleet is almost always the cheapest
// one on the field, a tackle frigate out on its claim with the overspill of the
// enemy line on it. Need is scaled by what the hull is worth now.

const rolesOf = (byEntityID) => (entityID) => byEntityID[entityID] || "brawler";

test("of two hulls the enemy called, the reps go to the one worth more", () => {
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801],
    enemyCalledTargetIDs: [800, 801],
    needRatioFor: needsOf({ 800: 0.3, 801: 0.5 }),
    roleFor: rolesOf({ 800: "commander", 801: "tackle" }),
  });
  assert.equal(target, 800, "a frigate half dead does not outrank a hurt commander");
});

test("a cheap hull far enough gone still wins", () => {
  // A multiplier rather than a tier, on purpose: a tier would have a logi watch
  // a frigate die while a battleship took its first scratch.
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801],
    enemyCalledTargetIDs: [800, 801],
    needRatioFor: needsOf({ 800: 0.05, 801: 0.9 }),
    roleFor: rolesOf({ 800: "commander", 801: "tackle" }),
  });
  assert.equal(target, 801);
});

test("the fallback sweep weighs value the same way the called set does", () => {
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801],
    enemyCalledTargetIDs: [],
    needRatioFor: needsOf({ 800: 0.4, 801: 0.6 }),
    roleFor: rolesOf({ 800: "sniper", 801: "tackle" }),
  });
  assert.equal(target, 800, "the sniper is worth three of the frigate");
});

test("value never puts a rep on a hull that is not hurt", () => {
  // The engine would refuse the cycle anyway, and a logi holding reps on an
  // undamaged commander is a logi doing nothing while the line burns.
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801],
    enemyCalledTargetIDs: [],
    needRatioFor: needsOf({ 800: 0, 801: 0.2 }),
    roleFor: rolesOf({ 800: "commander", 801: "tackle" }),
  });
  assert.equal(target, 801);
});

test("a fleet with nobody hurt gets no rep target at all", () => {
  const target = resolveLogiTarget({
    fleetMemberIDs: [800, 801],
    enemyCalledTargetIDs: [800],
    needRatioFor: needsOf({}),
  });
  assert.equal(target, 0, "nobody needs reps -- do not go looking off-grid");
});
