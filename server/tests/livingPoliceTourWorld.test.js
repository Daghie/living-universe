"use strict";
// C5 on the real runtime (presence fixture, a player in B): a police wing that has landed at the gate holds, walks the
// system's belt and gates, holds at each stop, and its leash moves to where each warp lands. Virtual patrols
// are never touched (no tick of their own).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

const BELT = 50009001;

function patrol(t, { player, logs = [], family = "police", ships = 2 } = {}) {
  const controllers = new Map();
  const f = P.createPresenceWorld(t, { logs, controllers, playerPosition: player });
  f.scene.staticEntities.push({ itemID: BELT, kind: "asteroidBelt", radius: 0, position: { x: 5 * P.AU, y: 5 * P.AU, z: 0 } });
  const flight = f.makeFlight("wing", { family, phase: "gate_dwell", currentSystemID: P.B, currentNodeIndex: 1, ships });
  f.install();
  const hulls = P.placePhysical(f, flight, { phase: "gate_dwell", position: P.GATES[P.GATE_B_TO_C].position, nextTransitionAtMs: P.NOW - 1 });
  for (const hull of hulls) controllers.set(hull.itemID, { homePosition: { x: 0, y: 0, z: 0 } });
  return { f, flight, hulls, controllers, logs };
}
const holdEnd = f => f.runtime.policeTour._testing.tourOf("wing").holdUntilMs;
const tick = (f, flight, now) => f.runtime.machines.tickPhysical(f.space, f.route, flight, now);
const farFromGate = { x: 20 * P.AU + 900_000_000, y: 0, z: 0 };

test("a police wing at the gate holds 30-60 s instead of jumping on, then warps to the belt, and the stop ends at the outgoing gate", { skip }, (t) => {
  const { f, flight } = patrol(t, { player: farFromGate });
  tick(f, flight, P.NOW);
  assert.equal(flight.currentSystemID, P.B, "it did not jump");
  assert.equal(flight.phase, "gate_dwell");
  const hold = holdEnd(f) - P.NOW;
  assert.ok(hold >= 30_000 && hold <= 60_000, `hold ${hold}`);
  tick(f, flight, P.NOW + 5_000);
  assert.equal(holdEnd(f) - P.NOW, hold, "holding: the hold's end does not move");
  assert.equal(flight.phase, "gate_dwell", "still holding");
  tick(f, flight, holdEnd(f));
  assert.equal(flight.phase, "aligning", "moves on");
  assert.ok([BELT, P.GATE_B_FROM_A].includes(flight.warpPlan.targetEntityID), `to a belt/gate of the area (${flight.warpPlan.targetEntityID})`);
});

test("a player on grid holds the wing 12-35 s; the log says tour->hold reason=player", { skip }, (t) => {
  const logs = [];
  const { f, flight } = patrol(t, { logs, player: { x: -20 * P.AU + 100_000, y: 0, z: 0 } });
  const pilotLog = require("../src/_secondary/livingPilotLog/livingPilotLog");
  pilotLog.resetForTests();
  const lines = [];
  const logger = require("../src/utils/logger");
  t.mock.method(logger, "info", (line) => { lines.push(String(line)); });
  tick(f, flight, P.NOW);
  const hold = holdEnd(f) - P.NOW;
  assert.ok(hold >= 12_000 && hold <= 35_000, `player hold ${hold}`);
  assert.ok(lines.some(l => /\[LivingPilot\] flight=wing .*state=tour->hold reason=player/.test(l)), lines.join("\n"));
});

test("the leash moves to where each warp lands, for police hulls only", { skip }, (t) => {
  for (const [family, moves] of [["police", true], ["hauler", false]]) {
    const { f, flight, hulls, controllers } = patrol(t, { player: farFromGate, family });
    flight.phase = "warping_across_system";
    flight.nextTransitionAtMs = P.NOW + 60_000;
    const landing = { x: 7 * P.AU, y: 3 * P.AU, z: 0 };
    hulls.forEach((h, i) => { h.position = { x: landing.x + i * 1200, y: landing.y, z: landing.z }; });
    tick(f, flight, P.NOW);
    const home = controllers.get(hulls[0].itemID).homePosition;
    assert.equal(P.distance(home, hulls[0].position) < 1, moves, `${family}: home ${JSON.stringify(home)}`);
  }
});

