"use strict";
// Throw-away merge test (ipl-escape + stage celestial): a celestial-placed hauler shot in the hold
// warps (E4), it does not take the gate jump.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

test("a celestial-placed hauler shot in the hold plans a warp and does not jump", { skip }, (t) => {
  let flightRef = null;
  let shotAt = 0;
  const f = P.createPresenceWorld(t, { atStation: true, controllerFor: (id) => (flightRef && flightRef.entityIDs.includes(id)
    ? { entityID: id, runtimeKind: "nativeCombat", lastAggressedAtMs: shotAt, lastAggressorID: P.PLAYER } : null), config: { livingConflictEnabled: true, livingConflictProtectionEnabled: true } });
  f.scene.staticEntities.push({ itemID: 40009077, kind: "planet", radius: 2_060_000, position: { x: 5 * P.AU, y: 5 * P.AU, z: 0 } });
  f.scene.dynamicEntities = f.entities;
  f.space.teleportDynamicEntityToPoint = (systemID, entityID, point) => {
    const entity = f.entities.get(entityID); entity.position = { ...point }; entity.mode = "STOP"; return { success: true };
  };
  const flight = f.makeFlight("e4", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 99, P.NOW, true, { celestial: true, parkSeconds: 120 });
  assert.equal(staged.placements.length, 1);
  assert.equal(flight.phase, "gate_arrival");
  flightRef = flight; shotAt = P.NOW + 10_000;   // the player shoots the wing 10 s into the hold
  f.entities.set(P.PLAYER, f.player);
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW + 11_000);
  assert.equal(flight.currentSystemID, P.B, "no gate jump");
  assert.equal(flight.materialized, true);
  assert.ok(flight.warpPlan, `a warp is planned: ${flight.lastTransitionReason}`);
  assert.match(String(flight.lastTransitionReason), /fleeing/);
});
