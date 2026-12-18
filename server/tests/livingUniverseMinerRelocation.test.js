"use strict";

// Sending a miner to a belt it is not standing next to.
//
// A duty route is single-system by construction -- station, belt, station --
// so a mission could pick among the systems that already had a miner in them
// and nowhere else. A demand for an ore only Perimeter carries, with every
// miner in Maurasi, simply waited.
//
// The move is two legs and only the first is new: an ordinary dynamic network
// route carries the miner station-to-station, exactly as it carries freight,
// and the duty route is swapped in when it arrives. **Arriving once is the
// whole contract** -- a miner that arrives twice is a miner two belts believe
// they have -- so the record saying a swap is owed lives on the flight row and
// is cleared in the same call that performs the swap.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const world = require("./helpers/referenceData").linkWorldData();
const livingUniverseRuntime = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const roleWorkContracts = require(path.join(
  repoRoot,
  "server/src/space/npc/ambientTraffic/livingRoleWorkContracts",
));

// An instance of its own rather than the process singleton, so the miner this file relocates is
// not standing in the world the next file to run inherits. The machines come off the instance too:
// taken off the module they would be the singleton's, holding the singleton's state.
const runtime = livingUniverseRuntime.createLivingUniverseRuntime();
const {
  relocateMinerFlightToDutyRoute,
  completeDutyRelocation,
  settleAtStation,
  setActorMiningHold,
} = runtime.machines;
const { setRuntimeStateForTest, recoverLoadedState, setRouteDefinitionsForTest } = runtime._testing;

// The two authored highsec belts furthest apart in the Caldari cluster the
// duty routes are built around.
const MAURASI = { systemID: 30_000_140, stationID: 60_003_454, routeID: "mining_maurasi" };
const PERIMETER = { systemID: 30_000_144, stationID: 60_000_685, routeID: "mining_perimeter" };
const VELDSPAR = 1_230;
const HALAIMA = { stationID: 60000880, systemID: 30_002_781, corporationID: 1000009, factionID: 500001 };

const worldUnavailable = world.available
  ? false
  : (world.reason || "the static universe is not linked in");

function installMiner(overrides = {}) {
  const actor = {
    actorID: "relocation-actor",
    flightID: "relocation-flight",
    role: "miner",
    profileID: "test_miner",
    currentSystemID: MAURASI.systemID,
    liveEntityID: 0,
    tripsCompleted: 0,
  };
  const flight = {
    flightID: "relocation-flight",
    family: "miner",
    actorIDs: [actor.actorID],
    routeID: MAURASI.routeID,
    currentSystemID: MAURASI.systemID,
    currentNodeIndex: 0,
    direction: 1,
    phase: "docked",
    materialized: false,
    missionID: null,
    miningManifest: null,
    nextTransitionAtMs: 10_000_000,
    ...overrides,
  };
  const state = {
    schemaVersion: 1,
    actors: { [actor.actorID]: actor },
    flights: { [flight.flightID]: flight },
    encounters: {},
    createdAtMs: 1,
    metrics: { completedTrips: 0 },
  };
  setRuntimeStateForTest(state, 1);
  return { state, flight, actor };
}

function dutyRoute(routeID, systemID, stationID, dutyAnchorID) {
  return { routeID, kind: "duty", systemID, systemIDs: [systemID], stationID,
    dutyAnchorID, resourceFamily: "ore" };
}

test("legacy startup derives a duty declaration without replacing the saved flight", () => {
  const { state, flight, actor } = installMiner({
    homeCorporationID: 1_000_001,
    homeFactionID: 500_001,
    reservations: [{ reservationID: "kept" }],
  });
  actor.homeCorporationID = 1_000_001;
  actor.homeFactionID = 500_001;
  actor.cargo = [{ typeID: VELDSPAR, quantity: 7 }];
  delete flight.roleWorkContracts;
  const originalFlight = flight;
  setRouteDefinitionsForTest([
    dutyRoute(MAURASI.routeID, MAURASI.systemID, MAURASI.stationID, 40_008_922),
  ]);

  recoverLoadedState(state, 1_000);

  assert.equal(state.flights[flight.flightID], originalFlight, "startup replaced the whole flight");
  assert.equal(state.actors[actor.actorID], actor, "startup replaced the pilot");
  assert.deepEqual(actor.cargo, [{ typeID: VELDSPAR, quantity: 7 }]);
  assert.deepEqual(flight.reservations, [{ reservationID: "kept" }]);
  assert.equal(flight.roleWorkContracts.miner.routeID, MAURASI.routeID);
  assert.equal(roleWorkContracts.departureBlocker({ flight, actors: [actor] }), null);
});

