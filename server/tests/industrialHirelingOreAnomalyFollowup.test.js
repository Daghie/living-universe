"use strict";

// Follow-up rules for hired crews at ore anomalies (#483 review):
// the rocks load for a crew even when the anomaly's beacon is already in the
// scene, the move-on uses the ore-anomaly rules and the NPC wings' claims,
// a crew whose anomaly ended leaves the scene lifecycle cleanly, and the
// move-on runs on the scheduler pass, not only when a player enters.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const hirelingDir = path.join(__dirname, "..", "src", "services", "industrialHirelings");
const { createIndustrialMiningSiteCatalog } = require(path.join(hirelingDir, "industrialHirelingSites"));
const { createIndustrialHirelingRuntime } = require(path.join(hirelingDir, "industrialHirelingRuntime"));
const { createContractService, ORDER, ROLE, CONTRACT_STATE } = require(path.join(hirelingDir, "industrialHirelingContracts"));
const secondaryDir = path.join(__dirname, "..", "src", "_secondary");
const { createMiningBeltDispatch, hiredCrewRow, hiredCrewClaim } = require(path.join(secondaryDir, "miningBeltDispatch"));
const { PREFIX: HOME_BACKUP_PREFIX } = require(path.join(secondaryDir, "pirateHomeDeposits"));

const SYSTEM = 30002537;
const BELT = 40161468;
const BELT_2 = 40161469;

const BASE_CONFIG = Object.freeze({
  livingUniverseEnabled: true,
  industrialHirelingsEnabled: true,
  industrialHirelingsMiningEnabled: true,
  industrialMiningCrewsEnabled: true,
  industrialHirelingsRemoteSitesEnabled: true,
  industrialHirelingsMaxJobsPerPass: 4,
});

function worldData() {
  const belts = new Map([
    [BELT, { itemID: BELT, itemName: "Belt I", solarSystemID: SYSTEM, x: 1, y: 2, z: 3 }],
    [BELT_2, { itemID: BELT_2, itemName: "Belt II", solarSystemID: SYSTEM, x: 4, y: 5, z: 6 }],
  ]);
  return {
    getSolarSystemByID: (id) => (id === SYSTEM ? { solarSystemID: id, solarSystemName: `S${id}`, security: 0.5 } : null),
    getAsteroidBeltByID: (id) => belts.get(id) || null,
    getAsteroidBeltsForSystem: (id) => [...belts.values()].filter((belt) => belt.solarSystemID === id),
  };
}

function anomaly(siteID, fields = {}) {
  return {
    instanceID: siteID + 1_000_000,
    solarSystemID: SYSTEM,
    siteFamily: "ore",
    siteKind: "anomaly",
    lifecycleState: "active",
    position: { x: siteID, y: 0, z: 0 },
    metadata: { siteID, label: `Ore site ${siteID}` },
    ...fields,
  };
}

function dungeonRuntime(summaries) {
  return {
    listActiveInstancesBySystem: (systemID) => summaries().filter((summary) => summary.solarSystemID === systemID),
    listInstancesByFamily: (family) => summaries().filter((summary) => summary.siteFamily === family),
  };
}

// #483-4: every loaded scene holds the beacon of each active anomaly, but the
// rocks load only when the site is materialized. The anchor check must not
// take the beacon for loaded rocks.
test("a crew at an anomaly whose beacon is in the scene but whose rocks are not loads the rocks", () => {
  const rows = [anomaly(900001)];
  const catalog = createIndustrialMiningSiteCatalog({ worldData: worldData(), dungeonRuntime: dungeonRuntime(() => rows) });
  const beacon = { itemID: 900001, position: { x: 900001, y: 0, z: 0 } };
  const scene = {
    systemID: SYSTEM,
    sessions: new Map([[1, { characterID: 140000001 }]]),
    getEntityByID: (id) => (id === 900001 ? beacon : null),
  };
  const materializedSites = new Set();
  const ensured = [];
  const dungeonSiteService = {
    isSceneSiteMaterialized: (_scene, siteID) => materializedSites.has(siteID),
    ensureSiteContentsMaterialized(_scene, site, options) {
      ensured.push({ instanceID: site.instanceID, spawnEncounters: options.spawnEncounters });
      materializedSites.add(900001);
      return { success: true, data: {} };
    },
  };
  const runtime = createIndustrialHirelingRuntime({
    config: BASE_CONFIG,
    siteCatalog: catalog,
    dungeonSiteService,
    contractService: {},
    miningOperations: {},
    spaceRuntime: { scenes: new Map([[SYSTEM, scene]]) },
  });
  const miner = {
    contractID: "solo",
    ownerCharacterID: 140000001,
    role: "miner",
    state: "active",
    order: "support_mining",
    assignedSystemID: SYSTEM,
    assignedSiteID: 900001,
    navigation: { phase: "arrived", currentSystemID: SYSTEM },
  };
  const deploy = () => {
    try {
      runtime.materializeMiner(null, miner, { scene });
    } catch (_error) {
      // Only the anchor step is under test; the deploy after it has no fakes.
    }
  };
  deploy();
  assert.deepEqual(ensured, [{ instanceID: 1_900_001, spawnEncounters: false }],
    "the rocks are loaded although the beacon was already there");
  deploy();
  assert.equal(ensured.length, 1, "a site already loaded in this scene is not loaded again");
});

