"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { buildRoute, createStationTransfer, isStationTransferSpec, KIND } =
  require("../src/space/npc/ambientTraffic/livingStationTransfer");
const { createFlightAuthorities } = require("../src/space/npc/ambientTraffic/livingFlightAuthority");
const { testOwner: manufacturerAuthority } = require("./helpers/testFlightOwner");

function fixture() {
  const stations = [{ stationID: 1, solarSystemID: 10 }, { stationID: 2, solarSystemID: 10 }];
  // `kind` is what the planner stamps on a registered station-transfer route.
  const route = { ...buildRoute({ stationID: 1, systemID: 10 }, { stationID: 2, systemID: 10 }),
    kind: KIND, stations };
  const flight = { workforceSource: "manufacturer_research", phase: "station_departure", direction: 1,
    currentNodeIndex: 0, currentSystemID: 10, leadEntityID: 42, nextTransitionAtMs: 100,
    poweredUndock: { startedAtMs: 1, origin: {}, clearanceMeters: 100, maximumDurationMs: 1000 } };
  const calls = [];
  const port = { world: { getStationByID: (id) => stations.find((row) => row.stationID === id),
    getSolarSystemByID: () => ({}) },
    authorities: createFlightAuthorities([manufacturerAuthority]),
    getSceneWithPlayers: () => ({}), getSceneAnchor: (_scene, id) => ({ itemID: id }),
    handleLoss: () => false, holdFlightForCombat: () => false,
    getLiveEntities: () => [{ itemID: 42, position: {} }], distanceBetween: () => 101,
    buildWarpPlan(_runtime, row, target, phase) { calls.push(["warp", target.itemID, phase]);
      row.phase = "aligning"; row.nextTransitionAtMs = 1000; return true; },
    tickWarpPlan(_runtime, row) { row.phase = "warping_to_station"; row.nextTransitionAtMs = 2000; return true; },
    areEntitiesLanded: () => false, arrivalDwellMs: 100,
    cleanupPhysicalFlight: () => calls.push(["cleanup"]), markFlightDirty() {},
    settleAtStation(_route, row) { calls.push(["arrived", row.currentNodeIndex]); row.phase = "docked"; },
    estimateInSystemTravel: () => ({ durationMs: 1000 }),
    setVirtualTravelPhase(row, phase, _estimate, now) { row.phase = phase; row.nextTransitionAtMs = now + 1000; } };
  return { port, route, flight, calls, runtime: createStationTransfer(port) };
}
test("observed station transfer waits for clearance, real warp landing and docking dwell", () => {
  const f = fixture();
  const tick = (now) => f.runtime.tickPhysical({}, f.route, f.flight, now, () => assert.fail("wrong native machine"));
  f.port.distanceBetween = () => 10;
  tick(100);
  assert.deepEqual(f.calls, []);
  f.port.distanceBetween = () => 101;
  tick(200);
  assert.deepEqual(f.calls, [["warp", 2, "warping_to_station"]]);
  tick(300);
  tick(400);
  assert.equal(f.flight.phase, "warping_to_station");
  assert.equal(f.flight.currentNodeIndex, 0);
  f.port.areEntitiesLanded = () => true;
  tick(500);
  assert.equal(f.flight.phase, "station_dwell");
  tick(599);
  assert.equal(f.flight.currentNodeIndex, 0);
  tick(600);
  assert.equal(f.flight.currentNodeIndex, 1);
  assert.equal(f.flight.phase, "docked");
  assert.deepEqual(f.calls.at(-1), ["arrived", 1]);
});
test("loss and combat holds take precedence over station-transfer movement", () => {
  for (const heldBy of ["handleLoss", "holdFlightForCombat"]) {
    const f = fixture(); f.port[heldBy] = () => true;
    f.runtime.tickPhysical({}, f.route, f.flight, 5000);
    assert.deepEqual(f.calls, []);
    assert.equal(f.flight.currentNodeIndex, 0);
  }
});
test("losing observation uses timed fallback without crediting destination custody", () => {
  const f = fixture(); f.port.getSceneWithPlayers = () => null;
  f.runtime.tickPhysical({}, f.route, f.flight, 500);
  assert.equal(f.flight.phase, "virtual_station_transfer");
  assert.equal(f.flight.currentNodeIndex, 0);
  const restored = structuredClone(f.flight);
  createStationTransfer(f.port).tickVirtual(null, f.route, restored, 1499);
  assert.equal(restored.currentNodeIndex, 0);
  createStationTransfer(f.port).tickVirtual(null, f.route, restored, 1500);
  assert.equal(restored.currentNodeIndex, 1);
});
test("only a two-node one-system two-station spec reads as a station transfer", () => {
  assert.equal(isStationTransferSpec(buildRoute({ stationID: 1, systemID: 10 },
    { stationID: 2, systemID: 10 })), true);
  // A gate route, a same-station hop and a malformed node list all fall through
  // to the ordinary freight registrar rather than being built as a hop.
  assert.equal(isStationTransferSpec({ systemIDs: [10, 11], endpointStationIDs: [1, 2] }), false);
  assert.equal(isStationTransferSpec({ systemIDs: [10, 10], endpointStationIDs: [1, 1] }), false);
  assert.equal(isStationTransferSpec({ systemIDs: [10], endpointStationIDs: [1, 2] }), false);
  assert.equal(isStationTransferSpec({ systemIDs: [10, 10], endpointStationIDs: [0, 2] }), false);
  assert.equal(isStationTransferSpec(null), false);
  assert.equal(buildRoute({ stationID: 1, systemID: 10 }, { stationID: 2, systemID: 20 }), null);
});
test("a route the planner did not stamp falls through to the native machine", () => {
  const f = fixture();
  let fellThrough = false;
  f.runtime.tickPhysical({}, { ...f.route, kind: "network" }, f.flight, 200,
    () => { fellThrough = true; });
  assert.equal(fellThrough, true);
});

for (const method of ["tickVirtual", "tickPhysical"]) test(`${method}: a station hop waits docked for protection and honors a newly assigned return route`, () => {
  const f = fixture();
  Object.assign(f.flight, { family: "hauler", workforceSource: null, phase: "docked", routeID: f.route.routeID });
  f.port.getSceneWithPlayers = () => null;
  f.port.shouldHoldFlightAwaitingStock = () => false;
  f.port.spawnStationDeparture = () => false;
  f.port.holdProtection = () => true;
  f.runtime[method](null, f.route, f.flight, 1000);
  assert.equal(f.flight.phase, "docked"); assert.deepEqual(f.calls, []);
  f.port.holdProtection = flight => { flight.routeID = "new-home-return"; return false; };
  f.runtime[method](null, f.route, f.flight, 1001);
  assert.equal(f.flight.phase, "docked"); assert.deepEqual(f.calls, [], "the old local route cannot override the home return");
  f.port.holdProtection = () => false;
  f.flight.routeID = f.route.routeID;
  f.runtime[method](null, f.route, f.flight, 1002);
  assert.equal(f.flight.phase, "virtual_station_transfer");
  assert.equal(f.flight.currentNodeIndex, 0, "a joined escort permits travel, not instant delivery");
});
