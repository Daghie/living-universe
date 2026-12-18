"use strict";

// LU missions service (b26 P2): installs the LU missions framework on the stock mission seams.
// Design: internal-docs/reviewers/missions/DESIGN-b26-missions-P2-P3-20261117.md.
//
// **On by default** (owner, 17 Nov 2026; `xeve.luMissions.luMissionsFrameworkEnabled`, env EVEJS_LU_MISSIONS). Off,
// nothing is registered and the stock offer and lifecycle seams stay null. Generators (P3
// shortage delivery, later P4 freight) are added here behind their own switches.

const path = require("path");
const engine = require(path.join(__dirname, "../../modApi"));
const config = require(path.join(__dirname, "../../config"));
const log = require(path.join(__dirname, "../../utils/logger"));
const luMissions = require("./index");
const { createShortageBoard } = require("./shortageBoard");
const { createShortageDelivery } = require("./shortageDelivery");
const testLever = require("./testLever");
const { createFreightCourier } = require("./freightCourier");
const { buildGeneratorsB } = require("./generatorsB");
const { createCourierJobs } = require("./courierJobs");
const courierRoutes = require("./courierRoutes");
const { createCourierEncounters, createEnginePorts } = require("./courierEncounters");
const objectiveNotices = require("./combatObjectiveNotices");
const { sharedAgentIndex } = require("./sharedIndex");
const { buildCombatGenerators } = require("./generatorsCombat");
const { createChainProgressRecorder } = require("./chainProgress");

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
let sweepTimer = null;
let courierEncounters = null;
let combatObjectives = null;

function isEnabled() {
  return config.luMissionsFrameworkEnabled === true;
}

// TEST ONLY (testLever.js): EVEJS_TEST_LU_MISSION_SHORTAGE="<agentID>:<typeID>:<quantity>" puts one made-up
// shortage of <quantity> x <typeID> at that agent's station on the supply-mission board from the first sweep,
// so a fresh test world can show one live offer (the agent must be a Distribution agent of an empire faction).
// Read through testOnlyEnv: honoured only in a source checkout, refused with a WARN in a player install.
// Unset, malformed or refused: null, and nothing changes.
function parseTestShortage(value) {
  return testLever.parseShortage(value) || null;
}

function testShortageSource(lever, economy) {
  if (!lever) return () => null;
  log.info(`[LuMissions] TEST shortage lever ON agent=${lever.agentID} type=${lever.typeID} quantity=${lever.quantity}`);
  return () => {
    const agent = engine.agentAuthority.getAgentByID(lever.agentID);
    if (!agent || !(agent.stationID > 0) || !(agent.factionID > 0)) return null;
    const priceISK = Number(economy().priceOf(lever.typeID) || 0);
    if (!(priceISK > 0)) return null;
    return { key: `${agent.factionID}:${agent.stationID}:${lever.typeID}`, factionID: agent.factionID,
      corporationID: agent.corporationID, stationID: agent.stationID, typeID: lever.typeID,
      needed: lever.quantity, priceISK };
  };
}

function shortageSettings() {
  return {
    enabled: config.luMissionsShortageDeliveryEnabled === true,
    premiumPercent: Number(config.luMissionsShortageRewardPremiumPercent ?? 15),
    bonusPercent: Number(config.luMissionsShortageBonusPercent ?? 10),
    holdMinutes: Number(config.luMissionsShortageOfferHoldMinutes ?? 120),
    maxOpenPerFaction: Number(config.luMissionsShortageMaxOpenPerFaction ?? 20),
    maxOpenPerCharacter: Number(config.luMissionsShortageMaxOpenPerCharacter ?? 2),
  };
}

