"use strict";
// The dev staging behind the real-presence Gridcheck scenarios (/population stage ...).
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = !reference.available && reference.reason;
const P = require("./helpers/presenceWorld");

test("staged crossings sit 60% through their leg and are found in warp by the observed lane", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flights = [f.makeFlight("s1", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 }),
    f.makeFlight("s2", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 })];
  f.install();
  f.scene.sessions.clear();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 5, 60, P.NOW);
  assert.equal(staged.length, 2, "only flights that have a crossing leg here are staged");
  for (const flight of flights) {
    assert.equal(flight.currentSystemID, P.B);
    assert.equal(flight.phase, "virtual_crossing");
    assert.ok(flight.virtualTravel.startedAtMs < P.NOW);
  }
  f.scene.sessions.set(1, f.player.session);
  // Both flights must be placed in this one pass. The wall-clock spawn budget (8 ms) would let the
  // second spawn wait on a loaded machine; the budget has its own cases in livingPresenceWorkCount (#343).
  f.runtime._testing.setPresenceSpawnBudgetMs(1e9);
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  f.runtime.machines.runScheduledFlights(f.space, P.NOW);
  assert.ok(flights.every((flight) => flight.materialized), "placed by the player-entered sweep");
  assert.ok(f.ingresses.length > 0 || flights.every((flight) => flight.phase === "gate_arrival"), "mid-leg, not popped at the gate");
});

test("a parked flight sits landed at its outgoing gate for two minutes", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("p1", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 99, P.NOW, true);
  assert.deepEqual(staged, ["p1"]);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.phase, "gate_dwell");
  assert.ok(flight.nextTransitionAtMs >= P.NOW + 119_000);
  const hull = f.entities.get(flight.entityIDs[0]);
  assert.ok(P.distance(hull.position, P.GATES[P.GATE_B_TO_C].position) < 100_000);
});

test("a parked flight can be limited to the gate beside the caller and held for a chosen time", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("p2", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  // Its outgoing gate is GATE_B_TO_C: asking for the other gate stages nothing.
  assert.deepEqual(f.runtime.stageFlightsForPresence(f.space, P.B, 1, 99, P.NOW, true, { gateID: P.GATE_B_FROM_A }), []);
  assert.equal(flight.materialized, false);
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 99, P.NOW, true,
    { gateID: P.GATE_B_TO_C, parkSeconds: 20 });
  assert.deepEqual(staged, ["p2"]);
  assert.equal(flight.phase, "gate_dwell");
  assert.ok(flight.nextTransitionAtMs >= P.NOW + 19_000 && flight.nextTransitionAtMs <= P.NOW + 21_000);
});

// B2 (base-fix, 30 Oct 2026): a real world keeps ~70% of its flights docked, so the in-flight pool
// rarely crosses a given system. The hook launches a docked network flight onto the crossing, and
// answers why when it stages fewer than asked.
test("a docked flight whose route passes the system is launched onto the crossing when no in-flight one is there", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("d1", { phase: "docked", currentSystemID: P.A, nextTransitionAtMs: P.NOW + 600_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 3, 60, P.NOW);
  assert.deepEqual([...staged], ["d1"]);
  assert.deepEqual(staged.launchedFromDock, ["d1"]);
  assert.equal(flight.currentSystemID, P.B);
  assert.equal(flight.phase, "virtual_crossing");
  assert.ok(flight.virtualTravel.startedAtMs < P.NOW);
});

test("in-flight flights are staged before docked ones", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const docked = f.makeFlight("d2", { phase: "docked", nextTransitionAtMs: P.NOW + 600_000 });
  const flying = f.makeFlight("v2", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 60, P.NOW);
  assert.deepEqual([...staged], ["v2"]);
  assert.equal(docked.phase, "docked");
  assert.equal(flying.phase, "virtual_crossing");
});

test("docked flights with a freight job or mining work stay docked, and virtualOnly keeps every flight docked", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const job = f.makeFlight("d3", { phase: "docked", freightJobID: "job-1" });
  const miner = f.makeFlight("d4", { phase: "docked", miningManifest: { cargo: [] } });
  const plain = f.makeFlight("d5", { phase: "docked" });
  f.install();
  const none = f.runtime.stageFlightsForPresence(f.space, P.B, 3, 60, P.NOW, false, { virtualOnly: true });
  assert.equal(none.length, 0);
  assert.equal(none.rejected["docked-virtual-only"], 3);
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 3, 60, P.NOW);
  assert.deepEqual([...staged], ["d5"]);
  assert.equal(staged.rejected["docked-job-or-mining-flight"], 2);
  assert.equal(job.phase, "docked");
  assert.equal(miner.phase, "docked");
  assert.equal(plain.phase, "virtual_crossing");
});