test("the dungeon site service answers whether a site's rocks are loaded", () => {
  const service = require(path.join(__dirname, "..", "src", "services", "dungeon", "dungeonUniverseSiteService"));
  assert.equal(typeof service.isSceneSiteMaterialized, "function");
  assert.equal(service.isSceneSiteMaterialized({}, 900001), false);
});

// ---- #483-1: the ore-anomaly rules (#478) and the NPC wings' claims ----

// The saved site list the NPC picker reads (lowsecAnomalyResources.list), for
// the same rows the dungeon summaries describe.
function anomalyResources(rows, flags = {}) {
  return {
    calls: 0,
    list(systemID) {
      this.calls += 1;
      return rows()
        .filter((row) => row.solarSystemID === systemID && row.lifecycleState !== "completed")
        .map((row) => {
          const siteID = row.metadata.siteID;
          const flag = flags[siteID] || {};
          return {
            instanceID: row.instanceID,
            anchor: {
              itemID: siteID,
              position: row.position,
              signalTrackerAnomalySite: flag.signature !== true,
              signalTrackerAnomalySiteFamily: "ore",
              signalTrackerSiteTemplateID: flag.templateID || `client-dungeon:${siteID}`,
            },
            rocks: [{ itemID: siteID * 10, miningYieldTypeID: 1230 }],
            defendersPresent: flag.defenders === true,
          };
        });
    },
  };
}

function crew(contractID, assignedSiteID, fields = {}) {
  return {
    contractID,
    ownerCharacterID: 140000001,
    contractKind: "mining_crew",
    role: ROLE.MINER,
    state: "active",
    order: ORDER.SUPPORT_MINING,
    assignedSystemID: SYSTEM,
    assignedSiteID,
    navigation: { phase: "arrived", currentSystemID: SYSTEM },
    ...fields,
  };
}

function moveOn(contracts, rows, catalogOptions = {}) {
  const assigned = [];
  const catalog = createIndustrialMiningSiteCatalog({
    worldData: worldData(),
    dungeonRuntime: dungeonRuntime(() => rows),
    npcAnomalyClaims: null,
    ...catalogOptions,
  });
  const runtime = createIndustrialHirelingRuntime({
    config: BASE_CONFIG,
    siteCatalog: catalog,
    contractService: {
      listForAssignedSystem: () => ({ success: true, data: { contracts } }),
      assignSite(input) {
        assigned.push(input);
        return { success: true, data: {} };
      },
    },
    miningOperations: {},
    spaceRuntime: { scenes: new Map() },
  });
  runtime.reconcileForObservedScene({
    systemID: SYSTEM,
    sessions: new Map([[1, { characterID: 140000001 }]]),
    getEntityByID: () => null,
  }, {});
  return assigned.map((row) => [row.contractID, row.assignedSiteID]);
}

test("the move-on skips a pirate home-backup deposit, a defended anomaly and a moon field", () => {
  const rows = [
    anomaly(900001, { lifecycleState: "completed" }),
    anomaly(900002),
    anomaly(900003),
    anomaly(900004),
    anomaly(900005),
  ];
  const resources = anomalyResources(() => rows, {
    900002: { templateID: `${HOME_BACKUP_PREFIX}blood` },
    900003: { defenders: true },
    900004: { templateID: "living-universe:moon-ore:veldspar" },
  });
  assert.deepEqual(moveOn([crew("done", 900001)], rows, { anomalyResources: resources }), [["done", 900005]]);
  assert.equal(resources.calls, 1, "one site list read for the system, however many candidates");
});

