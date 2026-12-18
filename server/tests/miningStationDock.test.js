"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { createMiningStationDock, canUnload } = require("../src/_secondary/miningStationDock");

function fixture() {
  const station = { kind: "station", itemID: 100, systemID: 1, position: { x: 1, y: 2, z: 3 } };
  const flight = { family: "miner", phase: "mission_holding", currentSystemID: 1,
    materialized: true, entityIDs: [11], missionJourney: {
      ownerID: "same-owner", status: "arrived", stage: "holding",
      destination: { systemID: 1, anchorID: 100 }, origin: { itemID: 12 }, hulls: { pilot: {} },
    } };
  const calls = [];
  const arrive = createMiningStationDock({
    capture: (_runtime, f) => calls.push(["capture", f.materialized, f.miningManifest]),
    cleanup: f => { calls.push(["cleanup"]); f.materialized = false; f.entityIDs = []; },
  });
  return { station, flight, calls, arrive };
}

for (const materialized of [false, true]) {
  test(`a miner's station-grid reservation without a delivery stays intact (${materialized ? "observed" : "virtual"})`, () => {
    const f = fixture(); f.flight.materialized = materialized;
    const before = structuredClone(f.flight);
    assert.equal(f.arrive({}, f.flight, f.station), false);
    assert.deepEqual(f.flight, before, "station proximity alone cannot dock or capture the reserved hull");
    assert.deepEqual(f.calls, []);
    assert.equal(canUnload(f.flight), false, "an in-space reservation still cannot unload");
  });
}

for (const [kind, operation] of [["gas", "gasExpedition"], ["ice", "knownSpaceIceExpedition"]]) {
  test(`a ${kind} delivery journey docks at its destination station and keeps its owners`, () => {
    const f = fixture();
    const expedition = f.flight[operation] = { status: "returning", ownerID: "same-owner" };
    const manifest = f.flight.miningManifest = { cycleID: `${kind}-trip`, ore: [{ typeID: kind === "gas" ? 25268 : 16262, quantity: 40 }] };
    const journey = f.flight.missionJourney;
    assert.equal(f.arrive({}, f.flight, f.station), true);
    assert.deepEqual(f.calls, [["capture", true, manifest], ["cleanup"]]);
    assert.equal(f.flight.phase, "docked"); assert.equal(canUnload(f.flight), true);
    assert.equal(f.flight[operation], expedition, "docking keeps the expedition record");
    assert.equal(f.flight.missionJourney, journey); assert.equal(journey.ownerID, "same-owner");
    assert.deepEqual(journey.origin, f.station, "the next leg departs from the delivery station");
  });
}

test("a mining delivery remains docked after its cargo is settled and its journey is reloaded", () => {
  const f = fixture();
  const manifest = f.flight.miningManifest = { cycleID: "native-trip", ore: [{ typeID: 1230, quantity: 125 }] };
  const journey = f.flight.missionJourney;
  assert.equal(f.arrive({}, f.flight, f.station), true);
  assert.deepEqual(f.calls, [["capture", true, manifest], ["cleanup"]]);
  assert.equal(f.flight.phase, "docked"); assert.equal(canUnload(f.flight), true);
  assert.equal(f.flight.miningManifest, manifest); assert.equal(f.flight.missionJourney, journey);
  assert.deepEqual(journey.origin, f.station);
  assert.equal(journey.ownerID, "same-owner");
  manifest.ore = []; manifest.depositStatus = "credited";
  const reloaded = structuredClone(f.flight);
  reloaded.phase = "mission_holding"; // Journey recovery restores its saved stage first.
  assert.equal(f.arrive({}, reloaded, f.station), true);
  assert.equal(reloaded.phase, "docked"); assert.equal(reloaded.materialized, false);
  assert.equal(canUnload(reloaded), true);
  assert.deepEqual(reloaded.miningManifest, manifest);
  assert.equal(reloaded.missionJourney.ownerID, journey.ownerID);
});
