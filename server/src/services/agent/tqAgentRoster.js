"use strict";

// The agents Tranquility's agentMgr.GetAgents lists.
//
// TQ leaves a set of agents out of that reply (Society of Conscious Thought, Jove and
// CONCORD agents, tutorial agents, level 6 agents and a group of old type 8 and type 7
// agents), so the Agent Finder, the station Agents tab and every svc.agents lookup on the
// client never see them. The emulator serves the same roster. The list is read from a TQ
// client cache file by scripts/DataSync/generate-tq-agent-roster.js. With no roster file the
// reply is not filtered.
const fs = require("fs");
const path = require("path");

const ROSTER_PATH = path.join(__dirname, "tqAgentRoster.json");

let cached;

function loadRoster() {
  if (cached !== undefined) return cached;
  cached = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(ROSTER_PATH, "utf8"));
    if (Array.isArray(parsed.agentIDs) && parsed.agentIDs.length > 0) {
      cached = new Set(parsed.agentIDs.map(Number));
    }
  } catch (error) {
    cached = null;
  }
  return cached;
}

function isListedByTranquility(agentID) {
  const roster = loadRoster();
  return roster === null || roster.has(Number(agentID));
}

function filterToTranquilityRoster(agents) {
  const roster = loadRoster();
  return roster === null ? agents : agents.filter((agent) => roster.has(Number(agent && agent.agentID)));
}

module.exports = { ROSTER_PATH, isListedByTranquility, filterToTranquilityRoster };
