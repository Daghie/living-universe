"use strict";

require("./helpers/testEnv")();

// b34 corp combat missions v1 (owner orders 46-49): virtual daily missions for combat pilots. Pure parts first:
// the ship cap, earned standing, the agent finder and the window roll. RED first: the module is new
// (MODULE_NOT_FOUND on e6ae93f5e). Design: internal-docs/reviewers/corp/DESIGN-b34-corp-combat-missions-v1-20261123.md.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  SHIP_MAX_LEVEL, STANDING_STEPS, DEFAULTS, LEVEL_RISK, levelOfStanding, maxLevelFor, chooseAgent, rollMission,
} = require("../src/_secondary/playerCorporations/playerCorpCombatMissions");
const { rollWindow } = require("../src/_secondary/playerCorporations/playerCorpFieldWork");

test("the ship cap is the owner's table: Frigate 1, Destroyer 2, Cruiser 3, Battlecruiser 3, Battleship 4", () => {
  assert.deepEqual({ ...SHIP_MAX_LEVEL }, { frigate: 1, destroyer: 2, cruiser: 3, battlecruiser: 3, battleship: 4 });
});

test("earned standing: a pilot starts at L1 and climbs with completed missions; steps are pinned", () => {
  assert.deepEqual([...STANDING_STEPS], [0, 5, 15, 40]);
  assert.deepEqual([0, 4.9, 5, 14.9, 15, 39.9, 40, 5000].map(levelOfStanding), [1, 1, 2, 2, 3, 3, 4, 4]);
  assert.equal(levelOfStanding(undefined), 1);
  assert.equal(levelOfStanding(-3), 1);
});

test("level = the lowest of ship cap (T2 one step up), the owner's maximum and the pilot's standing; a hull that cannot fight gets 0", () => {
  const veteran = 100;
  assert.equal(maxLevelFor({ hullClass: "battleship", done: veteran, ownerMax: 5 }), 4, "BS cap 4 even for a veteran");
  assert.equal(maxLevelFor({ hullClass: "cruiser", done: veteran, ownerMax: 5 }), 3);
  assert.equal(maxLevelFor({ hullClass: "frigate", done: veteran, ownerMax: 5 }), 1);
  assert.equal(maxLevelFor({ hullClass: "frigate", t2: true, done: veteran, ownerMax: 5 }), 2, "T2: one step up");
  assert.equal(maxLevelFor({ hullClass: "battleship", t2: true, done: veteran, ownerMax: 5 }), 4, "standing tops out at L4 in v1");
  assert.equal(maxLevelFor({ hullClass: "cruiser", done: 0, ownerMax: 5 }), 1, "a new pilot starts at L1 whatever the hull");
  assert.equal(maxLevelFor({ hullClass: "cruiser", done: 20, ownerMax: 5 }), 3);
  assert.equal(maxLevelFor({ hullClass: "cruiser", done: 20, ownerMax: 2 }), 2, "the owner's maximum lowers");
  assert.equal(maxLevelFor({ hullClass: "frigate", done: veteran, ownerMax: 5 }), 1, "and never raises above the ship cap");
  assert.equal(maxLevelFor({ hullClass: "covert_ops", done: veteran, ownerMax: 5 }), 0);
  assert.equal(maxLevelFor({ hullClass: null, done: veteran, ownerMax: 5 }), 0);
  assert.equal(maxLevelFor({ hullClass: "cruiser", done: veteran, ownerMax: 0 }), 0, "an owner maximum of 0 turns missions off for the pilot");
});

const AGENTS = [
  { agentID: 1, kind: "encounter", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 100 },
  { agentID: 2, kind: "encounter", pirateKey: "serpentis", level: 2, band: "highsec", solarSystemID: 101 },
  { agentID: 3, kind: "encounter", pirateKey: "blood", level: 3, band: "lowsec", solarSystemID: 102 },
  { agentID: 4, kind: "encounter", pirateKey: "angels", level: 3, band: "lowsec", solarSystemID: 103 },
  { agentID: 5, kind: "courier", pirateKey: "guristas", level: 3, band: "highsec", solarSystemID: 100 },
  { agentID: 6, kind: "encounter", pirateKey: null, level: 3, band: "highsec", solarSystemID: 100 },
];
const JUMPS = new Map([[100, 0], [101, 1], [102, 2], [103, 4]]);

