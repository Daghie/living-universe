"use strict";

// A small world for gas crew tests: a gate graph, systems with a security
// status each, belts, a home station, LU gas sites by system, the real
// contract service and site catalog over an in-memory contract store, and the
// real gas search. Nothing here touches the game store.
//
// The graph, home station 100 in system 1:
//
//   1 - 2 - 4 - 6 - 8 - 10 - 12      (12 is 6 jumps from home)
//   |
//   3 - 5 - 7
//
// System 3 is nullsec (0.0) in a world whose test bands may exclude it.

const path = require("path");

const hirelingDir = path.join(__dirname, "..", "..", "src", "services", "industrialHirelings");
const {
  buildMiningCrewContract,
  createContractService,
} = require(path.join(hirelingDir, "industrialHirelingContracts"));
const { createIndustrialMiningSiteCatalog } = require(path.join(hirelingDir, "industrialHirelingSites"));
const { createGasSearch } = require(path.join(hirelingDir, "industrialHirelingGasSearch"));
const { buildStationaryNavigation } = require(path.join(hirelingDir, "industrialHirelingNavigation"));

const EDGES = [[1, 2], [2, 4], [4, 6], [6, 8], [8, 10], [10, 12], [1, 3], [3, 5], [5, 7]];
const SECURITY = { 3: 0.0 };
const BELT = 40000001;
const HOME_STATION = 100;
const OWNER = 90000001;
const OTHER_OWNER = 90000002;

