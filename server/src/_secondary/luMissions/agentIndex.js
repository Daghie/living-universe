"use strict";

// Mission builder v1 (#565): what the generators need to know about an agent, in one Map.
// Design: internal-docs/reviewers/missions/DESIGN-mission-builder-v1-20261118.md section 2.1.
//
// Built once, on first use, from one pass over the static agent table (about 10,000 station agents);
// agents never change while the server runs, so it is never rebuilt. An offer is then one Map lookup.
// Agents in space are left out (they offer no LU missions).

// A system the pirate policy calls "mixed" takes the pirate faction its employer's empire usually
// fights (the policy's own empire fallback, plus Amarr -> Blood Raiders).
const EMPIRE_PIRATE_BY_FACTION_ID = Object.freeze({
  500001: "guristas",
  500002: "angels",
  500003: "blood",
  500004: "serpentis",
  500007: "sanshas",
  500008: "sanshas",
});
const V1_PIRATES = new Set(["guristas", "angels", "blood", "sanshas", "serpentis"]);
// b31 step 5 (design ADDENDUM 44 A2, coord Q-D1 = per OFFER): rogue drones are the sixth combat faction. The index keeps the agent's
// local pirate in `pirateKey` (never drones) and `droneShare`, the percent of that agent's OFFERS that are drone missions
// (combatMissions.offer rolls it per offer): 60 in a drone system (100 where the employer has no pirate: formerly no offers
// at all), 33 at a mining corporation, 17 (~1 in 6) elsewhere, 0 where there is no pirate and no drone system.
const DRONES = "rogue_drones";
const DRONE_SHARE_IN_DRONE_SYSTEM = 60;
const DRONE_SHARE_MINING_CORP = 33;
const DRONE_SHARE_ELSEWHERE = 17;
// Mining corporations (livingUniverseAffiliations.js: Deep Core Mining, Poksu Mineral Group, Minmatar Mining Corporation, Astral Mining,
// Outer Ring Excavations): drones infest belts, so their agents offer more drone missions. Not livingUniverseAffiliations ROLE_POOLS.miner:
// those are per-faction ambient-traffic pools (spawn roles, mixed corps); this list is only corporations named as mining companies.
const MINING_CORPORATION_IDS = new Set([1000006, 1000007, 1000055, 1000098, 1000129]);

function createAgentIndex({ listAgents, securityBandOf, pirateKeyOf }) {
  if (typeof listAgents !== "function" || typeof securityBandOf !== "function" || typeof pirateKeyOf !== "function") {
    throw new TypeError("luMissions agentIndex: listAgents, securityBandOf and pirateKeyOf are required");
  }
  let byID = null;
  let builds = 0;

  // -> { pirateKey, droneShare }
  function localPirate(systemID, factionID, corporationID) {
    const key = pirateKeyOf(systemID);
    const mining = MINING_CORPORATION_IDS.has(Number(corporationID));
    // the enemy follows the agent's own faction first, as in live missions (an empire
    // agent's usual pirate), and only an agent with no empire pirate takes the system's pirate.
    const employer = EMPIRE_PIRATE_BY_FACTION_ID[factionID] || null;
    if (key === DRONES) {
      return { pirateKey: employer, droneShare: employer ? DRONE_SHARE_IN_DRONE_SYSTEM : 100 };
    }
    const pirate = employer || (V1_PIRATES.has(key) ? key : null);
    return { pirateKey: pirate, droneShare: pirate ? (mining ? DRONE_SHARE_MINING_CORP : DRONE_SHARE_ELSEWHERE) : 0 };
  }

  function build() {
    builds += 1;
    const next = new Map();
    for (const agent of listAgents() || []) {
      if (!agent || agent.isInSpace === true) continue;
      const agentID = Number(agent.agentID);
      const solarSystemID = Number(agent.solarSystemID);
      if (!(agentID > 0) || !(solarSystemID > 0)) continue;
      const factionID = Number(agent.factionID) || 0;
      const corporationID = Number(agent.corporationID) || 0;
      const local = localPirate(solarSystemID, factionID, corporationID);
      next.set(agentID, Object.freeze({
        agentID,
        kind: String(agent.missionKind || ""),
        level: Number(agent.level) || 0,
        band: securityBandOf(solarSystemID) || null,
        pirateKey: local.pirateKey,
        droneShare: local.droneShare,
        factionID,
        corporationID,
        stationID: Number(agent.stationID) || 0,
        solarSystemID,
      }));
    }
    byID = next;
  }

  function get(agentID) {
    if (!byID) build();
    return byID.get(Number(agentID)) || null;
  }

  function forEach(callback) {
    if (!byID) build();
    byID.forEach((entry) => callback(entry));
  }

  return {
    get,
    forEach,
    size: () => (byID ? byID.size : 0),
    buildCount: () => builds,
  };
}

module.exports = { EMPIRE_PIRATE_BY_FACTION_ID, createAgentIndex };
