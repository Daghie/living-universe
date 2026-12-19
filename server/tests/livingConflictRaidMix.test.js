"use strict";
// b25 draft option A (#285/#443 product proposal 1): the legacy raid lane's victim mix.
// livingConflictCivilianRaidShare (pre-b25 0.35) and livingConflictPoliceRaidMaxActive
// (0 = no cap). Shipped defaults since the owner ruling of 15 Nov: 0.6 and 1 (A3/A4). With the
// pre-b25 values (or the keys absent from a hand-built config) the draw must be exactly the old one:
// the golden below was recorded on an earlier dev build before the settings existed.
const test = require("node:test");
const assert = require("node:assert/strict");
const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");

function graph(count) {
  const result = new Map();
  for (let id = 1; id <= count; id++) result.set(id, [id - 1, id + 1].filter(n => n >= 1 && n <= count));
  return result;
}
// Two raiders, two civilians and eight pirate-police wings (police dominate a mixed draw, as in the x20 run), all in reach and all legal targets.
function world(createdAtMs) {
  const state = { createdAtMs, flights: {}, actors: {} };
  const rows = [
    ["raider-a", "pirate", 1, { raider: true }], ["raider-b", "pirate", 2, { raider: true }],
    ["hauler", "hauler", 4], ["miner", "miner", 5],
    ["police-a", "police", 3], ["police-b", "police", 6], ["police-c", "police", 7], ["police-d", "police", 8],
    ["police-e", "police", 9], ["police-f", "police", 3], ["police-g", "police", 6], ["police-h", "police", 7],
  ];
  for (const [flightID, family, systemID, extra] of rows) {
    state.actors[flightID] = { actorID: flightID, role: family };
    state.flights[flightID] = { flightID, family, actorIDs: [flightID], currentSystemID: systemID,
      homeCorporationID: family === "pirate" ? 1000134 : 1000035, ...(extra || {}) };
  }
  return state;
}
function adapters(config = {}) {
  return { config: { livingConflictEnabled: true, livingUniverseOffGridActivityTimeMultiplier: 1,
    livingConflictMaxActiveEncounters: 10, ...config },
  isFlightEligible: () => true, gateGraph: graph(10), isLegacyAttacker: flight => flight.raider === true,
  getSecurity: () => 0.3 };
}
// One legacy attempt per seed: the first tick arms the timer, the second schedules.
function draw(createdAtMs, config, prepare) {
  const state = world(createdAtMs), a = adapters(config);
  conflict.tick(state, createdAtMs, a);
  prepare?.(state);
  conflict.tick(state, state.nextConflictAtMs, a);
  const fresh = Object.values(state.encounters).filter(e => !e.preexisting);
  return fresh.length ? `${fresh[0].defenderFlightID}/${fresh[0].attackerFlightID}/${fresh[0].kind}` : "none";
}
const SEEDS = Array.from({ length: 40 }, (_, i) => 1_000 + i * 7_919);
const civilian = row => /^(hauler|miner)\//.test(row);

const GOLDEN = [
  "hauler/raider-a/pirate_interdiction", "miner/raider-b/pirate_interdiction", "miner/raider-b/pirate_interdiction",
  "hauler/raider-a/pirate_interdiction", "hauler/raider-b/pirate_interdiction", "police-g/raider-b/police_interception",
  "police-g/raider-b/police_interception", "police-h/raider-a/police_interception", "miner/raider-a/pirate_interdiction",
  "hauler/raider-a/pirate_interdiction", "police-c/raider-b/police_interception", "police-e/raider-b/police_interception",
  "hauler/raider-b/pirate_interdiction", "hauler/raider-a/pirate_interdiction", "miner/raider-b/pirate_interdiction",
  "miner/raider-b/pirate_interdiction", "police-a/raider-a/police_interception", "miner/raider-b/pirate_interdiction",
  "miner/raider-b/pirate_interdiction", "hauler/raider-a/pirate_interdiction", "hauler/raider-b/pirate_interdiction",
  "police-e/raider-a/police_interception", "miner/raider-b/pirate_interdiction", "miner/raider-b/pirate_interdiction",
  "miner/raider-a/pirate_interdiction", "miner/raider-b/pirate_interdiction", "miner/raider-b/pirate_interdiction",
  "police-g/raider-b/police_interception", "police-e/raider-a/police_interception", "miner/raider-b/pirate_interdiction",
  "hauler/raider-b/pirate_interdiction", "miner/raider-a/pirate_interdiction", "hauler/raider-b/pirate_interdiction",
  "police-e/raider-b/police_interception", "police-f/raider-b/police_interception", "hauler/raider-a/pirate_interdiction",
  "miner/raider-b/pirate_interdiction", "hauler/raider-a/pirate_interdiction", "miner/raider-b/pirate_interdiction",
  "police-e/raider-a/police_interception",
];

