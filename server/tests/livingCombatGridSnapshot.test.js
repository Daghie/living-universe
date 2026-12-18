"use strict";
// Who counts as hostile to a group on a grid (combat-w1, design sec 2).
const test = require("node:test");
const assert = require("node:assert/strict");
const { createGridSnapshot } = require("../src/_secondary/livingCombatPilots/gridSnapshot");

const P = (characterID, fleetID = 0) => ({ characterID, fleetID, typeID: 12015, damage: 0, armorDamage: 0 });
function fixture({ players, lawful = true, timers = [], friends = [] }) {
  const snap = createGridSnapshot({
    fighters: () => [{ entityID: 1 }, { entityID: 2 }],
    players: () => players,
    timerHostile: id => timers.includes(id),
    friendly: id => friends.includes(id),
    lawful: () => lawful,
  });
  return snap.snapshot({ systemID: 1, factionID: 10, aggressors: [] });
}

test("highsec: only players with an aggression timer vs the faction (and their fleet mates) are hostile", () => {
  const s = fixture({ players: [P(1, 5), P(2, 5), P(3), P(4, 9)], timers: [1] });
  assert.deepEqual(s.hostile.map(h => h.characterID), [1, 2]);
});

test("aggressors named by the caller are hostile even without a timer", () => {
  const snap = createGridSnapshot({ fighters: () => [{}], players: () => [P(1), P(2)], timerHostile: () => false,
    friendly: () => false, lawful: () => true });
  assert.deepEqual(snap.snapshot({ systemID: 1, factionID: 10, aggressors: [2] }).hostile.map(h => h.characterID), [2]);
});

test("low / null security: every non-friendly player is hostile, friendly ones are not", () => {
  const s = fixture({ players: [P(1), P(2), P(3)], lawful: false, friends: [2] });
  assert.deepEqual(s.hostile.map(h => h.characterID), [1, 3]);
});

test("no group hulls on the grid: no hostile work is done", () => {
  let reads = 0;
  const snap = createGridSnapshot({ fighters: () => [], players: () => { reads += 1; return []; },
    timerHostile: () => false, friendly: () => false, lawful: () => false });
  assert.deepEqual(snap.snapshot({ systemID: 1, factionID: 10 }), { own: [], hostile: [] });
  assert.equal(reads, 0);
});

test("the anchor hull (where the fight is) is handed to both providers, so they can cut the system down to one grid", () => {
  const seen = [];
  const snap = createGridSnapshot({
    fighters: (systemID, factionID, anchorEntityID) => { seen.push(["fighters", anchorEntityID]); return [{ entityID: 1 }]; },
    players: (systemID, anchorEntityID) => { seen.push(["players", anchorEntityID]); return [P(1)]; },
    timerHostile: () => true, friendly: () => false, lawful: () => true });
  snap.snapshot({ systemID: 1, factionID: 10, aggressors: [], anchorEntityID: 4242 });
  assert.deepEqual(seen, [["fighters", 4242], ["players", 4242]]);
});