test("busy by traffic: 3 LU flights through the gate in 10 minutes hold the wing 12-35 s", { skip }, (t) => {
  const { f, flight } = patrol(t, { player: farFromGate });
  for (let i = 0; i < 3; i++) {
    const other = f.makeFlight(`through${i}`, { phase: "gate_dwell", currentSystemID: P.B, currentNodeIndex: 1, direction: -1 });
    f.runtime.pilots.events.emit("livingFlightArrived", { flight: other, systemID: P.B, at: P.NOW - i * 30_000, reason: "test" });
  }
  tick(f, flight, P.NOW);
  const hold = holdEnd(f) - P.NOW;
  assert.ok(hold >= 12_000 && hold <= 35_000, `traffic hold ${hold}`);
});

test("while it holds, every hull is ordered to orbit the stop, the flight flies the hull, and a fight hands it back", { skip }, (t) => {
  const npcScenePort = require("../src/space/npc/npcScenePort");
  const orders = [];
  t.mock.method(npcScenePort, "getNpcCombatPort", () => ({ orbit: (entity, id, meters) => { orders.push({ entity, id, meters }); return { success: true }; } }));
  const { f, flight, hulls } = patrol(t, { player: farFromGate, ships: 3 });
  tick(f, flight, P.NOW);
  for (let k = 1; k <= 8; k++) tick(f, flight, P.NOW + k * 1_000);
  const ordered = new Set(orders.map(o => o.entity));
  assert.equal(ordered.size, hulls.length, "every hull of the wing got an order within 8 s");
  assert.ok(orders.every(o => (o.id === P.GATE_B_TO_C || hulls.some(h => h.itemID === o.id)) && o.meters >= 2_500 && o.meters <= 5_000),
    JSON.stringify(orders.map(o => [o.id, o.meters])));
  assert.ok(hulls.every(h => h.flightTravelUntilMs > 0), "the flight flies the hull for the hold (the behaviour loop leaves it alone)");
  f.runtime.policeTour.engage(flight);
  assert.ok(hulls.every(h => !h.flightTravelUntilMs), "a marked attacker hands the hulls back to the engine");
});

test("a tour stop beside the one it holds at: the too-close refusal counts as flown, the wing goes on to dwell, not 120 s aligned", { skip }, (t) => {
  const { f, flight, hulls } = patrol(t, { player: farFromGate });
  const refusals = [];
  f.space.warpDynamicEntityToPoint = (systemID, entityID) => { refusals.push(entityID); return { success: false, errorMsg: "WARP_DISTANCE_TOO_CLOSE" }; };
  tick(f, flight, P.NOW);
  let now = holdEnd(f);
  tick(f, flight, now);
  assert.equal(flight.phase, "aligning", "the tour planned its warp");
  // the next stop is beside this one: every hull is already within a landing (5 km) of where its order sends it
  for (const order of flight.warpPlan.orders) {
    const h = hulls.find(x => x.itemID === order.entityID);
    h.position = { x: order.destinationPoint.x + 5_000, y: order.destinationPoint.y, z: order.destinationPoint.z };
  }
  const phases = [];
  for (let k = 1; k <= 12 && flight.phase !== "gate_dwell"; k++) { now += 1_000; tick(f, flight, now); phases.push(flight.phase); }
  assert.ok(refusals.length > 0, "the engine refused the warp");
  assert.equal(flight.phase, "gate_dwell", `dwelling again within 12 s, not stuck aligned (${phases})`);
  assert.ok(flight.warpPlan == null, "the plan is closed");
});