test("the agent finder: combat (encounter) agents with a pirate faction, inside the range, level up to the pilot's; best level first, then nearest", () => {
  const pick = (extra) => chooseAgent({ agents: AGENTS, jumpsBySystem: JUMPS, rangeJumps: 3, level: 3, key: "w1", ...extra });
  assert.equal(pick().agent.agentID, 3, "the L3 agent 2 jumps away beats the nearer L1 and L2 agents; agent 4 is 4 jumps out");
  assert.equal(pick({ level: 2 }).agent.agentID, 2);
  assert.equal(pick({ level: 1 }).agent.agentID, 1);
  assert.equal(pick({ rangeJumps: 1 }).agent.agentID, 2, "the range limits it");
  assert.equal(pick({ rangeJumps: 0 }).agent.agentID, 1);
  assert.equal(pick({ level: 0 }), null, "level 0: no mission");
  assert.equal(pick({ agents: [AGENTS[4], AGENTS[5]] }), null, "no courier agents, no agents without a pirate faction");
  assert.equal(pick({ jumpsBySystem: new Map() }), null, "no system in range: nothing");
  assert.deepEqual(pick().jumps, 2);
});

test("the agent finder is deterministic and spreads equal agents by the window key", () => {
  const twins = [
    { agentID: 10, kind: "encounter", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 100 },
    { agentID: 11, kind: "encounter", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 100 },
    { agentID: 12, kind: "encounter", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 100 },
  ];
  const ids = [];
  for (let n = 0; n < 40; n += 1) ids.push(chooseAgent({ agents: twins, jumpsBySystem: JUMPS, rangeJumps: 3, level: 1, key: `w${n}` }).agent.agentID);
  assert.deepEqual(ids, ids.map((_, n) => chooseAgent({ agents: twins, jumpsBySystem: JUMPS, rangeJumps: 3, level: 1, key: `w${n}` }).agent.agentID));
  assert.ok(new Set(ids).size === 3, "all three agents are used over many windows");
});

const PAY = { 1: { isk: 46_000, baseLP: 71 }, 2: { isk: 130_000, baseLP: 200 }, 3: { isk: 400_000, baseLP: 700 }, 4: { isk: 1_000_000, baseLP: 2000 } };
function seeded(values) {
  let index = 0;
  return () => values[index++ % values.length];
}
const roll = (extra = {}) => rollMission({
  level: 2, pay: PAY, hullClass: "cruiser", security: 0.9, progress: 0.5, windowMs: 30 * 60 * 1000,
  random: seeded([0.99, 0.5, 0.5, 0.5]), riskMultiplier: 1, lpFactor: 1, ...extra,
});

test("a mission window pays the level's pay pro rata to the worked time, in the ratting outcome shape (so tax, loss and the roster stay unchanged)", () => {
  const outcome = roll();
  const ratting = rollWindow({ activity: "ratting", hullClass: "cruiser", security: 0.9, progress: 0.5, windowMs: 30 * 60 * 1000, random: seeded([0.99, 0.5, 0.5, 0.5]) });
  for (const key of Object.keys(ratting)) assert.ok(key in outcome, `outcome has ${key}`);
  assert.equal(outcome.lost, false);
  assert.equal(outcome.gross, outcome.bounty + outcome.loot);
  assert.ok(outcome.gross > ratting.gross, "the mission reward comes on top of the rat bounties and loot");
  assert.ok(outcome.gross - ratting.gross <= PAY[2].isk * 1.2, `the reward part ${outcome.gross - ratting.gross} is a share of one L2 mission`);
  assert.equal(outcome.mission.level, 2);
  assert.ok(outcome.lp > 0 && outcome.lp <= PAY[2].baseLP);
  assert.ok(outcome.missionsDone > 0 && outcome.missionsDone <= 1);
});

test("longer windows pay more; level 4 pays more than level 1", () => {
  assert.ok(roll({ windowMs: 30 * 60 * 1000 }).gross > roll({ windowMs: 15 * 60 * 1000 }).gross);
  assert.ok(roll({ level: 4 }).gross > roll({ level: 1 }).gross);
});

