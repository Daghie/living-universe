"use strict";

// b31 stuck-payout root guard, R22 MUST2: the REAL runtime path. A delivered deposit is pruned (tombstone), the flight row is 'behind' (its manifest
// still reads as undelivered) and delivers again: no pending deposit, nothing to collide, the manifest reads delivered. A LATER cycle under the reused ID
// still creates a deposit. Red on c873208ef (the prune deletes the row, the re-delivery creates a pending deposit under the same ID).
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const ambient = "../src/space/npc/ambientTraffic/";
const runtime = require(path.join(__dirname, ambient + "livingEconomyRuntime")).createLivingEconomyRuntime();
const stateStore = require(path.join(__dirname, ambient + "livingEconomyState"));
const catalog = require(path.join(__dirname, ambient + "livingEconomyCatalog"));
const { processPendingMiningDeposits, setRuntimeStateForTest } = runtime._testing;

const WHITE_GLAZE = 16_265, T = 1_787_600_000_001, HOUR = 3600 * 1000;

test("a pruned delivered deposit leaves a tombstone; a re-delivery of the SAME cycle creates no pending deposit; a LATER cycle under the reused ID does", async () => {
  const state = stateStore.buildDefaultState();
  setRuntimeStateForTest(state);
  const destination = catalog.STATIONS.find(station => station.stationID === 60000880);
  assert.ok(destination);
  const flight = {
    family: "miner", flightID: "tomb-flight", phase: "docked", homeCorporationID: 98190101, homeFactionID: destination.factionID,
    currentSystemID: destination.systemID, missionID: "MM-tomb", missionTypeID: WHITE_GLAZE, missionResourceFamily: "ice",
    missionCorporationID: destination.corporationID, missionFactionID: destination.factionID,
    missionDestinationStationID: destination.stationID, missionDestinationSystemID: destination.systemID,
    miningManifest: { cycleID: "tomb-flight:mining:111:000007", cycleNumber: 7, systemID: destination.systemID, beltID: 5_400_027_810_000,
      resourceFamily: "ice", completedAtMs: T, ore: [{ typeID: WHITE_GLAZE, quantity: 7, volume: 1_000 }], depositStatus: null },
  };
  const options = { destinationStationID: destination.stationID, destinationSystemID: destination.systemID, destinationCorporationID: destination.corporationID,
    destinationFactionID: destination.factionID, resourceFamily: "ice", requestedTypeID: WHITE_GLAZE, creditRawOre: true, custodyMode: "mission-destination" };
  const livingState = { flights: { [flight.flightID]: flight } };
  const id = "LEM-tomb-flight:mining:111:000007";

  assert.equal(runtime.notifyMiningArrival(flight, destination.stationID, T + 1, options), true);
  assert.equal(state.miningDeposits[id].cycleCompletedAtMs, T, "the deposit carries its cycle's completion time");
  await processPendingMiningDeposits(livingState, new Map(), T + 2, null, async adjustments => adjustments.map(() => ({ success: true, response: {} })));
  assert.equal(state.miningDeposits[id].status, "delivered");

  const logger = require("../src/utils/logger"), originalInfo = logger.info, infos = [];
  logger.info = line => { infos.push(String(line)); };
  try { await runtime._testing.pruneOldState(T + 30 * HOUR); } finally { logger.info = originalInfo; }
  assert.ok(infos.some(line => /mining deposit tombstones created=1 live=1 lifeMs=21600000/.test(line)), `digest line: ${infos.join(" | ")}`); // past the 24 h (xEve off) delivered-deposit retention, inside the tombstone life? no: tombstone made now
  assert.equal(state.miningDeposits[id]?.tombstone, true, "pruned delivered deposit became a tombstone, not a deletion");
  assert.equal(state.miningDeposits[id].cycleCompletedAtMs, T);

  // flight row behind: its manifest still reads undelivered; same cycle delivers again
  flight.miningManifest.depositStatus = null; flight.miningManifest.depositedAtMs = 0;
  assert.equal(runtime.notifyMiningArrival(flight, destination.stationID, T + 30 * HOUR + 1, options), true);
  assert.deepEqual(Object.values(state.miningDeposits).filter(row => row.status === "pending"), [], "no pending deposit was re-created");
  assert.equal(state.miningDeposits[id].tombstone, true, "the tombstone is untouched");
  assert.equal(flight.miningManifest.depositStatus, "delivered", "the flight's manifest is told it was delivered");

  // a LATER cycle under the reused ID (the rewound-counter case) still creates a deposit; A'' then credits it once
  flight.miningManifest.completedAtMs = T + 31 * HOUR; flight.miningManifest.depositStatus = null; flight.miningManifest.depositedAtMs = 0;
  assert.equal(runtime.notifyMiningArrival(flight, destination.stationID, T + 31 * HOUR + 1, options), true);
  assert.equal(state.miningDeposits[id].status, "pending");
  assert.equal(state.miningDeposits[id].tombstone, undefined);
  assert.equal(state.miningDeposits[id].cycleCompletedAtMs, T + 31 * HOUR);
});
