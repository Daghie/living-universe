"use strict";

// LU mission sample: three new level 1 Caldari Navy agents, one agent-made mission each.
// Spec: internal-docs/reviewers/missions/SPEC-LU-missions-sample-20261109.md. Data: ./data.json
// (built by tools/lu-mission-sample/buildSampleData.js).
//
// The stock mission runtime does all the work (offer, accept, site, objective, reward). This
// module only hands the stock authorities its records, once, at boot:
//   - agentAuthority.registerExternalAgents     (the GetAgents table, owner names)
//   - missionAuthority.registerExternalMissions (the missions and each agent's fixed list)
//   - imageRequestResolver.registerPortraitSources (each agent borrows a real agent's face)
// and answers dungeonAuthority.getTemplateByID for its two "lu-missions:" site templates.
// Nothing here runs per tick. Until register() is called -- only when the feature is switched
// on -- getTemplate answers null and no stock authority holds a sample record (Perf C3).

const path = require("path");

const DATA_PATH = path.join(__dirname, "data.json");
const TEMPLATE_PREFIX = "lu-missions:";
// b26: the sample is one of several LU mission sources (missionAuthority keeps one list per source).
const SOURCE = "luMissionSample";

let registeredTemplates = null;

function loadData(dataPath = DATA_PATH) {
  // Read on demand, never at require time, so a server with the feature off never parses it.
  return JSON.parse(require("fs").readFileSync(dataPath, "utf8"));
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function buildPortraitSourceMap(agents = []) {
  const map = {};
  for (const agent of agents) {
    if (agent && agent.agentID && agent.portraitSourceAgentID) {
      map[agent.agentID] = agent.portraitSourceAgentID;
    }
  }
  return map;
}

/**
 * Register the sample with the stock authorities. Each authority receives its whole list in one
 * call and drops its cache once (Perf C1/C2). Returns what each authority accepted.
 */
function register({ agentAuthority, missionAuthority, registerPortraitSources, data = null } = {}) {
  if (!agentAuthority || typeof agentAuthority.registerExternalAgents !== "function") {
    throw new Error("luMissionSample: agentAuthority.registerExternalAgents is required");
  }
  if (!missionAuthority || typeof missionAuthority.registerExternalMissions !== "function") {
    throw new Error("luMissionSample: missionAuthority.registerExternalMissions is required");
  }
  const sample = data || loadData();
  const templates = new Map(
    Object.entries(sample.templates || {}).filter(([templateID]) => templateID.startsWith(TEMPLATE_PREFIX)),
  );
  // Templates first: a mission offered the moment the missions land must find its site.
  registeredTemplates = templates;
  const agents = agentAuthority.registerExternalAgents(sample.agents || []);
  const missions = missionAuthority.registerExternalMissions(sample.missions || [], sample.agentMissions || {}, SOURCE);
  const portraits = typeof registerPortraitSources === "function"
    ? registerPortraitSources(buildPortraitSourceMap(sample.agents || []))
    : 0;
  return {
    agents,
    missions,
    portraits,
    templates: [...templates.keys()],
  };
}

/** Drop everything this module registered (tests, and a clean switch-off). */
function unregister({ agentAuthority, missionAuthority, registerPortraitSources } = {}) {
  registeredTemplates = null;
  if (agentAuthority && typeof agentAuthority.registerExternalAgents === "function") {
    agentAuthority.registerExternalAgents([]);
  }
  if (missionAuthority && typeof missionAuthority.registerExternalMissions === "function") {
    missionAuthority.registerExternalMissions([], {}, SOURCE);
  }
  if (typeof registerPortraitSources === "function") {
    registerPortraitSources({});
  }
}

function getTemplate(templateID) {
  // Mission builder v1 (#565): stock routes every "lu-missions:" ID here; generated sites
  // ("lu-missions:gen:...") belong to the LU missions template registry and must answer whether or not
  // the sample is switched on, so they are handed over before the sample's own check.
  if (String(templateID || "").startsWith("lu-missions:gen:")) {
    return require("../luMissions/templateRegistry").getTemplate(templateID);
  }
  if (!registeredTemplates) {
    return null;
  }
  const template = registeredTemplates.get(String(templateID || "").trim());
  return template ? clone(template) : null;
}

function isRegistered() {
  return registeredTemplates !== null;
}

module.exports = {
  DATA_PATH,
  TEMPLATE_PREFIX,
  buildPortraitSourceMap,
  getTemplate,
  isRegistered,
  loadData,
  register,
  unregister,
};