test("same-system reassignment refreshes the departure contract", () => {
  const { flight, actor } = installMiner();
  const destination = dutyRoute("mining_maurasi_second_belt", MAURASI.systemID,
    MAURASI.stationID, 40_008_923);
  setRouteDefinitionsForTest([
    dutyRoute(MAURASI.routeID, MAURASI.systemID, MAURASI.stationID, 40_008_922),
    destination,
  ]);

  const result = relocateMinerFlightToDutyRoute(flight.flightID, destination.routeID, "MM-1", 1_000);

  assert.equal(result.success, true, result.errorMsg);
  assert.equal(flight.routeID, destination.routeID);
  assert.equal(flight.roleWorkContracts.miner.routeID, destination.routeID);
  assert.equal(flight.roleWorkContracts.miner.resourceAnchorID, destination.dutyAnchorID);
  assert.equal(roleWorkContracts.departureBlocker({ flight, actors: [actor] }), null);
});

test("restart during relocation retains the destination work assignment", () => {
  const { state, flight, actor } = installMiner({
    routeID: "relocation-network",
    phase: "virtual_transit",
    dynamicRouteSpec: { routeID: "relocation-network", systemIDs: [MAURASI.systemID, PERIMETER.systemID],
      endpointStationIDs: [MAURASI.stationID, PERIMETER.stationID] },
    dutyRelocation: { dutyRouteID: PERIMETER.routeID, destinationSystemID: PERIMETER.systemID,
      destinationStationID: PERIMETER.stationID, missionID: "MM-1", startedAtMs: 500 },
  });
  setRouteDefinitionsForTest([
    { ...flight.dynamicRouteSpec, kind: "network" },
    dutyRoute(PERIMETER.routeID, PERIMETER.systemID, PERIMETER.stationID, 40_009_232),
  ]);

  recoverLoadedState(state, 1_000);

  assert.equal(flight.routeID, "relocation-network");
  assert.equal(flight.dutyRelocation.dutyRouteID, PERIMETER.routeID);
  assert.equal(flight.roleWorkContracts.miner.routeID, PERIMETER.routeID);
  assert.equal(roleWorkContracts.departureBlocker({ flight, actors: [actor] }), null);
});

test("relocation arrival refreshes the declaration before the next departure", () => {
  const { flight, actor } = installMiner({
    routeID: "relocation-network",
    currentSystemID: PERIMETER.systemID,
    dutyRelocation: { dutyRouteID: PERIMETER.routeID, destinationSystemID: PERIMETER.systemID,
      destinationStationID: PERIMETER.stationID, missionID: "MM-1", startedAtMs: 500 },
  });
  setRouteDefinitionsForTest([
    { routeID: "relocation-network", kind: "network",
      systemIDs: [MAURASI.systemID, PERIMETER.systemID],
      endpointStationIDs: [MAURASI.stationID, PERIMETER.stationID] },
    dutyRoute(PERIMETER.routeID, PERIMETER.systemID, PERIMETER.stationID, 40_009_232),
  ]);

  assert.equal(completeDutyRelocation(flight, 1_000), true);
  assert.equal(flight.roleWorkContracts.miner.routeID, PERIMETER.routeID);
  assert.equal(roleWorkContracts.departureBlocker({ flight, actors: [actor] }), null);
});

test("a miner mid-trip is never redirected", () => {
  const { flight } = installMiner({ phase: "duty" });

  assert.deepEqual(
    relocateMinerFlightToDutyRoute(flight.flightID, PERIMETER.routeID, "MM-1", 1_000),
    { success: false, errorMsg: "MINER_NOT_BETWEEN_TRIPS" },
  );
  assert.equal(flight.routeID, MAURASI.routeID, "a mining miner was moved anyway");
});

