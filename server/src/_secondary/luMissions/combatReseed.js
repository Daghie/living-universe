"use strict";

// LU b31 (R17 C1, coord decision COORD-DECISION-b31-missions-R17-20261123.md): one-time re-seed of LU combat mission
// sites born before b31. Such a site keeps no copy of its waves, so after the b31 catalog refresh it would read the NEW
// waves with its OLD per-wave state, and a wave whose trigger already happened could never spawn (a clear job stuck).
// At boot every live LU combat mission site WITHOUT a wave snapshot (spawnState.populationHints, written at birth
// since b31) whose objective is not done is purged and REBUILT at once through the stock mission runtime
// (agentMissionRuntime.rebuildAcceptedMissionSite = the accept-time ensureMissionSiteState, which is otherwise the only
// creator of a mission site), and the new instance ID is saved on the accepted record. The new site plays the current
// catalog from wave 1 with the b31 wave copy; pay, cargo and target on the record stay as accepted.
// Idempotent: a rebuilt site carries the snapshot, so a second boot purges nothing.

const COMBAT_TEMPLATE_PREFIX = "lu-missions:gen:combat:";

function objectiveDone(instance) {
  return Number(instance && instance.objectiveSatisfiedAtMs) > 0 ||
    Number(instance && instance.metadata && instance.metadata.objectiveSatisfiedAtMs) > 0 ||
    Number(instance && instance.objectiveCompletedAtMs) > 0;
}

/** Reset pre-b31 live LU combat mission sites (purge + re-create). Returns { checked, purged, recreated, kept }. */
function reseedPreSnapshotCombatSites({ dungeonRuntime, missionRuntime, log = null }) {
  const counts = { checked: 0, purged: 0, recreated: 0, kept: 0 };
  const summaries = dungeonRuntime.listInstancesByLifecycle("active") || [];
  for (const summary of summaries) {
    if (!String(summary && summary.templateID || "").startsWith(COMBAT_TEMPLATE_PREFIX)) continue;
    const instance = dungeonRuntime.getInstance(summary.instanceID);
    if (!instance || !(instance.runtimeFlags && instance.runtimeFlags.missionRuntime === true)) continue;
    counts.checked += 1;
    if ((instance.spawnState && instance.spawnState.populationHints) || objectiveDone(instance)) {
      counts.kept += 1;
      continue;
    }
    try {
      const metadata = instance.metadata || {};
      const characterID = Number(metadata.missionCharacterID) || Number(instance.ownership && instance.ownership.missionOwnerCharacterID);
      const agentID = Number(metadata.missionAgentID);
      dungeonRuntime.purgeInstance(instance.instanceID);
      counts.purged += 1;
      const rebuilt = characterID && agentID && missionRuntime
        ? missionRuntime.rebuildAcceptedMissionSite(characterID, agentID) : { success: false, errorMsg: "NO_MISSION_OWNER" };
      if (rebuilt && rebuilt.success) counts.recreated += 1;
      else if (log) log.warn(`[LuMissions] combat re-seed: site ${instance.instanceID} purged, not rebuilt: ${rebuilt && rebuilt.errorMsg}`);
    } catch (error) {
      if (log) log.warn(`[LuMissions] combat re-seed: site ${instance.instanceID} not purged: ${error.message}`);
    }
  }
  if (log && counts.checked > 0) {
    log.info(`[LuMissions] combat re-seed (b31): ${counts.purged} pre-b31 live combat sites reset to wave 1 ` +
      `(${counts.recreated} re-created), ` +
      `${counts.kept} kept (snapshot or objective done)`);
  }
  return counts;
}

// Boot entry (R17 K2): called by bootstrap.js right AFTER startTCPServer, i.e. after
// dungeonUniverseSiteService.startRuntimeSync registered the instance-removed listener that despawns a purged site's
// stored NPCs and wrecks. Run earlier (from the luMissions service exec, which loads before the TCP stage) those would
// be orphaned. Never throws.
function runAtBoot() {
  const path = require("path");
  const log = require(path.join(__dirname, "../../utils/logger"));
  try {
    const engine = require(path.join(__dirname, "../../modApi"));
    return reseedPreSnapshotCombatSites({ dungeonRuntime: engine.dungeonRuntime, missionRuntime: engine.agentMissionRuntime, log });
  } catch (error) {
    log.warn(`[LuMissions] combat re-seed skipped: ${error.message}`);
    return null;
  }
}

module.exports = { COMBAT_TEMPLATE_PREFIX, objectiveDone, reseedPreSnapshotCombatSites, runAtBoot };
