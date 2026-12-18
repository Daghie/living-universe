"use strict";

// b31 legacy quarantine (coord GO b, 24 Nov): a COMMITTED custody receipt that conflicts with a deposit whose cycle time is unknown (rows created before
// cycleCompletedAtMs existed, custody deposits) is neither adopted nor salted (double-credit risk) nor retried forever (parked miner): the deposit is
// quarantined ONCE, the miner released, one WARN names it. A row WITH a usable time still takes the A'' path. Red on c873208ef (no unprovenReceipt).
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const ambient = "../src/space/npc/ambientTraffic/";
const { createFactionResources } = require(path.join(__dirname, ambient + "livingFactionResources"));
const { createFactionEconomy } = require(path.join(__dirname, ambient + "livingFactionEconomy"));
const owners = require(path.join(__dirname, ambient + "factionProductionOwners"));
const runtime = require(path.join(__dirname, ambient + "livingEconomyRuntime")).createLivingEconomyRuntime();
const stateStore = require(path.join(__dirname, ambient + "livingEconomyState"));
const catalog = require(path.join(__dirname, ambient + "livingEconomyCatalog"));
const { processPendingMiningDeposits, setRuntimeStateForTest } = runtime._testing;

const EMPLOYER = owners.EMPLOYERS.find(row => !row.pirate), STATION = 60003925, TOKEN = "LEM-test:ore:34";
function setup() {
  const cache = new Map();
  const resources = createFactionResources({
    read: id => {
      if (cache.has(id)) return structuredClone(cache.get(id));
      const children = [...cache].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { cache.set(id, structuredClone(value)); return true; }, remove: id => cache.delete(id), flush: () => {}, authorize: () => true });
  const port = createFactionEconomy({ ledger: { factionResources: resources, factionAccess: {} }, catalog: { STATIONS: [] }, getStockRow: () => ({}), adjustStock: () => ({ success: true }) });
  return { resources, port };
}
const credit = (qty, extra = {}) => ({ station: { stationID: STATION }, corporationID: EMPLOYER.corporationID, good: { typeID: 34, priceAnchor: 5 },
  deltaQuantity: qty, adjustmentID: TOKEN, reason: "test", nowMs: 1000, ...extra });
const have = resources => resources.available(EMPLOYER.factionID, 34, STATION);

test("Q1: committed receipt + NO usable cycle time -> unprovenReceipt (not adopted, not stale, no credit)", () => {
  const { resources, port } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true);
  const result = port.adjustStock(credit(6)); // no cycleCompletedAtMs = a legacy deposit
  assert.equal(result.success, false);
  assert.equal(result.unprovenReceipt, true);
  assert.equal(result.storedQuantity, 5);
  assert.equal(result.newQuantity, 6);
  assert.equal(result.collisionAdopted, undefined);
  assert.equal(result.staleReceipt, undefined);
  assert.equal(have(resources), 5, "nothing credited");
});

test("Q2 (guard): a usable cycle time still goes the A'' way: older cycle -> stale (salt), same operation -> adopted", () => {
  const { port } = setup();
  assert.equal(port.adjustStock(credit(5)).success, true); // stored createdAtMs 1000
  assert.equal(port.adjustStock(credit(6, { cycleCompletedAtMs: 2000 })).staleReceipt, true);
  assert.equal(port.adjustStock(credit(6, { cycleCompletedAtMs: 500 })).collisionAdopted, true);
});

