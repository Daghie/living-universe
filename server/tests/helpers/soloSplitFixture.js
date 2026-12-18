"use strict";

// Solo split runtime fixture: a createLivingUniverseRuntime with injected seams (no reference data) and
// `wings` idle docked hauler wings of `size` at one base. Shared by soloSplitRuntime.test.js and the
// kill -9 worker (fixtures/soloSplitKillWorker.js), which passes the real livingStateStore.

const path = require("path");
const { createLivingUniverseRuntime } = require(path.join(__dirname, "../../src/space/npc/ambientTraffic/livingUniverseRuntime"));
const world = require("./livingWorld");

const FACTION = 500001;
const HOME_SYSTEM = 30000142;
const STATION = 60003760;
const NOW = 1_800_000_000_000;

function fixture({ wings = 2, size = 3, config = {}, mark = 5, epoch = { value: 0 }, economyBlockers = () => [], economy = null,
  livingStateStore = null } = {}) {
  const writes = [];
  // Corporation stock off: the fixture issues no hulls (the stock hold is the runtime gate's, tested elsewhere).
  const liveConfig = { livingUniverseCorporationStockEnabled: false, livingUniverseSoloSplitEnabled: true, livingUniverseSoloPilotPercent: 50,
    livingUniverseSoloSplitMaxPerPulse: 2, getConfigStateSnapshot: () => ({ sources: { livingUniverseSoloPilotPercent: "config/xeve.json" } }),
    ...config };
  const realNpcData = require("../../src/space/npc/npcData");
  const npcData = { ...realNpcData,
    getNpcSpawnGroup: id => (id === "test_hauler_group" ? { entries: [{ profileID: "test_hauler", count: 3 }] } : realNpcData.getNpcSpawnGroup(id)),
    getNpcProfile: id => (id === "test_hauler" ? { profileID: id, shipTypeID: 648, loadoutID: "test_hauler_loadout" } : realNpcData.getNpcProfile(id)),
    getNpcLoadout: id => (id === "test_hauler_loadout" ? { governance: { role: "hauler" } } : realNpcData.getNpcLoadout(id)) };
  const runtime = createLivingUniverseRuntime({
    config: liveConfig,
    npcData,
    livingStateStore: livingStateStore || {
      writeState: (state, options) => { writes.push(options); return { success: true }; },
      flushDurably: () => ({ success: true }),
      journalMark: () => mark,
      journalEpoch: () => epoch.value,
    },
    worldData: { ...require("../../src/space/worldData"),
      getStationByID: id => (id === STATION ? { stationID: STATION, solarSystemID: HOME_SYSTEM } : null),
      getSolarSystemByID: () => ({ security: 0.9 }), getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] },
    livingEconomyRuntime: economy || { getAllocationRetirementBlockers: (flight, actors) => economyBlockers(flight, actors),
      shouldHoldReplacementFlight: () => false, registerReplacementLoss: () => [], registerSalvageOpportunity: () => {} },
  });
  const actors = [];
  const flights = [];
  let actorNumber = 100;
  for (let index = 0; index < wings; index += 1) {
    const flightID = `living_flight_${String(10 + index).padStart(4, "0")}`;
    const crew = Array.from({ length: size }, () => {
      actorNumber += 1;
      return world.actor(`living_actor_${String(actorNumber).padStart(4, "0")}`, { flightID, role: "hauler",
        profileID: "test_hauler", shipTypeID: 648, stockDrawn: true, currentSystemID: HOME_SYSTEM, corporationID: 1000100,
        factionID: FACTION });
    });
    actors.push(...crew);
    flights.push(world.flight(flightID, crew, {
      family: "hauler", coverageRole: "hauler", coverageRoles: ["hauler"], roleSequence: Array(size).fill("hauler"),
      coverageKey: `allocation:${FACTION}:hauler:${10 + index}`, haulerGroupKey: "haulerStandard", tier: "",
      spawnGroupID: "test_hauler_group", routeID: "route_home", routeClass: "industrial", riskBand: "highsec",
      minimumSecurity: 0.5, operationalBaseStationID: STATION, homeStationID: STATION, homeSystemID: HOME_SYSTEM,
      currentSystemID: HOME_SYSTEM, currentNodeIndex: 0, homeNodeIndex: 0, direction: 1, homeCorporationID: 1000100,
      homeFactionID: FACTION, phase: "docked", nextTransitionAtMs: NOW + 86_400_000, materialized: false, entityIDs: [],
      miningFleetID: 0, freightJobID: null, miningManifest: null,
    }));
  }
  const { state } = world.installUniverse({ runtime, actors, flights, nowMs: NOW,
    corporateTerritories: { corporations: [{ corporationID: 1000100,
      bases: [{ stationID: STATION, deploymentFlightIDs: flights.map(f => f.flightID) }] }] } });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "route_home", systemIDs: [HOME_SYSTEM], kind: "duty",
    endpointStationIDs: [STATION, STATION], stationID: STATION, systemID: HOME_SYSTEM }]);
  return { runtime, state, writes, epoch, config: liveConfig };
}

module.exports = { fixture, FACTION, HOME_SYSTEM, STATION, NOW };
