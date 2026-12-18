"use strict";
const test = require("node:test"), assert = require("node:assert/strict");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const { createLivingCapsuleerGroups } = require("../src/space/npc/ambientTraffic/livingCapsuleerGroups");
const salvageFleet = require("../src/space/npc/ambientTraffic/livingSalvageFleet");

// Real journeys and real group recovery on a line of systems 1-2-3-4, with a
// station in every system. Only the world and the space scene are stubs.
const TASKS = {
  salvage: { ownerID: "salvage:site-1", kind: "salvage", roles: ["salvager", "escort"], flight: {} },
  lowsec: { ownerID: "expedition:op-1", kind: "lowsec_expedition", roles: ["miner", "escort"],
    flight: { family: "miner", lowsecExpedition: { ownerID: "expedition:op-1", escortFlightID: "cover" } } },
  ice: { ownerID: "ice:op-1", kind: "known_space_ice", roles: ["ice_miner", "escort"],
    flight: { family: "miner", knownSpaceIceExpedition: { ownerID: "ice:op-1" } } },
  gas: { ownerID: "gas:op-1", kind: "known_space_gas", roles: ["miner", "escort"],
    flight: { family: "miner", gasExpedition: { ownerID: "gas:op-1" } } },
};
function fixture(task, ports = {}) {
  const pilots = task.roles.map((role, i) => ({ actorID: `p${i}`, role, flightID: "f", stockDrawn: true }));
  const flight = { flightID: "f", actorIDs: pilots.map(p => p.actorID), riskBand: "lowsec", routeID: "r",
    currentSystemID: 2, currentNodeIndex: 1, direction: 1, homeSystemID: 1, homeStationID: 100,
    phase: "virtual_transit", entityIDs: [], nextTransitionAtMs: 0, ...structuredClone(task.flight) };
  const state = { createdAtMs: 1, flights: { f: flight } }, records = {};
  const anchor = (s, id = s * 100) => ({ itemID: id, stationID: id, systemID: s, kind: "station",
    position: { x: s * 1e6, y: 0, z: 0 } });
  const journeys = createMissionJourneys({
    getFlight: id => state.flights[id], getRoute: () => ({ systemIDs: [1, 2, 3, 4] }), getSpaceRuntime: () => ({}),
    getPath: (s, t) => Array.from({ length: Math.abs(t - s) + 1 }, (_, i) => s + i * Math.sign(t - s)),
    getGate: (s, t) => Math.abs(s - t) === 1 ? { ...anchor(s, s * 10 + t), kind: "stargate" } : null,
    getAnchor: (s, id) => Number(id) === s * 100 ? anchor(s) : null,
    getHomeAnchor: () => anchor(1), getOrigin: f => anchor(f.currentSystemID), liveOrigin: () => null,
    sync() {}, mark() {}, schedule() {}, detachRoaming() {}, capture() {}, resume() {}, recordLosses() {},
    estimate: () => 100, transitMs: () => 50, cleanup: f => { f.materialized = false; f.entityIDs = []; },
    observed: () => false, spawn: () => false, pinned: () => false, landed: () => true,
    nearTarget: () => false, approach: () => false, warp: () => false, tickWarp: () => false,
  });
  const groups = createLivingCapsuleerGroups({ state: () => state, journeys, runtime: () => ({}),
    storage: { list: () => structuredClone(records), put: (_c, id, row) => { records[id] = structuredClone(row); return structuredClone(row); } },
    actors: () => pilots, crew: () => pilots, freightOrigin: () => 100,
    world: { getStationByID: id => id % 100 === 0 ? { stationID: id, solarSystemID: id / 100 } : null,
      getStationsForSystem: s => [{ stationID: s * 100 }], getStargatesForSystem: () => [] },
    mark() {}, sync() {}, checkpoint: () => true, cleanup: f => { f.materialized = false; f.entityIDs = []; },
    route: () => ({ systemIDs: [1, 2, 3, 4] }), cancelTask: () => true, finishTask: () => true, ...ports });
  const original = { ownerID: task.ownerID, kind: task.kind, status: "outbound", casualties: [], hulls: {},
    destination: { systemID: 3, anchorID: 300 }, home: { systemID: 1, anchorID: 100, nodeIndex: 0, direction: 1, phase: "docked" } };
  const run = (from, to, done) => { for (let now = from; now <= to; now += 50) { groups.tick(now);
    if (flight.missionJourney) journeys.tick({}, flight, now); if (done()) return now; } return to; };
  return { pilots, flight, state, journeys, groups, original, run };
}
// The escort dies while the task's journey is active; that journey then ends
// before the survivors move, so fallback flies the record's own crew_recovery leg.
function fallBackAndReinforce(f) {
  const [, escort] = f.pilots;
  f.flight.missionJourney = structuredClone(f.original);
  escort.capsuleerRecovery = { phase: "home" };
  assert.ok(f.groups.casualty(f.flight, { lossID: "death" }, 0));
  f.flight.missionJourney = null;
  let now = f.run(0, 20000, () => f.groups.get(f.flight).phase === "waiting");
  assert.equal(f.groups.get(f.flight).phase, "waiting");
  assert.equal(f.flight.missionJourney.kind, "crew_recovery");
  delete escort.capsuleerRecovery;
  f.groups.wake(f.flight, now += 50);
  now = f.run(now, now + 20000, () => f.groups.get(f.flight).phase === "complete" &&
    f.flight.missionJourney?.status === "arrived");
  return now;
}
for (const [name, task] of Object.entries(TASKS)) {
  test(`a reinforced ${name} group hands its journey back to the original task owner`, () => {
    const f = fixture(task); const now = fallBackAndReinforce(f);
    const j = f.flight.missionJourney;
    assert.equal(f.groups.get(f.flight).outcome, "reinforced");
    assert.deepEqual([j.ownerID, j.kind, j.status, f.flight.currentSystemID], [task.ownerID, task.kind, "arrived", 3]);
    assert.deepEqual(j.destination, { systemID: 3, anchorID: 300 });
    assert.deepEqual(j.home, f.original.home);
    // Owners match on the journey's ownerID: only the original owner may send it home.
    assert.equal(f.journeys.returnHome("f", f.groups.get(f.flight).id, now).success, false);
    assert.equal(f.journeys.returnHome("f", task.ownerID, now).success, true);
    for (let t = now; t <= now + 20000 && f.flight.missionJourney; t += 50) f.journeys.tick({}, f.flight, t);
    assert.deepEqual([f.flight.lastMissionJourney.ownerID, f.flight.lastMissionJourney.status], [task.ownerID, "returned"]);
  });
}
test("a gas support casualty leaves the surviving miner on its continuing task", () => {
  const f = fixture({ ...TASKS.gas, roles: ["miner", "mining_support"] });
  f.flight.missionJourney = structuredClone(f.original);
  f.pilots[1].capsuleerRecovery = { phase: "home" };
  assert.equal(f.groups.casualty(f.flight, { lossID: "support-death" }, 0), null);
  assert.equal(f.flight.missionJourney.ownerID, TASKS.gas.ownerID);
  assert.equal(f.flight.missionJourney.kind, "known_space_gas");
  assert.equal(f.flight.capsuleerGroupRecovery, undefined);
});
test("the salvage owner pauses during crew recovery and sees its own journey after reinforcement", () => {
  const f = fixture(TASKS.salvage);
  const port = salvageFleet.createPort({ state: () => f.state, actors: () => f.pilots });
  const job = { flightID: "f", ownerID: TASKS.salvage.ownerID };
  const [, escort] = f.pilots;
  f.flight.missionJourney = structuredClone(f.original); escort.capsuleerRecovery = { phase: "home" };
  f.groups.casualty(f.flight, { lossID: "death" }, 0);
  assert.equal(port.status(job), "crew_recovery");
  const g = fixture(TASKS.salvage), resumed = salvageFleet.createPort({ state: () => g.state, actors: () => g.pilots });
  fallBackAndReinforce(g);
  assert.equal(resumed.status(job), "arrived");
});
test("resuming with no journey left re-issues the original owner's order instead of throwing", () => {
  const f = fixture(TASKS.ice); const [, escort] = f.pilots;
  f.flight.missionJourney = structuredClone(f.original); escort.capsuleerRecovery = { phase: "home" };
  f.groups.casualty(f.flight, { lossID: "death" }, 0);
  f.flight.missionJourney = null;
  let now = f.run(0, 20000, () => f.groups.get(f.flight).phase === "waiting");
  // The fallback leg finished and was cleared before reinforcements arrived.
  f.flight.missionJourney = null; f.flight.currentNodeIndex = 1; delete escort.capsuleerRecovery;
  f.groups.wake(f.flight, now += 50);
  now = f.run(now, now + 20000, () => f.flight.missionJourney?.status === "arrived");
  assert.equal(f.groups.get(f.flight).blocker, undefined);
  assert.equal(f.groups.get(f.flight).outcome, "reinforced");
  assert.deepEqual([f.flight.missionJourney.ownerID, f.flight.missionJourney.kind, f.flight.currentSystemID],
    ["ice:op-1", "known_space_ice", 3]);
});

