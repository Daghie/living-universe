"use strict";

// Mined ore used to reach a counter, and the economy that needed it bought the
// same ore off the market.
//
// `miningOreCustody` was referenced by exactly two files -- itself and
// `miningNpcOperations` -- while `livingEconomyProcurement` sourced its
// materials with a market buy order. Our miners mined; the economy ignored
// them. These cases pin the pipe between the two: a custody delivery becomes a
// durable deposit, the deposit credits the station's stock as ORE rather than
// refining it, and procurement counts ore already on the dock before it bids
// for any.

// The X-Eve event bridge refuses to journal for a runtime it never booted, and
// these cases are about the settlement path rather than the kernel.
// The last case drives a real haul cycle through the custody settlement, which
// only reaches the economy when the economy is on.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

// An instance of its own rather than the process singleton: the custody manifests and the stock
// they credit land in a ledger nothing outside this file reads. The one exception is the
// whole-pipe case at the bottom, which drives the real `completeHaulCycle` -- production reaches
// the singleton by design, so that case installs its state there and says so.
const livingEconomyRuntime = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyRuntime",
));
const runtime = livingEconomyRuntime.createLivingEconomyRuntime();
const stateStore = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyState",
));
const catalog = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyCatalog",
));
const procurement = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyProcurement",
));

const {
  buildCustodyDeliveryOutputs,
  listUncreditedCustodyStock,
  makeMiningRefineAdjustmentID,
  processPendingMiningDeposits,
  setRuntimeStateForTest,
} = runtime._testing;

const VELDSPAR = 1_230;
const SCORDITE = 1_228;
const WHITE_GLAZE = 16_265;
// Registered by the owner's Mercoxit/Morphite request, 2026-10-02.
const MERCOXIT = 11_396;

function buildDelivery(overrides = {}) {
  return {
    manifestID: "9001:1787600000000:12",
    sourceEntityID: 9_001,
    sourceKind: "miner_hold",
    fleetID: 4_242,
    destinationID: catalog.STATIONS[0].stationID,
    deliveredAtMs: 1_787_600_000_000,
    lines: [
      { typeID: VELDSPAR, units: 12_000, unitVolumeM3: 0.1 },
      { typeID: SCORDITE, units: 3_000, unitVolumeM3: 0.15 },
    ],
    totalUnits: 15_000,
    ...overrides,
  };
}

function installState() {
  const state = stateStore.buildDefaultState();
  setRuntimeStateForTest(state);
  return state;
}

// The same fixture, in the runtime production reads. Only the whole-pipe case wants this: it
// calls `completeHaulCycle`, which credits stock through the module's own exports, and those are
// served off the singleton. An instance would receive nothing and the receipt would read
// uncredited. Put back afterwards, because this is the shared one.
function installStateInSingleton() {
  const state = stateStore.buildDefaultState();
  livingEconomyRuntime._testing.setRuntimeStateForTest(state);
  return state;
}

// A custody delivery lands ore. The refine path exists for a living-universe
// miner flight docking at a refinery; ore is what procurement is out there
// buying, so refining it here would credit minerals nobody asked for while the
// corporation kept bidding for the ore it had just been handed.
test("a custody delivery credits ore, not the minerals it would refine into", () => {
  const outputs = buildCustodyDeliveryOutputs([
    { typeID: VELDSPAR, quantity: 12_000 },
    { typeID: SCORDITE, quantity: 3_000 },
    { typeID: MERCOXIT, quantity: 500 },
  ]);

  assert.deepEqual(
    outputs.map((entry) => [entry.typeID, entry.quantity]),
    [[SCORDITE, 3_000], [VELDSPAR, 12_000], [MERCOXIT, 500]],
    "registered ore through unchanged, including Mercoxit",
  );
  assert.equal(outputs.find((entry) => entry.typeID === VELDSPAR).typeName, "Veldspar");
});

test("an uncatalogued custody line blocks the parcel instead of silently dropping ore", () => {
  assert.throws(() => buildCustodyDeliveryOutputs([
    { typeID: VELDSPAR, quantity: 100 }, { typeID: 99999999, quantity: 21 },
  ]), /UNCATALOGUED_MINING_DELIVERY:99999999/);
});