test("a miner with a live hull in space is never redirected", () => {
  const { flight } = installMiner({ materialized: true });

  assert.equal(
    relocateMinerFlightToDutyRoute(flight.flightID, PERIMETER.routeID, "MM-1", 1_000).errorMsg,
    "MINER_NOT_BETWEEN_TRIPS",
  );
});

test("ore aboard goes to the dock that ordered it, not across the map", () => {
  const { flight, actor } = installMiner();
  setActorMiningHold(actor, [
    { typeID: VELDSPAR, typeName: "Veldspar", quantity: 4_000, volume: 0.1 },
  ]);

  assert.equal(
    relocateMinerFlightToDutyRoute(flight.flightID, PERIMETER.routeID, "MM-1", 1_000).errorMsg,
    "MINER_HOLD_NOT_EMPTY",
  );
});

test("another mission's miner is not taken", () => {
  const { flight } = installMiner({ missionID: "MM-other" });

  assert.equal(
    relocateMinerFlightToDutyRoute(flight.flightID, PERIMETER.routeID, "MM-1", 1_000).errorMsg,
    "MINER_CLAIMED_ELSEWHERE",
  );
});

test("a mission claim persists its resource and destination contract", () => {
  const { flight } = installMiner({
    homeCorporationID: HALAIMA.corporationID,
    homeFactionID: HALAIMA.factionID,
  });

  const result = runtime.missions.claimMinerFlightForMission(
    flight.flightID,
    "MM-contract",
    VELDSPAR,
    {
      resourceFamily: "ore",
      corporationID: HALAIMA.corporationID,
      factionID: HALAIMA.factionID,
      stationID: HALAIMA.stationID,
      destinationSystemID: HALAIMA.systemID,
      requestedUnits: 250,
    },
  );

  assert.equal(result.success, true, result.errorMsg);
  assert.equal(flight.missionTypeID, VELDSPAR);
  assert.equal(flight.missionResourceFamily, "ore");
  assert.equal(flight.missionCorporationID, HALAIMA.corporationID);
  assert.equal(flight.missionFactionID, HALAIMA.factionID);
  assert.equal(flight.missionDestinationStationID, HALAIMA.stationID);
  assert.equal(flight.missionDestinationSystemID, HALAIMA.systemID);
  assert.equal(flight.missionRequestedUnits, 250);
});

test("a mission claim refuses a destination owned by another corporation", () => {
  const { flight } = installMiner({
    homeCorporationID: 1000101,
    homeFactionID: HALAIMA.factionID,
  });

  assert.deepEqual(
    runtime.missions.claimMinerFlightForMission(
      flight.flightID,
      "MM-foreign-destination",
      VELDSPAR,
      {
        resourceFamily: "ore",
        corporationID: 1000101,
        factionID: HALAIMA.factionID,
        stationID: HALAIMA.stationID,
      },
    ),
    { success: false, errorMsg: "MINER_DESTINATION_CORPORATION_MISMATCH" },
  );
});

test("a miner already on the belt it was sent to needs no journey", () => {
  const { flight } = installMiner();

  const result = relocateMinerFlightToDutyRoute(
    flight.flightID,
    MAURASI.routeID,
    "MM-1",
    1_000,
  );

  assert.deepEqual(result, {
    success: true,
    data: { flightID: flight.flightID, relocating: false },
  });
});

test("an idle miner in Maurasi is sent to Perimeter", { skip: worldUnavailable }, () => {
  const { flight } = installMiner();

  const result = relocateMinerFlightToDutyRoute(
    flight.flightID,
    PERIMETER.routeID,
    "MM-1",
    1_000,
  );

  assert.equal(result.success, true, `the miner was not sent: ${result.errorMsg}`);
  assert.equal(result.data.relocating, true);
  assert.ok(result.data.jumps > 0, "a cross-system move took no jumps");
  assert.notEqual(
    flight.routeID,
    PERIMETER.routeID,
    "the duty route was swapped in before the miner had gone anywhere",
  );
  assert.equal(
    flight.dutyRelocation.dutyRouteID,
    PERIMETER.routeID,
    "nothing on the flight row records where it is going, so a restart forgets",
  );
  assert.equal(flight.dutyRelocation.destinationSystemID, PERIMETER.systemID);
});

