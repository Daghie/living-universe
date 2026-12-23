"use strict";

// most players never read the briefing. Like live, say what has to die when the pilot lands
// at a combat mission site: the named structure, every enemy, or the commander.
//
// A LU mining mission says its own line the same way (the pocket's story, and a warning where rats come).
//
// Event driven (modApi.livingPilotEvents playerLandedOnGrid): it reads that pilot's mission records, nothing polls.

const combatCatalog = require("./combatCatalog");
const combatGlobalCatalog = require("./combatGlobalCatalog");
const content = require("./content");
const miningCatalog = require("./miningCatalog");

const SITE_RANGE_METERS = 300_000; // a pocket's scenery is within a few tens of km of where you land

// Ports, so the logic runs without a world:
//   events.on(name, fn)    missions(characterID) -> accepted records [{ contentID, instanceID }]
//   objectiveOf(contentID) -> line | null     atSite(ship, instanceID) -> metres to the site (or true), else false
//   notify(session, text)
function createCombatObjectiveNotices(d) {
  let detach = null;

  function onLanded(ship) {
    try {
      const characterID = Number(ship?.session?.characterID);
      if (!characterID || !ship.position) return;
      // MW-12: one line per landing, for the mission whose site is nearest, not the first one in the pilot's records.
      let best = null;
      for (const mission of d.missions(characterID)) {
        const line = d.objectiveOf(mission.contentID);
        if (!line || !mission.instanceID) continue;
        const near = d.atSite(ship, mission.instanceID);
        if (near === false || near === null || near === undefined) continue;
        const metres = near === true ? 0 : Number(near);
        if (!best || metres < best.metres) best = { line, metres };
      }
      if (best) d.notify(ship.session, best.line);
    } catch (error) {
      d.log?.(`[LuMissions] objective notice failed: ${error.message}`);
    }
  }

  return {
    attach() {
      if (!detach) detach = d.events.on("playerLandedOnGrid", onLanded);
    },
    stop() {
      detach?.();
      detach = null;
    },
  };
}

// contentID -> on-screen line, over both combat catalogs and the mining catalog; built on first use.
function objectiveLookup(readCatalog = content.catalogFor) {
  let lines = null;
  return (contentID) => {
    if (!lines) {
      lines = new Map();
      for (const module of [combatCatalog, combatGlobalCatalog]) {
        const catalog = readCatalog(module.CATALOG_FILE);
        for (const row of module.indexCatalog(catalog).byContentID.values()) {
          lines.set(row.contentID, combatCatalog.objectiveLine(row));
        }
      }
      for (const row of readCatalog(miningCatalog.CATALOG_FILE).rows) {
        if (row.arrival) lines.set(row.contentID, row.arrival);
      }
    }
    return lines.get(Number(contentID)) || null;
  };
}

// The engine ports, everything through modApi.
function createEnginePorts({ engine, log }) {
  return {
    events: engine.livingPilotEvents,
    log: (message) => log.warn(message),
    objectiveOf: objectiveLookup(),
    missions: (characterID) => {
      const state = engine.missionRuntimeState.getCharacterStateSnapshot(characterID);
      return Object.values(state?.missionsByAgentID || {})
        .filter((record) => record && record.runtimeStatus === "accepted")
        .map((record) => ({ contentID: Number(record.contentID), instanceID: Number(record.dungeonInstanceID) || 0 }));
    },
    atSite: (ship, instanceID) => {
      const scene = engine.space.getSceneForSession(ship.session);
      let nearest = false;
      for (const entity of scene?.staticEntities || []) {
        if (Number(entity?.dungeonSiteInstanceID) !== instanceID || !entity.position) continue;
        const metres = Math.hypot(entity.position.x - ship.position.x, entity.position.y - ship.position.y,
          entity.position.z - ship.position.z);
        if (metres <= SITE_RANGE_METERS && (nearest === false || metres < nearest)) nearest = metres;
      }
      return nearest;
    },
    // The client's on-screen notice (the same message faction warfare uses).
    notify: (session, text) => session.sendNotification("OnRemoteMessage", "clientID", ["CustomNotify",
      { type: "dict", entries: [["notify", { type: "wstring", value: text }]] }]),
  };
}

module.exports = { SITE_RANGE_METERS, createCombatObjectiveNotices, objectiveLookup, createEnginePorts };
