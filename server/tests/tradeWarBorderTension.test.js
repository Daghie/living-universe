"use strict";
require("./helpers/testEnv")();
// b29 #580 (B-lite) with the owner rule Q-G4: border tension, the real input of the trade-war detection, LOW-SEC ONLY.
// Pure rules with a hand-built map.
const test = require("node:test"), assert = require("node:assert/strict");
const tension = require("../src/_secondary/factionMarkets/borderTension");
const campaigns = require("../src/_secondary/factionMarkets/campaigns");

const HOUR = 3_600_000, NOW = 1_800_000_000_000;
// High-sec: 101 and 102 (faction 1), 201 (faction 2), 301 (faction 3). Low-sec: 111 (faction 1), 112 and 113 (faction 2).
// Gates: 101-201 is a hostile HIGH-SEC border (skipped); 111-112 is a hostile LOW-SEC border (counts); 1 and 3 are friends.
const SYSTEMS = [{ solarSystemID: 101, regionID: 10 }, { solarSystemID: 102, regionID: 10 }, { solarSystemID: 111, regionID: 11 },
  { solarSystemID: 112, regionID: 12 }, { solarSystemID: 113, regionID: 12 }, { solarSystemID: 201, regionID: 20 },
  { solarSystemID: 301, regionID: 30 }, { solarSystemID: 900, regionID: 90 }];
const OWNER = { 101: 1, 102: 1, 111: 1, 112: 2, 113: 2, 201: 2, 301: 3 };
const LOW = new Set([111, 112, 113]);
const GATES = { 101: [201, 102, 111], 102: [101, 301], 111: [101, 112], 112: [111, 113], 113: [112], 201: [101], 301: [102], 900: [] };
const friendly = (a, b) => [a, b].sort().join() === "1,3";
const borders = (extra = {}) => tension.buildBorders({ systems: SYSTEMS, ownerOf: s => OWNER[s.solarSystemID] || 0,
  neighbours: id => GATES[id], friendly, isEmpire: id => id <= 3, isLowsec: id => LOW.has(id), ...extra });

test("#580 the map: the hostile LOW-sec gate counts, the hostile HIGH-SEC gate is only listed as skipped", () => {
  const map = borders();
  assert.deepEqual([...map.keys()], ["1:2"], "1-3 are friends");
  const pair = map.get("1:2");
  assert.deepEqual(pair.edges, [[111, 112]]);
  assert.equal(pair.bothEnds, 1);
  assert.equal(pair.fallback, false);
  assert.deepEqual([...pair.systems].sort((x, y) => x[0] - y[0]), [[111, 11], [112, 12]], "low-sec ends only");
  assert.deepEqual(pair.highsecEdges, [[101, 201]]);
});

test("#580 fallback: a pair with NO low-sec gate counts its mixed gates on the LOW-sec end only; high-high never", () => {
  // 131 (high, faction 1) - 141 (low, faction 2); 151 (high, 1) - 251 (high, 2).
  const sys = [131, 141, 151, 251].map(id => ({ solarSystemID: id, regionID: 50 }));
  const owners = { 131: 1, 141: 2, 151: 1, 251: 2 }, gates = { 131: [141], 141: [131], 151: [251], 251: [151] };
  const map = tension.buildBorders({ systems: sys, ownerOf: s => owners[s.solarSystemID], neighbours: id => gates[id], friendly: () => false,
    isEmpire: id => id <= 3, isLowsec: id => id === 141 });
  const pair = map.get("1:2");
  assert.equal(pair.fallback, true);
  assert.equal(pair.bothEnds, 0);
  assert.deepEqual(pair.edges, [[141, 141]], "the low-sec end only");
  assert.deepEqual(pair.highsecEdges, [[151, 251]]);
  const live = world(flight("a", 1, 131), flight("b", 2, 141));
  const noTension = tension.book({ borders: map, flights: live.flights, actors: {}, factionOf: f => Math.trunc(f.homeCorporationID / 1000),
    corpOf: faction => faction * 1000, tension: {}, nowMs: NOW });
  assert.equal(noTension.stats.presence, 0, "A at the high-sec end does not count");
  const both = world(flight("a", 1, 141), flight("b", 2, 141));
  assert.equal(tension.book({ borders: map, flights: both.flights, actors: {}, factionOf: f => Math.trunc(f.homeCorporationID / 1000),
    corpOf: faction => faction * 1000, tension: {}, nowMs: NOW }).stats.presence, 1, "both at the low-sec end counts");
});