function cloneValue(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function createMemoryStateStore(initialContracts = []) {
  const contracts = new Map(initialContracts.map((contract) => [String(contract.contractID), cloneValue(contract)]));
  let writes = 0;
  return {
    getContract: (contractID) => cloneValue(contracts.get(String(contractID)) || null),
    listContracts(options = {}) {
      const owner = Math.trunc(Number(options.ownerCharacterID) || 0);
      const states = Array.isArray(options.states) ? new Set(options.states) : null;
      return [...contracts.values()]
        .filter((contract) => !owner || Number(contract.ownerCharacterID) === owner)
        .filter((contract) => !states || states.has(String(contract.state || "")))
        .sort((left, right) => String(left.contractID).localeCompare(String(right.contractID)))
        .map(cloneValue);
    },
    saveContract(contract) {
      writes += 1;
      contracts.set(String(contract.contractID), cloneValue(contract));
      return { success: true, data: cloneValue(contract) };
    },
    archiveContract(contract) {
      writes += 1;
      contracts.delete(String(contract.contractID));
      return { success: true, data: cloneValue(contract) };
    },
    getContractWriteCount: () => writes,
    raw: contracts,
  };
}

function createTopology() {
  const graph = new Map();
  for (const [a, b] of EDGES) {
    if (!graph.has(a)) graph.set(a, new Set());
    if (!graph.has(b)) graph.set(b, new Set());
    graph.get(a).add(b);
    graph.get(b).add(a);
  }
  return {
    getStationSolarSystemID: (stationID) => (Number(stationID) === HOME_STATION ? 1 : 0),
    getNeighborSystemIDs: (systemID) => graph.get(Number(systemID)) || new Set(),
    getShortestPath(fromID, toID) {
      const source = Number(fromID);
      const destination = Number(toID);
      if (!graph.has(source) || !graph.has(destination)) return [];
      if (source === destination) return [source];
      const previous = new Map([[source, 0]]);
      const queue = [source];
      for (let cursor = 0; cursor < queue.length && !previous.has(destination); cursor += 1) {
        for (const next of graph.get(queue[cursor])) {
          if (previous.has(next)) continue;
          previous.set(next, queue[cursor]);
          queue.push(next);
        }
      }
      if (!previous.has(destination)) return [];
      const route = [];
      for (let current = destination; current; current = previous.get(current)) {
        route.push(current);
        if (current === source) break;
      }
      return route.reverse();
    },
  };
}

function createWorldData() {
  const systems = new Map();
  for (const [a, b] of EDGES) for (const id of [a, b]) {
    systems.set(id, { solarSystemID: id, solarSystemName: `Sys${id}`, security: SECURITY[id] ?? 0.9 });
  }
  return {
    getSolarSystemByID: (id) => systems.get(Number(id)) || null,
    getAsteroidBeltByID: (id) => (Number(id) === BELT
      ? { itemID: BELT, itemName: "Sys1 I - Asteroid Belt 1", solarSystemID: 1, position: { x: 1, y: 2, z: 3 } }
      : null),
    getAsteroidBeltsForSystem: (id) => (Number(id) === 1
      ? [{ itemID: BELT, itemName: "Sys1 I - Asteroid Belt 1", solarSystemID: 1 }]
      : []),
    getStationByID: (id) => (Number(id) === HOME_STATION ? { stationID: HOME_STATION, solarSystemID: 1 } : null),
  };
}

// LU gas sites as _secondary/gasSites.findGasSites describes them.
function gasSite(siteID, systemID, fields = {}) {
  return {
    instanceID: siteID + 7_000_000,
    siteID,
    systemID,
    name: `Gas Site ${siteID}`,
    position: { x: siteID, y: 0, z: 0 },
    lifecycleState: "active",
    defendersPresent: false,
    expiresAtMs: 9e15,
    valueBand: "highsec",
    totalRemainingQuantity: 5000,
    clouds: [{ cloudID: 1, typeID: 30370, remainingQuantity: 5000 }],
    ...fields,
  };
}

function createGasSitesFake(rows) {
  const calls = { bySystem: 0, all: 0 };
  return {
    calls,
    rows,
    findGasSites(systemID) {
      calls.bySystem += 1;
      return rows.filter((row) => row.systemID === Number(systemID) && row.lifecycleState === "active").map(cloneValue);
    },
    listGasSites() {
      calls.all += 1;
      return rows.map(cloneValue);
    },
  };
}

function buildConfig(overrides = {}) {
  return {
    livingUniverseEnabled: true,
    industrialHirelingsEnabled: true,
    industrialHirelingsMiningEnabled: true,
    industrialHirelingsHaulingEnabled: true,
    industrialMiningCrewsEnabled: true,
    industrialHirelingsRemoteSitesEnabled: true,
    // Gas crews ship off (#577 switch); these tests are about gas crews.
    industrialHirelingGasSitesEnabled: true,
    industrialHirelingsTravelToOrderEnabled: true,
    industrialHirelingsNavigationLegSeconds: 30,
    industrialHirelingsMaxJobsPerPass: 4,
    industrialHirelingsMaxActivePerCharacter: 4,
    ...overrides,
  };
}

function crewContract(contractID, crewTypeID, fields = {}) {
  const serial = Number(String(contractID).replace(/\D/g, "")) || 1;
  const contract = buildMiningCrewContract({
    crewTypeID,
    contractID,
    serial,
    ownerCharacterID: OWNER,
    homeStationID: HOME_STATION,
    currentSystemID: 1,
    createdAtMs: 1_000,
    expiresAtMs: 1e13,
  });
  return {
    ...contract,
    state: "active",
    order: "standby",
    navigation: buildStationaryNavigation({ currentSystemID: 1, stationID: HOME_STATION, nowMs: 1_000, legDurationMs: 30_000 }),
    ...cloneValue(fields),
  };
}

function createHarness(options = {}) {
  const store = createMemoryStateStore(options.contracts || []);
  const gasSites = createGasSitesFake(options.gasSites || []);
  const worldData = createWorldData();
  const siteCatalog = createIndustrialMiningSiteCatalog({
    worldData,
    gasSites,
    dungeonRuntime: { listActiveInstancesBySystem: () => [], listInstancesByFamily: () => [] },
    anomalyResources: { list: () => [] },
    npcAnomalyClaims: null,
    now: () => options.nowMs || 0,
  });
  const topology = createTopology();
  const config = buildConfig(options.config);
  const contracts = createContractService({ config, stateStore: store, siteCatalog, navigationTopology: topology });
  const logs = [];
  const search = createGasSearch({
    contracts,
    siteCatalog,
    topology,
    securityAllowed: options.securityAllowed || ((_crewTypeID, systemID) => Boolean(worldData.getSolarSystemByID(systemID))),
    systemName: (systemID) => `Sys${systemID}`,
    log: (line) => logs.push(line),
    ...(options.searchOptions || {}),
  });
  // Moves a contract to where its route ends, as the scheduler's navigation
  // pass would once the legs are flown (tests set state, they never wait).
  function arrive(contractID, nowMs) {
    const current = store.getContract(contractID);
    const navigation = current.navigation || {};
    const route = navigation.routeSystemIDs || [];
    const destination = Number(navigation.destinationSystemID) || route[route.length - 1] || navigation.currentSystemID;
    store.saveContract({
      ...current,
      currentSystemID: destination,
      navigation: { ...navigation, phase: "arrived", currentSystemID: destination, legIndex: Math.max(0, route.length - 1),
        arrivalAtMs: nowMs },
    });
    return store.getContract(contractID);
  }
  return { store, gasSites, worldData, siteCatalog, topology, config, contracts, search, logs, arrive };
}

module.exports = {
  BELT,
  HOME_STATION,
  OTHER_OWNER,
  OWNER,
  buildConfig,
  cloneValue,
  createHarness,
  crewContract,
  gasSite,
};