test("a wing whose hulls all carry a cloak cloaks together 5-8 s after the player arrives, stands still, and uncloaks when the dwell ends", { skip }, (t) => {
  const { f, flight, hulls } = patrol(t, { player: { x: -20 * P.AU + 100_000, y: 0, z: 0 }, ships: 3 });
  const cloakedAt = new Map(); const stops = []; let clock = P.NOW;
  f.scene.cloakEntity = (entity) => { entity.isCloaked = 2; cloakedAt.set(entity.itemID, clock); return { success: true }; };
  f.scene.uncloakEntity = (entity) => { entity.isCloaked = 0; return { success: true }; };
  const npcScenePort = require("../src/space/npc/npcScenePort");
  const orbitOrders = [];
  t.mock.method(npcScenePort, "getNpcCombatPort", () => ({ stop: (e) => { stops.push(e.itemID); }, orbit: (e, id, meters) => { orbitOrders.push({ e, meters, at: clock }); return { success: true }; } }));
  for (const h of hulls) h.fittedItems = [{ itemID: h.itemID * 10, typeID: 11370, groupID: 330 }];
  tick(f, flight, clock);
  for (let k = 1; k <= 14 && cloakedAt.size < hulls.length; k++) { clock = P.NOW + k * 1_000; tick(f, flight, clock); }
  assert.equal(cloakedAt.size, hulls.length, "every hull cloaked");
  const at = [...cloakedAt.values()];
  assert.ok(new Set(at).size === 1, "in the same pass: they go together");
  assert.ok(at[0] - P.NOW >= 5_000 && at[0] - P.NOW <= 10_000, "cloaked " + (at[0] - P.NOW) + " ms after the player was seen");
  assert.deepEqual([...new Set(stops)].sort(), hulls.map(h => h.itemID).sort(), "every hull stopped before it cloaked");
  const ordersAtCloak = orbitOrders.filter(o => o.at > at[0]).length;
  for (let k = 1; k <= 8 && clock < holdEnd(f) - 1_000; k++) { clock += 1_000; tick(f, flight, clock); }
  assert.ok(hulls.every(h => h.isCloaked > 0), "still cloaked inside the dwell");
  assert.equal(orbitOrders.filter(o => o.at > at[0]).length, ordersAtCloak, "a cloaked wing is given no orbit order");
  clock = holdEnd(f); tick(f, flight, clock);
  assert.ok(hulls.every(h => !h.isCloaked), "uncloaked when the dwell ends");
  assert.equal(flight.phase, "aligning", "then the tour carries on: a warp to its next stop, not a station or planet");
  assert.ok([BELT, P.GATE_B_FROM_A, P.GATE_B_TO_C].includes(flight.warpPlan.targetEntityID));
});

test("a hull without a cloak keeps orbiting while the hulls that carry one cloak", { skip }, (t) => {
  const { f, flight, hulls } = patrol(t, { player: { x: -20 * P.AU + 100_000, y: 0, z: 0 }, ships: 3 });
  let clock = P.NOW;
  const cloakedAt = new Map();
  f.scene.cloakEntity = (entity) => { entity.isCloaked = 2; cloakedAt.set(entity.itemID, clock); return { success: true }; };
  f.scene.uncloakEntity = (entity) => { entity.isCloaked = 0; return { success: true }; };
  const npcScenePort = require("../src/space/npc/npcScenePort");
  const orbits = [];
  t.mock.method(npcScenePort, "getNpcCombatPort", () => ({ stop() {}, orbit: (e) => { orbits.push({ e, at: clock }); return { success: true }; } }));
  hulls.forEach((h, i) => { h.fittedItems = i === 1 ? [] : [{ itemID: h.itemID * 10, typeID: 11370, groupID: 330 }]; });
  tick(f, flight, clock);
  for (let k = 1; k <= 14 && cloakedAt.size < 2; k++) { clock = P.NOW + k * 1_000; tick(f, flight, clock); }
  assert.deepEqual([...cloakedAt.keys()].sort(), [hulls[0].itemID, hulls[2].itemID].sort(), "only the cloak-fitted hulls cloak");
  assert.ok(hulls[0].isCloaked > 0 && hulls[2].isCloaked > 0 && !hulls[1].isCloaked, "the cloak-less hull is not cloaked");
  for (let k = 1; k <= 8; k++) { clock += 1_000; tick(f, flight, clock); }
  assert.ok(orbits.some(o => o.e === hulls[1]), "the hull without a cloak keeps orbiting");
  for (const h of [hulls[0], hulls[2]]) {
    assert.ok(!orbits.some(o => o.e === h && o.at >= cloakedAt.get(h.itemID)), "a cloaked hull is given no orbit once cloaked");
  }
});

test("a whole tour: stops, holds, then the jump; no field is added to the saved flight", { skip }, (t) => {
  const { f, flight, hulls } = patrol(t, { player: farFromGate });
  const keys = Object.keys(flight).sort().join();
  const visited = [];
  let now = P.NOW;
  for (let i = 0; i < 200 && flight.currentSystemID === P.B; i++) {
    tick(f, flight, now);
    if (flight.phase === "aligning") visited.push(flight.warpPlan.targetEntityID);
    if (flight.phase === "aligning" || flight.phase === "warping_across_system") {
      // no warp physics in this fixture: land the wing at the target and clear the plan
      flight.warpPlan = null; flight.phase = "warping_across_system";
      for (const h of hulls) { h.mode = "STOP"; f.scene.queuedWarps.delete(h); }
    }
    now = Math.max(now + 1_000, flight.phase === "gate_dwell" ? Math.min(flight.nextTransitionAtMs, now + 30_000) : now);
  }
  assert.equal(flight.currentSystemID, P.C, "the patrol jumped on at the end");
  assert.ok(visited.length >= 2 && visited.length <= 4, `stops ${visited}`);
  assert.equal(visited.at(-1), P.GATE_B_TO_C, "the last stop is the outgoing gate");
  assert.deepEqual(Object.keys(flight).filter(k => /tour|hold|stop|watch/i.test(k) && !keys.split(",").includes(k)), [], "no tour field on the saved flight");
});