// Waits at its fallback station, then reinforcements arrive with no journey left.
function reachResume(f) {
  const [, escort] = f.pilots;
  f.flight.missionJourney = structuredClone(f.original); escort.capsuleerRecovery = { phase: "home" };
  f.groups.casualty(f.flight, { lossID: "death" }, 0);
  f.flight.missionJourney = null;
  const now = f.run(0, 20000, () => f.groups.get(f.flight).phase === "waiting");
  f.flight.missionJourney = null; delete escort.capsuleerRecovery;
  return now + 50;
}
function refusingResume(ports = {}) {
  let checkpoint = true;
  const f = fixture(TASKS.ice, { checkpoint: () => checkpoint, ...ports });
  const assign = f.journeys.assign;
  f.journeys.assign = () => ({ success: false, errorMsg: "JOURNEY_TEST_REFUSED" });
  const start = reachResume(f), trail = [];
  const visit = now => { f.groups.tick(now); const row = f.groups.get(f.flight);
    trail.push([now - start, row.phase, row.blocker, row.nextWakeAtMs - start]); };
  f.groups.wake(f.flight, start);
  for (let i = 0; i < 3; i++) visit(start + i * 60_000);
  f.journeys.assign = assign; checkpoint = false;
  for (let i = 3; i < 5; i++) visit(start + i * 60_000);
  checkpoint = true; visit(start + 5 * 60_000);
  return { f, start, trail };
}
test("a refused group resume keeps its phase, blocker and sixty-second retry", () => {
  const { trail, start } = refusingResume();
  const pending = i => [i * 60_000, "resuming", "CAPSULEER_GROUP_RESUME_PENDING", (i + 1) * 60_000];
  assert.deepEqual(trail, [pending(0), pending(1), pending(2), pending(3), pending(4),
    [300_000, "complete", "CAPSULEER_GROUP_RESUME_PENDING", -start]]);
});
test("a refused group resume warns once per refusing step with its flight and reason", () => {
  const logs = [];
  const { f } = refusingResume({ log: { warn: line => logs.push(["WARN", line]), info: line => logs.push(["INFO", line]) } });
  const warn = reason => ["WARN", "[CapsuleerGroups] CAPSULEER_GROUP_RESUME_PENDING group=LU%3A1%3Af flightID=f" +
    ` phase=resuming reason=${reason}`];
  assert.deepEqual(logs.filter(([level]) => level === "WARN"),
    [warn("assign_failed:JOURNEY_TEST_REFUSED"), warn("checkpoint_failed")]);
  const summaries = logs.filter(([level]) => level === "INFO").map(([, line]) => line);
  // One summary per minute while blocked, none once the group completes.
  const blocked = reason => `[CapsuleerGroups] event=blocked windowMs=60000 blocked=1 resuming:${reason}=1`;
  assert.deepEqual(summaries, [blocked("assign_failed:JOURNEY_TEST_REFUSED"), blocked("assign_failed:JOURNEY_TEST_REFUSED"),
    blocked("checkpoint_failed"), blocked("checkpoint_failed")]);
  assert.equal(f.groups.get(f.flight).outcome, "reinforced");
});

