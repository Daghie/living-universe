"use strict";

require("../helpers/testEnv")();

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const linked = require("../helpers/referenceData").linkWorldData();
if (!linked.available) throw new Error(linked.reason);

require("./retirementPersistenceReference").install();

const config = require("../../src/config");
const worldData = require("../../src/space/worldData");
const npcData = require("../../src/space/npc/npcData");
const universeState = require(
  "../../src/space/npc/ambientTraffic/livingUniverseState"
);
const economyState = require(
  "../../src/space/npc/ambientTraffic/livingEconomyState"
);
const { createCorporationStockLedger } = require(
  "../../src/space/npc/ambientTraffic/livingCorporationStock"
);
const { createDeploymentSupply } = require(
  "../../src/space/npc/ambientTraffic/livingDeploymentSupply"
);
const { createLivingUniverseRuntime } = require(
  "../../src/space/npc/ambientTraffic/livingUniverseRuntime"
);
const { createLivingEconomyRuntime } = require(
  "../../src/space/npc/ambientTraffic/livingEconomyRuntime"
);
const deploymentCondition = require(
  "../../src/space/npc/ambientTraffic/livingDeploymentCondition"
);
const deploymentSettlement = require(
  "../../src/space/npc/ambientTraffic/livingDeploymentSettlement"
);
const optionalDrones = require("../../src/_secondary/deploymentDroneShortage");
const roleWorkContracts = require(
  "../../src/space/npc/ambientTraffic/livingRoleWorkContracts"
);

const action = String(process.argv[2] || "");
const NOW = Number(process.argv[3]) || 1_800_000_000_000;
const TARGET = 1000;
const META_PATH = path.join(
  process.env.EVEJS_TEST_STORE_ROOT,
  "retirement-persistence-fixture.json",
);
const quietLog = { info() {}, warn() {}, error() {}, debug() {} };
let actionEvidence = {};