test("A0 unset settings keep today's victim and attacker draw exactly (golden from 196ed3e2)", () => {
  const rows = SEEDS.map(seed => draw(seed));
  assert.deepEqual(rows, GOLDEN);
  // The same numbers written out explicitly are the same draw.
  assert.deepEqual(SEEDS.map(seed => draw(seed, { livingConflictCivilianRaidShare: 0.35,
    livingConflictPoliceRaidMaxActive: 0 })), GOLDEN);
});

test("A1 civilian share 1: every raid takes a civilian while one is a legal target", () => {
  const rows = SEEDS.map(seed => draw(seed, { livingConflictCivilianRaidShare: 1 }));
  assert.ok(rows.every(civilian), rows.join(" "));
});

test("A1 civilian share 0.6 takes more civilians than today's 0.35 over the same seeds", () => {
  const today = SEEDS.map(seed => draw(seed)).filter(civilian).length;
  const proposed = SEEDS.map(seed => draw(seed, { livingConflictCivilianRaidShare: 0.6 })).filter(civilian).length;
  assert.ok(proposed > today, `today ${today}, proposed ${proposed}`);
});

test("A2 police raid cap: with one police_interception raid running, cap 1 picks no police victim", () => {
  const busy = state => {
    state.encounters["LUC-busy"] = { encounterID: "LUC-busy", phase: "staging", kind: "police_interception",
      preexisting: true, startsAtMs: Number.MAX_SAFE_INTEGER, endsAtMs: Number.MAX_SAFE_INTEGER,
      attackerFlightIDs: [], defenderFlightIDs: [] };
  };
  const capped = SEEDS.map(seed => draw(seed, { livingConflictPoliceRaidMaxActive: 1 }, busy));
  assert.ok(capped.every(row => row === "none" || civilian(row)), capped.join(" "));
  assert.ok(capped.some(civilian), "civilian raids still happen");
  const uncapped = SEEDS.map(seed => draw(seed, {}, busy));
  assert.ok(uncapped.some(row => row.startsWith("police-")), "without the cap police are still raided");
});

// b25 owner ruling 15 Nov (Q1): the shipped defaults are 0.6 civilian-only draws and at most one
// police-victim raid at a time. The way back is 0.35 and 0 (A0 above: exactly the old draw).
const shipped = () => Object.fromEntries(require("../src/config/schema")
  .filter(entry => ["livingConflictCivilianRaidShare", "livingConflictPoliceRaidMaxActive"].includes(entry.key))
  .map(entry => [entry.key, entry.defaultValue]));

test("A3 shipped defaults are the owner's values: civilian share 0.6, police-raid cap 1", () => {
  assert.deepEqual(shipped(), { livingConflictCivilianRaidShare: 0.6, livingConflictPoliceRaidMaxActive: 1 });
});

test("A4 with the shipped defaults raids take more civilians than the pre-b25 mix and never stack police raids", () => {
  const today = SEEDS.map(seed => draw(seed)).filter(civilian).length;
  const rows = SEEDS.map(seed => draw(seed, shipped()));
  assert.ok(rows.filter(civilian).length > today, `pre-b25 ${today}, shipped ${rows.filter(civilian).length}`);
  const busy = state => {
    state.encounters["LUC-busy"] = { encounterID: "LUC-busy", phase: "staging", kind: "police_interception",
      preexisting: true, startsAtMs: Number.MAX_SAFE_INTEGER, endsAtMs: Number.MAX_SAFE_INTEGER,
      attackerFlightIDs: [], defenderFlightIDs: [] };
  };
  const capped = SEEDS.map(seed => draw(seed, shipped(), busy));
  assert.ok(capped.every(row => row === "none" || civilian(row)), capped.join(" "));
});