test("a group in an off-route refuge flies back at travel pace and is reinforced, one hop at a time not one a minute", () => {
  // The refuge is five gates from the route, whose only systems are 1 and 2.
  const f = fixture(TASKS.salvage, { route: () => ({ systemIDs: [1, 2] }) });
  f.flight.currentSystemID = 7; f.flight.routeID = "r";
  f.pilots[1].capsuleerRecovery = { phase: "home" };
  assert.ok(f.groups.casualty(f.flight, { lossID: "death" }, 0));
  let now = f.run(0, 20000, () => f.groups.get(f.flight).phase === "waiting");
  assert.equal(f.groups.get(f.flight).phase, "waiting");
  f.flight.missionJourney = null; delete f.pilots[1].capsuleerRecovery; f.flight.currentSystemID = 7;
  f.groups.wake(f.flight, now += 50);
  now = f.run(now, now + 20000, () => f.groups.get(f.flight).phase === "complete");
  assert.equal(f.groups.get(f.flight).outcome, "reinforced");
  assert.ok(now < 20000, `took ${now} ms`);
  assert.equal(f.flight.currentSystemID, 2);
});

test("a group that cannot resume for an hour is cancelled, logs one INFO line and flies home", () => {
  const logs = [];
  const f = fixture(TASKS.ice, { log: { warn() {}, info: line => logs.push(line) } });
  f.journeys.assign = () => ({ success: false, errorMsg: "JOURNEY_TEST_REFUSED" });
  const start = reachResume(f); f.groups.wake(f.flight, start);
  f.run(start, start + 3_600_000 + 120_000, () => f.groups.get(f.flight).phase === "complete");
  assert.equal(f.groups.get(f.flight).outcome, "cancelled");
  assert.deepEqual(logs.filter(line => line.includes("event=resume_limit")),
    ["[CapsuleerGroups] event=resume_limit group=LU%3A1%3Af flightID=f reason=assign_failed:JOURNEY_TEST_REFUSED cancelled=1"]);
});
