"use strict";

// Leaving a station: a hired crew that is docked in the system it is sent to
// work in appears at the undock point, flies clear under power, and warps to
// the job a few seconds later. Only the scene and the station are faked; the
// geometry and the fleet tick are the real ones.
// The undock geometry lives on the space runtime, which constructs the world
// and starts its 100 ms tick at import time unless this says otherwise.
// Must precede every product import (see industrialCombatCrews.test.js).
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const miningOperations = require(path.join(
  repoRoot,
  "server/src/services/mining/miningNpcOperations",
));

const {
  buildCrewDepartureSpawnStates,
  completeCrewDeparture,
  resolveCrewDepartureStation,
} = miningOperations._testing;

const STATION_ID = 60_003_760;
const OWNER_SHIP_ID = 9_001;
const CREW_ENTITY_IDS = [7_000, 7_001, 7_002];

function buildStation() {
  return {
    stationID: STATION_ID,
    record: {
      itemID: STATION_ID,
      solarSystemID: 7,
      position: { x: 1_000, y: 0, z: 0 },
      dockOrientation: { x: 0, y: 0, z: 1 },
    },
    anchor: {
      itemID: STATION_ID,
      itemName: "Test Station",
      position: { x: 1_000, y: 0, z: 0 },
      radius: 12_000,
    },
  };
}

function buildScene({ entities = {} } = {}) {
  const byID = new Map(
    Object.values(entities).map((entity) => [entity.itemID, entity]),
  );
  return {
    systemID: 7,
    getEntityByID(entityID) {
      return byID.get(Number(entityID) || 0) || null;
    },
  };
}

function distance(left, right) {
  const dx = left.x - right.x;
  const dy = left.y - right.y;
  const dz = left.z - right.z;
  return Math.sqrt((dx * dx) + (dy * dy) + (dz * dz));
}

test("a departing crew is placed clear of the station, one hull per slot", () => {
  const station = buildStation();
  const states = buildCrewDepartureSpawnStates(station, 3);

  assert.equal(states.length, 3);
  for (const state of states) {
    assert.equal(state.mode, "STOP", "a hull that undocks is stationary first");
    assert.equal(state.speedFraction, 0);
    assert.deepEqual(state.velocity, { x: 0, y: 0, z: 0 });
    // This station record carries no authored undock locator, so the geometry
    // answers with the station's own position. Nothing may spawn inside the
    // model the client is drawing.
    assert.ok(
      distance(state.position, station.anchor.position) >= station.anchor.radius,
      "the crew undocks outside the station, not inside it",
    );
  }
  const [first, second, third] = states.map((state) => state.position);
  assert.ok(distance(first, second) > 0, "two hulls may not share a coordinate");
  assert.ok(distance(second, third) > 0);
});

test("no station in this system means no departure to build", () => {
  assert.deepEqual(buildCrewDepartureSpawnStates(null, 3), []);
  assert.deepEqual(buildCrewDepartureSpawnStates(buildStation(), 0), []);
});

test("a station the scene has never heard of is not somewhere to undock from", () => {
  const scene = buildScene();
  // Neither a station ID that resolves to nothing nor an empty list may
  // produce a departure: the caller falls back to the off-grid warp-in, which
  // is where every crew came from before this existed.
  assert.equal(resolveCrewDepartureStation(scene, [999_999_999]), null);
  assert.equal(resolveCrewDepartureStation(scene, []), null);
  assert.equal(resolveCrewDepartureStation(scene, [0]), null);
  assert.equal(resolveCrewDepartureStation({ systemID: 0 }, [STATION_ID]), null);
});

test("the crew holds its formation until the clearance is spent", () => {
  const scene = buildScene({
    entities: {
      ship: { itemID: OWNER_SHIP_ID, position: { x: 500_000, y: 0, z: 0 } },
    },
  });
  const fleetRecord = {
    fleetID: 501,
    pendingDeparture: {
      warpAtMs: 10_000,
      entityIDs: CREW_ENTITY_IDS,
      centerTargetID: OWNER_SHIP_ID,
      centerPosition: { x: 500_000, y: 0, z: 0 },
      landingRadiusMeters: 2_500,
      ingressDurationMs: 3_000,
    },
  };

  assert.equal(completeCrewDeparture(scene, fleetRecord, 9_999), false);
  assert.ok(fleetRecord.pendingDeparture, "the departure is still running");
});

test("a departure whose employer left is dropped, not left pending forever", () => {
  // The ship warped off, docked or logged out while the crew was clearing the
  // station. There is nothing to warp to; the crew is on grid and its ordinary
  // behavior takes over.
  const scene = buildScene();
  const fleetRecord = {
    fleetID: 501,
    pendingDeparture: {
      warpAtMs: 10_000,
      entityIDs: CREW_ENTITY_IDS,
      centerTargetID: OWNER_SHIP_ID,
      centerPosition: null,
      landingRadiusMeters: 2_500,
      ingressDurationMs: 3_000,
    },
  };

  assert.equal(completeCrewDeparture(scene, fleetRecord, 11_000), false);
  assert.equal(
    fleetRecord.pendingDeparture, null,
    "a departure that cannot complete must not be retried every tick",
  );
});
