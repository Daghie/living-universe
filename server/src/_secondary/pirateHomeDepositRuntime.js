"use strict";
const homeDeposits = require("./pirateHomeDeposits");
const api = require("../modApi");

function getTemplate(templateID, engine = api) {
  return homeDeposits.template(templateID, name => {
    const result = engine.itemTypeRegistry.resolveItemByName(name);
    return result?.success ? result.match : null;
  });
}

function createRuntime(d) {
  const engine = d.api || api;
  const dungeon = () => engine.dungeonRuntime;
  const resources = () => engine.lowsecAnomalyResources;
  return homeDeposits.createHomeDeposits({
    state: d.state, checkpoint: d.checkpoint, markMeta: d.markMeta,
    template: templateID => getTemplate(templateID, engine),
    homes() {
      const state = d.state();
      // The core asks only while slots are missing. An empty or partial startup
      // roster must be reconsidered on the next minute in the same state.
      const authority = engine.livingLowsecCorridors.forWorld(d.world);
      const homes = new Map();
      for (const flight of Object.values(state.flights || {})) {
        if (!flight.pirateMining) continue;
        const station = d.world.getStationByID(flight.operationalBaseStationID);
        const systemID = Number(station?.solarSystemID ?? station?.systemID);
        const corridor = authority.corridors.find(row => row.pirateFactionID === flight.homeFactionID);
        if (station && corridor?.homeSystemIDs.includes(systemID)) homes.set(`${flight.homeFactionID}:${systemID}`,
          { factionID: flight.homeFactionID, systemID, stationID: Number(station.stationID) });
      }
      return [...homes.values()].sort((a, b) => a.stationID - b.stationID);
    },
    find: siteKey => dungeon().findInstanceBySiteKey(siteKey, { full: true }),
    create(row, nowMs) {
      const station = d.world.getStationByID(row.stationID);
      const origin = station?.position || { x: Number(station?.x) || 200000000000, y: Number(station?.y) || 0, z: Number(station?.z) || 0 };
      return dungeon().createInstance({ templateID: row.templateID, solarSystemID: row.systemID,
        siteKey: row.siteKey, lifecycleState: "active", instanceScope: "shared", nowMs, expiresAtMs: 0,
        position: { x: origin.x + 2000000 * (1 + row.siteID % 10), y: origin.y, z: origin.z },
        runtimeFlags: { universeSeeded: true, universePersistent: false, pirateHomeDeposit: true },
        spawnState: { siteID: row.siteID, spawnFamilyKey: "pirate_home_ore", rotationIndex: row.generation },
        metadata: { siteID: row.siteID, providerID: "sceneAnomalySite", spawnFamilyKey: "pirate_home_ore",
          label: `Home ${row.templateID.slice(homeDeposits.PREFIX.length)} Deposit`, factionID: row.factionID,
          pirateHomeDepositID: row.depositID, generation: row.generation },
      });
    },
    site: (systemID, instanceID) => engine.dungeonUniverseSiteService
      .listLowsecMiningSites(systemID, { includeOre: true }).find(row => row.instanceID === instanceID),
    seed: (systemID, site) => resources().seed(systemID, site),
    remaining: systemID => engine.miningRuntimeState.readPersistedSystemEntities(systemID),
    complete: (instanceID, nowMs) => dungeon().setLifecycleState(instanceID, "completed",
      { nowMs, completedAtMs: nowMs, expiresAtMs: 0, lifecycleReason: "depleted" }),
  });
}
module.exports = { getTemplate, createRuntime };