test("the move-on skips an anomaly an NPC wing holds, and shares one with NPC solo pilots", () => {
  const rows = [anomaly(900001, { lifecycleState: "completed" }), anomaly(900002), anomaly(900005)];
  const reservation = (siteID) => ({ site: {
    systemID: SYSTEM, kind: "duty", resourceFamily: "ore", oreAnomaly: true,
    instanceID: siteID + 1_000_000, anchorID: siteID, dutyAnchorID: siteID,
  } });
  const flights = {
    wing: { flightID: "wing", family: "miner", phase: "warping", actorIDs: [1, 2, 3], miningBeltReservation: reservation(900002) },
    soloA: { flightID: "soloA", family: "miner", phase: "warping", actorIDs: [4], miningBeltReservation: reservation(900005) },
  };
  const dispatch = createMiningBeltDispatch({ flights: () => flights, belts: () => [] });
  // Wired as the Living Universe runtime wires it (oreAnomalyClaims.allowsHiredCrew).
  const npcAnomalyClaims = {
    allowsHiredCrew: ({ systemID, siteID, instanceID, contractID }) => dispatch.use((pass) =>
      pass.canUse(hiredCrewClaim(systemID, siteID, instanceID), hiredCrewRow(contractID))),
  };
  assert.deepEqual(moveOn([crew("done", 900001)], rows, {
    anomalyResources: anomalyResources(() => rows),
    npcAnomalyClaims,
  }), [["done", 900005]]);
});

test("NPC ore-anomaly trips count a hired crew as the anomaly's wing", () => {
  const SITE = 900002;
  const site = hiredCrewClaim(SYSTEM, SITE, SITE + 1_000_000);
  const wing = { flightID: "wing", family: "miner", actorIDs: [1, 2] };
  const solo = { flightID: "solo", family: "miner", actorIDs: [3] };
  let reads = 0;
  const dispatch = createMiningBeltDispatch({
    flights: () => ({}),
    belts: (systemID) => (systemID === SYSTEM ? [{ itemID: BELT, solarSystemID: SYSTEM }] : []),
    hiredClaims: () => {
      reads += 1;
      return [{ contractID: "c1", systemID: SYSTEM, siteID: SITE }, { contractID: "c2", systemID: SYSTEM, siteID: BELT }];
    },
  });
  dispatch.use((pass) => {
    assert.equal(pass.canUse(site, wing), false, "a wing does not join a hired crew's anomaly");
    assert.equal(pass.canUse(site, solo), true, "a solo pilot may, as with an NPC wing there");
    assert.equal(pass.canUse(hiredCrewClaim(SYSTEM, 900005, 1_900_005), wing), true, "another anomaly is free");
    assert.equal(pass.canUse({ systemID: SYSTEM, kind: "duty", resourceFamily: "ore", dutyAnchorID: BELT }, wing), true,
      "a hired crew on a belt keeps the belt rules it had: NPCs are not kept off it");
    assert.equal(pass.canUse(site, hiredCrewRow("c1")), true, "a crew is not its own rival");
    assert.equal(pass.canUse(site, hiredCrewRow("c3")), false, "a second hired crew is a second wing");
  });
  assert.equal(reads, 1, "hired claims are read once per pass");

  const failing = createMiningBeltDispatch({
    flights: () => ({}), belts: () => [], hiredClaims: () => { throw new Error("store busy"); },
  });
  failing.use((pass) => assert.equal(pass.canUse(site, solo), false, "unknown hired claims keep the anomaly closed"));

  const none = createMiningBeltDispatch({ flights: () => ({}), belts: () => [] });
  none.use((pass) => assert.equal(pass.canUse(site, wing), true, "no hired-claims reader: as before"));
});