test("staging 0 answers why: counts per rejection reason", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.makeFlight("r1", { phase: "virtual_departure", currentSystemID: P.A });
  f.makeFlight("r2", { phase: "virtual_departure", currentSystemID: P.A });
  f.makeFlight("r3", { phase: "docked" });
  f.makeFlight("r4", { phase: "docked", missionJourney: { legs: [] } });
  f.makeFlight("r5", { phase: "virtual_departure", roamingGroupID: "g1" });
  f.makeFlight("r6", { phase: "virtual_departure", routeID: "no-such-route" });
  f.makeFlight("r7", { phase: "gate_dwell", materialized: false });
  f.install();
  // The route is A -> B -> C. A is a route end; 30009999 is on no route at all.
  const atEnd = f.runtime.stageFlightsForPresence(f.space, P.A, 5, 60, P.NOW);
  assert.equal(atEnd.length, 0);
  assert.equal(atEnd.rejected["system-is-route-end"], 3);
  assert.equal(atEnd.rejected["mission-journey"], 1);
  assert.equal(atEnd.rejected["roaming-group"], 1);
  assert.equal(atEnd.rejected["route-unknown"], 1);
  assert.equal(atEnd.rejected["phase-gate_dwell"], 1);
  const elsewhere = f.runtime.stageFlightsForPresence(f.space, 30009999, 5, 60, P.NOW);
  assert.equal(elsewhere.length, 0);
  assert.equal(elsewhere.rejected["system-not-on-route"], 3);
  assert.equal(JSON.stringify([...elsewhere]), "[]");
  assert.equal(Object.keys(elsewhere).includes("rejected"), false, "the reasons are not an enumerable field");
});

// base-fix2 (31 Oct 2026): the follower scenarios need the flights at the gate the player is beside.
test("busiestGate parks the flights at the gate most eligible flights leave by and names it", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const one = f.makeFlight("b1", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  const two = f.makeFlight("b2", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  // Going the other way (C -> B -> A): its outgoing gate in B is the one leading back to A.
  const back = f.makeFlight("b3", { phase: "virtual_departure", direction: -1, currentSystemID: P.C,
    currentNodeIndex: 2, nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 5, 99, P.NOW, true, { busiestGate: true });
  assert.equal(staged.gateID, P.GATE_B_TO_C, "two flights leave by B->C, one by B->A");
  assert.deepEqual([...staged].sort(), ["b1", "b2"]);
  assert.equal(one.phase, "gate_dwell");
  assert.equal(two.phase, "gate_dwell");
  assert.equal(back.materialized, false, "the flight leaving by the other gate is left alone");
  assert.deepEqual({ ...staged.gateCounts }, { [P.GATE_B_TO_C]: 2, [P.GATE_B_FROM_A]: 1 });
});

test("busiestGate with nothing eligible stages 0 and names no gate", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.makeFlight("b4", { phase: "virtual_departure" });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, 30009999, 2, 99, P.NOW, true, { busiestGate: true });
  assert.equal(staged.length, 0);
  assert.equal(staged.gateID, 0);
});

test("remainingSeconds leaves that much of the crossing and reports each", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("c1", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, false, { remainingSeconds: 5 });
  assert.deepEqual([...staged], ["c1"]);
  const [crossing] = staged.crossings;
  assert.equal(crossing.flightID, "c1");
  assert.equal(crossing.remainingMs, 5_000);
  assert.ok(crossing.durationMs >= 5_000);
  assert.equal(flight.virtualTravel.arrivesAtMs - P.NOW, 5_000);
});