test("a custody receipt names the ore, so the daemon's token log reads honestly", () => {
  assert.equal(
    makeMiningRefineAdjustmentID({ depositID: "LEM-CUSTODY-9001:1:1", creditRawOre: true }, VELDSPAR),
    `LEM-CUSTODY-9001:1:1:ore:${VELDSPAR}`,
  );
  assert.equal(
    makeMiningRefineAdjustmentID({ depositID: "LEM-flight-1" }, 34),
    "LEM-flight-1:refine:34",
    "the refine token shape that shipped is untouched",
  );
});

test("a delivery becomes a durable deposit at the station the fleet hauled to", () => {
  const state = installState();
  const station = catalog.STATIONS[0];

  const result = runtime.notifyCustodyDelivery(buildDelivery(), { nowMs: 1_787_600_000_000 });

  assert.equal(result.success, true);
  const deposit = state.miningDeposits[result.depositID];
  assert.ok(deposit, "no deposit was written");
  assert.equal(deposit.status, "pending");
  assert.equal(deposit.creditRawOre, true);
  assert.equal(deposit.destinationStationID, station.stationID);
  assert.equal(deposit.oreUnits, 15_000);
  assert.equal(deposit.assignedFlightID, "", "no living-universe flight owns a managed fleet's ore");

  // Idempotent by manifest: replaying the delivery finds the deposit it made.
  const replay = runtime.notifyCustodyDelivery(buildDelivery(), { nowMs: 1_787_600_100_000 });
  assert.equal(replay.depositID, result.depositID);
  assert.equal(Object.keys(state.miningDeposits).length, 1);
});

test("a claimed ice mission records explicit destination custody and credits raw ice", async () => {
  const state = installState();
  const destination = catalog.STATIONS.find((station) => station.stationID === 60000880);
  assert.ok(destination, "the authored ice destination is missing");
  const arrival = destination;
  const flight = {
    family: "miner",
    flightID: "mission-ice-1",
    phase: "docked",
    // The specialist owns the fleet; the station corporation owns the request
    // and the stock that arrives.
    homeCorporationID: 98190101,
    homeFactionID: destination.factionID,
    currentSystemID: arrival.systemID,
    empireTerritoryRevision: 0,
    missionID: "MM-ice-1",
    missionTypeID: WHITE_GLAZE,
    missionStartCycle: 0,
    missionResourceFamily: "ice",
    missionCorporationID: 1000009,
    missionFactionID: destination.factionID,
    missionDestinationStationID: destination.stationID,
    missionDestinationSystemID: destination.systemID,
    miningManifest: {
      cycleID: "mission-ice-1:cycle-1",
      cycleNumber: 1,
      systemID: arrival.systemID,
      beltID: 5_400_027_810_000,
      resourceFamily: "ice",
      completedAtMs: 1_787_600_000_001,
      ore: [{ typeID: WHITE_GLAZE, quantity: 7, volume: 1_000 }],
      depositStatus: null,
    },
  };

  const remote = catalog.STATIONS.find(station => station.systemID !== destination.systemID);
  // Owner 21 Oct: station custody starts only after docking, for every miner.
  for (const phase of ["duty", "virtual_duty_return", "mission_holding"]) {
    flight.phase = phase;
    assert.equal(runtime.notifyMiningArrival(flight, arrival.stationID, 1_787_600_000_002), false);
    assert.equal(Object.keys(state.miningDeposits).length, 0);
  }
  flight.phase = "docked";
  assert.ok(remote);
  flight.currentSystemID = remote.systemID;
  assert.equal(
    runtime.notifyMiningArrival(flight, remote.stationID, 1_787_600_000_002, {
      destinationStationID: destination.stationID,
      destinationSystemID: destination.systemID,
      destinationCorporationID: 1000009,
      destinationFactionID: destination.factionID,
      resourceFamily: "ice",
      requestedTypeID: WHITE_GLAZE,
      creditRawOre: true,
      custodyMode: "mission-destination",
    }),
    false,
    "a remote berth credited the authorized destination",
  );
  flight.currentSystemID = destination.systemID;

  assert.equal(
    runtime.notifyMiningArrival(flight, arrival.stationID, 1_787_600_000_002, {
      destinationStationID: destination.stationID,
      destinationSystemID: destination.systemID,
      destinationCorporationID: 1000101,
      destinationFactionID: destination.factionID,
      resourceFamily: "ice",
      requestedTypeID: WHITE_GLAZE,
      creditRawOre: true,
      custodyMode: "mission-destination",
    }),
    false,
    "a mission cannot credit a station owned by another corporation",
  );
  assert.equal(
    runtime.notifyMiningArrival(flight, arrival.stationID, 1_787_600_000_002, {
      destinationStationID: destination.stationID,
      destinationSystemID: destination.systemID,
      destinationCorporationID: 1000009,
      destinationFactionID: destination.factionID,
      resourceFamily: "ice",
      requestedTypeID: WHITE_GLAZE,
      creditRawOre: true,
      custodyMode: "mission-destination",
    }),
    true,
  );
  const deposit = Object.values(state.miningDeposits)[0];
  assert.equal(deposit.arrivalStationID, arrival.stationID);
  assert.equal(deposit.destinationStationID, destination.stationID);
  assert.equal(deposit.custodyMode, "mission-destination");
  assert.equal(deposit.creditRawOre, true);
  assert.equal(deposit.resourceFamily, "ice");
  assert.equal(deposit.corporationID, 1000009);
  assert.equal(deposit.supplierCorporationID, 98190101);
  assert.deepEqual(runtime._testing.listUncreditedCustodyStock(), [{
    stationID: destination.stationID,
    typeID: WHITE_GLAZE,
    quantity: 7,
    corporationID: 1000009,
  }]);

  const submitted = [];
  await processPendingMiningDeposits(
    { flights: {} },
    new Map(),
    1_787_600_000_003,
    null,
    async (adjustments) => {
      submitted.push(...adjustments);
      return adjustments.map(() => ({ success: true, response: {} }));
    },
  );
  assert.deepEqual(
    submitted.map((entry) => [entry.station.stationID, entry.good.typeID, entry.deltaQuantity]),
    [[destination.stationID, WHITE_GLAZE, 7]],
  );
  assert.equal(submitted[0].corporationID, 1000009);
});