function memoryStore(initial) {
  const contracts = new Map(initial.map((row) => [row.contractID, JSON.parse(JSON.stringify(row))]));
  return {
    getContract: (id) => (contracts.has(id) ? JSON.parse(JSON.stringify(contracts.get(id))) : null),
    listContracts: ({ states } = {}) => [...contracts.values()]
      .filter((row) => !states || states.includes(row.state))
      .map((row) => JSON.parse(JSON.stringify(row))),
    saveContract(row) {
      contracts.set(row.contractID, JSON.parse(JSON.stringify(row)));
      return { success: true, data: JSON.parse(JSON.stringify(row)) };
    },
  };
}

test("a player's order to an ore anomaly follows the same rules; re-ordering a held site does not re-ask", () => {
  const rows = [anomaly(900002), anomaly(900003), anomaly(900005)];
  const resources = anomalyResources(() => rows, { 900003: { defenders: true } });
  const taken = new Set([900005]);
  const catalog = createIndustrialMiningSiteCatalog({
    worldData: worldData(),
    dungeonRuntime: dungeonRuntime(() => rows),
    anomalyResources: resources,
    npcAnomalyClaims: { allowsHiredCrew: ({ siteID }) => !taken.has(siteID) },
  });
  const contract = {
    schemaVersion: 2,
    contractID: "industrial-hireling-00000001",
    serial: 1,
    ownerCharacterID: 42,
    role: ROLE.MINER,
    state: CONTRACT_STATE.ACTIVE,
    order: ORDER.STANDBY,
    homeStationID: 100,
    assignedSystemID: 0,
    assignedSiteID: 0,
    destinationStationID: 100,
    currentSystemID: SYSTEM,
    navigation: { phase: "arrived", currentSystemID: SYSTEM },
    runtimeFleetID: 0,
    runtimeEntityIDs: [],
    members: [],
    cargoStatus: "idle",
    createdAtMs: 1_000,
    updatedAtMs: 1_000,
    expiresAtMs: 1_000_000_000,
    revision: 1,
    statistics: {},
  };
  const service = createContractService({
    config: { ...BASE_CONFIG, industrialHirelingsTravelToOrderEnabled: false },
    stateStore: memoryStore([contract]),
    siteCatalog: catalog,
    navigationTopology: { getStationSolarSystemID: () => SYSTEM, getShortestPath: (a, b) => (a === b ? [a] : [a, b]) },
  });
  const order = (siteID) => service.issueOrder({
    ownerCharacterID: 42, contractID: contract.contractID, order: ORDER.SUPPORT_MINING, assignedSiteID: siteID, assignedSystemID: 0,
  }, 5_000);

  assert.equal(order(900003).errorMsg, "INDUSTRIAL_HIRELING_ORE_ANOMALY_NOT_WORKABLE", "rats still there");
  assert.equal(order(900005).errorMsg, "INDUSTRIAL_HIRELING_ORE_ANOMALY_TAKEN", "an NPC wing holds it");
  const ok = order(900002);
  assert.equal(ok.success, true, ok.errorMsg);
  assert.equal(ok.data.assignedSiteID, 900002);
  const callsBefore = resources.calls;
  taken.add(900002);
  const again = order(900002);
  assert.equal(again.success, true, again.errorMsg);
  assert.equal(resources.calls, callsBefore, "the site it holds is not checked again");
  assert.equal(order(BELT).success, true, "a belt order reads no anomaly data");
  assert.equal(resources.calls, callsBefore);
});

test("hired crews' site claims for the NPC dispatch: miners on support mining only, nothing with remote sites off", () => {
  const rows = [
    crew("a", 900002),
    crew("b", BELT),
    crew("c", 0),
    crew("d", 900005, { order: ORDER.STANDBY }),
    crew("e", 900006, { assignedSystemID: 30002538 }),
  ];
  const make = (config) => createContractService({ config, stateStore: memoryStore(rows), siteCatalog: {}, navigationTopology: {} });
  assert.deepEqual(make(BASE_CONFIG).listSiteClaims(), [
    { contractID: "a", systemID: SYSTEM, siteID: 900002 },
    { contractID: "b", systemID: SYSTEM, siteID: BELT },
    { contractID: "e", systemID: 30002538, siteID: 900006 },
  ]);
  const off = memoryStore(rows);
  let listed = 0;
  const listContracts = off.listContracts;
  off.listContracts = (options) => { listed += 1; return listContracts(options); };
  assert.deepEqual(createContractService({
    config: { ...BASE_CONFIG, industrialHirelingsRemoteSitesEnabled: false }, stateStore: off, siteCatalog: {}, navigationTopology: {},
  }).listSiteClaims(), []);
  assert.equal(listed, 0, "remote sites off: no contract read at all");
});