test("a crossing shorter than the seconds asked is not staged and the flight is left as it was", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("c2", { phase: "docked", currentSystemID: P.A, nextTransitionAtMs: P.NOW + 600_000 });
  const flying = f.makeFlight("c3", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const before = JSON.stringify({ phase: flight.phase, node: flight.currentNodeIndex, system: flight.currentSystemID,
    next: flight.nextTransitionAtMs, travel: flight.virtualTravel });
  const beforeFlying = JSON.stringify({ phase: flying.phase, node: flying.currentNodeIndex, system: flying.currentSystemID,
    next: flying.nextTransitionAtMs, travel: flying.virtualTravel });
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 2, 0, P.NOW, false, { remainingSeconds: 1_000_000 });
  assert.equal(staged.length, 0);
  assert.equal(staged.rejected["crossing-too-short"], 2);
  assert.deepEqual(staged.launchedFromDock, []);
  assert.equal(JSON.stringify({ phase: flight.phase, node: flight.currentNodeIndex, system: flight.currentSystemID,
    next: flight.nextTransitionAtMs, travel: flight.virtualTravel }), before);
  assert.equal(JSON.stringify({ phase: flying.phase, node: flying.currentNodeIndex, system: flying.currentSystemID,
    next: flying.nextTransitionAtMs, travel: flying.virtualTravel }), beforeFlying);
});

// stage-arrive (1 Nov 2026): `/population stage arrive N S [busiest|gateID]` jumps flights whose route ENTERS the
// system through an incoming gate in, now, by the REAL jump-in (placeJumpInHulls): cloak, jumpIn, LivingArrival
// jump-in, gateArrival record, held S seconds. It does not wait for the due queue.
test("arrive jumps the flight in through the incoming gate by the real jump-in: cloaked, LivingArrival jump-in, gateArrival record, held S", { skip }, (t) => {
  const logs = [];
  const f = P.createPresenceWorld(t, { logs });
  const flight = f.makeFlight("a1", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  // No rebuildFlightSchedule, no sweep: nothing but the staging call places the flight.
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true,
    { arrive: true, gateID: P.GATE_B_FROM_A, parkSeconds: 30 });
  assert.deepEqual([...staged], ["a1"], JSON.stringify(staged.rejected));
  assert.equal(staged.gateID, P.GATE_B_FROM_A);
  assert.equal(flight.materialized, true, flight.lastError);
  assert.equal(flight.currentSystemID, P.B);
  assert.equal(flight.phase, "gate_arrival");
  assert.ok(flight.nextTransitionAtMs >= P.NOW + 29_000 && flight.nextTransitionAtMs <= P.NOW + 31_000, "held for the asked seconds");
  assert.equal(f.jumpIns.length, 1, "one real jump-in call");
  assert.equal(f.jumpIns[0].gateID, P.GATE_B_FROM_A);
  assert.deepEqual(f.jumpIns[0].entityIDs, flight.entityIDs);
  assert.equal(f.jumpIns[0].cloakMs, require("../src/space/npc/ambientTraffic/livingPresence").JUMP_IN_CLOAK_MS, "the full jump-in cloak");
  assert.ok(logs.some((line) => new RegExp(`\\[LivingArrival\\] flight=a1 system=${P.B} at=gate reason=jump-in`).test(line)), logs.join(" | "));
  const arrival = flight.gateArrival;
  assert.ok(arrival, "gateArrival record");
  assert.equal(arrival.gateID, P.GATE_B_FROM_A);
  assert.equal(arrival.fromSystemID, P.A);
  assert.equal(arrival.arrivedAtMs, P.NOW);
  assert.ok(arrival.cloakUntilMs > P.NOW);
  assert.equal(staged.arrivals.length, 1);
  assert.deepEqual(staged.arrivals[0], { flightID: "a1", gateID: P.GATE_B_FROM_A, fromSystemID: P.A, holdSeconds: 30, family: "hauler", shipIDs: flight.entityIDs });
  for (const id of flight.entityIDs) {
    const hull = f.entities.get(id);
    assert.ok(P.distance(hull.position, P.GATES[P.GATE_B_FROM_A].position) >= 12_000, "placed off the incoming gate");
    assert.equal(hull.mode, "STOP");
  }
});