test("refused ice stock credit retains recoverable custody and replays once", async () => {
  const state = installState();
  const destination = catalog.STATIONS.find(station => station.stationID === 60000880);
  assert.ok(destination);
  const flight = {
    family: "miner",
    flightID: "mission-ice-credit-recovery",
    phase: "docked",
    homeCorporationID: 98190101,
    homeFactionID: destination.factionID,
    currentSystemID: destination.systemID,
    missionID: "MM-ice-credit-recovery",
    missionTypeID: WHITE_GLAZE,
    missionResourceFamily: "ice",
    missionCorporationID: destination.corporationID,
    missionFactionID: destination.factionID,
    missionDestinationStationID: destination.stationID,
    missionDestinationSystemID: destination.systemID,
    miningManifest: {
      cycleID: "mission-ice-credit-recovery:cycle-1",
      cycleNumber: 1,
      systemID: destination.systemID,
      beltID: 5_400_027_810_000,
      resourceFamily: "ice",
      completedAtMs: 1_787_600_000_001,
      ore: [{ typeID: WHITE_GLAZE, quantity: 7, volume: 1_000 }],
      depositStatus: null,
    },
  };
  assert.equal(runtime.notifyMiningArrival(
    flight,
    destination.stationID,
    1_787_600_000_002,
    {
      destinationStationID: destination.stationID,
      destinationSystemID: destination.systemID,
      destinationCorporationID: destination.corporationID,
      destinationFactionID: destination.factionID,
      resourceFamily: "ice",
      requestedTypeID: WHITE_GLAZE,
      creditRawOre: true,
      custodyMode: "mission-destination",
    },
  ), true);
  const deposit = Object.values(state.miningDeposits)[0];
  const adjustmentIDs = [];
  const livingState = { flights: { [flight.flightID]: flight } };

  await processPendingMiningDeposits(
    livingState,
    new Map(),
    1_787_600_000_003,
    null,
    async adjustments => {
      adjustmentIDs.push(...adjustments.map(entry => entry.adjustmentID));
      return adjustments.map(() => ({ success: false, errorMsg: "TEST_CREDIT_DENIED" }));
    },
  );
  assert.equal(deposit.status, "pending");
  assert.equal(deposit.lastError, "market-credit-deferred");
  assert.equal(flight.miningManifest.depositStatus, "pending");
  assert.deepEqual(listUncreditedCustodyStock(), [{
    stationID: destination.stationID,
    typeID: WHITE_GLAZE,
    quantity: 7,
    corporationID: destination.corporationID,
  }]);

  await processPendingMiningDeposits(
    livingState,
    new Map(),
    1_787_600_000_004,
    null,
    async adjustments => {
      adjustmentIDs.push(...adjustments.map(entry => entry.adjustmentID));
      return adjustments.map(() => ({ success: true, response: {} }));
    },
  );
  assert.equal(deposit.status, "delivered");
  assert.equal(flight.miningManifest.depositStatus, "delivered");
  assert.deepEqual(listUncreditedCustodyStock(), []);
  assert.equal(adjustmentIDs.length, 2);
  assert.equal(adjustmentIDs[0], adjustmentIDs[1], "recovery changed the durable credit identity");

  await processPendingMiningDeposits(
    livingState,
    new Map(),
    1_787_600_000_005,
    null,
    async adjustments => {
      adjustmentIDs.push(...adjustments.map(entry => entry.adjustmentID));
      return adjustments.map(() => ({ success: true, response: {} }));
    },
  );
  assert.equal(adjustmentIDs.length, 2, "credited custody submitted a third stock adjustment");
});

