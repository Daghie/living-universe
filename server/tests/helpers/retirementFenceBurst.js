"use strict";

// #272 b20: a retirement burst against a persistence worker that is busy.
//
// The store stands in for livingUniverseState over a gameStore whose worker
// always has a batch in flight (the live b19 picture: COMMIT npcRuntimeState
// 6 s, flushTableSync waiting behind it). Time is the pass clock, not the wall:
//
//   * a queued checkpoint ({ queue: true }) while the worker is busy stays
//     pending; its rows land, and the journal epoch moves, when the batch in
//     flight is acknowledged (store.tick at a later pass);
//   * a synchronous checkpoint waits for the batch in flight on the main
//     thread. That wait is what the live tick lost; it is booked per pass as
//     `blockedMs`, with the retirement-runtime line that called it;
//   * `lockSync` makes the synchronous reconcile fail the way the live one did
//     ('database is locked' -> FLUSH_ERROR) after its busy timeout.
//
// It is the livingRetirementLifecycle fixture made plural (N flights, one
// retirement each), so the runtime is the real createLivingUniverseRuntime.

const path = require("path");
const config = require("../../src/config");
const stateStore = require("../../src/space/npc/ambientTraffic/livingUniverseState");
const worldData = require("../../src/space/worldData");
const { createLivingUniverseRuntime } = require(
  "../../src/space/npc/ambientTraffic/livingUniverseRuntime",
);

const T1 = 1_700_000_000_000;
const PASS_MS = 1_000;
const ROUTE = {
  routeID: "retirement-burst-station-transfer",
  dynamic: true,
  systemIDs: [30000142, 30000142],
  endpointStationIDs: [60000361, 60000364],
  routeClass: "local",
  riskBand: "local",
  allowedLogisticsClasses: [],
};
const RETIREMENT_FILE = path.join("ambientTraffic", "livingRetirementRuntime.js");
const RUNTIME_FILE = path.join("ambientTraffic", "livingUniverseRuntime.js");

// The first retirement-runtime frame (else the first universe-runtime frame) of a call.
function callerOf(stack) {
  const lines = String(stack || "").split("\n").slice(1);
  for (const file of [RETIREMENT_FILE, RUNTIME_FILE]) {
    for (const line of lines) {
      const at = line.indexOf(file);
      if (at < 0) continue;
      const match = /:(\d+):\d+\)?\s*$/.exec(line);
      const name = /at (?:Object\.)?([\w$.<>]+) \(/.exec(line);
      return `${path.basename(file)}:${match ? match[1] : "?"}${name ? ` ${name[1]}` : ""}`;
    }
  }
  return "other";
}