test("arrive without a gate takes the busiest incoming gate; flights already coming in by it go first; the others are left alone", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const one = f.makeFlight("a2", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  const two = f.makeFlight("a3", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  // C -> B -> A comes in by the gate B->C (the gate leading back to C).
  const back = f.makeFlight("a4", { phase: "virtual_departure", direction: -1, currentSystemID: P.C, currentNodeIndex: 2,
    nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 2, 0, P.NOW, true, { arrive: true, busiestGate: true, parkSeconds: 20 });
  assert.equal(staged.gateID, P.GATE_B_FROM_A, "two come in from A, one from C");
  assert.deepEqual([...staged].sort(), ["a2", "a3"]);
  assert.deepEqual({ ...staged.gateCounts }, { [P.GATE_B_FROM_A]: 2, [P.GATE_B_TO_C]: 1 });
  assert.equal(one.phase, "gate_arrival");
  assert.equal(two.phase, "gate_arrival");
  assert.equal(back.materialized, false);
  assert.equal(back.phase, "virtual_departure");
  assert.equal(back.direction, -1, "an unstaged flight is not touched");
});

test("arrive turns a flight round when it is the only way to come in by the asked gate, and launches a docked one", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("a5", { phase: "docked", currentSystemID: P.A, nextTransitionAtMs: P.NOW + 600_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true, { arrive: true, gateID: P.GATE_B_TO_C, parkSeconds: 20 });
  assert.deepEqual([...staged], ["a5"], JSON.stringify(staged.rejected));
  assert.deepEqual(staged.launchedFromDock, ["a5"]);
  assert.equal(flight.direction, -1, "now flying C -> B -> A");
  assert.equal(flight.gateArrival.gateID, P.GATE_B_TO_C);
  assert.equal(flight.gateArrival.fromSystemID, P.C);
  assert.equal(f.jumpIns[0].gateID, P.GATE_B_TO_C);
});

test("arrive: a gate no flight comes in by stages 0 and says why; exclusions and the missing observer are named", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.makeFlight("a6", { phase: "virtual_departure" });
  f.makeFlight("a7", { phase: "docked", freightJobID: "job-1" });
  f.makeFlight("a8", { phase: "virtual_departure", routeID: "no-such-route" });
  f.install();
  const none = f.runtime.stageFlightsForPresence(f.space, P.B, 3, 0, P.NOW, true, { arrive: true, gateID: 99 });
  assert.equal(none.length, 0);
  assert.equal(none.rejected["other-incoming-gate"], 1);
  assert.equal(none.rejected["docked-job-or-mining-flight"], 1);
  assert.equal(none.rejected["route-unknown"], 1);
  assert.deepEqual({ ...none.gateCounts }, { [P.GATE_B_FROM_A]: 1 });
  f.scene.sessions.clear();
  const unobserved = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true, { arrive: true });
  assert.equal(unobserved.length, 0);
  assert.equal(unobserved.rejected["no-observed-scene"], 1);
});

test("arrive: a refused jump-in rejects that flight and restores it exactly", { skip }, (t) => {
  const f = P.createPresenceWorld(t, { livingGateTravel: { jumpIn: () => ({ placed: [], cloakUntilMs: 0 }), breakCloak() {} } });
  const flight = f.makeFlight("a9", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const before = JSON.stringify({ phase: flight.phase, node: flight.currentNodeIndex, system: flight.currentSystemID,
    direction: flight.direction, next: flight.nextTransitionAtMs, travel: flight.virtualTravel, reason: flight.lastTransitionReason });
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true, { arrive: true, gateID: P.GATE_B_FROM_A });
  assert.equal(staged.length, 0);
  assert.equal(staged.rejected["arrive-placement-failed"], 1);
  assert.equal(flight.materialized === true, false);
  assert.equal(JSON.stringify({ phase: flight.phase, node: flight.currentNodeIndex, system: flight.currentSystemID,
    direction: flight.direction, next: flight.nextTransitionAtMs, travel: flight.virtualTravel, reason: flight.lastTransitionReason }), before);
});

// stage-arrive: faction=empire|pirate|<factionID> for every stage mode.
test("the faction filter picks only matching flights (empire | pirate | a factionID) in arrive and gate modes", { skip }, (t) => {
  const make = () => {
    const f = P.createPresenceWorld(t);
    const empire = f.makeFlight("e1", { phase: "virtual_departure", homeFactionID: 500004, nextTransitionAtMs: P.NOW + 60_000 });
    const pirate = f.makeFlight("p1", { phase: "virtual_departure", homeFactionID: 500011, nextTransitionAtMs: P.NOW + 60_000 });
    f.install();
    return { f, empire, pirate };
  };
  const arrive = (f, faction) => f.runtime.stageFlightsForPresence(f.space, P.B, 5, 0, P.NOW, true,
    { arrive: true, gateID: P.GATE_B_FROM_A, parkSeconds: 20, faction });
  let w = make();
  let staged = arrive(w.f, "pirate");
  assert.deepEqual([...staged], ["p1"]);
  assert.equal(staged.rejected["faction-filter"], 1);
  assert.equal(w.empire.materialized, false);
  w = make();
  staged = arrive(w.f, "empire");
  assert.deepEqual([...staged], ["e1"]);
  w = make();
  staged = arrive(w.f, 500011);
  assert.deepEqual([...staged], ["p1"]);
  w = make();
  assert.equal(arrive(w.f, 500001).length, 0, "no flight of that faction");
  w = make();
  staged = w.f.runtime.stageFlightsForPresence(w.f.space, P.B, 5, 99, P.NOW, true, { gateID: P.GATE_B_TO_C, parkSeconds: 20, faction: "empire" });
  assert.deepEqual([...staged], ["e1"], "gate mode");
  assert.equal(staged.rejected["faction-filter"], 1);
  w = make();
  staged = w.f.runtime.stageFlightsForPresence(w.f.space, P.B, 5, 60, P.NOW, false, { faction: "pirate" });
  assert.deepEqual([...staged], ["p1"], "crossing mode");
  w = make();
  staged = w.f.runtime.stageFlightsForPresence(w.f.space, P.B, 5, 99, P.NOW, true, { gateID: P.GATE_B_TO_C, parkSeconds: 20 });
  assert.equal(staged.length, 2, "no filter: both");
});