// ---- #483-2: a crew whose anomaly ended leaves the scene lifecycle cleanly ----

function standDownHarness(others = [], extraContractService = {}) {
  const rows = [anomaly(900001, { lifecycleState: "completed" })];
  const catalog = createIndustrialMiningSiteCatalog({
    worldData: worldData(), dungeonRuntime: dungeonRuntime(() => rows), anomalyResources: anomalyResources(() => rows), npcAnomalyClaims: null,
  });
  const harness = { contract: crew("done", 900001, { runtimeFleetID: 77, members: [] }), assigned: [] };
  const calls = { settle: 0, destroy: 0, released: 0 };
  harness.calls = calls;
  harness.runtime = createIndustrialHirelingRuntime({
    config: BASE_CONFIG,
    siteCatalog: catalog,
    contractService: {
      listForAssignedSystem: () => ({ success: true, data: { contracts: [harness.contract, ...others] } }),
      setCrewRuntimeBinding(input) {
        harness.contract = { ...harness.contract, runtimeFleetID: input.runtimeFleetID, members: input.members };
        return { success: true, data: harness.contract };
      },
      assignSite(input) {
        harness.assigned.push(input);
        return { success: false, errorMsg: "INDUSTRIAL_HIRELING_SECURITY" };
      },
      ...extraContractService,
    },
    miningOperations: {
      getManagedMiningFleet: () => null,
      settleManagedMiningFleetCargo() { calls.settle += 1; return { success: true, data: { transferredVolumeM3: 12 } }; },
      destroyManagedMiningFleetsByOwner() { calls.destroy += 1; return { success: true, data: { destroyedCount: 3 } }; },
    },
    physicalBudget: { getReservation: () => ({}), release() { calls.released += 1; return true; } },
    identityService: { markCrewDocked: () => ({ success: true }) },
    spaceRuntime: { scenes: new Map() },
  });
  return harness;
}

test("the last player leaving stands down a crew whose anomaly ended, once", () => {
  const harness = standDownHarness();
  const empty = { systemID: SYSTEM, sessions: new Map(), getEntityByID: () => null };

  const first = harness.runtime.virtualizeForUnobservedScene(empty, {});
  assert.equal(first.success, true, first.errorMsg);
  assert.equal(first.data.virtualizedCount, 1, "its ships leave the empty system");
  assert.deepEqual(harness.calls, { settle: 1, destroy: 1, released: 1 }, "its ore is settled and its budget place freed");
  assert.equal(harness.contract.runtimeFleetID, 0);

  const second = harness.runtime.virtualizeForUnobservedScene(empty, {});
  assert.equal(second.data.virtualizedCount, 0);
  assert.deepEqual(harness.calls, { settle: 1, destroy: 1, released: 1 }, "exactly once");
});

test("with a player there and no site accepting it, a crew whose anomaly ended is stood down once", () => {
  const harness = standDownHarness();
  const watched = { systemID: SYSTEM, sessions: new Map([[1, { characterID: 140000001 }]]), getEntityByID: () => null };
  harness.runtime.reconcileForObservedScene(watched, {});
  assert.deepEqual(harness.calls, { settle: 1, destroy: 1, released: 1 }, "settled through the normal stand-down");
  assert.deepEqual(harness.assigned.map((row) => row.assignedSiteID), [BELT, BELT_2], "each free belt was tried");
  assert.equal(harness.contract.runtimeFleetID, 0);
  harness.runtime.reconcileForObservedScene(watched, {});
  assert.deepEqual(harness.calls, { settle: 1, destroy: 1, released: 1 }, "not settled twice");
});

// ---- #483-3: the move-on runs on the scheduler pass, bounded ----