function createBusyStore({ holdMs = 2_000, syncCostMs = 50, busyTimeoutMs = 5_000, journal = true } = {}) {
  let staged = null;
  let durable = null;
  let queued = null;
  let epoch = 0;
  let busyUntilMs = 0;
  let nowMs = 0;
  let lockSync = false;
  let pass = null;
  const passes = [];
  const writes = [];
  const store = {
    readState: () => structuredClone(durable || stateStore.buildDefaultState()),
    writeState(state, batch) {
      writes.push({ pass: pass && pass.index, fullRewrite: Boolean(batch && batch.fullRewrite) });
      if (pass && batch && batch.fullRewrite) pass.fullRewrites += 1;
      staged = structuredClone(state);
      return { success: true, stats: {} };
    },
    flushDurably(options = {}) {
      if (options.queue === true) {
        if (pass) pass.queued.push(callerOf(new Error().stack));
        if (nowMs < busyUntilMs) {
          queued = structuredClone(staged);
          return { success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING", epoch };
        }
        durable = structuredClone(staged);
        epoch += 1;
        busyUntilMs = nowMs + holdMs;
        return { success: true };
      }
      // Synchronous: wait for the batch in flight, on the tick thread.
      const waitMs = Math.max(0, busyUntilMs - nowMs);
      const caller = callerOf(new Error().stack);
      if (lockSync && waitMs > 0) {
        if (pass) { pass.sync.push(caller); pass.blockedMs += busyTimeoutMs; }
        // What gameStore.flushTableSync reports for SQLITE_BUSY (the rows stay dirty).
        return { success: false, errorMsg: "FLUSH_ERROR", busy: true };
      }
      if (pass) { pass.sync.push(caller); pass.blockedMs += waitMs + syncCostMs; }
      durable = structuredClone(staged);
      queued = null;
      epoch += 1;
      busyUntilMs = nowMs;
      return { success: true };
    },
    getPendingFlush: () => null,
    getPersistenceStatus: () => ({}),
  };
  // A store without the epoch API is the pre-#272 contract: every fence is synchronous.
  if (journal) store.journalEpoch = () => epoch;

  // The corporation stock table behind the same worker: its own journal epoch.
  let stockEpoch = 0;
  let stockQueued = false;
  const stockRows = new Map();
  const stockRepo = {
    ensureTable() {},
    tableExists: () => true,
    read: (table, rowPath) => stockRows.has(rowPath)
      ? { success: true, data: structuredClone(stockRows.get(rowPath)) } : { success: false, data: null },
    write(table, rowPath, value) { stockRows.set(rowPath, structuredClone(value)); return { success: true }; },
    remove(table, rowPath) { stockRows.delete(rowPath); return { success: true }; },
    flushTableSync(table) {
      const waitMs = Math.max(0, busyUntilMs - nowMs);
      if (pass) { pass.stockSync.push(callerOf(new Error().stack)); pass.blockedMs += waitMs + syncCostMs; }
      stockQueued = false;
      stockEpoch += 1;
      busyUntilMs = nowMs;
      return { success: true };
    },
    flushTableAsync(table, options = {}) {
      if (pass) pass.stockQueued += 1;
      if (nowMs < busyUntilMs) {
        stockQueued = true;
        return { success: true, blocked: true, pendingDirty: true };
      }
      stockEpoch += 1;
      return { success: true, handedOff: true, pendingDirty: false };
    },
    getTableJournalEpoch: () => stockEpoch,
    isDurableFenceQueueEnabled: () => true,
  };
  return {
    store,
    stockRepo,
    stockEpoch: () => stockEpoch,
    // The pass clock: the worker acknowledges its batch once its hold is over,
    // then starts the next one (it is never idle in the live picture).
    beginPass(index, atMs) {
      nowMs = atMs;
      if (queued && nowMs >= busyUntilMs) {
        durable = queued;
        queued = null;
        epoch += 1;
      }
      if (stockQueued && nowMs >= busyUntilMs) { stockQueued = false; stockEpoch += 1; }
      if (nowMs >= busyUntilMs) busyUntilMs = nowMs + holdMs;
      pass = { index, sync: [], queued: [], stockSync: [], stockQueued: 0, blockedMs: 0, fullRewrites: 0 };
      passes.push(pass);
      return pass;
    },
    endPass() { pass = null; },
    lockSync(value) { lockSync = value; },
    // The worker finishes everything it holds (used before a cold restart check).
    drain() {
      if (queued) { durable = queued; queued = null; epoch += 1; }
      if (stockQueued) { stockQueued = false; stockEpoch += 1; }
      busyUntilMs = 0;
    },
    durable: () => durable,
    passes,
    writes,
  };
}

// returnStationID other than the berth (60000361) sends each flight home first (IPL M1).
// stockFence: the return fences the corporation stock table (through the ledger's
// own fence), on the fake stock repository behind the same busy worker.
// restoreFrom: a cold restart over another fixture's durable image and ledger.
function createBurstFixture({ flights = 20, busy = {}, logs = [], returnStationID = 60000361,
  stockFence = false, restoreFrom = null } = {}) {
  const busyStore = restoreFrom ? restoreFrom.busyStore : createBusyStore(busy);
  let returnCalls = 0;
  let ledger = null;
  const returnsByToken = new Map();
  const supply = {
    describeReturn(actor) {
      return {
        success: true,
        status: "issued",
        actorID: actor.actorID,
        corporationID: actor.corporationID,
        shipTypeID: actor.shipTypeID,
        token: actor.stockReservationID,
        stationID: returnStationID,
        issuedItems: [{ typeID: actor.shipTypeID, quantity: 1 }],
        survivingItems: [{ typeID: actor.shipTypeID, quantity: 1 }],
        missingItems: [],
      };
    },
    // Idempotent per issue token, like the ledger: a replay returns the receipt it already wrote.
    returnHeldFit(actor, retirement) {
      returnCalls += 1;
      const token = String(actor.stockReservationID || "");
            // A real ledger write (not a read): the first return saves the row + fences, a replay answers through replayed() + fence().
      if (stockFence) {
        const settled = ledger.deployments.returnFit({ corporationID: 42, token, actorID: actor.actorID, stationID: returnStationID,
          remainingItems: [{ typeID: actor.shipTypeID, quantity: 1 }], operationID: String(retirement.operationID || ""),
          flightID: String(retirement.outgoingFlightID || actor.flightID || ""), nowMs: Date.now() });
        if (!settled || settled.success !== true) throw Error(`BURST_STOCK_RETURN_FAILED:${settled && settled.errorMsg}`);
      }
      if (!returnsByToken.has(token)) {
        returnsByToken.set(token, {
          ...this.describeReturn(actor),
          status: "returned",
          receipt: { receiptID: `burst-return:${retirement.operationID}:${actor.actorID}`,
            operationID: retirement.operationID, items: [{ typeID: actor.shipTypeID, quantity: 1 }] },
        });
      }
      return returnsByToken.get(token);
    },
    initialize: () => ({ granted: 0, issued: 0, deficits: 0, rows: 0 }),
    canDepart: actors => actors.every(actor => actor.stockDrawn === true && Boolean(actor.stockReservationID)),
    holdRecovery: () => false,
    recover: () => true,
    draw: () => "refused",
    lose: () => null,
    resolveFit: actor => ({ items: [{ typeID: actor.shipTypeID, quantity: 1 }] }),
  };
  if (restoreFrom) for (const [token, row] of restoreFrom.returnsByToken) returnsByToken.set(token, row);
  ledger = require("../../src/space/npc/ambientTraffic/livingCorporationStock")
    .createCorporationStockLedger(stockFence ? { repo: busyStore.stockRepo } : {});
  if (stockFence && !restoreFrom) {
    // The issued fits the returns settle against, so the ledger's per-operation fence fires.
    const operations = Object.fromEntries(Array.from({ length: flights }, (_, index) =>
      [`burst-fit-${index + 1}`, { token: `burst-fit-${index + 1}`, status: "issued", stationID: returnStationID,
        actorID: `burst_actor_${index + 1}`, shipTypeID: 100, items: [{ typeID: 100, quantity: 1 }] }]));
    busyStore.stockRepo.write("livingCorporationStock", "/deploymentsByCorporationID/42",
      { corporationID: 42, bases: {}, hulls: {}, operations, issues: {}, receipts: [] });
  }
  const capsuleerRows = {};
  const runtime = createLivingUniverseRuntime({
    config: {
      ...config,
      livingUniverseEnabled: true,
      livingUniverseCorporationStockEnabled: true,
      livingUniversePopulation: 400,
    },
    worldData,
    livingStateStore: busyStore.store,
    deploymentSupply: supply,
    corporationStockLedger: ledger,
    capsuleerStorage: {
      list: collection => structuredClone(capsuleerRows[collection] || {}),
      get: (collection, id) => structuredClone(capsuleerRows[collection]?.[id] || null),
      put(collection, id, row) {
        (capsuleerRows[collection] ||= {})[id] = structuredClone(row);
        return structuredClone(row);
      },
    },
    livingEconomyRuntime: {
      getAllocationRetirementBlockers: () => [],
      shouldHoldReplacementFlight: () => false,
      getStatus: () => ({}),
      registerReplacementLoss: () => [],
    },
    log: {
      info() {},
      warn(message) { logs.push(String(message)); },
      error(message) { logs.push(String(message)); },
    },
  });
  runtime.plan.registerDynamicFreightRoute(ROUTE);

  const state = restoreFrom ? structuredClone(busyStore.durable()) : stateStore.buildDefaultState();
  if (!restoreFrom) seed(state);
  runtime._testing.setRuntimeStateForTest(state, T1);
  const operationIDs = Array.from({ length: flights }, (_, index) =>
    `allocation-retirement:2:400:burst-flight-${index + 1}`);
  function seed() {
    state.populationSize = 400;
    state.factionAllocationRevision = 2;
    for (let index = 1; index <= flights; index += 1) {
      const flightID = `burst-flight-${index}`;
      const actorID = `burst_actor_${index}`;
      const operationID = `allocation-retirement:2:400:${flightID}`;
      state.actors[actorID] = {
        actorID, flightID, corporationID: 42, factionID: 500001, shipTypeID: 100,
        stockReservationID: `burst-fit-${index}`, stockDrawn: true, retirementOperationID: operationID,
      };
      state.flights[flightID] = {
        flightID, actorIDs: [actorID], family: "hauler", phase: runtime.PHASE.DOCKED,
        materialized: false, entityIDs: [], routeID: ROUTE.routeID, dynamicRouteSpec: ROUTE,
        currentNodeIndex: 0, currentSystemID: 30000142, direction: 1, homeFactionID: 500001,
        homeCorporationID: 42, homeStationID: 60000361, homeSystemID: 30000142,
        retirementOperationID: operationID, nextTransitionAtMs: T1 + 3_600_000,
      };
      state.retirements[operationID] = {
        operationID, allocationRevision: 2, targetPopulation: 400, outgoingFlightID: flightID,
        outgoingActorIDs: [actorID], state: "custody_settlement_pending", blockers: [],
        heldEquipment: [{ actorID, corporationID: 42, shipTypeID: 100, token: `burst-fit-${index}`, status: "held" }],
        replacement: { status: "pending", flightIDs: [], actorIDs: [], supplyDemandIDs: [] },
        createdAtMs: T1, updatedAtMs: T1, equipmentSettledAtMs: 0, outgoingReleasedAtMs: 0,
      };
    }
  }

  let passIndex = restoreFrom ? restoreFrom.passIndex() : 0;
  function runPass() {
    passIndex += 1;
    const atMs = T1 + passIndex * PASS_MS;
    const pass = busyStore.beginPass(passIndex, atMs);
    try {
      pass.result = runtime._testing.progressRetirements(atMs);
    } finally {
      busyStore.endPass();
    }
    return pass;
  }
  const settledStates = new Set(["equipment_returned", "confirmed_lost"]);
  function settledCount(retirements = runtime.inspect.listRetirements()) {
    return retirements.filter(row => operationIDs.includes(row.operationID) &&
      (settledStates.has(row.state) || row.equipmentSettledAtMs > 0)).length;
  }
  function durableSettledCount() {
    const rows = Object.values(busyStore.durable()?.retirements || {});
    return settledCount(rows);
  }
  return {
    runtime, state, operationIDs, busyStore, runPass, logs, returnsByToken, ledger,
    passIndex: () => passIndex,
    returnCalls: () => returnCalls,
    settledCount, durableSettledCount,
  };
}

module.exports = { createBurstFixture, createBusyStore, callerOf, T1, PASS_MS };
