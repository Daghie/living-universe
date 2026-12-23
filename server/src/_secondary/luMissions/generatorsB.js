"use strict";

// Mission builder v1 (#565), builder B's generators for luMissions/server.js: LU mining missions and station
// couriers. Each has its own switch (off by default until proven) and claims only its own agents, so they
// never compete with supply, freight or combat. Content (shells, sites) is registered at boot by
// luMissionsContent whatever these switches say; building a generator here only decides who OFFERS.

const miningCatalog = require("./miningCatalog");
const content = require("./content");
const { createMiningMissions } = require("./miningMissions");
const { createStationCourier } = require("./stationCourier");
const { sharedAgentIndex } = require("./sharedIndex");

function percent(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function miningSettings(config) {
  return {
    enabled: config.luMissionsMiningEnabled === true,
    sharePercent: percent(config.luMissionsMiningSharePercent, 100),
    rewardPercent: percent(config.luMissionsMiningRewardPercent, 100),
  };
}

function courierSettings(config) {
  return {
    enabled: config.luMissionsStationCourierEnabled === true,
    sharePercent: percent(config.luMissionsCourierSharePercent, 100),
  };
}

/** Station courier first (Distribution agents; after supply and freight in the caller's order), then mining. */
function buildGeneratorsB({ engine, config, log }) {
  const generators = [];
  if (config.luMissionsStationCourierEnabled === true) {
    generators.push(createStationCourier({
      agentIndex: sharedAgentIndex(engine),
      itemVolume: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID)?.volume || 0,
      settings: () => courierSettings(config),
      clock: () => engine.livingSimClock.simNow(),
      getRecord: (characterID, agentID) => engine.agentMissionRuntime.getMissionRecord(characterID, agentID),
      readHistory: (characterID) => engine.missionRuntimeState.getCharacterStateSnapshot(characterID)?.history || [],
      // The living-economy catalog's price anchor: a theme is valued at max(its reference price, the anchor).
      // Read through the mod API (modApi.livingEconomyCatalog), not a direct engine path: the stock-import rule.
      priceAnchorOf: (typeID) => Number(engine.livingEconomyCatalog.getGood(typeID)?.priceAnchor) || 0,
      log,
    }));
  }
  if (config.luMissionsMiningEnabled === true) {
    // One parse per process, shared with the content registration (content.catalogFor); a fault gives no mining offers.
    let catalog = { ok: false };
    let loadError = "";
    try {
      catalog = miningCatalog.fromData(content.catalogFor(miningCatalog.CATALOG_FILE), { log });
    } catch (error) {
      loadError = ` (${error.message})`;
    }
    if (!catalog.ok) {
      log.warn(`[LuMissions] mining is on but its catalog did not load: no LU mining offers${loadError}`);
    } else {
      generators.push(createMiningMissions({
        catalog,
        agentIndex: sharedAgentIndex(engine),
        settings: () => miningSettings(config),
        rewardsFor: (agentRecord, mission) => engine.agentMissionRuntime.buildMissionRewards(
          agentRecord, false, mission, null, null, mission.missionID),
        rewardMultiplier: () => engine.agentMissionRuntime.resolveMissionRewardMultiplier(),
        clock: () => engine.livingSimClock.simNow(),
        getRecord: (characterID, agentID) => engine.agentMissionRuntime.getMissionRecord(characterID, agentID),
        readHistory: (characterID) => engine.missionRuntimeState.getCharacterStateSnapshot(characterID)?.history || [],
        log,
      }));
    }
  }
  if (generators.length) {
    // Pay the one pass over the agent table here, at boot, not inside the first pilot's offer (review S1).
    try {
      sharedAgentIndex(engine).get(0);
    } catch (error) {
      log.warn(`[LuMissions] agent index warm-up failed (it will build on the first offer): ${error.message}`);
    }
  }
  return generators;
}

module.exports = { buildGeneratorsB, miningSettings, courierSettings };