test("a virtual patrol is never entered by the tour", { skip }, (t) => {
  const { f, flight } = patrol(t, { player: farFromGate });
  const virtual = f.makeFlight("virtualwing", { family: "police", phase: "virtual_crossing", currentSystemID: P.A, currentNodeIndex: 0 });
  const before = JSON.stringify(virtual);
  tick(f, flight, P.NOW);
  assert.equal(JSON.stringify(virtual), before);
});

test("work count: 1,500 virtual police flights tick with zero tour visits; one physical wing costs one visit per dwell expiry", { skip }, (t) => {
  const { f, flight } = patrol(t, { player: farFromGate });
  const counters = f.runtime.policeTour._testing.counters;
  for (let i = 0; i < 1500; i++) f.makeFlight(`v${i}`, { family: "police", phase: "virtual_crossing", currentSystemID: P.A, currentNodeIndex: 0, ships: 1 });
  f.runtime.machines.rebuildFlightSchedule?.(P.NOW);
  for (const vf of f.flights.slice(1, 400)) f.runtime.machines.tickVirtual(f.space, f.route, vf, P.NOW + 1_000);
  assert.equal(counters.dwell, 0, "virtual patrols never reach the tour");
  tick(f, flight, P.NOW);
  assert.equal(counters.dwell, 1);
  tick(f, flight, P.NOW + 1_000);   // holding: the tour is asked again only on its own wakes (at most WAKE_MS apart)
  assert.ok(counters.dwell <= 2);
  assert.equal(f.runtime.policeTour._testing.tourSize(), 1);
});

// PR #406 patch FIX 1: a tour cloak must never outlive the hold. A cloaked hull cannot lock (targeting SOURCE_CLOAKED) and the
// tour's mode-2 cloak has no proximity decloak, so every exit the tour does not run itself must still lift it.
const shipCloak = require("../src/space/runtime/shipCloak");
function cloakedHoldingWing(t, { controllers: extra } = {}) {
  const w = patrol(t, { player: { x: -20 * P.AU + 100_000, y: 0, z: 0 }, ships: 3 });
  const { f, flight, hulls } = w;
  f.scene.cloakEntity = (entity) => { entity.isCloaked = 2; return { success: true }; };
  f.scene.uncloakEntity = (entity) => { entity.isCloaked = 0; return { success: true }; };
  const npcScenePort = require("../src/space/npc/npcScenePort");
  t.mock.method(npcScenePort, "getNpcCombatPort", () => ({ stop() {}, orbit: () => ({ success: true }) }));
  for (const h of hulls) h.fittedItems = [{ itemID: h.itemID * 10, typeID: 11370, groupID: 330 }];
  let clock = P.NOW;
  tick(f, flight, clock);
  for (let k = 1; k <= 14 && !hulls.every(h => shipCloak.isEntityCloaked(h)); k++) { clock = P.NOW + k * 1_000; tick(f, flight, clock); }
  assert.ok(hulls.every(h => shipCloak.isEntityCloaked(h)), "setup: every hull cloaked inside the hold");
  assert.equal(f.runtime.policeTour.holding("wing"), true, "setup: the wing holds");
  return { ...w, clock };
}

test("R-C1: a help call on a holding wing uncloaks every tour-cloaked hull within one flight tick, so the wing can lock", { skip }, (t) => {
  const { f, flight, hulls, clock } = cloakedHoldingWing(t);
  flight.securityAssignment = { ownerID: "protection:test", kind: "security_response", flightIDs: [flight.flightID],
    startedAtMs: clock, startedSystemID: P.B, preventive: false, coveredPower: 1 };
  // the call moves the wing onto a mission journey: from here the journey mover ticks it, never the gate dwell / tour
  const assigned = f.runtime.journeys.assign(flight.flightID, { ownerID: "protection:test", kind: "security_response",
    destination: { systemID: P.B, anchorID: P.GATE_B_FROM_A } }, clock);
  assert.equal(assigned.success, true, `setup: assign ${assigned.errorMsg}`);
  assert.ok(flight.missionJourney, "setup: the wing is on the call's journey");
  flight.nextTransitionAtMs = clock;
  f.runtime.machines.runScheduledFlights(f.space, clock + 1_000);
  assert.ok(hulls.every(h => !shipCloak.isEntityCloaked(h)), "no hull of a called wing stays cloaked (a cloaked hull cannot lock)");
  assert.ok(hulls.every(h => !h.luTourCloaked), "no tour-cloak marker left on a hull");
  assert.equal(f.runtime.policeTour.holding("wing"), false, "the call ends the hold");
});

