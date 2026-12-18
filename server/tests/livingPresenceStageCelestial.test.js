"use strict";
// /population stage ... celestial in the presence fixture: the parked flight is moved beside a planet
// away from gates and stations, held, and then goes on its own trip (not torn down early, not snapped back).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

function celestialWorld(t) {
  const f = P.createPresenceWorld(t, { atStation: true });
  f.scene.staticEntities.push({ itemID: 40009077, kind: "planet", radius: 2_060_000, position: { x: 5 * P.AU, y: 5 * P.AU, z: 0 } });
  f.scene.dynamicEntities = f.entities;
  const teleports = [];
  f.space.teleportDynamicEntityToPoint = (systemID, entityID, point, options) => {
    const entity = f.entities.get(entityID);
    entity.position = { ...point };
    entity.mode = "STOP";
    teleports.push({ systemID, entityID, point, options });
    return { success: true };
  };
  return { f, teleports };
}

test("celestial parks the flight beside a planet far from gates and stations, held for the asked time (landed phase, not gate dwell)", { skip }, (t) => {
  const { f, teleports } = celestialWorld(t);
  const flight = f.makeFlight("c1", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 99, P.NOW, true, { celestial: true, parkSeconds: 120 });
  assert.deepEqual([...staged], ["c1"]);
  assert.equal(staged.placements.length, 1);
  const placed = staged.placements[0];
  assert.equal(placed.anchorKind, "planet");
  assert.equal(flight.phase, "gate_arrival", "landed in open space, not at a gate (gate_dwell would make the ladder jump), not in warp");
  assert.ok(flight.nextTransitionAtMs >= P.NOW + 119_000);
  assert.equal(teleports.length, flight.entityIDs.length, "every ship was moved");
  const gates = f.scene.staticEntities.filter((e) => e.kind === "stargate");
  const stations = f.scene.staticEntities.filter((e) => e.kind === "station");
  for (const id of flight.entityIDs) {
    const hull = f.entities.get(id);
    for (const gate of gates) assert.ok(P.distance(hull.position, gate.position) >= 20_000);
    for (const station of stations) assert.ok(P.distance(hull.position, station.position) >= 15_000);
    assert.notEqual(hull.mode, "WARP");
  }
  assert.ok(placed.nearestGate.meters >= 20_000 && placed.nearestStation.meters >= 15_000);
});

test("the placed flight is not snapped back to a gate during the hold and leaves on its own trip afterwards", { skip }, (t) => {
  const { f } = celestialWorld(t);
  const flight = f.makeFlight("c2", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  f.runtime.stageFlightsForPresence(f.space, P.B, 1, 99, P.NOW, true, { celestial: true, parkSeconds: 120 });
  const before = flight.entityIDs.map((id) => ({ ...f.entities.get(id).position }));
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  for (const at of [P.NOW + 20_000, P.NOW + 60_000, P.NOW + 100_000]) {
    f.runtime.machines.runScheduledFlights(f.space, at);
    assert.equal(flight.materialized, true, "not torn down during the hold");
    assert.equal(flight.phase, "gate_arrival");
    flight.entityIDs.forEach((id, i) => assert.deepEqual(f.entities.get(id).position, before[i], "not moved back to the gate"));
  }
  f.runtime.machines.runScheduledFlights(f.space, P.NOW + 125_000);
  assert.equal(flight.phase, "aligning", "after the hold it plans its next warp from where it sits");
  assert.equal(flight.warpPlan.finalPhase, "warping_across_system");
  assert.equal(flight.materialized, true);
  // It carries on: the planned warp is issued to its exit gate a few seconds later, and it is never
  // removed while the player is on the grid.
  for (const at of [P.NOW + 130_000, P.NOW + 135_000, P.NOW + 140_000]) f.runtime.machines.runScheduledFlights(f.space, at);
  assert.ok(f.warps.length >= 1, "the warp is issued");
  assert.equal(f.warps[0].targetEntityID, P.GATE_B_TO_C, "to its exit gate");
  assert.equal(flight.materialized, true, "not removed while observed");
});

test("celestial with no usable point leaves the flight at its gate and says so", { skip }, (t) => {
  const { f } = celestialWorld(t);
  f.scene.staticEntities = f.scene.staticEntities.filter((e) => e.kind !== "planet");
  f.makeFlight("c3", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 99, P.NOW, true, { celestial: true });
  assert.equal(staged.placements.length, 0);
  assert.equal(staged.rejected["no-celestial-point"], 1);
});

// stage-arrive: the faction filter also works for the celestial mode.
test("celestial mode honours the faction filter", { skip }, (t) => {
  const { f } = celestialWorld(t);
  f.makeFlight("c8", { phase: "virtual_departure", homeFactionID: 500011, nextTransitionAtMs: P.NOW + 60_000 });
  f.makeFlight("c9", { phase: "virtual_departure", homeFactionID: 500004, nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 2, 99, P.NOW, true, { celestial: true, parkSeconds: 90, faction: "pirate" });
  assert.deepEqual([...staged], ["c8"]);
  assert.equal(staged.rejected["faction-filter"], 1);
});
