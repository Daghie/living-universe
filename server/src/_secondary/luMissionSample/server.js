"use strict";

// LU mission sample, on the secondary-service seam: three new level 1 Caldari Navy agents at
// Sobaseki X - Moon 1 - Caldari Navy Assembly Plant, each offering one agent-made mission
// (combat, mining, courier) that runs through the stock mission runtime end to end.
// Spec: internal-docs/reviewers/missions/SPEC-LU-missions-sample-20261109.md.
//
// **On by default** (owner Q4, 17 Nov 2026): `xeve.luMissionSample.luMissionSampleEnabled`, or
// EVEJS_LU_MISSION_SAMPLE=0 for one run without. It adds three agents to the Agents tab at that
// station. Off, nothing is read or registered.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const config = require(path.join(__dirname, "../../config"));
const log = require(path.join(__dirname, "../../utils/logger"));
const registry = require(path.join(__dirname, "./luMissionSampleRegistry"));

function isEnabled() {
  return config.luMissionSampleEnabled === true;
}

function dependencies() {
  return {
    agentAuthority: engine.agentAuthority,
    missionAuthority: engine.missionAuthority,
    // Lazy: a server with the feature off never loads the image resolver from here.
    registerPortraitSources: (map) => require(path.join(__dirname, "../image/imageRequestResolver"))
      .registerPortraitSources(map),
  };
}

function exec() {
  if (!isEnabled()) {
    return null;
  }
  const result = registry.register(dependencies());
  log.info(
    `[LuMissionSample] registered agents=${result.agents.accepted.join(",")} ` +
    `missions=${result.missions.accepted.join(",")} templates=${result.templates.join(",")} ` +
    `portraits=${result.portraits}` +
    (result.agents.refused.length || result.missions.refused.length
      ? ` refused agents=${result.agents.refused.join(",")} missions=${result.missions.refused.join(",")}`
      : ""),
  );
  return result;
}

function stop() {
  registry.unregister(dependencies());
}

module.exports = {
  get enabled() {
    return isEnabled();
  },
  serviceName: "luMissionSample",
  exec,
  stop,
  _testing: {
    isEnabled,
    dependencies,
  },
};