test("all twelve configured raw ice types credit the authorized station once", async t => {
  const types = [
    [16_262, "Clear Icicle"],
    [16_263, "Glacial Mass"],
    [16_264, "Blue Ice"],
    [16_265, "White Glaze"],
    [16_266, "Glare Crust"],
    [16_267, "Dark Glitter"],
    [16_268, "Gelidus"],
    [16_269, "Krystallos"],
    [17_975, "Blue Ice IV-Grade"],
    [17_976, "White Glaze IV-Grade"],
    [17_977, "Glacial Mass IV-Grade"],
    [17_978, "Clear Icicle IV-Grade"],
  ];
  const destination = catalog.STATIONS.find(station => station.stationID === 60000880);
  assert.ok(destination);
  for (const [typeID, typeName] of types) {
    await t.test(typeName, async () => {
      const state = installState();
      const flight = {
        family: "miner",
        flightID: `ice-${typeID}`,
        phase: "docked",
        homeCorporationID: 98190101,
        homeFactionID: destination.factionID,
        currentSystemID: destination.systemID,
        missionID: `MM-${typeID}`,
        missionTypeID: typeID,
        missionResourceFamily: "ice",
        missionCorporationID: destination.corporationID,
        missionFactionID: destination.factionID,
        missionDestinationStationID: destination.stationID,
        missionDestinationSystemID: destination.systemID,
        miningManifest: {
          cycleID: `ice-${typeID}:cycle-1`,
          cycleNumber: 1,
          systemID: destination.systemID,
          beltID: 5_400_027_810_000,
          resourceFamily: "ice",
          completedAtMs: 1_787_600_000_001,
          ore: [{ typeID, typeName, quantity: 7, volume: 1_000 }],
          depositStatus: null,
        },
      };
      assert.equal(runtime.notifyMiningArrival(
        flight,
        destination.stationID,
        1_787_600_000_002,
        {
          destinationStationID: destination.stationID,
          destinationSystemID: destination.systemID,
          destinationCorporationID: destination.corporationID,
          destinationFactionID: destination.factionID,
          resourceFamily: "ice",
          requestedTypeID: typeID,
          creditRawOre: true,
          custodyMode: "mission-destination",
        },
      ), true);
      const deposit = Object.values(state.miningDeposits)[0];
      assert.equal(deposit.ore[0].typeID, typeID);
      const submitted = [];
      await processPendingMiningDeposits(
        { flights: {} },
        new Map(),
        1_787_600_000_003,
        null,
        async adjustments => {
          submitted.push(...adjustments);
          return adjustments.map(() => ({ success: true, response: {} }));
        },
      );
      assert.deepEqual(
        submitted.map(entry => [entry.station.stationID, entry.good.typeID, entry.deltaQuantity]),
        [[destination.stationID, typeID, 7]],
      );
      await processPendingMiningDeposits(
        { flights: {} },
        new Map(),
        1_787_600_000_004,
        null,
        async adjustments => {
          submitted.push(...adjustments);
          return adjustments.map(() => ({ success: true, response: {} }));
        },
      );
      assert.equal(submitted.length, 1, "the credited deposit replayed a second stock adjustment");
    });
  }
});