function clone(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function normalizeItems(items) {
  const totals = new Map();
  for (const item of Array.isArray(items) ? items : []) {
    const typeID = Number(item && item.typeID);
    const quantity = Number(item && item.quantity);
    if (!(typeID > 0) || !(quantity > 0)) continue;
    totals.set(typeID, (totals.get(typeID) || 0) + quantity);
  }
  return [...totals]
    .sort((left, right) => left[0] - right[0])
    .map(([typeID, quantity]) => ({ typeID, quantity }));
}

function addItems(...manifests) {
  return normalizeItems(manifests.flat());
}

function subtractItems(required, available) {
  const held = new Map(normalizeItems(available).map(item => [item.typeID, item.quantity]));
  return normalizeItems(required).map(item => ({
    typeID: item.typeID,
    quantity: Math.max(0, item.quantity - Number(held.get(item.typeID) || 0)),
  })).filter(item => item.quantity > 0);
}

function multiplyItems(items, multiple) {
  return normalizeItems(items).map(item => ({
    typeID: item.typeID,
    quantity: item.quantity * multiple,
  }));
}

function readMeta() {
  return JSON.parse(fs.readFileSync(META_PATH, "utf8"));
}

function writeMeta(meta) {
  fs.writeFileSync(META_PATH, `${JSON.stringify(meta, null, 2)}\n`);
}

function writeUniverse(state) {
  const staged = universeState.writeState(state);
  assert.equal(staged && staged.success, true, staged && staged.errorMsg);
  const flushed = universeState.flushDurably();
  assert.equal(flushed && flushed.success, true, flushed && flushed.errorMsg);
}

function writeEconomy(state) {
  const staged = economyState.writeState(state);
  assert.equal(staged && staged.success, true, staged && staged.errorMsg);
  const flushed = economyState.flushDurably();
  assert.equal(flushed && flushed.success, true, flushed && flushed.errorMsg);
}

function skillTierForDoctrine(doctrineID) {
  for (const loadout of npcData.listNpcLoadouts() || []) {
    if (String(loadout && loadout.governance && loadout.governance.doctrineID || "") ===
        String(doctrineID || "")) {
      return String(loadout.governance.skillTier || "entry");
    }
  }
  return "entry";
}

function createLedger(state = null) {
  const ledger = createCorporationStockLedger({ worldData, logger: quietLog });
  if (state) ledger.factionAccess.configure(state);
  return ledger;
}

function createSupply(ledger, options = {}) {
  return createDeploymentSupply({
    getLedger: () => ledger,
    npcData,
    getReserveDepth: () => 2,
    markActorDirty: () => {},
    getSkillTier: skillTierForDoctrine,
    requestSupply: () => [],
    skipAtGenesis: options.skipAtGenesis || (() => false),
  });
}

function stubEconomy(overrides = {}) {
  return {
    getAllocationRetirementBlockers: () => [],
    shouldHoldReplacementFlight: () => false,
    getStatus: () => ({}),
    getRoleWorkEvidence: () => null,
    registerReplacementLoss: () => [],
    ...overrides,
  };
}

function actualEconomy(ledger, nowMs = NOW) {
  const runtime = createLivingEconomyRuntime({
    config: {
      ...config,
      livingEconomyEnabled: true,
      xEveEnabled: false,
    },
    worldData,
    corporationStockLedger: ledger,
    stateStore: economyState,
    log: quietLog,
  });
  runtime._testing.setRuntimeStateForTest(economyState.readState(), nowMs);
  return {
    runtime,
    adapter: stubEconomy({
      registerReplacementLoss: details => runtime.registerReplacementLoss(details),
    }),
  };
}

// Crash injection is keyed to the SAVE BOUNDARY a scenario names, never to a
// write ordinal: the first universe write whose state satisfies reached(state)
// is refused. Writes before it pass through, so extra or fewer earlier writes
// (bounded fence refusals, reordered fences) cannot shift the injected point.
// fired() reports whether the boundary was ever reached; callers assert it.
function boundaryStore(name, reached) {
  let fired = false;
  return {
    store: {
      ...universeState,
      writeState(state, options) {
        if (!fired && reached(state)) {
          fired = true;
          return { success: false, errorMsg: `INJECTED_UNIVERSE_WRITE_AT_${name}` };
        }
        return universeState.writeState(state, options);
      },
    },
    fired: () => fired,
  };
}

function retirementStateIs(operationID, expected) {
  return state => state?.retirements?.[operationID]?.state === expected;
}

// The crash fixtures test write ORDER, not the shared sync-wait budget. The
// budget (persistenceSyncBudget.js, covered by its own tests) may refuse a
// bounded fence under load and make progressRetirements return early before the
// named boundary. Give this fixture process the ordinary unbudgeted fence wait.
require("../../src/_secondary/persistenceSyncBudget").sharedSyncWaitBudget.startWait =
  (_syncWaitMs, caller) => ({
    wait: (_table, operationId, waitDirect) => waitDirect(operationId, 5000, caller),
  });

function createRuntime(state, options = {}) {
  const ledger = options.ledger || createLedger(state);
  let runtimeLedger = ledger;
  if (options.failReturn) {
    runtimeLedger = {
      ...ledger,
      deployments: {
        ...ledger.deployments,
        returnFit: () => ({ success: false, errorMsg: "INJECTED_RETURN_FAILURE" }),
      },
    };
  }
  if (options.crashOnInitialize) {
    runtimeLedger = {
      ...runtimeLedger,
      factionAccess: {
        ...runtimeLedger.factionAccess,
        configure() {
          throw new Error("INJECTED_AFTER_REPLACEMENT_IDENTITY");
        },
      },
    };
  }
  const runtime = createLivingUniverseRuntime({
    config: {
      ...config,
      livingUniverseEnabled: true,
      livingUniverseCorporationStockEnabled: true,
      livingUniversePopulationSize: TARGET,
    },
    worldData,
    npcData,
    livingStateStore: options.stateStore || universeState,
    corporationStockLedger: runtimeLedger,
    livingEconomyRuntime: options.economy || stubEconomy(),
    log: quietLog,
  });
  runtime._testing.setRuntimeStateForTest(state, NOW);
  // setRuntimeStateForTest does not run production's persisted-route binding.
  // These custom fixture routes must exist for the clone's real rendezvous trip.
  for (const flight of Object.values(state.flights || {})) {
    if (flight.dynamicRouteSpec?.routeID?.startsWith("retirement-fixture-")) {
      assert.ok(runtime.plan.registerDynamicFreightRoute(flight.dynamicRouteSpec));
    }
  }
  return { runtime, ledger, supply: createSupply(ledger) };
}

function fitParts(actor, fit) {
  const chargeTypeIDs = new Set((fit.chargeBindings || [])
    .map(binding => Number(binding.chargeTypeID)));
  const droneTypeIDs = new Set((actor.droneBay || [])
    .map(drone => Number(drone.typeID)));
  const modules = [];
  const charges = [];
  const drones = [];
  for (const item of normalizeItems(fit.items)) {
    if (item.typeID === Number(actor.shipTypeID)) continue;
    if (chargeTypeIDs.has(item.typeID)) charges.push(item);
    else if (droneTypeIDs.has(item.typeID)) drones.push(item);
    else modules.push(item);
  }
  return { modules, charges, drones };
}

function candidateForReturn(state, supply) {
  const flights = Object.values(state.flights || {})
    .sort((left, right) => String(left.flightID).localeCompare(String(right.flightID)));
  for (const flight of flights) {
    const actors = (flight.actorIDs || []).map(actorID => state.actors[actorID]).filter(Boolean);
    if (!actors.length) continue;
    const homeStationIDs = new Set(actors.map(actor => Number(actor.homeStationID)));
    if (homeStationIDs.size !== 1) continue;
    if (new Set(actors.map(actor => Number(actor.corporationID))).size !== 1) continue;
    const homeStationID = Number(actors[0].homeStationID);
    const home = worldData.getStationByID(homeStationID);
    if (!home) continue;
    const remote = worldData.getStationsForSystem(home.solarSystemID)
      .find(station => Number(station.stationID) !== homeStationID);
    if (!remote) continue;
    const fits = actors.map(actor => supply.resolveFit(actor));
    if (fits.some(fit => !fit)) continue;
    const parts = actors.map((actor, index) => fitParts(actor, fits[index]));
    if (!parts.some(row => row.modules.length) ||
        !parts.some(row => row.charges.length) ||
        !parts.some(row => row.drones.length)) continue;
    return { flight, actors, fits, parts, home, remote };
  }
  throw new Error("NO_RETURN_FLIGHT_WITH_MODULE_AMMO_DRONE_AND_REMOTE_BERTH");
}

function applyPartialSurvivors(selection) {
  let moduleSpent = false;
  let chargeSpent = false;
  let droneSpent = false;
  for (let actorIndex = 0; actorIndex < selection.actors.length; actorIndex += 1) {
    const actor = selection.actors[actorIndex];
    const parts = selection.parts[actorIndex];
    const modules = [];
    let flagID = 10;
    for (const item of parts.modules) {
      for (let count = 0; count < item.quantity; count += 1) {
        if (!moduleSpent) {
          moduleSpent = true;
          continue;
        }
        modules.push({ flagID: flagID++, typeID: item.typeID, moduleState: {} });
      }
    }
    const charges = parts.charges.map(item => {
      const spent = !chargeSpent ? 1 : 0;
      if (spent) chargeSpent = true;
      return { flagID: flagID++, typeID: item.typeID, quantity: item.quantity - spent };
    }).filter(item => item.quantity > 0);
    actor.shipEquipment = {
      snapshotID: `retirement-survivors:${actor.actorID}`,
      modules,
      charges,
    };
    actor.remainingDroneBay = parts.drones.map(item => {
      const spent = !droneSpent ? 1 : 0;
      if (spent) droneSpent = true;
      return { typeID: item.typeID, quantity: item.quantity - spent };
    }).filter(item => item.quantity > 0);
  }
  assert.equal(moduleSpent, true);
  assert.equal(chargeSpent, true);
  assert.equal(droneSpent, true);
}

function workCargoTotal(state, flightID) {
  const flight = state.flights && state.flights[flightID];
  return (flight && Array.isArray(flight.cargoManifest) ? flight.cargoManifest : [])
    .reduce((sum, item) => sum + Number(item && item.quantity || 0), 0);
}

function stateRetirement(state, operationID) {
  return clone(state.retirements && state.retirements[operationID] || null);
}

function relevantCorporations(meta, state) {
  const ids = new Set();
  for (const actorID of [
    ...(meta.returnActorIDs || []),
    ...(meta.lossActorIDs || []),
    ...(meta.returnReplacementActorIDs || []),
    ...(meta.lossReplacementActorIDs || []),
  ]) {
    const actor = state.actors && state.actors[actorID];
    if (Number(actor && actor.corporationID) > 0) ids.add(Number(actor.corporationID));
  }
  for (const row of [...(meta.returnActors || []), ...(meta.lossActors || [])]) {
    if (Number(row.corporationID) > 0) ids.add(Number(row.corporationID));
  }
  return [...ids].sort((left, right) => left - right);
}

function summarize() {
  const meta = fs.existsSync(META_PATH) ? readMeta() : {};
  const state = universeState.readState();
  const ledger = createLedger(state);
  const corporations = {};
  const corporationIDs = new Set(relevantCorporations(meta, state));
  for (const corporationID of corporationIDs) {
    corporations[corporationID] = ledger.deployments.get(corporationID);
  }
  // Balances are one pool per faction, so the ledger check needs the operations of every corporation that
  // draws from it: later steps also issue and grant fits to pilots of the faction's other corporations.
  const factionIDs = new Set(Object.values(corporations)
    .filter(row => row.shared === true).map(row => Number(row.factionID)));
  const custodyRows = ledger.factionResources ? ledger.factionResources.listCustody() : [];
  for (const row of custodyRows) {
    if (!factionIDs.has(Number(row.factionID)) || corporations[row.corporationID]) continue;
    corporations[row.corporationID] = ledger.deployments.get(row.corporationID);
  }
  const factionReceipts = ledger.factionResources
    ? ledger.factionResources.listReceipts()
    : [];
  const demands = Object.values(economyState.readState().replacementDemands || {})
    .map(clone)
    .sort((left, right) => String(left.demandID).localeCompare(String(right.demandID)));
  const operationIDs = [meta.returnOperationID, meta.lossOperationID].filter(Boolean);
  const retirements = Object.fromEntries(operationIDs.map(operationID => [
    operationID,
    stateRetirement(state, operationID),
  ]));
  const replacementActorIDs = operationIDs.flatMap(operationID =>
    retirements[operationID] && retirements[operationID].replacement
      ? retirements[operationID].replacement.actorIDs || []
      : []);
  const replacementFlightIDs = operationIDs.flatMap(operationID =>
    retirements[operationID] && retirements[operationID].replacement
      ? retirements[operationID].replacement.flightIDs || []
      : []);
  const replacementActors = replacementActorIDs
    .map(actorID => state.actors && state.actors[actorID])
    .filter(Boolean)
    .map(clone);
  const replacementFlights = replacementFlightIDs
    .map(flightID => state.flights && state.flights[flightID])
    .filter(Boolean)
    .map(clone);
  const recoveryRows = require("../../src/_secondary/capsuleerRecovery/state").createRecoveryStorage(
    require("../../src/gameStore/tableRepository").createTableRepository("in-space", { strict: true }),
  ).list("pilots");
  const lossRecoveries = Object.fromEntries((meta.lossActorIDs || []).map(actorID => [actorID,
    Object.values(recoveryRows).find(row => row.ownerPilotID === actorID) || null]));
  const supply = createSupply(ledger);
  const canDepart = replacementFlights.map(flight => ({
    flightID: flight.flightID,
    canDepart: supply.canDepart((flight.actorIDs || [])
      .map(actorID => state.actors[actorID]).filter(Boolean)),
  }));
  const workEvaluation = [];
  if (replacementActors.length > 0) {
    const evidenceIndex = roleWorkContracts.buildEvidenceIndex({
      livingState: state,
      economyState: economyState.readState(),
      authorizeActorBase: () => true,
    });
    for (const actor of replacementActors) {
      const flight = state.flights && state.flights[actor.flightID];
      workEvaluation.push({
        actorID: actor.actorID,
        result: roleWorkContracts.evaluateActor({
          actor,
          flight,
          evidenceIndex,
          legallyBased: true,
        }),
      });
    }
  }
  return {
    meta,
    populationSize: state.populationSize,
    actorCount: Object.keys(state.actors || {}).length,
    flightCount: Object.keys(state.flights || {}).length,
    retirements,
    outgoing: {
      returnFlight: clone(state.flights && state.flights[meta.returnFlightID] || null),
      returnActors: (meta.returnActorIDs || []).map(actorID => clone(
        state.actors && state.actors[actorID] || null,
      )),
      lossFlight: clone(state.flights && state.flights[meta.lossFlightID] || null),
      lossActors: (meta.lossActorIDs || []).map(actorID => clone(
        state.actors && state.actors[actorID] || null,
      )),
    },
    cargoTotal: workCargoTotal(state, meta.returnFlightID),
    corporations,
    factionReceipts,
    demands,
    lossRecoveries,
    replacementActors,
    replacementFlights,
    canDepart,
    workEvaluation,
    migration: clone(state.populationMigration || null),
    allActorIDs: Object.keys(state.actors || {}).sort(),
    allFlightIDs: Object.keys(state.flights || {}).sort(),
    actionEvidence,
  };
}

function progress(options = {}) {
  const state = universeState.readState();
  const ledger = createLedger(state);
  const economy = options.actualEconomy
    ? actualEconomy(ledger, NOW).adapter
    : options.economy || stubEconomy();
  const made = createRuntime(state, {
    ledger,
    economy,
    failReturn: options.failReturn,
    crashOnInitialize: options.crashOnInitialize,
    stateStore: options.stateStore,
  });
  const result = made.runtime._testing.progressRetirements(NOW);
  actionEvidence = {
    progress: clone(result),
    retirementWork: made.runtime._testing.getRetirementProgressMetrics(),
  };
  if (options.checkpoint) {
    assert.equal(made.runtime.persistence.checkpoint(NOW + 1), true);
  }
  return { ...made, result };
}

function terminateFixtureProcess() {
  // Windows reports a self-kill as exit status 1 with no signal, so mark the
  // injected boundary on stdout for the parent to tell it from a thrown error.
  fs.writeSync(1, "CRASH_BOUNDARY\n");
  process.kill(process.pid, "SIGKILL");
}

function setupReturn() {
  const ledger = createLedger();
  const supply = createSupply(ledger);
  const runtime = createLivingUniverseRuntime({
    config: {
      ...config,
      livingUniverseEnabled: true,
      livingUniverseCorporationStockEnabled: true,
      livingUniversePopulationSize: TARGET,
    },
    worldData,
    npcData,
    livingStateStore: universeState,
    corporationStockLedger: ledger,
    deploymentSupply: supply,
    livingEconomyRuntime: stubEconomy(),
    log: quietLog,
  });
  const state = runtime.plan.buildPopulationPlan(TARGET, NOW);
  state.stockGrantCapacityHighWater = Object.keys(state.actors || {}).length;
  const selection = candidateForReturn(state, supply);
  ledger.factionAccess.configure(state);
  const selectedActors = Object.fromEntries(selection.actors.map(actor => [actor.actorID, actor]));
  const initialized = supply.initialize({
    ...state,
    actors: selectedActors,
    flights: { [selection.flight.flightID]: selection.flight },
  }, NOW + 1);
  assert.equal(initialized.granted, selection.actors.length);
  assert.equal(initialized.issued, selection.actors.length);
  const selectedActorIDs = new Set(selection.actors.map(actor => actor.actorID));
  for (const actor of Object.values(state.actors || {})) {
    if (selectedActorIDs.has(actor.actorID)) continue;
    // The world around this focused fixture is already initialized. It is not
    // part of the stock scenario, and a real played world would carry durable
    // issue tokens for these existing pilots rather than asking them to raid a
    // selected retirement's newly returned faction pool.
    actor.stockReservationID = `fixture-existing-issue:${actor.actorID}`;
    actor.stockDrawn = true;
    actor.awaitingStockShipTypeID = 0;
  }
  applyPartialSurvivors(selection);

  const routeID = `retirement-fixture-return:${selection.flight.flightID}`;
  const systemID = Number(selection.home.solarSystemID);
  selection.flight.dynamicRouteSpec = {
    routeID,
    dynamic: true,
    systemIDs: [systemID, systemID],
    endpointStationIDs: [Number(selection.remote.stationID), Number(selection.home.stationID)],
    routeClass: "local",
    riskBand: "local",
    allowedLogisticsClasses: [],
  };
  selection.flight.routeID = routeID;
  // Owner decision, 3 Oct: plan drift preserves workers. This persistence
  // fixture resumes an already-committed older retirement, whose saved operation
  // flag is authoritative even when the current plan would reuse its shape.
  selection.flight.retirementOperationID = `retirement-fixture-committed:${selection.flight.flightID}`;
  selection.flight.spawnGroupID = `retirement-fixture-unplanned:${selection.flight.flightID}`;
  selection.flight.phase = runtime.PHASE.DOCKED;
  selection.flight.materialized = false;
  selection.flight.entityIDs = [];
  selection.flight.currentNodeIndex = 0;
  selection.flight.currentSystemID = systemID;
  selection.flight.direction = 1;
  selection.flight.cargoManifest = [{ typeID: 34, quantity: 37 }];
  selection.flight.freightJobID = "retirement-fixture-freight";
  selection.flight.researchJobID = "retirement-fixture-research";
  selection.flight.researchReservationID = "retirement-fixture-research-reservation";
  selection.flight.missionJourney = {
    ownerID: "retirement-fixture-journey",
    status: "returning",
    systemIDs: [systemID],
  };
  for (const actor of selection.actors) {
    actor.researchReservation = {
      reservationID: `retirement-fixture-research:${actor.actorID}`,
      quantity: 1,
    };
    actor.activeJourney = {
      journeyID: `retirement-fixture-journey:${actor.actorID}`,
      status: "returning",
    };
  }
  state.encounters.retirement_fixture_encounter = {
    encounterID: "retirement_fixture_encounter",
    phase: "active",
    attackerFlightID: selection.flight.flightID,
  };

  writeUniverse(state);
  const reconciled = runtime.plan.reconcilePopulationPlan(state, TARGET, NOW + 2);
  const operation = Object.values(reconciled.state.retirements || {})
    .find(record => record.outgoingFlightID === selection.flight.flightID);
  assert.ok(operation);
  writeUniverse(reconciled.state);
  const returnActors = selection.actors.map((actor, index) => {
    const issuedItems = normalizeItems(selection.fits[index].items);
    const survivingItems = normalizeItems(deploymentCondition.remainingItems(actor));
    return {
      actorID: actor.actorID,
      corporationID: Number(actor.corporationID),
      stationID: Number(actor.homeStationID),
      shipTypeID: Number(actor.shipTypeID),
      doctrineID: actor.doctrineID,
      fitItems: issuedItems,
      survivingItems,
      missingItems: subtractItems(issuedItems, survivingItems),
      issueToken: actor.stockReservationID,
    };
  });
  writeMeta({
    target: TARGET,
    returnOperationID: operation.operationID,
    returnFlightID: selection.flight.flightID,
    returnActorIDs: selection.actors.map(actor => actor.actorID),
    returnActors,
    returnHomeStationID: Number(selection.home.stationID),
    returnRemoteStationID: Number(selection.remote.stationID),
    initialCargoTotal: 37,
    originalActorIDs: Object.keys(state.actors || {}).sort(),
    originalFlightIDs: Object.keys(state.flights || {}).sort(),
  });
}

function clearReturnWork() {
  const meta = readMeta();
  const state = universeState.readState();
  const flight = state.flights[meta.returnFlightID];
  assert.ok(flight);
  assert.equal(workCargoTotal(state, meta.returnFlightID), meta.initialCargoTotal);
  delete flight.cargoManifest;
  delete flight.freightJobID;
  delete flight.researchJobID;
  delete flight.researchReservationID;
  delete flight.missionJourney;
  for (const actorID of meta.returnActorIDs) {
    delete state.actors[actorID].researchReservation;
    delete state.actors[actorID].activeJourney;
  }
  delete state.encounters.retirement_fixture_encounter;
  const retirement = state.retirements[meta.returnOperationID];
  retirement.otherCustodyReceipt = {
    receiptID: `fixture-custody-settled:${meta.returnOperationID}`,
    freightJobID: "retirement-fixture-freight",
    researchJobID: "retirement-fixture-research",
    journeyID: "retirement-fixture-journey",
    cargoItems: [{ typeID: 34, quantity: meta.initialCargoTotal }],
    settledAtMs: NOW,
  };
  writeUniverse(state);
}

function arriveAtReturnBase() {
  const meta = readMeta();
  const state = universeState.readState();
  const retirement = state.retirements[meta.returnOperationID];
  const flight = state.flights[meta.returnFlightID];
  assert.ok(retirement && retirement.returnStationID > 0);
  assert.ok(flight && flight.dynamicRouteSpec);
  const endpoints = flight.dynamicRouteSpec.endpointStationIDs || [];
  const index = endpoints.findIndex(stationID =>
    Number(stationID) === Number(retirement.returnStationID));
  assert.ok(index >= 0);
  const station = worldData.getStationByID(retirement.returnStationID);
  flight.phase = "docked";
  flight.materialized = false;
  flight.entityIDs = [];
  flight.currentNodeIndex = index;
  flight.currentSystemID = Number(station.solarSystemID);
  flight.direction = index === endpoints.length - 1 ? -1 : 1;
  writeUniverse(state);
}

function consumeReturnSpares() {
  const meta = readMeta();
  const state = universeState.readState();
  const ledger = createLedger(state);
  for (const actor of meta.returnActors) {
    for (let index = 1; index <= 2; index += 1) {
      const token = `fixture-spare-loss:${actor.actorID}:${index}`;
      const details = {
        corporationID: actor.corporationID,
        stationID: actor.stationID,
        token,
        actorID: `${actor.actorID}:fixture-spare:${index}`,
        shipTypeID: actor.shipTypeID,
        items: actor.fitItems,
        skillTier: "entry",
        nowMs: NOW + index,
      };
      assert.equal(ledger.deployments.reserve(details).success, true);
      assert.equal(ledger.deployments.issue(details).success, true);
      assert.equal(ledger.deployments.lose({
        ...details,
        operationID: meta.returnOperationID,
        flightID: meta.returnFlightID,
      }).success, true);
    }
  }
}

function creditReplacementDeficits(operationID, { tokenPrefix, reason, metaKey }) {
  const meta = readMeta();
  const state = universeState.readState();
  const retirement = state.retirements[operationID];
  const ledger = createLedger(state);
  const supply = createSupply(ledger);
  const groups = new Map();
  for (const actorID of retirement.replacement.actorIDs || []) {
    const actor = state.actors[actorID];
    const fit = supply.resolveFit(actor);
    assert.ok(fit);
    const issue = actor.stockDrawn === true && actor.stockReservationID &&
      ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    if (issue && issue.status === "issued") {
      const droneBay = actor.droneBay || [];
      const droneTypeIDs = new Set(droneBay.map(drone => Number(drone.typeID)));
      const drones = items => normalizeItems(items).filter(item => droneTypeIDs.has(item.typeID));
      const nonDrones = items => normalizeItems(items).filter(item => !droneTypeIDs.has(item.typeID));
      assert.equal(optionalDrones.matches(droneBay, fit.items, issue.items), true,
        "R5: issued replacement matches its fit with optional drones");
      assert.deepEqual(nonDrones(issue.items), nonDrones(fit.items));
      const fitQuantities = new Map(normalizeItems(fit.items).map(item => [item.typeID, item.quantity]));
      for (const item of drones(issue.items)) {
        assert.ok(fitQuantities.has(item.typeID), "R5: no foreign drone type in an issue");
        assert.ok(item.quantity <= fitQuantities.get(item.typeID), "R5: no drone quantity above its fit");
      }
      // The short return row persists Hobgoblin I x4 + Mining Drone I x5.
      // A null remainingDroneBay is production's full-bay representation.
      assert.deepEqual(normalizeItems(actor.remainingDroneBay ?? droneBay), drones(issue.items),
        "R5: persisted drone custody equals issued drones");
      continue;
    }
    const stationID = Number(actor.stockLocationStationID || actor.homeStationID);
    const key = `${actor.corporationID}:${stationID}`;
    const group = groups.get(key) || {
      corporationID: Number(actor.corporationID),
      stationID,
      items: [],
    };
    group.items.push(...fit.items);
    groups.set(key, group);
  }
  const supplyGroups = [];
  for (const group of groups.values()) {
    const base = ledger.deployments.get(group.corporationID).bases[group.stationID] || {};
    const available = Object.entries(base).map(([typeID, quantity]) => ({
      typeID: Number(typeID), quantity: Number(quantity),
    }));
    const required = normalizeItems(group.items);
    const missing = subtractItems(required, available);
    if (missing.length > 0) {
      const result = ledger.deployments.credit({
        corporationID: group.corporationID,
        stationID: group.stationID,
        token: `${tokenPrefix}:${operationID}:${group.corporationID}:${group.stationID}`,
        authority: "retirement-persistence-fixture",
        reason,
        items: missing,
        nowMs: NOW,
      });
      assert.equal(result.success, true);
    }
    supplyGroups.push({
      corporationID: group.corporationID,
      stationID: group.stationID,
      requiredItems: required,
      availableBefore: normalizeItems(available),
      deliveredItems: missing,
    });
  }
  meta[metaKey] = supplyGroups;
  writeMeta(meta);
}

function creditReturnDeficits() {
  const meta = readMeta();
  creditReplacementDeficits(meta.returnOperationID, {
    tokenPrefix: "fixture-return-deficit",
    reason: "finite fixture delivery for spent return equipment",
    metaKey: "returnReplacementSupplyGroups",
  });
}

function creditLossReplacementDeficits() {
  const meta = readMeta();
  creditReplacementDeficits(meta.lossOperationID, {
    tokenPrefix: "fixture-loss-target-deficit",
    reason: "finite fixture delivery for the replacement flight target fit",
    metaKey: "lossReplacementSupplyGroups",
  });
}

function replacementFlight(state, operationID) {
  const retirement = state.retirements[operationID];
  const flightID = retirement && retirement.replacement && retirement.replacement.flightIDs[0];
  const flight = flightID && state.flights[flightID];
  assert.ok(flight);
  return flight;
}

function drawReplacementThenCrash(operationID) {
  const meta = readMeta();
  const state = universeState.readState();
  const made = createRuntime(state);
  const flight = replacementFlight(state, operationID);
  const durableBefore = Object.fromEntries((flight.actorIDs || []).map(actorID => [
    actorID,
    {
      stockDrawn: state.actors[actorID].stockDrawn === true,
      stockReservationID: state.actors[actorID].stockReservationID || null,
    },
  ]));
  assert.equal(made.runtime.machines.shouldHoldFlightAwaitingStock(flight, NOW), true);
  const drawn = (flight.actorIDs || []).every(actorID => state.actors[actorID].stockDrawn === true);
  assert.ok(drawn, JSON.stringify((flight.actorIDs || []).map(actorID => {
    const actor = state.actors[actorID];
    const stationID = Number(actor.stockLocationStationID || actor.homeStationID);
    return {
      actorID,
      corporationID: actor.corporationID,
      shipTypeID: actor.shipTypeID,
      primaryShipTypeID: actor.primaryShipTypeID,
      awaitingStockShipTypeID: actor.awaitingStockShipTypeID,
      doctrineID: actor.doctrineID,
      primaryDoctrineID: actor.primaryDoctrineID,
      profileID: actor.profileID,
      primaryProfileID: actor.primaryProfileID,
      skillTier: actor.skillTier,
      stockLocationStationID: actor.stockLocationStationID,
      homeStationID: actor.homeStationID,
      resolvedFit: made.supply.resolveFit(actor),
      base: made.ledger.deployments.get(actor.corporationID).bases[stationID] || {},
      stockDrawn: actor.stockDrawn,
      stockReservationID: actor.stockReservationID,
    };
  })));
  meta[`${operationID === meta.returnOperationID ? "return" : "loss"}DrawBoundary`] = {
    durableBefore,
    issuedBeforeCrash: Object.fromEntries((flight.actorIDs || []).map(actorID => [
      actorID,
      {
        stockDrawn: state.actors[actorID].stockDrawn === true,
        stockReservationID: state.actors[actorID].stockReservationID || null,
      },
    ])),
  };
  writeMeta(meta);
  terminateFixtureProcess();
}

function replayReplacementDraw(operationID, { restoreStartupStock = false } = {}) {
  const state = universeState.readState();
  const made = createRuntime(state);
  // setRuntimeStateForTest skips boot's stock phase. An activation crash can
  // leave fresh identities without even their first awaiting-stock projection.
  if (restoreStartupStock) made.runtime.machines.ensureCorporationStockGenesis(state, NOW);
  const flight = replacementFlight(state, operationID);
  assert.equal(made.runtime.machines.shouldHoldFlightAwaitingStock(flight, NOW), true);
  assert.ok((flight.actorIDs || []).every(actorID => state.actors[actorID].stockDrawn === true));
  assert.equal(made.runtime.persistence.checkpoint(NOW + 1), true);
}

function stableReconcile() {
  const meta = readMeta();
  const state = universeState.readState();
  const beforeActors = Object.keys(state.actors || {}).sort();
  const beforeFlights = Object.keys(state.flights || {}).sort();
  const made = createRuntime(state);
  const reconciled = made.runtime.plan.reconcilePopulationPlan(state, TARGET, NOW);
  assert.deepEqual(Object.keys(reconciled.state.actors || {}).sort(), beforeActors);
  assert.deepEqual(Object.keys(reconciled.state.flights || {}).sort(), beforeFlights);
  assert.equal(reconciled.state.retirements[meta.returnOperationID].state,
    "replacement_activated");
  writeUniverse(reconciled.state);
  meta.returnReplacementActorIDs = reconciled.state.retirements[meta.returnOperationID]
    .replacement.actorIDs.slice();
  writeMeta(meta);
}

function setupLoss() {
  const meta = readMeta();
  const state = universeState.readState();
  const ledger = createLedger(state);
  const supply = createSupply(ledger);
  const replacementFlightIDs = new Set(
    state.retirements[meta.returnOperationID].replacement.flightIDs || [],
  );
  const flight = Object.values(state.flights || {})
    .filter(row => !replacementFlightIDs.has(row.flightID) && !row.retirementOperationID)
    .sort((left, right) => String(left.flightID).localeCompare(String(right.flightID)))
    .find(row => (row.actorIDs || []).every(actorID =>
      state.actors[actorID].role === "police" && supply.resolveFit(state.actors[actorID])));
  assert.ok(flight);
  const actors = flight.actorIDs.map(actorID => state.actors[actorID]);
  const fits = actors.map(actor => supply.resolveFit(actor));
  for (let index = 0; index < actors.length; index += 1) {
    const actor = actors[index];
    const fit = fits[index];
    actor.stockReservationID = null;
    actor.stockDrawn = false;
    actor.awaitingStockShipTypeID = 0;
    assert.equal(ledger.deployments.credit({
      corporationID: Number(actor.corporationID),
      stationID: Number(actor.homeStationID),
      token: `fixture-loss-seed:${actor.actorID}`,
      actorID: actor.actorID,
      shipTypeID: Number(actor.shipTypeID),
      authority: "retirement-persistence-fixture",
      reason: "finite issued fixture for confirmed loss",
      items: fit.items,
      nowMs: NOW,
    }).success, true);
    assert.equal(supply.draw(actor, actor.shipTypeID, { nowMs: NOW + 1 }), "drawn");
  }
  const home = worldData.getStationByID(actors[0].homeStationID);
  const peer = worldData.getStationsForSystem(home.solarSystemID)
    .find(station => Number(station.stationID || station.itemID) !== Number(home.stationID));
  assert.ok(peer, "the loss fixture needs a real same-system station hop");
  const routeID = `retirement-fixture-loss:${flight.flightID}`;
  flight.dynamicRouteSpec = {
    routeID,
    dynamic: true,
    systemIDs: [Number(home.solarSystemID), Number(home.solarSystemID)],
    endpointStationIDs: [Number(home.stationID), Number(peer.stationID || peer.itemID)],
    routeClass: "local",
    riskBand: "local",
    allowedLogisticsClasses: [],
  };
  flight.routeID = routeID;
  // As in setupReturn, persist the old committed retirement before replay.
  flight.retirementOperationID = `retirement-fixture-committed:${flight.flightID}`;
  flight.spawnGroupID = `retirement-fixture-unplanned:${flight.flightID}`;
  flight.phase = "virtual_transit";
  flight.materialized = false;
  flight.entityIDs = [];
  flight.currentSystemID = Number(home.solarSystemID);
  flight.currentNodeIndex = 0;
  flight.direction = 1;
  flight.missionJourney = null;
  actors[0].activeJourney = {
    journeyID: `stalled-intact:${flight.flightID}`,
    status: "outbound",
  };
  const made = createRuntime(state, { ledger });
  writeUniverse(state);
  const reconciled = made.runtime.plan.reconcilePopulationPlan(state, TARGET, NOW + 2);
  const operation = Object.values(reconciled.state.retirements || {})
    .find(record => record.outgoingFlightID === flight.flightID);
  assert.ok(operation);
  writeUniverse(reconciled.state);
  meta.lossOperationID = operation.operationID;
  meta.lossFlightID = flight.flightID;
  meta.lossActorIDs = actors.map(actor => actor.actorID);
  meta.lossActors = actors.map((actor, index) => ({
    actorID: actor.actorID,
    corporationID: Number(actor.corporationID),
    stationID: Number(actor.homeStationID),
    shipTypeID: Number(actor.shipTypeID),
    issueToken: actor.stockReservationID,
    fitItems: normalizeItems(fits[index].items),
  }));
  writeMeta(meta);
}

function recoverStalledLossFlight() {
  const meta = readMeta();
  const state = universeState.readState();
  const made = createRuntime(state);
  const result = made.runtime.resolveRetirement(meta.lossOperationID, {
    outcome: "recovered",
  }, NOW);
  assert.equal(result.success, true);
  assert.equal(made.runtime.persistence.checkpoint(NOW + 1), true);
}

function lossLedgerCrash() {
  const meta = readMeta();
  const state = universeState.readState();
  const made = createRuntime(state, {
    economy: stubEconomy({
      registerReplacementLoss() {
        throw new Error("INJECTED_AFTER_LEDGER_LOSS");
      },
    }),
  });
  made.runtime.resolveRetirement(meta.lossOperationID, {
    outcome: "confirmed_lost",
    actorIDs: meta.lossActorIDs,
    reason: "fixture operator confirmed destruction",
    evidenceID: "fixture-confirmed-loss",
  }, NOW);
  // Capsuleer recovery owns and defers port failures; the process boundary is
  // still after each original-token debit and before any replacement demand.
  for (const actorID of meta.lossActorIDs) {
    const row = made.runtime.capsuleers.get(state.actors[actorID]);
    assert.equal(row.phase, "settling");
    assert.equal(row.blocker, "INJECTED_AFTER_LEDGER_LOSS");
    assert.equal(made.ledger.deployments.getIssue(row.lostCorporationID, row.lostIssueToken).status, "lost");
  }
  terminateFixtureProcess();
}

function retryCapsuleerLosses(made, meta, state, { persist = false } = {}) {
  const nextWakeAtMs = Math.max(NOW, ...meta.lossActorIDs.map(actorID =>
    made.runtime.capsuleers.get(state.actors[actorID]).nextWakeAtMs));
  // Reference-backed loss work can exhaust a single bounded tick. Drain only
  // the already-due receipts; failed checkpoints retain their later retry.
  for (let pass = 0; pass <= meta.lossActorIDs.length; pass++) {
    if (made.runtime.capsuleers.tick(nextWakeAtMs, { budgetMs: 1000 }).visited === 0) break;
  }
  let doneAtMs = nextWakeAtMs;
  if (persist) {
    // b30 capsuleer fence (option b): the shared loss batch above saved nothing of its own; each row waits
    // 'settling' until a later runtime persist staged its marks and the journal took a batch after it. Drive
    // that normal path (interval persist, then the store's flush), not the cap fallback, then tick again.
    const fence = made.runtime._testing.capsuleerFenceForTest();
    assert.ok(fence, "the runtime's store has the journal API, so the capsuleer fence is on");
    for (const actorID of meta.lossActorIDs) {
      assert.equal(made.runtime.capsuleers.get(state.actors[actorID]).phase, "settling", "waits for a later persist");
    }
    const persistAtMs = nextWakeAtMs + fence.capMs() / 2;      // one persist interval later; the cap is two
    assert.equal(made.runtime._testing.persistForTest(persistAtMs), true);
    const flushed = universeState.flushDurably();
    assert.equal(flushed && flushed.success, true, flushed && flushed.errorMsg);
    doneAtMs = persistAtMs + 1;
    for (let pass = 0; pass <= meta.lossActorIDs.length; pass++) {
      if (made.runtime.capsuleers.tick(doneAtMs, { budgetMs: 1000 }).visited === 0) break;
    }
    const { fence: fenced } = made.runtime.capsuleers.status();
    assert.equal(fenced.fallbacks, 0, "the interval persist carried the batch, not the cap");
    assert.ok(fenced.waits >= meta.lossActorIDs.length, "every loss row passed the fence (none skipped it)");
  }
  const flight = state.flights[meta.lossFlightID];
  const group = made.runtime.capsuleerGroups.get(flight);
  if (group) {
    // The all-dead sortie falls back to its real home while clones prepare;
    // recovery must advance the group's clock as well as the pilots' clocks.
    made.runtime.capsuleerGroups.tick(Math.max(doneAtMs, group.nextWakeAtMs), { budgetMs: 1000 });
  }
}

function lossDemandCrash() {
  const meta = readMeta();
  const state = universeState.readState();
  const ledger = createLedger(state);
  const economy = actualEconomy(ledger, NOW);
  const made = createRuntime(state, {
    ledger,
    economy: economy.adapter,
    stateStore: { ...universeState, writeState: () => ({ success: false, errorMsg: "INJECTED_AFTER_LOSS_DEMAND" }) },
  });
  retryCapsuleerLosses(made, meta, state);
  const result = made.runtime.resolveRetirement(meta.lossOperationID, {
    outcome: "confirmed_lost",
    actorIDs: meta.lossActorIDs,
    reason: "fixture operator confirmed destruction",
    evidenceID: "fixture-confirmed-loss",
  }, NOW);
  assert.equal(result.success, false);
  const flushed = economyState.flushDurably();
  assert.equal(flushed && flushed.success, true);
  terminateFixtureProcess();
}

function recoverLoss() {
  const meta = readMeta();
  const state = universeState.readState();
  const ledger = createLedger(state);
  const economy = actualEconomy(ledger, NOW);
  const made = createRuntime(state, { ledger, economy: economy.adapter });
  retryCapsuleerLosses(made, meta, state, { persist: true });
  const result = made.runtime.resolveRetirement(meta.lossOperationID, {
    outcome: "confirmed_lost",
    actorIDs: meta.lossActorIDs,
    reason: "fixture operator confirmed destruction",
    evidenceID: "fixture-confirmed-loss",
  }, NOW);
  assert.equal(result.success, true);
}

function returnLossClones() {
  const meta = readMeta();
  const state = universeState.readState();
  const ledger = createLedger(state);
  const made = createRuntime(state, { ledger, economy: actualEconomy(ledger, NOW).adapter });
  let time = NOW;
  for (let pass = 0; pass < 64; pass++) {
    const rows = meta.lossActorIDs.map(actorID => made.runtime.capsuleers.get(state.actors[actorID]));
    if (rows.every(row => row.phase === "complete")) break;
    time = Math.max(time + 1, ...rows.filter(row => row.phase !== "complete")
      .map(row => Math.max(row.readyAtMs, row.nextWakeAtMs)));
    made.runtime.capsuleers.tick(time, { budgetMs: 1000 });
    // b30 capsuleer fence (option b): a rejoin saves nothing of its own; its row waits 'rejoining' until a later
    // runtime persist carried its marks. This step advances about a second per pass, far inside the persist
    // interval, so the runtime's persist port (persistState + the store's flush; the save each rejoin made
    // itself before the fence) runs between ticks while a row still waits.
    const waiting = meta.lossActorIDs.some(actorID =>
      ["settling", "rejoining"].includes(made.runtime.capsuleers.get(state.actors[actorID]).phase));
    if (waiting) assert.equal(made.runtime.persistence.checkpoint(time), true, "the runtime persist landed");
  }
  assert.equal(made.runtime.capsuleers.status().fence.fallbacks, 0, "interval persists completed the rejoins, not the cap");
  for (const actorID of meta.lossActorIDs) {
    const actor = state.actors[actorID];
    const row = made.runtime.capsuleers.get(actor);
    assert.equal(row.phase, "complete", row.blocker);
    assert.equal(actor.stockDrawn, true);
    assert.equal(actor.currentSystemID, row.homeSystemID);
    assert.notEqual(actor.stockReservationID, row.lostIssueToken);
    const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    assert.equal(issue.status, "issued");
    assert.equal(issue.stationID, row.homeStationID);
    // The fixture's stalled intact-work marker may complete only after its
    // original pilot has actually returned in a receipted finite replacement.
    actor.activeJourney = null;
  }
  const flight = state.flights[meta.lossFlightID];
  for (let pass = 0; pass < 16; pass++) {
    const group = made.runtime.capsuleerGroups.get(flight);
    if (!group || group.phase === "complete") break;
    time = Math.max(time + 1, group.nextWakeAtMs);
    made.runtime.capsuleerGroups.tick(time, { budgetMs: 1000 });
  }
  assert.equal(flight.phase, "docked", JSON.stringify(made.runtime.capsuleerGroups.get(flight)));
  assert.equal(made.runtime.persistence.checkpoint(time + 1), true);
  // The explicit fixture completion above is outside runtime dirty tracking;
  // later pilots' checkpoints may already have fenced this actor's projection.
  writeUniverse(state);
  actionEvidence.nextNowMs = time + 2;
}

function fulfillLossDemands({ crash }) {
  const meta = readMeta();
  const state = universeState.readState();
  const ledger = createLedger(state);
  const stored = economyState.readState();
  const demandIDs = state.retirements[meta.lossOperationID].replacement.supplyDemandIDs || [];
  assert.ok(demandIDs.length > 0);
  for (const demandID of demandIDs) {
    const demand = stored.replacementDemands[demandID];
    assert.ok(demand);
    demand.status = "fulfilled";
    demand.fulfilledAtMs = NOW;
    demand.fulfilledQuantities = Object.fromEntries(
      demand.requirements.map(item => [String(item.typeID), item.quantity]),
    );
    assert.equal(deploymentSettlement.creditDemand(ledger, demand, NOW), true);
  }
  if (crash) terminateFixtureProcess();
  writeEconomy(stored);
}

function recordReplacementIDs(operationID, keyPrefix) {
  const meta = readMeta();
  const state = universeState.readState();
  const replacement = state.retirements[operationID].replacement;
  meta[`${keyPrefix}ReplacementActorIDs`] = (replacement.actorIDs || []).slice();
  meta[`${keyPrefix}ReplacementFlightIDs`] = (replacement.flightIDs || []).slice();
  writeMeta(meta);
}

switch (action) {
  case "setup-return":
    setupReturn();
    break;
  case "progress-work":
    progress({ checkpoint: true });
    break;
  case "clear-work":
    clearReturnWork();
    break;
  case "progress-route":
    progress();
    break;
  case "arrive-return":
    arriveAtReturnBase();
    break;
  case "fail-return":
    progress({ failReturn: true, checkpoint: true });
    break;
  case "consume-spares":
    consumeReturnSpares();
    break;
  case "return-ledger-crash": {
    const { returnOperationID } = readMeta();
    const boundary = boundaryStore("RETURN_SETTLED",
      retirementStateIs(returnOperationID, "equipment_returned"));
    progress({ stateStore: boundary.store });
    assert.equal(boundary.fired(), true,
      "the injected write must refuse the settled return before the fixture can report a crash");
    terminateFixtureProcess();
    break;
  }
  case "return-recover":
    progress();
    break;
  case "identity-crash":
    try {
      progress({ crashOnInitialize: true });
      throw new Error("REPLACEMENT_IDENTITY_CRASH_NOT_REACHED");
    } catch (error) {
      assert.match(error.message, /INJECTED_AFTER_REPLACEMENT_IDENTITY/);
      terminateFixtureProcess();
    }
    break;
  case "shortage":
    progress();
    recordReplacementIDs(readMeta().returnOperationID, "return");
    break;
  case "credit-return-deficit":
    creditReturnDeficits();
    break;
  case "return-draw-crash":
    drawReplacementThenCrash(readMeta().returnOperationID);
    break;
  case "return-draw-recover":
    replayReplacementDraw(readMeta().returnOperationID);
    break;
  case "activation-crash":
    const boundary = boundaryStore("RETURN_ACTIVATION",
      retirementStateIs(readMeta().returnOperationID, "replacement_activated"));
    progress({ stateStore: boundary.store });
    assert.equal(boundary.fired(), true,
      "the activation fence must be reached and refused before the fixture can report a crash");
    terminateFixtureProcess();
    break;
  case "activate-return":
    progress();
    break;
  case "stable-reconcile":
    stableReconcile();
    break;
  case "setup-loss":
    setupLoss();
    break;
  case "recover-stalled":
    recoverStalledLossFlight();
    break;
  case "loss-ledger-crash":
    lossLedgerCrash();
    break;
  case "loss-demand-crash":
    lossDemandCrash();
    break;
  case "loss-recover":
    recoverLoss();
    break;
  case "loss-release":
    progress({ actualEconomy: true });
    recordReplacementIDs(readMeta().lossOperationID, "loss");
    break;
  case "loss-release-activation-crash": {
    const boundary = boundaryStore("LOSS_ACTIVATION",
      retirementStateIs(readMeta().lossOperationID, "replacement_activated"));
    const made = progress({ actualEconomy: true, stateStore: boundary.store });
    // Returned clone fits now fund the replacement; crash after finite issue
    // but before durable activation to keep testing the departure/work gate.
    assert.equal(boundary.fired(), true);
    assert.equal(made.runtime._testing.getRuntimeStateForTest().retirements[readMeta().lossOperationID].state,
      "replacement_activated");
    recordReplacementIDs(readMeta().lossOperationID, "loss");
    terminateFixtureProcess();
    break;
  }
  case "loss-clone-return":
    returnLossClones();
    break;
  case "loss-return":
    progress({ actualEconomy: true, checkpoint: true });
    break;
  case "loss-demand-credit-crash":
    fulfillLossDemands({ crash: true });
    break;
  case "loss-demand-credit-recover":
    fulfillLossDemands({ crash: false });
    break;
  case "credit-loss-target-deficit":
    creditLossReplacementDeficits();
    break;
  case "loss-draw":
    replayReplacementDraw(readMeta().lossOperationID, { restoreStartupStock: true });
    break;
  case "activate-loss":
    progress({ actualEconomy: true });
    break;
  case "inspect":
    break;
  default:
    throw new Error(`UNKNOWN_ACTION:${action}`);
}

process.stdout.write(`RESULT=${JSON.stringify(summarize())}\n`);
