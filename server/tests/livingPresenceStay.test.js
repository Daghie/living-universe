"use strict";
// B1 real presence, no teardown while observed (owner report #4, Litom 29 Oct 2026): ~10 flights
// were removed one by one with reason=virtualize while the owner was still in the system. A
// timeout or a failed plan used to hand the flight to fallbackToVirtual whether or not anybody
// was looking. With a player in the system the flight stays on the grid and re-plans from where
// it is; it goes virtual only when nobody is there -- and then keeps its progress.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

const MID = { x: 0, y: 0, z: 0 }; // half way between the two gates (+-20 AU on the x axis)

function warping(f, name, extra = {}) {
  const flight = f.makeFlight(name, { phase: "warping_across_system", currentSystemID: P.B, currentNodeIndex: 1 });
  f.install();
  const hulls = P.placePhysical(f, flight, { phase: "warping_across_system", position: MID,
    nextTransitionAtMs: P.NOW - 1, ...extra });
  return { flight, hulls };
}

test("an observed warp that times out with hulls no longer warping re-plans and stays on the grid", { skip }, (t) => {
  const logs = [];
  const f = P.createPresenceWorld(t, { logs });
  const { flight, hulls } = warping(f, "stuck", { pendingWarp: true });
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true, "not torn down");
  assert.equal(f.removed.length, 0);
  assert.equal(flight.phase, "aligning", "re-planned from where it sits");
  assert.equal(flight.warpPlan.targetEntityID, P.GATE_B_TO_C);
  assert.equal(hulls.length, 2);
  assert.ok(!logs.some((line) => line.includes("reason=virtualize")));
});

test("an observed warp that is merely long is let run on, not timed out", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const { flight, hulls } = warping(f, "slow", { mode: "WARP" });
  const before = flight.nextTransitionAtMs;
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true);
  assert.equal(flight.phase, "warping_across_system");
  assert.ok(flight.nextTransitionAtMs > before, "the deadline moved out");
  assert.equal(f.removed.length, 0);
  assert.equal(hulls.every((hull) => f.entities.has(hull.itemID)), true);
});

test("a failed plan is retried no sooner than the backoff and never virtualizes an observed flight", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const { flight } = warping(f, "noanchor", { pendingWarp: true });
  const gate = f.scene.staticEntities.find((entity) => entity.itemID === P.GATE_B_TO_C);
  f.scene.staticEntities.splice(f.scene.staticEntities.indexOf(gate), 1); // the anchor is not in the scene
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, true);
  f.scene.staticEntities.push(gate);
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW + 1_000);
  assert.equal(flight.phase, "warping_across_system", "inside the backoff nothing is attempted");
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW + 4_000);
  assert.equal(flight.phase, "aligning", "after the backoff it plans again");
  assert.equal(flight.materialized, true);
});

test("with nobody in the system the same timeout takes the flight off the grid and keeps its progress", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const { flight } = warping(f, "unseen", { pendingWarp: true });
  f.scene.sessions.clear();
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, false);
  assert.equal(flight.phase, "virtual_crossing");
  const travel = flight.virtualTravel;
  assert.ok(travel.resumedFromPhysicalAtMs, "marked as a resume");
  assert.ok(P.NOW - travel.startedAtMs > travel.ingressMs + travel.alignMs, "the leg carries on from the warp, not from its start");
  assert.ok(flight.nextTransitionAtMs - P.NOW < travel.totalMs - travel.ingressMs - travel.alignMs, "less than a whole warp left");
});

test("fallbackToVirtual, then a player arrives: the same leg resumes where the hulls were", { skip }, (t) => {
  const logs = [];
  const f = P.createPresenceWorld(t, { logs });
  const { flight } = warping(f, "resumer", { pendingWarp: true });
  const gate = P.GATES[P.GATE_B_TO_C];
  f.scene.sessions.clear();
  f.runtime.machines.tickPhysical(f.space, f.route, flight, P.NOW);
  assert.equal(flight.materialized, false);
  const hullGoneFrom = P.distance(MID, gate.position);
  f.scene.sessions.set(1, f.player.session);
  f.runtime.machines.tickVirtual(f.space, f.route, flight, P.NOW + 1_000);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.phase, "warping_across_system");
  const startedFrom = P.distance(f.ingresses[0].from, gate.position);
  assert.ok(Math.abs(startedFrom - hullGoneFrom) < 0.25 * hullGoneFrom + 0.5 * P.AU,
    `resumed ${startedFrom} m from the gate; it left at ${hullGoneFrom} m`);
  assert.ok(logs.some((line) => /\[LivingArrival\].*at=warp reason=resume/.test(line)));
});

test("a flight that jumps off a grid a player is on is 'involved' where it arrives; one that jumped unseen is not", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const seen = f.makeFlight("seen", { phase: "gate_dwell", currentSystemID: P.B, currentNodeIndex: 1 });
  f.install();
  P.placePhysical(f, seen, { phase: "gate_dwell", position: P.GATES[P.GATE_B_TO_C].position, nextTransitionAtMs: P.NOW - 1 });
  f.runtime.machines.tickPhysical(f.space, f.route, seen, P.NOW);
  assert.equal(seen.currentSystemID, P.C, "it jumped");
  const policy = f.runtime.presence.policy;
  assert.equal(policy.classOf(seen, P.NOW + 1_000), 0, "involved: the player may follow it");
  const unseen = f.makeFlight("unseen", { phase: "virtual_crossing", currentSystemID: P.A, currentNodeIndex: 0 });
  assert.notEqual(policy.classOf(unseen, P.NOW), 0);
});