test("ore hauled to a station the economy does not model is refused, not rehomed", () => {
  const state = installState();
  const result = runtime.notifyCustodyDelivery(
    buildDelivery({ destinationID: 1 }),
    { nowMs: 1_787_600_000_000 },
  );

  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "CUSTODY_DESTINATION_NOT_MODELLED");
  assert.deepEqual(state.miningDeposits, {}, "crediting it elsewhere would put stock where no miner went");
});

test("an empty manifest is not a delivery", () => {
  installState();
  assert.equal(
    runtime.notifyCustodyDelivery(buildDelivery({ lines: [] })).errorMsg,
    "CUSTODY_DELIVERY_EMPTY",
  );
  assert.equal(
    runtime.notifyCustodyDelivery(buildDelivery({ manifestID: "" })).errorMsg,
    "CUSTODY_DELIVERY_EMPTY",
  );
});

test("the pulse turns the deposit into stock somebody can spend", async () => {
  const state = installState();
  const station = catalog.STATIONS[0];
  runtime.notifyCustodyDelivery(buildDelivery(), { nowMs: 1_787_600_000_000 });

  const submitted = [];
  await processPendingMiningDeposits(
    { flights: {} },
    new Map(),
    1_787_600_200_000,
    null,
    async (adjustments) => {
      submitted.push(...adjustments);
      return adjustments.map(() => ({ success: true, response: {} }));
    },
  );

  assert.deepEqual(
    submitted.map((entry) => [entry.station.stationID, entry.good.typeID, entry.deltaQuantity]),
    [[station.stationID, SCORDITE, 3_000], [station.stationID, VELDSPAR, 12_000]],
    "the ore itself is added to the station's stock row",
  );
  const deposit = Object.values(state.miningDeposits)[0];
  assert.equal(deposit.status, "delivered");
  assert.deepEqual(deposit.creditedTypeIDs, [SCORDITE, VELDSPAR]);
});

// ── Procurement prefers what is already on the dock ──────────────────

test("ore awaiting its credit is counted before the market is asked for any", () => {
  const state = installState();
  runtime.notifyCustodyDelivery(buildDelivery(), { nowMs: 1_787_600_000_000 });

  const held = listUncreditedCustodyStock();
  assert.deepEqual(
    held.map((entry) => [entry.typeID, entry.quantity]).sort((l, r) => l[0] - r[0]),
    [[SCORDITE, 3_000], [VELDSPAR, 12_000]],
  );

  // A line already credited is in the stock row; counting it here too would
  // understate the shortage.
  Object.values(state.miningDeposits)[0].creditedTypeIDs = [VELDSPAR];
  assert.deepEqual(
    listUncreditedCustodyStock().map((entry) => entry.typeID),
    [SCORDITE],
  );

  // And a settled deposit is not held stock at all.
  Object.values(state.miningDeposits)[0].status = "delivered";
  assert.deepEqual(listUncreditedCustodyStock(), []);
});