function flight(id, faction, system, extra = {}) {
  return [id, { flightID: id, family: "police", homeCorporationID: faction * 1000, currentSystemID: system, actorIDs: [id + "a"], ...extra }];
}
const world = (...rows) => ({ flights: Object.fromEntries(rows), actors: {} });
function check(state, living, nowMs, extra = {}) {
  return tension.book({ borders: borders(), flights: living.flights, actors: living.actors,
    factionOf: f => Math.trunc(f.homeCorporationID / 1000), corpOf: faction => faction * 1000, tension: state, nowMs, ...extra });
}
const detect = (booked, nowMs) => campaigns.detectWars({ encounters: booked.encounters, flights: booked.flights,
  factionOf: f => Math.trunc(f.homeCorporationID / 1000), friendly, isEmpire: id => id <= 3, regionOfSystem: () => 11, nowMs });

test("#580 both empires armed at a low-sec gate: the first check notes it, the second opens the war", () => {
  const state = {};
  assert.equal(check(state, world(flight("a", 1, 111), flight("b", 2, 113)), NOW).stats.presence, 0, "B two systems away: not at the gate");
  const together = world(flight("a", 1, 111), flight("b", 2, 112));        // one on each side of the gate 111-112
  const first = check(state, together, NOW + HOUR);
  assert.deepEqual(first.stats, { presence: 1, rows: 0, contested: { "1:2": 1 }, skippedHighsec: 0 });
  assert.deepEqual(Object.keys(first.encounters), []);
  assert.deepEqual(state, { "1:2:111-112": NOW + HOUR });
  const second = check(state, together, NOW + 2 * HOUR);
  assert.equal(second.stats.rows, 2);
  const wars = detect(second, NOW + 2 * HOUR);
  assert.equal(wars.get("1:2:11").count, 2, "two engagements in the window");
  assert.equal(wars.get("2:1:11").count, 2);
  const sameSystem = world(flight("a", 1, 111), flight("b", 2, 112));
  assert.equal(check({}, sameSystem, NOW).stats.presence, 1, "both in one end system counts too");
});

test("#580 OWNER RULE: both empires armed at a high-sec border gate give no signal, only skippedHighsec", () => {
  const state = {};
  const high = world(flight("a", 1, 101), flight("b", 2, 201));
  const first = check(state, high, NOW);
  assert.deepEqual(first.stats, { presence: 0, rows: 0, contested: { "1:2": 0 }, skippedHighsec: 1 });
  const second = check(state, high, NOW + HOUR);
  assert.equal(second.stats.rows, 0, "never a row");
  assert.deepEqual(state, {}, "nothing noted either");
  const inside = world(flight("a", 1, 102), flight("b", 2, 201));
  assert.equal(check({}, inside, NOW).stats.skippedHighsec, 0, "two empires in high-sec that are not at a gate");
  const door = world(flight("a", 1, 101), flight("b", 2, 112));
  assert.equal(check({}, door, NOW).stats.presence, 0, "A at a high-sec system does not make tension at the low-sec gate");
});

test("#580 what does not count: one side missing, an unarmed flight, a gap over 24 h, a friendly pair, nothing booked twice", () => {
  const together = world(flight("a", 1, 111), flight("b", 2, 112));
  const alone = world(flight("a", 1, 111));
  const state = {};
  check(state, together, NOW);
  assert.equal(check(state, alone, NOW + HOUR).stats.presence, 0, "one side alone");
  const unarmed = world(flight("a", 1, 111), flight("b", 2, 112, { family: "hauler" }));
  assert.equal(check({}, unarmed, NOW).stats.presence, 0, "a hauler is not an armed wing");
  const roles = { actors: { ba: { role: "escort" } }, flights: Object.fromEntries([flight("a", 1, 111), flight("b", 2, 112, { family: "convoy" })]) };
  assert.ok(check({}, roles, NOW).stats.presence >= 1, "an escort actor makes a convoy armed");
  const late = {};
  check(late, together, NOW);
  assert.equal(check(late, together, NOW + 25 * HOUR).stats.rows, 0, "the earlier tension is older than 24 h");
  const friends = world(flight("a", 1, 102), flight("c", 3, 102));
  const f = check({}, friends, NOW);
  assert.equal(f.stats.presence, 0, "friends are not a war");
  assert.deepEqual(f.stats.contested, { "1:2": 0 }, "every hostile pair is listed, contested or not");
  const old = { "1:2:111-112": NOW - 30 * HOUR, "9:9:9": NOW - 26 * HOUR };
  check(old, alone, NOW);
  assert.deepEqual(old, {}, "entries older than 24 h are dropped");
});