test("loss: a higher level is riskier at the same roll; a lost window keeps only what was earned before it and loses the loot, no LP after the loss", () => {
  const risky = (level) => rollMission({ level, pay: PAY, hullClass: "cruiser", security: 0.3, progress: 0, windowMs: 30 * 60 * 1000, random: seeded([0.5, 0.5, 0.5, 0.5]), riskMultiplier: 20, lpFactor: 1 });
  assert.ok(risky(4).riskPerHour > risky(1).riskPerHour, "L4 more dangerous than L1");
  const lost = rollMission({ level: 4, pay: PAY, hullClass: "cruiser", security: 0.3, progress: 0, windowMs: 30 * 60 * 1000, random: seeded([0.0, 0.5, 0.5, 0.5]), riskMultiplier: 3, lpFactor: 1 });
  assert.equal(lost.lost, true);
  assert.equal(lost.loot, 0);
  assert.ok(lost.workedShare < 1);
  const kept = rollMission({ level: 4, pay: PAY, hullClass: "cruiser", security: 0.3, progress: 0, windowMs: 30 * 60 * 1000, random: seeded([0.99, 0.5, 0.5, 0.5]), riskMultiplier: 3, lpFactor: 1 });
  assert.ok(lost.missionsDone < kept.missionsDone, "a lost window completes less");
});

test("the roll is a pure function of the window's random stream (restart-safe)", () => {
  assert.deepEqual(roll(), roll());
  assert.notDeepEqual(roll({ random: seeded([0.99, 0.1, 0.1, 0.1]) }).gross, roll({ random: seeded([0.99, 0.9, 0.9, 0.9]) }).gross, "the variance roll moves the pay");
});

test("defaults: agent-range alias 5 jumps (item 87 Q5; the center radius is the effective range), owner max 4, switch ON (order 50)", () => {
  assert.deepEqual({ ...DEFAULTS }, { enabled: true, rangeJumps: 5, ownerMaxLevel: 4 });
});

test("economy (coord decision 23 Nov, owner order 46): a mission window never earns less than ratting the same minutes, and an L4 battleship earns between 1x and 1.5x of it", () => {
  const request = { hullClass: "battleship", security: 0.9, progress: 0.5, windowMs: 63 * 60 * 1000, random: seeded([0.99, 0.5, 0.5, 0.5]) };
  const ratting = rollWindow({ activity: "ratting", ...request, random: seeded([0.99, 0.5, 0.5, 0.5]) });
  const mission = rollMission({ ...request, level: 4, pay: PAY, lpFactor: 1, random: seeded([0.99, 0.5, 0.5, 0.5]) });
  assert.equal(mission.lost, false);
  assert.ok(mission.gross >= ratting.gross, `mission ${mission.gross} >= ratting ${ratting.gross}`);
  assert.ok(mission.gross < ratting.gross * 1.5, `mission ${mission.gross} < 1.5 x ratting ${ratting.gross}`);
  assert.ok(mission.rats > 0, "the rat kills still count");
});

test("level risk runs 0.6 (L1) to 1.0 (L4 = the ratting risk), coord decision 23 Nov", () => {
  assert.deepEqual({ ...LEVEL_RISK }, { 1: 0.6, 2: 0.7, 3: 0.85, 4: 1.0, 5: 1.0 });
});

test("expected NET (coord decision 23 Nov): at level 4 in a battleship, high-sec and low-sec, gross minus the hull's expected loss per hour is not below ratting's", () => {
  const HULL_VALUE = 150_000_000;
  for (const security of [0.9, 0.3]) {
    const request = { hullClass: "battleship", security, progress: 0.5, windowMs: 63 * 60 * 1000 };
    const ratting = rollWindow({ activity: "ratting", ...request, random: seeded([0.99, 0.5, 0.5, 0.5]) });
    const mission = rollMission({ ...request, level: 4, pay: PAY, lpFactor: 1, random: seeded([0.99, 0.5, 0.5, 0.5]) });
    const net = (outcome) => outcome.gross / outcome.hours - outcome.riskPerHour * HULL_VALUE;
    assert.ok(net(mission) >= net(ratting), `net/h mission ${net(mission)} >= ratting ${net(ratting)} at ${security}`);
  }
});
