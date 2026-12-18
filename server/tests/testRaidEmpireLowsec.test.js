"use strict";
// b25 TEST ONLY lever (raid-mix report): EVEJS_LIVING_CONFLICT_TEST_RAID_EMPIRE_LOWSEC biases who the legacy raid lane
// attacks (empire hauler/miner in lowsec next to its own highsec, weakest raider), never the response rules.
// Unset, the lane is byte-identical; honoured only in a real source checkout.
const test = require("node:test");
const assert = require("node:assert/strict");
const conflict = require("../src/space/npc/ambientTraffic/livingConflictRuntime");
const lever = require("../src/_secondary/testRaidEmpireLowsec");

function lineGraph(count) {
  const graph = new Map();
  for (let id = 1; id <= count; id += 1) graph.set(id, [id - 1, id + 1].filter(n => n >= 1 && n <= count));
  return graph;
}
function world(rows) {
  const state = { createdAtMs: 1_000, flights: {}, actors: {} };
  for (const [flightID, family, systemID, extra] of rows) {
    state.actors[flightID] = { actorID: flightID, role: family };
    state.flights[flightID] = { flightID, family, actorIDs: [flightID], currentSystemID: systemID,
      homeCorporationID: family === "pirate" ? 1000134 : 1000035, nextTransitionAtMs: 7_777, ...(extra || {}) };
  }
  return state;
}
const RAIDER = { raider: true, ground: "g" };
function adapters(overrides = {}) {
  return {
    config: { livingConflictEnabled: true, livingUniverseOffGridActivityTimeMultiplier: 1 },
    isFlightEligible: () => true, gateGraph: lineGraph(40),
    isLegacyAttacker: flight => flight.raider === true, isWingSupplied: () => true,
    huntingGroundKey: flight => flight.ground || "", permitsTarget: () => true,
    responsePower: flight => flight.power || 10,
    isTestRaidVictim: flight => flight.empireLowsec === true,
    ...overrides,
  };
}
// Many civilians and police so the seeded draw has real choices; one empire lowsec miner.
const ROWS = [
  ["strong", "pirate", 1, { ...RAIDER, power: 40 }], ["weak", "pirate", 2, { ...RAIDER, power: 5 }],
  ["mid", "pirate", 3, { ...RAIDER, power: 20 }],
  ["police-a", "police", 4], ["police-b", "police", 5], ["hauler-a", "hauler", 6], ["miner-a", "miner", 7],
  ["empire-miner", "miner", 8, { empireLowsec: true }], ["hauler-b", "hauler", 9],
];
const schedule = (state, a, options) => conflict.scheduleEncounter(
  conflict._testing.ensureState(state, 10_000, a.config), 10_000, a, { legacy: true, ...options });

test("lever on: the victim is the empire lowsec hauler/miner and the weakest raider attacks", () => {
  const encounter = schedule(world(ROWS), adapters(), { testEmpireLowsec: true, preferCivilianDefender: true });
  assert.equal(encounter.defenderFlightID, "empire-miner");
  assert.equal(encounter.attackerFlightID, "weak");
  assert.deepEqual(encounter.attackerFlightIDs, ["weak"], "one wing, the weakest");
});

test("lever on, no empire lowsec victim: no raid (as today when nothing qualifies)", () => {
  const rows = ROWS.filter(row => row[0] !== "empire-miner");
  assert.equal(schedule(world(rows), adapters(), { testEmpireLowsec: true, preferCivilianDefender: true }), null);
});

test("tick: the lever forces the civilian draw and passes the option; unset, every pick is identical", () => {
  const run = (extra) => {
    const a = adapters({ allowLegacyScheduling: true, ...extra });
    const results = [];
    for (let seed = 1; seed <= 12; seed += 1) {
      const state = world(ROWS);
      state.createdAtMs = seed * 7_919;
      const current = conflict._testing.ensureState(state, 10_000, a.config);
      current.nextConflictAtMs = 1; // due now (0 would mean "not set yet")
      conflict.tick(state, 10_000, a);
      const encounter = Object.values(current.encounters || {})[0] || null;
      results.push(encounter && [encounter.defenderFlightID, encounter.attackerFlightID, encounter.targetSystemID]);
    }
    return results;
  };
  const dev = run({ isTestRaidVictim: undefined, responsePower: undefined });
  assert.deepEqual(run({ testRaidEmpireLowsec: () => false }), dev, "switch off = the dev selection, seed for seed");
  assert.ok(dev.some(row => row && row[0] !== "empire-miner"), "the dev draw picks other victims");
  const on = run({ testRaidEmpireLowsec: () => true });
  assert.ok(on.every(row => row && row[0] === "empire-miner" && row[1] === "weak"), JSON.stringify(on));
});