function runtimeFixture() {
  const state = stateStore.buildDefaultState();
  setRuntimeStateForTest(state);
  const T = 1_787_600_000_001;
  const destination = catalog.STATIONS.find(station => station.stationID === 60000880);
  const flight = {
    family: "miner", flightID: "legacy-flight", phase: "docked", lastTransitionReason: "waiting-for-mining-deposit-credit", homeCorporationID: 98190101,
    homeFactionID: destination.factionID, currentSystemID: destination.systemID, missionID: "MM-legacy", missionTypeID: 16_265, missionResourceFamily: "ice",
    missionCorporationID: destination.corporationID, missionFactionID: destination.factionID,
    missionDestinationStationID: destination.stationID, missionDestinationSystemID: destination.systemID,
    miningManifest: { cycleID: "legacy-flight:mining:111:000004", cycleNumber: 4, systemID: destination.systemID, beltID: 5_400_027_810_000,
      resourceFamily: "ice", completedAtMs: T, ore: [{ typeID: 16_265, quantity: 7, volume: 1_000 }], depositStatus: null },
  };
  const options = { destinationStationID: destination.stationID, destinationSystemID: destination.systemID, destinationCorporationID: destination.corporationID,
    destinationFactionID: destination.factionID, resourceFamily: "ice", requestedTypeID: 16_265, creditRawOre: true, custodyMode: "mission-destination" };
  assert.equal(runtime.notifyMiningArrival(flight, destination.stationID, T + 1, options), true);
  const deposit = state.miningDeposits["LEM-legacy-flight:mining:111:000004"];
  delete deposit.cycleCompletedAtMs; // a pre-.9 deposit: no cycle time
  return { state, flight, deposit, livingState: { flights: { [flight.flightID]: flight } }, T };
}
const conflict = extra => async adjustments => adjustments.map(() => ({ success: false, error: new Error("FACTION_TOKEN_COLLISION"), ...extra }));

test("Q3 (runtime): an unproven committed receipt is retried for 3 passes, then quarantines the deposit ONCE, releases the miner, names it in ONE WARN and is never submitted again", async () => {
  const { state, flight, deposit, livingState, T } = runtimeFixture();
  const logger = require("../src/utils/logger"), originalWarn = logger.warn, warns = [];
  logger.warn = line => { warns.push(String(line)); };
  let submits = 0;
  const submit = async adjustments => { submits += 1; return conflict({ unprovenReceipt: true, storedQuantity: 799998, newQuantity: 2, receiptID: "R-1" })(adjustments); };
  const quarantineWarns = () => warns.filter(line => line.includes("deposit quarantined") && line.includes(deposit.depositID));
  try {
    await processPendingMiningDeposits(livingState, new Map(), T + 2, null, submit);
    assert.equal(deposit.status, "pending", "pass 1: still pending and visible");
    assert.equal(deposit.unprovenPasses, 1);
    await processPendingMiningDeposits(livingState, new Map(), T + 3, null, submit);
    assert.equal(deposit.status, "pending", "pass 2: still pending");
    assert.equal(deposit.unprovenPasses, 2);
    assert.equal(quarantineWarns().length, 0, "no quarantine WARN before the 3rd pass");
    await processPendingMiningDeposits(livingState, new Map(), T + 4, null, submit);
    await processPendingMiningDeposits(livingState, new Map(), T + 5, null, submit);
  } finally { logger.warn = originalWarn; }
  assert.equal(deposit.status, "adjustment_conflict", "quarantined on the 3rd pass");
  assert.equal(deposit.lastError, "COMMITTED_RECEIPT_WITHOUT_CYCLE_TIME");
  assert.equal(state.metrics.miningDepositsQuarantined, 1);
  assert.equal(flight.miningManifest.depositStatus, "lost", "the parked miner is released");
  assert.equal(submits, 3, "submitted on passes 1-3, never after the quarantine");
  assert.equal(quarantineWarns().length, 1, `one WARN naming the deposit: ${warns.join(" | ")}`);
  assert.match(quarantineWarns()[0], /storedUnits=799998 newUnits=2/);
});

test("Q4 (runtime guard): a STALE receipt (older cycle) is NOT quarantined: it takes the collision-epoch salt path", async () => {
  const { flight, deposit, livingState, T } = runtimeFixture();
  await processPendingMiningDeposits(livingState, new Map(), T + 2, null, conflict({ staleReceipt: true }));
  assert.equal(deposit.status, "pending");
  assert.equal(deposit.adjustmentCollisionEpoch, 1, "salted for the next pass");
  assert.notEqual(flight.miningManifest.depositStatus, "lost");
});