test("the swap happens on arrival, and exactly once", { skip: worldUnavailable }, () => {
  const { flight, state } = installMiner();
  assert.equal(
    relocateMinerFlightToDutyRoute(flight.flightID, PERIMETER.routeID, "MM-1", 1_000).success,
    true,
  );
  const networkRoute = {
    kind: "network",
    routeID: flight.routeID,
    systemIDs: flight.dynamicRouteSpec.systemIDs,
    endpointStationIDs: flight.dynamicRouteSpec.endpointStationIDs,
  };

  // Not there yet: an arrival at any station on the way leaves the relocation
  // owed.
  flight.currentSystemID = networkRoute.systemIDs[0];
  assert.equal(completeDutyRelocation(flight, 2_000), false);
  assert.equal(flight.routeID, networkRoute.routeID);

  // The far end. `settleAtStation` is the one place a network flight arrives.
  flight.currentSystemID = PERIMETER.systemID;
  flight.currentNodeIndex = networkRoute.systemIDs.length - 1;
  settleAtStation(networkRoute, flight, 3_000, "virtual-station-arrival");

  assert.equal(flight.routeID, PERIMETER.routeID, "the miner arrived on the wrong route");
  assert.equal(flight.phase, "docked");
  assert.equal(flight.dynamicRouteSpec, null, "the crossing route was left on the flight");
  assert.equal(flight.dutyRelocation, null);
  assert.equal(state.metrics.completedTrips, 1);

  // A second arrival -- a replayed tick, or a materialise that raced the
  // virtual one -- must change nothing at all.
  const routeIDAfterFirst = flight.routeID;
  settleAtStation(networkRoute, flight, 4_000, "virtual-station-arrival");
  assert.equal(flight.routeID, routeIDAfterFirst, "a second arrival moved the miner again");
  assert.equal(
    state.metrics.completedTrips,
    2,
    "the second arrival was a plain network arrival, which is what it is",
  );
  assert.equal(flight.dutyRelocation, null);
});

test(
  "a destination that disappears mid-crossing leaves the miner docked, not stranded",
  { skip: worldUnavailable },
  () => {
    const { flight } = installMiner();
    relocateMinerFlightToDutyRoute(flight.flightID, PERIMETER.routeID, "MM-1", 1_000);
    flight.dutyRelocation.dutyRouteID = "mining_route_that_went_away";
    flight.currentSystemID = PERIMETER.systemID;

    assert.equal(completeDutyRelocation(flight, 3_000), false);
    assert.equal(flight.dutyRelocation, null, "the miner would try the same swap forever");
    assert.equal(flight.lastTransitionReason, "mission-relocation-duty-route-lost");
  },
);


test("a newly claimed miner cannot report its previous duty delivery or empty-belt result as the order's trip", () => {
  for (const status of ["delivered", "credited", "empty"]) {
    const { flight } = installMiner({ miningCycleNumber: 4,
      miningManifest: { cycleID: "old-duty", cycleNumber: 4, requestedTypeID: 0,
        depositStatus: status, lastError: "NO_PERSISTED_BELT_RESOURCES", ore: [{ typeID: VELDSPAR, quantity: 7 }] } });
    assert.equal(runtime.missions.claimMinerFlightForMission(flight.flightID, "new-order", VELDSPAR).success, true);
    const report = runtime.missions.reportMinerFlight(flight.flightID).data;
    assert.equal(report.delivered, false);
    assert.equal(report.beltEmpty, false);
    assert.equal(report.deliveredUnits, 0);
    flight.miningManifest = { ...flight.miningManifest, cycleID: "new-trip", cycleNumber: 5,
      requestedTypeID: VELDSPAR, lastError: null, depositStatus: "delivered" };
    assert.equal(runtime.missions.reportMinerFlight(flight.flightID).data.deliveredUnits, 7);
    assert.equal(runtime.missions.reportMinerFlight(flight.flightID).data.delivered, true);
  }
});