test("victim rule: empire hauler/miner, lowsec, own corridor entry 1 jump from its own highsec", () => {
  const corridors = {
    classify: id => (id >= 100 ? "lowsec" : "highsec"),
    corridorsFor: id => ({
      101: [{ entries: [{ factionID: 500001, jumps: 1, entrySystemID: 11 }] }],
      102: [{ entries: [{ factionID: 500001, jumps: 2, entrySystemID: 11 }] }],
      103: [{ entries: [{ factionID: 500002, jumps: 1, entrySystemID: 12 }] }],
      104: [{ entries: [{ factionID: 500001, jumps: 1, entrySystemID: 99 }] }],
    })[id] || [],
  };
  const rights = { permits: (factionID, id) => (factionID === 500001 && id === 11) || (factionID === 500002 && id === 12) };
  const ok = (family, systemID, factionID = 500001) => lever.isVictim({ family, currentSystemID: systemID },
    { factionOf: () => factionID, corridors, rights });
  assert.equal(ok("miner", 101), true);
  assert.equal(ok("hauler", 101), true);
  assert.equal(ok("police", 101), false, "police are not civilian victims");
  assert.equal(ok("miner", 102), false, "two jumps from its highsec");
  assert.equal(ok("miner", 103), false, "another empire's corridor entry");
  assert.equal(ok("miner", 104), false, "the entry system is not its own highsec");
  assert.equal(ok("miner", 11), false, "highsec is no raid ground");
  assert.equal(ok("miner", 101, 500010), false, "a pirate miner");
});

test("the env gate: unset -> off, silent; source checkout -> on; install -> refused with one WARN", () => {
  const lines = [], warn = line => lines.push(line);
  const read = (env, exists) => { lever.resetForTests(); return lever.enabled({ env, exists, warn }); };
  assert.equal(read({}, () => true), false);
  assert.equal(lines.length, 0);
  assert.equal(read({ [lever.NAME]: "1" }, () => true), true);
  assert.equal(read({ [lever.NAME]: "1" }, () => false), false);
  assert.match(lines.at(-1), /refused: test-only/);
  assert.equal(read({ [lever.NAME]: "yes" }, () => true), false);
  // Was /1 or true is required/: the b25 "any" mode (option B proof run) is a third accepted value.
  assert.match(lines.at(-1), /refused: 1, true or any is required/);
  assert.equal(read({ [lever.NAME]: "any" }, () => true), true);
  assert.equal(lever.mode(), "any");
  assert.equal(read({ [lever.NAME]: "true" }, () => true), true);
  assert.equal(lever.mode(), "corridor");
  assert.equal(read({ [lever.NAME]: "any" }, () => false), false, "any is refused in an install too");
  assert.equal(lever.mode(), null);
  lever.resetForTests();
  assert.equal(lever.NAME, "EVEJS_LIVING_CONFLICT_TEST_RAID_EMPIRE_LOWSEC");
});

test("victim rule, mode any: any lowsec system within 5 lowsec systems of its own highsec (b25 option B reach)", () => {
  // Line 11 (own highsec) - 101 .. 107 (lowsec) - 12 (another empire's highsec); no corridor entries at all.
  const ids = [11, 101, 102, 103, 104, 105, 106, 107, 12];
  const graph = new Map(ids.map((id, i) => [id, [ids[i - 1], ids[i + 1]].filter(Boolean)]));
  const corridors = { graph, classify: id => (id >= 100 ? "lowsec" : "highsec"), corridorsFor: () => [] };
  const rights = { permits: (factionID, id) => (factionID === 500001 && id === 11) || (factionID === 500002 && id === 12) };
  const ok = (systemID, { family = "miner", factionID = 500001, mode = "any", maxJumps = 5 } = {}) => lever.isVictim(
    { family, currentSystemID: systemID }, { factionOf: () => factionID, corridors, rights, mode, maxJumps });
  assert.equal(ok(101), true, "1 lowsec system from home");
  assert.equal(ok(105), true, "5 lowsec systems, the limit");
  assert.equal(ok(106), false, "6 lowsec systems: over the limit");
  assert.equal(ok(106, { factionID: 500002 }), true, "the other empire is 2 systems away on the far side");
  assert.equal(ok(101, { mode: "corridor" }), false, "the corridor mode still needs an own corridor entry");
  assert.equal(ok(103, { maxJumps: 2 }), false, "the jump limit is the response's setting");
  assert.equal(ok(101, { family: "police" }), false);
  assert.equal(ok(101, { factionID: 500010 }), false, "a pirate miner");
  assert.equal(ok(11), false, "highsec is no raid ground");
});
