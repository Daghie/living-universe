"use strict";

// Mission builder v1 (#565), builder A's generators for luMissions/server.js: the global +810 combat
// missions (P6, first: on a share hit they answer instead of the block-1 menu) and the block-1 LU combat
// missions at Security agents (high-sec L1-luMissionsCombatHighSecMaxLevel, low-sec
// luMissionsCombatLowSecMinLevel-L5). Own switches; both default ON (owner order 50, 5 Dec 2026).
// Claims only ordinary Security agents, so they never compete with the other generators.
// Content (shells, sites) is registered at boot by luMissionsContent whatever the switches say.

const content = require("./content");
const combatCatalog = require("./combatCatalog");
const combatGlobalCatalog = require("./combatGlobalCatalog");
const { createCombatMissions, DEFAULT_MENU_SIZE } = require("./combatMissions");
const { createCombatGlobalMissions, DEFAULT_SHARE_PERCENT } = require("./combatGlobalMissions");
const { sharedAgentIndex } = require("./sharedIndex");

function intSetting(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function combatSettings(config) {
  return {
    enabled: config.luMissionsCombatEnabled === true,
    sharePercent: intSetting(config.luMissionsCombatSharePercent, 100),
    rewardPercent: intSetting(config.luMissionsCombatRewardPercent, 100),
    lowSecMinLevel: intSetting(config.luMissionsCombatLowSecMinLevel, 1),
    highSecMaxLevel: intSetting(config.luMissionsCombatHighSecMaxLevel, 4),
    // One source of truth for the default: the generator's own missing-setting fallback and the schema agree on 16.
    menuSize: intSetting(config.luMissionsCombatMenuSize, DEFAULT_MENU_SIZE),
  };
}

function combatGlobalSettings(config) {
  return {
    enabled: config.luMissionsCombatGlobalEnabled === true,
    sharePercent: intSetting(config.luMissionsCombatGlobalSharePercent, DEFAULT_SHARE_PERCENT),
    lowSecMinLevel: intSetting(config.luMissionsCombatLowSecMinLevel, 1),
    highSecMaxLevel: intSetting(config.luMissionsCombatHighSecMaxLevel, 4),
    menuSize: intSetting(config.luMissionsCombatMenuSize, DEFAULT_MENU_SIZE),
  };
}

function buildCombatGenerators({ engine, config, log, readCatalog = content.readCatalogFile }) {
  const generators = [];
  // P6 (owner 5 Dec 2026): the global +810 family first. On a share miss it returns null, so the combat
  // generator below answers exactly as it did before.
  if (config.luMissionsCombatGlobalEnabled === true) {
    try {
      const catalog = content.catalogFor(combatGlobalCatalog.CATALOG_FILE, readCatalog);
      generators.push(createCombatGlobalMissions({
        catalog,
        agentIndex: sharedAgentIndex(engine),
        isOrdinarySecurityAgent: (agentRecord) => engine.missionAuthority.isOrdinarySecurityAgent(agentRecord),
        settings: () => combatGlobalSettings(config),
        clock: () => engine.livingSimClock.simNow(),
        getRecord: (characterID, agentID) => engine.agentMissionRuntime.getMissionRecord(characterID, agentID),
        readHistory: (characterID) => engine.missionRuntimeState.getCharacterStateSnapshot(characterID)?.history || [],
        log,
      }));
    } catch (error) {
      log.warn(`[LuMissions] combatGlobal is on but its catalog did not load: no global offers (${error.message})`);
    }
  }
  if (config.luMissionsCombatEnabled !== true) return generators;
  // One parse per process, shared with the content registration (content.catalogFor).
  try {
    const catalog = content.catalogFor(combatCatalog.CATALOG_FILE, readCatalog);
    generators.push(createCombatMissions({
      catalog,
      agentIndex: sharedAgentIndex(engine),
      isOrdinarySecurityAgent: (agentRecord) => engine.missionAuthority.isOrdinarySecurityAgent(agentRecord),
      securityOf: (solarSystemID) => engine.worldData.getSolarSystemByID(solarSystemID)?.security,
      connectionsOf: (characterID, missionKind) =>
        engine.standingRuntime.getCharacterDivisionConnectionsLpMultiplier(characterID, missionKind),
      settings: () => combatSettings(config),
      // Design 2.2: the agent's menu changes with the world day (sim clock; Gridcheck /clock/advance moves it).
      clock: () => engine.livingSimClock.simNow(),
      getRecord: (characterID, agentID) => engine.agentMissionRuntime.getMissionRecord(characterID, agentID),
      readHistory: (characterID) => engine.missionRuntimeState.getCharacterStateSnapshot(characterID)?.history || [],
      log,
    }));
  } catch (error) {
    log.warn(`[LuMissions] combat is on but its catalog did not load: no LU combat offers (${error.message})`);
  }
  return generators;
}

module.exports = { buildCombatGenerators, combatSettings, combatGlobalSettings };
