"use strict";

require("./helpers/testEnv")();

// Item 87 lane C, Q5 (owner 7 Dec): a combat pilot's agent range IS its operation center's Radius (the Centers
// page SetCenter radius field, 0-5); the 0-10 CEO "Agent range" retires to an alias (default 5, it was 3).
// RED first: on c5c8a9344 the effective range is the corp setting (rangeJumps default 3), so the 5-jump agent
// row fails and the 6-jump row passes the wrong way.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  AGENT_RANGE_MAX, DEFAULT_AGENT_RANGE_JUMPS, DEFAULTS, agentRangeFor, chooseAgent,
} = require("../src/_secondary/playerCorporations/playerCorpCombatMissions");
const { buildCombatMissionDeps, centerRadiusOf } = require("../src/_secondary/playerCorporations/missions/combatMissionWiring");
const { createCombatMissionSettings } = require("../src/_secondary/playerCorporations/missions/combatMissionSettings");

const AGENTS = [
  { agentID: 11, kind: "encounter", pirateKey: "guristas", level: 1, band: "highsec", solarSystemID: 100 },
  { agentID: 12, kind: "encounter", pirateKey: "serpentis", level: 2, band: "highsec", solarSystemID: 105 },
  { agentID: 13, kind: "encounter", pirateKey: "blood", level: 3, band: "lowsec", solarSystemID: 106 },
];

test("the alias default is 5 jumps (it was 3) and the center radius caps at 5", () => {
  assert.equal(DEFAULT_AGENT_RANGE_JUMPS, 5);
  assert.equal(AGENT_RANGE_MAX, 5);
  assert.deepEqual({ ...DEFAULTS }, { enabled: true, rangeJumps: 5, ownerMaxLevel: 4 });
  assert.equal(agentRangeFor({}), 5);
  assert.equal(agentRangeFor({ centerRadius: 5 }), 5);
  assert.equal(agentRangeFor({ centerRadius: 3 }), 3);
  assert.equal(agentRangeFor({ centerRadius: 0 }), 0);
  assert.equal(agentRangeFor({ centerRadius: 9 }), 5, "a radius outside the center field falls back to the alias");
  assert.equal(agentRangeFor({ centerRadius: null, aliasRangeJumps: 7 }), 7, "an old stored alias still reads");
  assert.equal(agentRangeFor({ centerRadius: 2, aliasRangeJumps: 7 }), 2, "the center wins over the alias");
});

function rings(jumpsBySystem, range) {
  const out = new Map();
  for (const [systemID, jumps] of jumpsBySystem) if (jumps <= range) out.set(systemID, jumps);
  return out;
}

test("a 5-jump agent is chosen inside the center radius and a 6-jump agent is not (revert: range 3 picks neither)", () => {
  const jumps = new Map([[100, 0], [105, 5], [106, 6]]);
  const range = agentRangeFor({ centerRadius: 5 });
  assert.equal(range, 5);
  const near = { agents: AGENTS, jumpsBySystem: rings(jumps, range), rangeJumps: range, level: 3, key: "w" };
  assert.equal(chooseAgent(near).agent.agentID, 12, "the L2 agent exactly 5 jumps out is chosen; the L3 agent 6 jumps out is out of range");
  const outside = { agents: AGENTS, jumpsBySystem: rings(jumps, 6), rangeJumps: 6, level: 3, key: "w" };
  assert.equal(chooseAgent(outside).agent.agentID, 13, "control: with 6 jumps allowed the L3 agent wins");
});

test("a member's center radius: its own center by base station, else the HQ center; no center says nothing", () => {
  const centers = {
    of: (corpID) => corpID === 7 ? {
      hqStationID: 500,
      centers: [
        { stationID: 500, isHQ: true, radius: 1 },
        { stationID: 600, isHQ: false, radius: 4 },
      ],
    } : { hqStationID: 0, centers: [] },
  };
  const basePlacement = { baseOf: (member) => (member.characterID === 2 ? { stationID: 600 } : { stationID: 500 }) };
  const atBase = { characterID: 2, corporationID: 7 };
  const atHq = { characterID: 3, corporationID: 7 };
  assert.equal(centerRadiusOf({ centers, basePlacement }, atBase), 4);
  assert.equal(centerRadiusOf({ centers, basePlacement }, atHq), 1);
  assert.equal(centerRadiusOf({ centers, basePlacement }, { characterID: 2, corporationID: 8 }), null);
  assert.equal(centerRadiusOf({ centers: null, basePlacement }, atBase), null);
});

function missionDeps(overrides = {}) {
  const settings = overrides.settings || {
    of: () => ({ rangeJumps: 3, maxLevel: 4 }),
    set: () => ({ success: true }),
  };
  return buildCombatMissionDeps({
    enabled: () => true,
    settings,
    agentIndex: new Map(AGENTS.map((agent) => [agent.agentID, agent])),
    systemsWithin: (systemID, radius) => [{ systemID: 105, jumps: 5 }, { systemID: 106, jumps: 6 }].filter((entry) => entry.jumps <= radius),
    getAgentByID: (agentID) => ({ agentID, kind: "encounter", pirateKey: "guristas",
      solarSystemID: agentID === 12 ? 105 : 0, stationID: agentID === 12 ? 600123 : 0 }),
    isOrdinarySecurityAgent: () => true,
    payTable: () => ({}),
    techLevelOf: () => 1,
    adjustLp: () => ({ success: true }),
    ...overrides.deps,
  });
}

test("combatMissionWiring.rangeFor reads the member's center radius; the stored alias is the fallback", () => {
  const centers = { of: () => ({ hqStationID: 500, centers: [{ stationID: 600, isHQ: false, radius: 5 }, { stationID: 500, isHQ: true, radius: 1 }] }) };
  const basePlacement = { baseOf: (member) => ({ stationID: member.characterID === 2 ? 600 : 500 }) };
  const missions = missionDeps({ deps: { centers, basePlacement } });
  assert.equal(missions.rangeFor({ characterID: 2, corporationID: 7 }), 5, "center radius 5");
  assert.equal(missions.rangeFor({ characterID: 3, corporationID: 7 }), 1, "HQ center radius 1");
  const noCenter = missionDeps({ deps: { centers: null, basePlacement: null } });
  assert.equal(noCenter.rangeFor({ characterID: 2, corporationID: 7 }), 3, "the retired alias still answers");
});

test("the mission intent names the agent's station anchor; an agent record that cannot say gives null", () => {
  const missions = missionDeps();
  assert.deepEqual(missions.missionIntentFor(12), { agentID: 12, agentSystemID: 105, agentStationID: 600123 });
  assert.equal(missions.missionIntentFor(11), null);
  assert.equal(missions.missionIntentFor(999), null);
});

test("the settings row keeps the alias clamped 0-10 and defaults to 5; the center is not written there", () => {
  const repo = { rows: new Map(), read(table, pathArg) { return this.rows.has(pathArg) ? { success: true, data: this.rows.get(pathArg) } : { success: false }; }, write(table, pathArg, value) { this.rows.set(pathArg, value); return { success: true }; } };
  const settings = createCombatMissionSettings({
    getCorporationRecord: (id) => (id === 7 ? { corporationID: 7, ceoID: 1 } : null),
    repo,
    now: () => 1,
  });
  assert.deepEqual(settings.of(7), { rangeJumps: DEFAULT_AGENT_RANGE_JUMPS, maxLevel: 4 });
  assert.deepEqual(settings.set({ corporationID: 7, characterID: 1, rangeJumps: 5 }).data, { rangeJumps: 5, maxLevel: 4 });
});