test("a flight without homeFactionID is judged by its first pilot's faction", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  f.makeFlight("p2", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });   // pilots fly for 500011 (a pirate faction)
  f.install();
  assert.equal(f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true, { arrive: true, gateID: P.GATE_B_FROM_A, faction: "empire" }).length, 0);
  assert.equal(f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true, { arrive: true, gateID: P.GATE_B_FROM_A, faction: "pirate" }).length, 1);
});

test("an arrived flight stays on the grid for the whole hold, then plans its own next warp", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  const flight = f.makeFlight("a10", { phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true, { arrive: true, gateID: P.GATE_B_FROM_A, parkSeconds: 40 });
  f.runtime.machines.rebuildFlightSchedule(P.NOW);
  for (const at of [P.NOW + 10_000, P.NOW + 25_000, P.NOW + 38_000]) {
    f.runtime.machines.runScheduledFlights(f.space, at);
    assert.equal(flight.materialized, true, `on the grid at +${(at - P.NOW) / 1000}s`);
    assert.equal(flight.phase, "gate_arrival", `held at +${(at - P.NOW) / 1000}s`);
  }
  f.runtime.machines.runScheduledFlights(f.space, P.NOW + 45_000);
  assert.equal(flight.phase, "aligning", "after the hold it plans its warp");
  assert.equal(flight.warpPlan.finalPhase, "warping_across_system");
});

// LU Logic must-fix: family=<hauler|convoy|police|...> filter on every stage mode.
test("arrive 1 family=hauler stages the hauler when a police flight is also eligible; the reply data names the family", { skip }, (t) => {
  const f = P.createPresenceWorld(t);
  // The police flight sorts first (lower id) and is just as eligible.
  const police = f.makeFlight("a0-police", { family: "police", phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  const hauler = f.makeFlight("a1-hauler", { family: "hauler", phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
  f.install();
  const staged = f.runtime.stageFlightsForPresence(f.space, P.B, 1, 0, P.NOW, true,
    { arrive: true, gateID: P.GATE_B_FROM_A, parkSeconds: 20, family: "hauler" });
  assert.deepEqual([...staged], ["a1-hauler"], JSON.stringify(staged.rejected));
  assert.equal(staged.rejected["family-filter"], 1);
  assert.equal(staged.arrivals[0].family, "hauler");
  assert.equal(police.materialized === true, false, "the police flight is left alone");
  assert.equal(hauler.phase, "gate_arrival");
});

test("the family filter also applies to gate and crossing staging", { skip }, (t) => {
  const make = () => {
    const f = P.createPresenceWorld(t);
    f.makeFlight("g1", { family: "police", phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
    f.makeFlight("g2", { family: "hauler", phase: "virtual_departure", nextTransitionAtMs: P.NOW + 60_000 });
    f.install();
    return f;
  };
  let f = make();
  let staged = f.runtime.stageFlightsForPresence(f.space, P.B, 5, 99, P.NOW, true, { gateID: P.GATE_B_TO_C, parkSeconds: 20, family: "police" });
  assert.deepEqual([...staged], ["g1"]);
  assert.equal(staged.rejected["family-filter"], 1);
  f = make();
  staged = f.runtime.stageFlightsForPresence(f.space, P.B, 5, 60, P.NOW, false, { family: "hauler" });
  assert.deepEqual([...staged], ["g2"]);
});