function schedulerHarness(contractsArg, rows, extra = {}) {
  const state = { contracts: contractsArg, assigned: [], observed: [] };
  const runtimeRows = dungeonRuntime(() => rows);
  state.bySystem = [];
  const counting = {
    listActiveInstancesBySystem(systemID) { state.bySystem.push(systemID); return runtimeRows.listActiveInstancesBySystem(systemID); },
    listInstancesByFamily: runtimeRows.listInstancesByFamily,
  };
  const catalog = createIndustrialMiningSiteCatalog({
    worldData: worldData(), dungeonRuntime: counting, anomalyResources: anomalyResources(() => rows), npcAnomalyClaims: null,
  });
  state.runtime = createIndustrialHirelingRuntime({
    config: { ...BASE_CONFIG, ...(extra.config || {}) },
    siteCatalog: catalog,
    contractService: {
      listActiveContracts: () => ({ success: true, data: { contracts: state.contracts } }),
      assignSite(input) {
        state.assigned.push([input.contractID, input.assignedSiteID]);
        state.contracts = state.contracts.map((row) => (
          row.contractID === input.contractID ? { ...row, assignedSiteID: input.assignedSiteID } : row));
        return { success: true, data: state.contracts.find((row) => row.contractID === input.contractID) };
      },
    },
    miningOperations: {},
    sceneLifecycle: { handleSceneObserved: (scene) => state.observed.push(scene.systemID) },
    spaceRuntime: { scenes: extra.scenes || new Map() },
  });
  return state;
}

test("with nobody in the system, the scheduler pass moves a crew off its ended anomaly; at most every 30 s", () => {
  const rows = [anomaly(900001, { lifecycleState: "completed" }), anomaly(900005)];
  const state = schedulerHarness([crew("done", 900001), crew("belt", BELT_2, { ownerCharacterID: 2 })], rows);
  const first = state.runtime.reconcileFinishedOreAnomalies({ nowMs: 1_000_000 });
  assert.equal(first.success, true, first.errorMsg);
  assert.deepEqual(state.assigned, [["done", 900005]]);
  assert.deepEqual(state.observed, [], "nobody watching: it deploys when a player arrives");

  const reads = state.bySystem.length;
  assert.equal(state.runtime.reconcileFinishedOreAnomalies({ nowMs: 1_010_000 }).data.reason, "not_due");
  assert.equal(state.bySystem.length, reads, "a pass inside the interval reads nothing");
  state.runtime.reconcileFinishedOreAnomalies({ nowMs: 1_031_000 });
  assert.deepEqual(state.assigned, [["done", 900005]], "a crew on a live anomaly stays");
});

test("crews on belts only cost no dungeon read; remote sites off does nothing", () => {
  const state = schedulerHarness([crew("belt", BELT)], [anomaly(900005)]);
  state.runtime.reconcileFinishedOreAnomalies({ nowMs: 1_000_000 });
  assert.deepEqual(state.bySystem, []);
  const off = schedulerHarness([crew("done", 900001)], [], { config: { industrialHirelingsRemoteSitesEnabled: false } });
  assert.equal(off.runtime.reconcileFinishedOreAnomalies({ nowMs: 1_000_000 }).data.skipped, true);
  assert.deepEqual(off.bySystem, []);
  assert.deepEqual(off.assigned, []);
});

test("in a watched system the moved crew is handed to the scene lifecycle to deploy", () => {
  const rows = [anomaly(900001, { lifecycleState: "completed" }), anomaly(900005)];
  const scene = { systemID: SYSTEM, sessions: new Map([[1, { characterID: 140000001 }]]), getEntityByID: () => null };
  const state = schedulerHarness([crew("done", 900001)], rows, { scenes: new Map([[SYSTEM, scene]]) });
  state.runtime.reconcileFinishedOreAnomalies({ nowMs: 1_000_000 });
  assert.deepEqual(state.assigned, [["done", 900005]]);
  assert.deepEqual(state.observed, [SYSTEM]);
});

test("the scheduler check covers at most maxSystems systems per run, in turn", () => {
  const SYSTEMS = [30000001, 30000002, 30000003];
  const contracts = SYSTEMS.map((systemID, index) => crew(`c${index}`, 900100 + index, {
    assignedSystemID: systemID, navigation: { phase: "arrived", currentSystemID: systemID },
  }));
  const state = schedulerHarness(contracts, []);
  state.runtime.reconcileFinishedOreAnomalies({ nowMs: 1_000_000, maxSystems: 2 });
  state.runtime.reconcileFinishedOreAnomalies({ nowMs: 1_031_000, maxSystems: 2 });
  assert.deepEqual(state.bySystem, [30000001, 30000002, 30000003, 30000001]);
});

