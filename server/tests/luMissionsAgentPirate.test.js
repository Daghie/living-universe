"use strict";

// in live EVE the enemy a security agent sends you against follows the agent's own
// faction, not the system. The agent index gives an empire agent that empire's usual pirate first, and falls
// back to the system's pirate only for an agent with no empire pirate.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createAgentIndex } = require("../src/_secondary/luMissions/agentIndex");

function indexWith(pirateKeyBySystem, agents) {
  return createAgentIndex({
    listAgents: () => agents,
    securityBandOf: () => "highsec",
    pirateKeyOf: (systemID) => pirateKeyBySystem[systemID],
  });
}

test("an empire agent takes its empire's pirate even in another pirate's system", () => {
  const index = indexWith({ 1: "angels", 2: "guristas", 3: "mixed" }, [
    { agentID: 11, solarSystemID: 1, factionID: 500001, corporationID: 1000001, level: 2, missionKind: "encounter" },
    { agentID: 12, solarSystemID: 2, factionID: 500004, corporationID: 1000001, level: 2, missionKind: "encounter" },
    { agentID: 13, solarSystemID: 3, factionID: 500003, corporationID: 1000001, level: 2, missionKind: "encounter" },
  ]);
  assert.equal(index.get(11).pirateKey, "guristas", "Caldari agent in an Angel system still meets Guristas");
  assert.equal(index.get(12).pirateKey, "serpentis", "Gallente agent in a Guristas system meets Serpentis");
  assert.equal(index.get(13).pirateKey, "blood", "Amarr agent in a mixed system meets Blood Raiders");
});

test("an agent with no empire pirate falls back to the system's pirate", () => {
  const index = indexWith({ 1: "angels" }, [
    { agentID: 21, solarSystemID: 1, factionID: 500005, corporationID: 1000001, level: 2, missionKind: "encounter" },
  ]);
  assert.equal(index.get(21).pirateKey, "angels");
});