test("#580 the stored map is capped", () => {
  const state = {};
  for (let i = 0; i < 100; i += 1) state[`1:2:${i}-${i + 1}`] = NOW - i * 1000;
  check(state, world(flight("a", 1, 111)), NOW);
  assert.equal(Object.keys(state).length, tension.MAX_TENSION_ENTRIES);
  assert.ok(state["1:2:0-1"], "the newest entries stay");
});

test("#580 booking copies: the living state is not touched and rows carry the border-tension mark, not the proof mark", () => {
  const state = { "1:2:111-112": NOW };
  const living = world(flight("a", 1, 111), flight("b", 2, 112));
  const before = JSON.stringify(living);
  const booked = check(state, living, NOW + HOUR);
  assert.equal(JSON.stringify(living), before);
  assert.ok(Object.keys(booked.encounters).length >= 2);
  for (const row of Object.values(booked.encounters)) {
    assert.equal(row.kind, "regional_campaign_engagement");
    assert.equal(row.borderTension, true);
    assert.equal(row.tradeWarProof, undefined);
  }
  const tally = {};
  campaigns.detectWars({ encounters: booked.encounters, flights: booked.flights, factionOf: f => Math.trunc(f.homeCorporationID / 1000),
    friendly, isEmpire: id => id <= 3, regionOfSystem: () => 11, nowMs: NOW + HOUR, tally });
  assert.equal(tally.engagements, 0, "the diag tally counts real engagements only");
});

test("#580 cool-down: a pair whose campaign closed less than 3 days ago books no rows (the tension is still noted)", () => {
  const closedAt = NOW - 2 * 86_400_000;
  const trade = { campaigns: { x: { status: "closed", factionID: 2, enemyFactionID: 1, closedAtMs: closedAt },
    y: { status: "open", factionID: 1, enemyFactionID: 3, closedAtMs: 0 }, z: { status: "closed", factionID: 1, enemyFactionID: 3, closedAtMs: NOW - 4 * 86_400_000 } } };
  const cooling = tension.coolingPairs(trade, NOW);
  assert.deepEqual([...cooling], ["1:2"], "only the pair closed within 3 days; open and older campaigns do not cool");
  const together = world(flight("a", 1, 111), flight("b", 2, 112));
  const state = { "1:2:111-112": NOW - HOUR };
  const cooled = check(state, together, NOW, { cooling });
  assert.equal(cooled.stats.rows, 0);
  assert.equal(state["1:2:111-112"], NOW, "the tension is still noted");
  assert.ok(check({ "1:2:111-112": NOW - HOUR }, together, NOW, { cooling: new Set() }).stats.rows >= 2, "cooled down: rows again");
  assert.equal(tension.coolingPairs(trade, NOW + 2 * 86_400_000).size, 0, "3 days after the close it is over");
  // The check closes an ending campaign right AFTER the booking and may open the next war in the same call: a campaign that
  // ends by time or budget now already counts as resting.
  const ending = { campaigns: { e: { status: "open", factionID: 1, enemyFactionID: 2, endsAtMs: NOW, spentCents: 0, budgetCents: 100 },
    f: { status: "open", factionID: 1, enemyFactionID: 3, endsAtMs: NOW + HOUR, spentCents: 100, budgetCents: 100 },
    g: { status: "open", factionID: 2, enemyFactionID: 3, endsAtMs: NOW + HOUR, spentCents: 5, budgetCents: 100 } } };
  assert.deepEqual([...tension.coolingPairs(ending, NOW)].sort(), ["1:2", "1:3"], "ended by time or spent budget; a healthy open campaign does not rest");
});

test("#580 the cool-down is 3 sim days, and only a source checkout may shorten it for a proof night", () => {
  assert.equal(tension.cooldownMs({ env: {} }), 3 * 86_400_000);
  assert.equal(tension.cooldownMs({ env: { [tension.COOLDOWN_ENV]: "6" }, exists: () => true, warn: () => {} }), 6 * HOUR);
  const warns = [];
  assert.equal(tension.cooldownMs({ env: { [tension.COOLDOWN_ENV]: "6" }, exists: () => false, warn: line => warns.push(line) }), 3 * 86_400_000,
    "refused outside a source checkout");
  assert.match(warns[0], /test-only/);
  assert.equal(tension.cooldownMs({ env: { [tension.COOLDOWN_ENV]: "500" }, exists: () => true, warn: () => {} }), 3 * 86_400_000, "out of range");
});
