"use strict";

// G3 (5 Dec 2026): a mining deposit whose faction-source checkpoint is still pending must
// let its retry poll the owed save instead of forcing a new one every pass.
//
// The faction checkpoint (livingFactionCheckpoint.js) keys a retry on the fingerprint of the
// deposit row. The settlement pass used to stamp deposit.lastUpdatedAtMs = nowMs on every
// pass, also on a pass that only waited, so the fingerprint never matched: every retry was a
// fresh forced write with its own 250 ms fence. On a loaded host every such fence timed out,
// the deposit stayed 'market-credit-deferred' and its miner stayed parked on
// 'waiting-for-mining-deposit-credit' (slow lane: miningDutyStopWorld.test.js:7, 2000 steps).
//
// The persist stub below models that host: a forced write never wins its fence (pending),
// a refence poll of the owed batch is acknowledged. The deposit must settle.
require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const runtime = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyRuntime",
)).createLivingEconomyRuntime();
const stateStore = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyState",
));
const factionCheckpoint = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingFactionCheckpoint",
));
const { isPending } = require(path.join(__dirname, "../src/_secondary/persistencePending"));
const reprocessing = require(path.join(__dirname, "../src/services/reprocessing"));

const { processPendingMiningDeposits, setRuntimeStateForTest } = runtime._testing;

const DEPOSIT_ID = "LEM-living_flight_0562:mining:1792000000000:000005";
const FLIGHT_ID = "living_flight_0562";
const STATION_ID = 60000004;
const VELDSPAR = 1230;
const TRITANIUM = 34;
const NOW_MS = 1_792_131_385_998;

async function withStubbedReprocessing(body) {
  const originalProfile = reprocessing.getReprocessingProfile;
  const originalMaterials = reprocessing.getTypeMaterials;
  reprocessing.getReprocessingProfile = (typeID) =>
    (Number(typeID) === VELDSPAR ? { portionSize: 100 } : null);
  reprocessing.getTypeMaterials = (typeID) =>
    (Number(typeID) === VELDSPAR ? [{ materialTypeID: TRITANIUM, quantity: 415 }] : []);
  try {
    return await body();
  } finally {
    reprocessing.getReprocessingProfile = originalProfile;
    reprocessing.getTypeMaterials = originalMaterials;
  }
}

function installState() {
  const state = stateStore.buildDefaultState();
  state.miningDeposits[DEPOSIT_ID] = {
    depositID: DEPOSIT_ID,
    status: "pending",
    assignedFlightID: FLIGHT_ID,
    cycleID: `${FLIGHT_ID}:mining:1792000000000:000005`,
    destinationStationID: STATION_ID,
    ore: [{ typeID: VELDSPAR, typeName: "Veldspar", quantity: 10_000, volume: 0.1 }],
    oreUnits: 10_000,
    oreVolumeM3: 1_000,
    creditedTypeIDs: [],
    outputValuations: [],
    refineryEfficiency: 0.72,
    createdAtMs: NOW_MS - 60_000,
    lastUpdatedAtMs: NOW_MS - 60_000,
  };
  setRuntimeStateForTest(state, NOW_MS);
  return state;
}

function livingStateWithMiner() {
  return {
    flights: {
      [FLIGHT_ID]: {
        flightID: FLIGHT_ID,
        family: "miner",
        phase: "docked",
        lastTransitionReason: "waiting-for-mining-deposit-credit",
        nextTransitionAtMs: NOW_MS + 600_000,
        miningManifest: { depositID: DEPOSIT_ID, depositStatus: "pending", depositedAtMs: 0, lastError: null },
      },
    },
  };
}

// The real faction checkpoint in front of a store whose forced writes never win the fence.
function overloadedFactionSupply(state) {
  const calls = [];
  const persist = (_nowMs, options) => {
    calls.push(options.refence === true ? "refence" : "force");
    return options.refence === true ? true : { success: false, pending: true, busy: true, timedOut: true };
  };
  const deps = {
    markRecord() {}, markMeta() {}, markClocks() {}, persist, epoch: 1,
    readRecord: (collection, id) => state[collection]?.[id],
  };
  const adjustStocks = async (details) => {
    try {
      factionCheckpoint.checkpoint(deps, {
        adjustmentIDs: details.map(d => d.adjustmentID || ""),
        sourceRecords: details.flatMap(d => d.sourceRecords || []),
      });
    } catch (error) {
      if (!isPending(error)) throw error;
      return details.map(() => ({ success: false, pending: true, busy: true, timedOut: true, retryable: true, error }));
    }
    return details.map(d => ({ success: true, response: { station_id: d.station.stationID, type_id: d.good.typeID,
      quantity: d.deltaQuantity, price: 5 } }));
  };
  return { adjustStocks, calls };
}

test("a pass that only waited on a pending save leaves the deposit row unchanged", async () => {
  await withStubbedReprocessing(async () => {
    const state = installState();
    const livingState = livingStateWithMiner();
    const deposit = state.miningDeposits[DEPOSIT_ID];
    const pendingOnly = async (adjustments) => adjustments.map(() =>
      ({ success: false, pending: true, busy: true, timedOut: true, retryable: true }));
    await processPendingMiningDeposits(livingState, new Map(), NOW_MS, null, pendingOnly);
    const afterFirst = JSON.stringify(deposit);
    await processPendingMiningDeposits(livingState, new Map(), NOW_MS + 60_000, null, pendingOnly);
    await processPendingMiningDeposits(livingState, new Map(), NOW_MS + 120_000, null, pendingOnly);
    assert.equal(deposit.status, "pending");
    assert.equal(deposit.lastError, "market-credit-deferred");
    assert.equal(deposit.lastUpdatedAtMs, NOW_MS - 60_000, "a waiting pass is not an update of the row");
    assert.equal(JSON.stringify(deposit), afterFirst, "the checkpoint fingerprint of the row is stable while it waits");
  });
});

test("an overloaded store: the retry polls the owed save and the deposit settles", async () => {
  await withStubbedReprocessing(async () => {
    const state = installState();
    const livingState = livingStateWithMiner();
    const deposit = state.miningDeposits[DEPOSIT_ID];
    const supply = overloadedFactionSupply(state);
    for (let pass = 0; pass < 6 && deposit.status !== "delivered"; pass++) {
      await processPendingMiningDeposits(livingState, new Map(), NOW_MS + pass * 60_000, null, supply.adjustStocks);
    }
    assert.equal(deposit.status, "delivered", JSON.stringify({ calls: supply.calls, lastError: deposit.lastError }));
    assert.ok(supply.calls.includes("refence"), JSON.stringify(supply.calls));
    assert.ok(supply.calls.length <= 3, `settles by the first refence poll, not after many forced fences: ${supply.calls}`);
    assert.equal(livingState.flights[FLIGHT_ID].miningManifest.depositStatus, "delivered");
  });
});