test("a corporation does not bid on the market for ore its own crews already landed", () => {
  const catalogStation = catalog.STATIONS.find((entry) => (
    catalog.getTargetQuantity(entry, catalog.getGood(VELDSPAR)) > 0
  ));
  assert.ok(catalogStation, "no catalog station stocks Veldspar -- this case would pass vacuously");
  // A throwaway store has no station rows, so the owning corporation cannot be
  // looked up. It is not what this case is about; pin one on.
  const station = { ...catalogStation, corporationID: catalogStation.corporationID || 1_000_035 };
  const target = catalog.getTargetQuantity(station, catalog.getGood(VELDSPAR));

  const emptyStock = new Map();
  const getStockRow = (_map, stationID, typeID) => ({
    station_id: Number(stationID), type_id: Number(typeID), quantity: 0, price: 0,
  });

  const withoutHeld = procurement._testing.buildCandidates(emptyStock, getStockRow, {
    stations: [station],
  }).find((candidate) => candidate.good.typeID === VELDSPAR);
  assert.ok(withoutHeld, "an empty station does not want Veldspar");
  assert.equal(withoutHeld.shortage, target);

  const withHeld = procurement._testing.buildCandidates(emptyStock, getStockRow, {
    stations: [station],
    heldStock: [{ stationID: station.stationID, typeID: VELDSPAR, quantity: target }],
  }).find((candidate) => candidate.good.typeID === VELDSPAR);
  assert.equal(
    withHeld,
    undefined,
    "the shortage is covered by the dock, so no buy order is even a candidate",
  );

  // Half covered is half bought, not none and not all.
  const halfCovered = procurement._testing.buildCandidates(emptyStock, getStockRow, {
    stations: [station],
    heldStock: [{ stationID: station.stationID, typeID: VELDSPAR, quantity: Math.floor(target / 2) }],
  }).find((candidate) => candidate.good.typeID === VELDSPAR);
  assert.equal(halfCovered.shortage, target - Math.floor(target / 2));
});

// ── The whole pipe, once ─────────────────────────────────────────────
//
// Every case above drives one end of the seam. This one drives a real haul
// cycle: the hold empties, custody settles it, and the deposit exists. It is
// the wiring that would otherwise be proved nowhere, because the custody tests
// inject a fake credit and the economy tests call the entry point directly.
test("a hauler arriving turns a hold into a deposit at the fleet's station", (t) => {
  // The one case in this file that has to be the singleton -- `completeHaulCycle` credits stock
  // through the module's exports. Cleared afterwards so it is not left holding this fixture.
  const state = installStateInSingleton();
  t.after(() => livingEconomyRuntime._testing.setRuntimeStateForTest(null));
  const station = catalog.STATIONS[0];
  const {
    _testing: { completeHaulCycle, oreCustody },
  } = require(path.join(__dirname, "../src/services/mining/miningNpcOperations"));

  oreCustody.resetLedger();
  const miner = {
    itemID: 9_401,
    position: { x: 0, y: 0, z: 0 },
    nativeCargoItems: [{ itemID: 0, typeID: VELDSPAR, quantity: 8_000, volume: 0.1 }],
  };
  const hauler = { itemID: 9_402, position: { x: 0, y: 0, z: 0 }, nativeCargoItems: [] };
  const byID = new Map([[miner.itemID, miner], [hauler.itemID, hauler]]);
  const fleetRecord = {
    fleetID: 4_243,
    systemID: station.systemID,
    minerEntityIDs: [miner.itemID],
    haulerEntityIDs: [hauler.itemID],
    originAnchor: { stationID: station.stationID, position: null },
    state: "hauling",
    haulCompleteAtMs: 1_787_600_000_000,
    haulArrivalDeadlineAtMs: 1_787_600_030_000,
    haulerNextArrivalAtMs: 0,
    haulerReturnAtMs: 0,
    nextThinkAtMs: 0,
  };

  const delivered = completeHaulCycle(
    {
      systemID: station.systemID,
      getEntityByID: (itemID) => byID.get(Number(itemID)) || null,
    },
    fleetRecord,
    1_787_600_000_000,
  );

  assert.equal(delivered, true);
  assert.equal(oreCustody.getLedgerSnapshot().deliveredUnits, 8_000);

  const receipt = oreCustody.getDelivery(fleetRecord.lastDeliveryManifestID);
  assert.equal(
    receipt.stockCredit,
    "credited",
    `the ore did not become stock: ${receipt.stockCreditError}`,
  );

  const deposit = Object.values(state.miningDeposits)[0];
  assert.ok(deposit, "the delivery settled but no deposit reached the economy");
  assert.equal(deposit.creditRawOre, true);
  assert.equal(deposit.destinationStationID, station.stationID);
  assert.equal(deposit.oreUnits, 8_000);
  assert.equal(deposit.sourceFleetID, 4_243);
});