function buildGenerators() {
  const generators = [];
  if (config.luMissionsShortageDeliveryEnabled === true) {
    // The declared gate, through the mod API (livingSubsystemGates.test: no direct reads of a gate key).
    if (!engine.subsystemGates.isEnabled("livingEconomy", config)) {
      // INFO, not WARN: supply missions ship on, and an install without the living economy is normal.
      log.info("[LuMissions] shortage delivery is on but livingEconomyEnabled is off: no shortage missions");
    } else {
      const economy = () => engine.livingEconomyRuntime.getLuMissionEconomy();
      generators.push(createShortageDelivery({
        board: createShortageBoard(),
        economy,
        testShortage: testShortageSource(testLever.lever(), economy),
        missionRuntime: engine.agentMissionRuntime,
        readHistory: (characterID) => engine.missionRuntimeState.getCharacterStateSnapshot(characterID)?.history || [],
        itemVolume: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID)?.volume || 0,
        typeOf: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID),
        agentOf: (agentID) => engine.agentAuthority.getAgentByID(agentID),
        settings: shortageSettings,
        log,
      }));
    }
  }
  // Courier jobs (Hot Cargo, Rush Order, The Tail, Long Haul, Blockade Run): after supply, before freight, for a share of offers.
  if (Number(config.luMissionsCourierJobsSharePercent) > 0) {
    generators.push(createCourierJobs({
      agentIndex: sharedAgentIndex(engine),
      itemVolume: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID)?.volume || 0,
      settings: () => ({ sharePercent: Number(config.luMissionsCourierJobsSharePercent) || 0 }),
      rewardsFor: (agentRecord, mission) => engine.agentMissionRuntime.buildMissionRewards(
        agentRecord, false, mission, null, null, mission.missionID),
      rewardMultiplier: () => engine.agentMissionRuntime.resolveMissionRewardMultiplier(),
      clock: () => engine.livingSimClock.simNow(),
      routes: courierRoutes.createCourierRoutes(courierRoutes.createEnginePorts({ engine })),
    }));
  }
  // b27 P4 freight couriers, after supply missions: an agent with both offers the supply mission first.
  if (config.luMissionsFreightCourierEnabled === true) {
    if (!engine.subsystemGates.isEnabled("livingEconomy", config)) {
      // INFO, not WARN: freight couriers ship on (b28), and an install without the living economy is normal.
      log.info("[LuMissions] freight couriers are on but livingEconomyEnabled is off: no freight routes");
    } else {
      generators.push(createFreightCourier({
        economy: () => engine.livingEconomyRuntime.getLuMissionEconomy(),
        itemVolume: (typeID) => engine.itemTypeRegistry.resolveItemByTypeID(typeID)?.volume || 0,
        stationSecurity: (stationID) => {
          const station = engine.worldData.getStationByID(stationID);
          const system = station && engine.worldData.getSolarSystemByID(station.solarSystemID);
          return Number(system && system.security);
        },
        settings: () => ({ enabled: config.luMissionsFreightCourierEnabled === true }),
        log,
      }));
    }
  }
  // Mission builder v1 (builder B): station couriers after supply and freight, then LU mining. Own switches.
  generators.push(...buildGeneratorsB({ engine, config, log }));
  // Mission builder v1 (builder A): LU combat at Security agents. Own switch.
  generators.push(...buildCombatGenerators({ engine, config, log }));
  // +510 global missions P2: connected-chain progress writer. Never offers (claims() is false); it only
  // records completed/quit/declined parts of the block-2 chains. It is always pushed; EVEJS_LU_MISSION_CHAINS=0
  // makes it a no-op (chains.chainsEnabled()).
  generators.push(createChainProgressRecorder({ engine, log }));
  return generators;
}

function exec() {
  if (!isEnabled()) {
    return null;
  }
  const framework = luMissions.createLuMissionFramework({
    missionRuntime: engine.agentMissionRuntime,
    missionAuthority: engine.missionAuthority,
    log,
    // Mission builder v1: _secondary/luMissionsContent registers every LU shell at boot, switches or not.
    registerShells: false,
    bootCounts: () => require("./content").bootCounts(),
  });
  const generators = buildGenerators();
  for (const generator of generators) framework.addGenerator(generator);
  // Build the shared agent index now (one pass over ~10,000 agents) rather than inside the first pilot's offer.
  if (generators.some((generator) => ["combat", "combatGlobal", "mining", "stationCourier"].includes(generator.kind))) {
    try {
      require("./sharedIndex").sharedAgentIndex(engine).get(0); // built once; a second call is a Map lookup
    } catch (error) {
      log.warn(`[LuMissions] agent index warm-up failed (it will build on the first offer): ${error.message}`);
    }
  }
  const result = framework.install();
  luMissions.setShared(framework);
  // The courier jobs' ambushes listen whatever the share is now, so a job already accepted still plays.
  courierEncounters = createCourierEncounters(createEnginePorts({ engine, agentIndex: sharedAgentIndex(engine), log }));
  courierEncounters.attach();
  // Says on screen what has to die when a pilot lands at a combat mission site.
  combatObjectives = objectiveNotices.createCombatObjectiveNotices(objectiveNotices.createEnginePorts({ engine, log }));
  combatObjectives.attach();
  sweepTimer = setInterval(() => {
    framework.sweep().catch((error) => log.warn(`[LuMissions] sweep failed: ${error.message}`));
  }, SWEEP_INTERVAL_MS);
  if (typeof sweepTimer.unref === "function") sweepTimer.unref();
  log.info(`[LuMissions] enabled framework=on generators=${result.generators.join(",") || "none"} ` +
    `shells=${result.shells.length}` + (result.refused.length
      ? ` refused=${result.refused.length} (first ${result.refused.slice(0, 10).join(",")})` : ""));
  return framework;
}

function stop() {
  if (courierEncounters) courierEncounters.stop();
  courierEncounters = null;
  if (combatObjectives) combatObjectives.stop();
  combatObjectives = null;
  if (sweepTimer) clearInterval(sweepTimer);
  sweepTimer = null;
  const framework = luMissions.shared();
  if (framework) framework.uninstall();
  luMissions.setShared(null);
}

module.exports = {
  get enabled() {
    return isEnabled();
  },
  serviceName: "luMissions",
  exec,
  stop,
  _testing: { isEnabled, buildGenerators, shortageSettings, parseTestShortage },
};