test("a paginated observed pass looks for ended anomalies on its first batch only", () => {
  const rows = [anomaly(900005)];
  const reads = [];
  const catalog = createIndustrialMiningSiteCatalog({
    worldData: worldData(),
    dungeonRuntime: { listActiveInstancesBySystem: (id) => { reads.push(id); return rows; }, listInstancesByFamily: () => rows },
    anomalyResources: anomalyResources(() => rows),
    npcAnomalyClaims: null,
  });
  const runtime = createIndustrialHirelingRuntime({
    config: BASE_CONFIG,
    siteCatalog: catalog,
    // A crew at an ended anomaly: without an active site miner the move-on
    // reads nothing at all, on any batch. The move is refused so the crew
    // stays put and every batch sees the same contract.
    contractService: {
      listForAssignedSystem: () => ({ success: true, data: { contracts: [crew("done", 900001)] } }),
      assignSite: () => ({ success: false, errorMsg: "INDUSTRIAL_HIRELING_SECURITY" }),
    },
    miningOperations: {},
    spaceRuntime: { scenes: new Map() },
  });
  const scene = { systemID: SYSTEM, sessions: new Map([[1, {}]]), getEntityByID: () => null };
  runtime.reconcileForObservedScene(scene, { offset: 0, processedContractIDs: [] });
  // One read for the move-on's look for ended anomalies, one for the scene
  // lifecycle's own check of the crew's site (every batch makes that one).
  assert.equal(reads.length, 2);
  runtime.reconcileForObservedScene(scene, { offset: 0, processedContractIDs: ["done"] });
  assert.equal(reads.length, 3, "the scene lifecycle's later batches restart at offset 0 with the done IDs: only its own site check, no second look for ended anomalies");
});

test("the hireling scheduler pass runs the ore-anomaly move-on", () => {
  const { createIndustrialHirelingScheduler } = require(path.join(hirelingDir, "industrialHirelingScheduler"));
  const calls = [];
  const scheduler = createIndustrialHirelingScheduler({
    config: BASE_CONFIG,
    now: () => 5_000,
    cargoCustody: { reconcileDueManifests: () => ({ success: true, data: {} }) },
    contractService: { reconcileExpired: () => ({ success: true, data: { failedCount: 0 } }) },
    hirelingRuntime: {
      reconcileFinishedOreAnomalies(options) { calls.push(options.nowMs); return { success: true, data: { movedCount: 1 } }; },
    },
  });
  const result = scheduler.runPass();
  assert.deepEqual(calls, [5_000]);
  assert.deepEqual(result.data && result.data.oreAnomalyMoveOn, { movedCount: 1 });
});

test("a crew at an ended anomaly costs no world-wide ore read on the lifecycle passes", () => {
  const calls = { bySystem: 0, byFamily: 0 };
  const catalog = createIndustrialMiningSiteCatalog({
    worldData: worldData(),
    dungeonRuntime: {
      listActiveInstancesBySystem: () => { calls.bySystem += 1; return []; },
      listInstancesByFamily: () => { calls.byFamily += 1; return []; },
    },
    anomalyResources: anomalyResources(() => []),
    npcAnomalyClaims: null,
  });
  const contract = crew("done", 900001);
  const runtime = createIndustrialHirelingRuntime({
    config: BASE_CONFIG,
    siteCatalog: catalog,
    contractService: {
      listForAssignedSystem: () => ({ success: true, data: { contracts: [contract] } }),
      assignSite: () => ({ success: false, errorMsg: "INDUSTRIAL_HIRELING_SECURITY" }),
    },
    miningOperations: {},
    spaceRuntime: { scenes: new Map() },
  });
  runtime.reconcileForObservedScene({ systemID: SYSTEM, sessions: new Map([[1, {}]]), getEntityByID: () => null }, {});
  runtime.virtualizeForUnobservedScene({ systemID: SYSTEM, sessions: new Map(), getEntityByID: () => null }, {});
  assert.equal(calls.byFamily, 0);
  assert.equal(catalog.validateSite(900001, SYSTEM).errorMsg, "INDUSTRIAL_HIRELING_SITE_NOT_FOUND");
  assert.equal(calls.byFamily, 1, "an order still looks world-wide, so another system's anomaly is a mismatch");
});