test("R-C2: a combat pin on a holding wing uncloaks its tour-cloaked hulls, so the mates fight", { skip }, (t) => {
  const { f, flight, hulls, controllers, clock } = cloakedHoldingWing(t);
  // a hull was shot: the aggression grace pins the whole flight (scene clock of the fixture is P.NOW)
  controllers.get(hulls[0].itemID).lastAggressedAtMs = P.NOW;
  flight.nextTransitionAtMs = clock;
  tick(f, flight, clock + 1_000);
  assert.ok(flight.combatPinnedSinceMs > 0, "setup: the flight is pinned by combat");
  assert.ok(hulls.every(h => !shipCloak.isEntityCloaked(h)), "every mate uncloaks for the fight");
  assert.equal(f.runtime.policeTour.holding("wing"), false, "the fight ends the hold");
  assert.ok(hulls.every(h => !h.flightTravelUntilMs), "the hulls are the behaviour loop's again");
});

test("R-C3: a tour reset (state replace) leaves no tour-cloaked hull after the next flight tick", { skip }, (t) => {
  const { f, flight, hulls, clock } = cloakedHoldingWing(t);
  f.runtime.policeTour.reset();
  flight.nextTransitionAtMs = clock;
  f.runtime.machines.runScheduledFlights(f.space, clock + 1_000);
  assert.ok(hulls.every(h => !shipCloak.isEntityCloaked(h)), "the safety net lifts a cloak the tour forgot");
  assert.ok(hulls.every(h => !h.luTourCloaked));
});

// PR #406 patch FIX 2: WARP_DISTANCE_TOO_CLOSE counts as flown only when the hull is already where the order sends it (15 km).
function alignedFlight(t, { family, offsetMeters }) {
  const { f, flight, hulls } = patrol(t, { player: farFromGate, family });
  const target = P.GATES[P.GATE_B_TO_C];
  const destinationPoint = { x: target.position.x + 2_500, y: target.position.y, z: target.position.z };
  hulls.forEach((h, i) => { h.position = { x: destinationPoint.x + offsetMeters + i * 500, y: destinationPoint.y, z: destinationPoint.z }; });
  flight.phase = "aligning";
  flight.nextTransitionAtMs = P.NOW + 120_000;
  flight.warpPlan = { targetEntityID: P.GATE_B_TO_C, finalPhase: "warping_across_system",
    orders: hulls.map(h => ({ entityID: h.itemID, destinationPoint, issueAtMs: P.NOW - 1 })) };
  const refusals = [];
  f.space.warpDynamicEntityToPoint = (systemID, entityID) => { refusals.push(entityID); return { success: false, errorMsg: "WARP_DISTANCE_TOO_CLOSE" }; };
  return { f, flight, hulls, refusals };
}

test("FIX 2: a too-close refusal with the hull beside its destination (< 15 km) counts as flown", { skip }, (t) => {
  const { f, flight, refusals } = alignedFlight(t, { family: "police", offsetMeters: 5_000 });
  tick(f, flight, P.NOW);
  assert.ok(refusals.length > 0, "the engine refused the warp");
  assert.equal(flight.warpPlan, null, "the plan is closed");
  assert.equal(flight.phase, "warping_across_system", "it is there: the flight goes on as landed");
});

test("FIX 2 control: a hauler 80 km from its gate refused as too close is NOT flown; it waits out the timeout and replans as before", { skip }, (t) => {
  const { f, flight, refusals } = alignedFlight(t, { family: "hauler", offsetMeters: 80_000 });
  const plan = flight.warpPlan;
  tick(f, flight, P.NOW);
  assert.ok(refusals.length > 0, "the engine refused the warp");
  assert.equal(flight.phase, "aligning", "not counted as flown: it is not at its gate");
  assert.equal(flight.warpPlan, plan, "the same plan is still open");
  assert.ok(plan.orders.every(o => !(o.issuedAtMs > 0)), "no order marked flown");
  tick(f, flight, P.NOW + 120_000);
  assert.equal(flight.phase, "aligning");
  assert.notEqual(flight.warpPlan, plan, "the warp timeout replans from where it is (unchanged path)");
});