// Reviewer cost notes on #483 r2: the NPC dispatch pass reads hired claims
// once, and one move-on walks the LU population once.
test("an NPC dispatch pass that weighs anomalies in many systems reads hired claims once", () => {
  let reads = 0;
  const dispatch = createMiningBeltDispatch({
    flights: () => ({}),
    belts: () => [],
    hiredClaims: () => { reads += 1; return []; },
  });
  const solo = { flightID: "solo", family: "miner", actorIDs: [3] };
  dispatch.use((pass) => {
    for (const systemID of [30000001, 30000002, 30000003, 30000004]) {
      pass.canUse(hiredCrewClaim(systemID, 900001, 1_900_001), solo);
    }
    pass.canUse({ systemID: 30000001, kind: "duty", resourceFamily: "ore", dutyAnchorID: BELT }, solo);
  });
  assert.equal(reads, 1);
  const beltsOnly = createMiningBeltDispatch({ flights: () => ({}), belts: () => [], hiredClaims: () => { reads += 1; return []; } });
  beltsOnly.use((pass) => pass.canUse({ systemID: SYSTEM, kind: "duty", resourceFamily: "ore", dutyAnchorID: BELT }, solo));
  assert.equal(reads, 1, "a pass that weighs only belts reads nothing");
});

test("one move-on walks the LU population once, however many crews and anomalies it weighs", () => {
  const rows = [anomaly(900001, { lifecycleState: "completed" }), anomaly(900005), anomaly(900006), anomaly(900007)];
  let walks = 0;
  const dispatch = createMiningBeltDispatch({ flights: () => { walks += 1; return {}; }, belts: () => [] });
  const npcAnomalyClaims = {
    withPass: (callback) => dispatch.withPass(callback),
    allowsHiredCrew: ({ systemID, siteID, instanceID, contractID }) => dispatch.use((pass) =>
      pass.canUse(hiredCrewClaim(systemID, siteID, instanceID), hiredCrewRow(contractID))),
  };
  const moved = moveOn([crew("a", 900001), crew("b", 900001, { ownerCharacterID: 2 })], rows, {
    anomalyResources: anomalyResources(() => rows),
    npcAnomalyClaims,
  });
  assert.deepEqual(moved, [["a", 900005], ["b", 900006]]);
  assert.equal(walks, 1);
  assert.equal(moveOn([crew("onLive", 900005)], rows, { anomalyResources: anomalyResources(() => rows), npcAnomalyClaims }).length, 0);
  assert.equal(walks, 1, "a move-on that asks nothing walks nothing");
});

test("hired claims are kept until a contract is written: no contract table read while nothing changed", () => {
  const { createStateStore } = require(path.join(hirelingDir, "industrialHirelingState"));
  const table = { contracts: { a: crew("a", 900002) } };
  let tableReads = 0;
  const repo = {
    read(_table, pathArg) {
      if (pathArg === "/contracts") tableReads += 1;
      const parts = pathArg.split("/").filter(Boolean);
      let node = table;
      for (const part of parts) node = node && node[part];
      return node === undefined ? { success: false } : { success: true, data: node };
    },
    write(_table, pathArg, value) {
      const parts = pathArg.split("/").filter(Boolean);
      let node = table;
      for (const part of parts.slice(0, -1)) node = node[part] || (node[part] = {});
      node[parts[parts.length - 1]] = value;
      return { success: true };
    },
    remove: () => ({ success: true }),
  };
  const store = createStateStore({ repo });
  const service = createContractService({ config: BASE_CONFIG, stateStore: store, siteCatalog: {}, navigationTopology: {} });
  const expected = [{ contractID: "a", systemID: SYSTEM, siteID: 900002 }];
  for (let pass = 0; pass < 5; pass += 1) assert.deepEqual(service.listSiteClaims(), expected);
  assert.equal(tableReads, 1, "five dispatch passes, one read");
  store.saveContract(crew("b", 900005));
  assert.deepEqual(service.listSiteClaims().map((row) => row.siteID), [900002, 900005]);
  assert.equal(tableReads, 2, "a contract write makes the next pass read again");
  service.listSiteClaims()[0].siteID = 1;
  assert.equal(service.listSiteClaims()[0].siteID, 900002, "callers get copies");
});
