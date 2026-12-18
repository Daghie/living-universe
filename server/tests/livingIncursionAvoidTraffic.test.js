"use strict";

// b26 Incursion avoidance in the traffic executors (owner spec 16 Nov 2026): mission journeys (hunts,
// scouts, expeditions, escorts, help calls), roaming groups, and the faction route planner. The
// blocked set comes from a real livingIncursionAvoid service fed by a fake lifecycle.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const { createIncursionAvoid } = require("../src/_secondary/livingIncursionAvoid");
const { createDangerMap, BLOCKED_RECHECK_MS } = require("../src/_secondary/livingDangerMap");
const { createMissionJourneys } = require("../src/space/npc/ambientTraffic/livingMissionJourney");
const kernel = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingRoamingKernel"));

// 1-2-3 and 1-4-3 (two ways to 3); 3-5.
const GRAPH = new Map([[1, [2, 4]], [2, [1, 3]], [3, [2, 4, 5]], [4, [1, 3]], [5, [3]]]);
const neighbors = (id) => GRAPH.get(id) || [];
function shortest(source, target) {
  const previous = new Map([[source, 0]]);
  const queue = [source];
  for (let i = 0; i < queue.length && !previous.has(target); i += 1) {
    for (const next of neighbors(queue[i])) if (!previous.has(next)) { previous.set(next, queue[i]); queue.push(next); }
  }
  if (!previous.has(target)) return [];
  const out = [];
  for (let at = target; at; at = previous.get(at) || 0) { out.push(at); if (at === source) break; }
  return out.reverse();
}

function blockedSystems(initial = []) {
  const tales = new Map();
  const avoid = createIncursionAvoid({ enabled: () => true, listTales: () => [...tales.values()] });
  const map = createDangerMap({ now: () => 1_000, blocked: avoid });
  const set = (systems) => {
    tales.clear();
    if (systems.length) tales.set(1, { taleID: 1, terminal: null, placement: { constellationID: 9, systems: systems.map((solarSystemID) => ({ solarSystemID })) } });
    avoid.rebuild();
  };
  set(initial);
  return { map, set };
}

function journeyFixture(blocked) {
  const flight = { flightID: "wing", actorIDs: ["a"], routeID: "home", currentSystemID: 1, currentNodeIndex: 0, direction: 1, phase: "docked" };
  const anchor = (s, id = s * 100) => ({ itemID: id, position: { x: 0, y: 0, z: 0 } });
  const gate = (s, t) => neighbors(s).includes(t) ? anchor(s, s * 10 + t) : null;
  const journeys = createMissionJourneys({
    getFlight: () => flight, getRoute: () => ({ systemIDs: [1, 9] }), getHomeAnchor: () => anchor(1), getOrigin: () => anchor(1), liveOrigin: () => null,
    getAnchor: (s, id) => anchor(s, id), getGate: gate, getPath: (s, t) => shortest(s, t),
    marketTopology: { getNeighborSystemIDs: neighbors },
    dangerMap: () => blocked.map,
    getSpaceRuntime: () => ({}), capture() {}, sync() {}, mark() {}, schedule() {}, detachRoaming() {},
    estimate: () => 1000, transitMs: () => 1000, cleanup() {},
    observed: () => false, recordLosses() {}, pinned: () => false, landed: () => true, resume() {},
  });
  return { flight, journeys };
}

const HUNT = { ownerID: "hunt:7", kind: "pirate_hunt" };
const to = (systemID) => ({ systemID, anchorID: systemID * 100 });

test("journey: nothing blocked = the normal shortest way", () => {
  const { journeys } = journeyFixture(blockedSystems());
  const result = journeys.assign("wing", { ...HUNT, destination: to(3) }, 1_000);
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual(result.journey.systemIDs, [1, 2, 3]);
});

test("journey: a way through an Incursion system detours when an allowed way exists", () => {
  const { journeys } = journeyFixture(blockedSystems([2]));
  const result = journeys.assign("wing", { ...HUNT, destination: to(3) }, 1_000);
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual(result.journey.systemIDs, [1, 4, 3]);
});

test("journey: no allowed way, or a destination inside it = route unavailable (the owner waits)", () => {
  assert.equal(journeyFixture(blockedSystems([2, 4])).journeys.assign("wing", { ...HUNT, destination: to(3) }, 1_000).errorMsg,
    "JOURNEY_ROUTE_UNAVAILABLE");
  assert.equal(journeyFixture(blockedSystems([3])).journeys.assign("wing", { ...HUNT, destination: to(3) }, 1_000).errorMsg,
    "JOURNEY_ROUTE_UNAVAILABLE");
});

test("journey 2A: a help-call wing still goes into and through the Incursion", () => {
  const { journeys } = journeyFixture(blockedSystems([2, 3]));
  const result = journeys.assign("wing", { ownerID: "protection:call:42", kind: "security_response", destination: to(3) }, 1_000);
  assert.equal(result.success, true, result.errorMsg);
  assert.deepEqual(result.journey.systemIDs, [1, 2, 3]);
});

test("journey: an Incursion starting mid-trip re-plans around it at the next leg, else holds 5 min", () => {
  const blocked = blockedSystems();
  const { flight, journeys } = journeyFixture(blocked);
  assert.equal(journeys.assign("wing", { ...HUNT, destination: to(3) }, 1_000).success, true);
  blocked.set([2]);
  assert.equal(journeys.incursionHold(flight, 2_000), false, "a way around: not held");
  assert.deepEqual(flight.missionJourney.systemIDs, [1, 4, 3], "the journey now flies around it");
  blocked.set([2, 4]);
  assert.equal(journeys.incursionHold(flight, 3_000), true);
  assert.equal(flight.lastTransitionReason, "waiting-for-incursion");
  assert.equal(flight.nextTransitionAtMs, 3_000 + BLOCKED_RECHECK_MS);
  blocked.set([]);
  assert.equal(journeys.incursionHold(flight, 4_000), false, "cleared: flies on");
});

test("journey: the way home is never held (pilots inside leave), nor a help call", () => {
  const blocked = blockedSystems();
  const { flight, journeys } = journeyFixture(blocked);
  assert.equal(journeys.assign("wing", { ...HUNT, destination: to(3) }, 1_000).success, true);
  blocked.set([2, 4]);
  flight.missionJourney.status = "returning";
  assert.equal(journeys.incursionHold(flight, 2_000), false);
  flight.missionJourney.status = "outbound";
  flight.missionJourney.ownerID = "protection:call:1";
  assert.equal(journeys.incursionHold(flight, 2_000), false);
});

function roamingFixture() {
  const state = kernel.createState({ seed: 3 });
  kernel.upsertTaskGroup(state, { groupID: "roam", factionKey: "pirate", systemIDs: [30000001, 30000002, 30000003] }, 1_000);
  const events = [];
  const blocked = new Set();
  const adapters = { isSystemBlocked: (id) => blocked.has(id), onTransition: (event) => events.push(event) };
  return { state, events, blocked, adapters, group: () => state.groups.roam };
}

test("roaming: a group whose route crosses an Incursion does not start its operation", () => {
  const r = roamingFixture();
  r.blocked.add(30000002);
  kernel.tick(r.state, 1_000 + 6 * 60 * 60_000, r.adapters, { maxTransitions: 1_000 });
  assert.equal(r.group().metrics.operationsStarted, 0);
  assert.equal(r.group().phase, kernel.PHASE.STAGING);
  assert.ok(r.events.length > 0 && r.events.every((event) => event.kind === "incursion_wait"));
  r.blocked.clear();
  kernel.tick(r.state, 1_000 + 7 * 60 * 60_000, r.adapters, { maxTransitions: 1_000 });
  assert.ok(r.group().metrics.operationsStarted > 0, "cleared: it starts");
});

test("roaming: a group under way never jumps into a system that became an Incursion system", () => {
  const r = roamingFixture();
  let at = 1_000;
  while (r.group().metrics.operationsStarted === 0 && at < 1_000 + 24 * 60 * 60_000) {
    at += 60_000;
    kernel.tick(r.state, at, r.adapters, { maxTransitions: 1_000 });
  }
  assert.ok(r.group().metrics.operationsStarted > 0);
  r.blocked.add(30000003);
  const from = r.events.length;
  kernel.tick(r.state, at + 24 * 60 * 60_000, r.adapters, { maxTransitions: 10_000 });
  // Arrivals only: a group already inside when it started may still leave from there.
  const arrivals = r.events.slice(from).filter((event) => ["system_arrival", "operation_started"].includes(event.kind));
  assert.ok(arrivals.every((event) => Number(event.group.currentSystemID) !== 30000003), "never arrives in the Incursion system");
});

// Review F1: ice, gas and ore orders never pick a live Incursion system.
const { createMiningMissionAuthority } = require("../src/_secondary/miningMissions/miningMissionAuthority");
const { createKnownSpaceIceDiscovery } = require("../src/_secondary/miningMissions/knownSpaceIceDiscovery");

function miningFixture(systemIDs, blockedIDs, family = "ore") {
  const missions = new Map();
  const store = {
    listMissions: () => [...missions.values()].map((m) => JSON.parse(JSON.stringify(m))),
    getMission: (id) => { const m = missions.get(String(id)); return m ? JSON.parse(JSON.stringify(m)) : null; },
    saveMission: (m) => { missions.set(String(m.missionID), JSON.parse(JSON.stringify(m))); return { success: true }; },
    removeMission: (id) => missions.delete(String(id)), pruneClosedMissions: () => 0,
    listDemands: () => [], saveDemand: () => ({ success: true }), removeDemand: () => true, flush: () => ({ success: true }),
  };
  const claims = [];
  const blocked = blockedSystems(blockedIDs);
  const fleet = {
    listMinableSystems: () => systemIDs.map((systemID) => ({ systemID, routeID: `r${systemID}`, resourceFamily: family })),
    beltCarriesType: () => true,
    claimMiner: (request) => { claims.push(request); return { success: true, data: { flightID: `f-${request.systemID}` } }; },
    releaseWaitingMiner() {}, releaseMiner: () => ({ success: true }),
    reportMiner: (id) => ({ success: Boolean(id), data: { mining: false, returning: false, delivered: false } }),
    prepareMiner: () => ({ success: true, data: { nextStopFlightID: "waiting-miner" } }),
  };
  const authority = createMiningMissionAuthority({
    store, minerFleet: fleet, danger: blocked.map, dangerLog: () => {}, now: () => 1_000,
    resourceIntelligence: { systemsForAsteroidType: () => systemIDs, systemsForResourceType: () => systemIDs },
  });
  return { authority, claims, store: missions, blocked };
}

test("F1 mining order: an Incursion system is skipped (ore), and only-blocked candidates wait docked", () => {
  const f = miningFixture([100, 200], [100]);
  f.authority.requestMission({ typeID: 1_230, reason: "manufacturing-material-requirement", requestedUnits: 10_000, factionID: 500012, nowMs: 1_000 });
  f.authority.tick({ nowMs: 2_000 });
  assert.equal(f.claims.length, 1);
  assert.equal(f.claims[0].systemID, 200);
  const g = miningFixture([100], [100]);
  g.authority.requestMission({ typeID: 1_230, reason: "manufacturing-material-requirement", requestedUnits: 10_000, factionID: 500012, nowMs: 1_000 });
  g.authority.tick({ nowMs: 2_000 });
  assert.equal(g.claims.length, 0, "nothing claimed inside the Incursion");
  const [mission] = [...g.store.values()];
  assert.ok(Number(mission.nextAssignmentAtMs) >= 2_000 + 60_000, "waits, asked again later");
});

test("F1 ice/gas discovery: an Incursion system is never ranked", () => {
  const ranked = [];
  const discovery = createKnownSpaceIceDiscovery({
    candidateSystems: () => [1, 2], listFleets: () => [{ flightID: "ice-wing" }],
    rankSystem: (_fleet, systemID) => { ranked.push(systemID); return { success: false, errorMsg: "TEST_ONLY" }; },
    ensureSystem: () => ({ success: false }), listFields: () => [], rankField: () => ({ success: false }),
    isSystemBlocked: (systemID) => systemID === 1,
  });
  discovery.discover({ typeID: 16_262, requestedUnits: 100, missionID: "m1", nowMs: 1_000 });
  assert.deepEqual(ranked, [2]);
});

// Review F2a: the gate decision on a 3-system route [10, 20, 30] with stations at both ends.
// After applying it, advanceNetwork's own next-node rule must never land in a blocked system.
const { decideAtGate, nextNodeIndex } = require("../src/_secondary/livingIncursionAvoid/gateDecision");

function atGate(blockedIDs, nodeIndex, direction) {
  const ids = [10, 20, 30];
  const isBlocked = (id) => blockedIDs.includes(id);
  const decision = decideAtGate({ systemIDs: ids, nodeIndex, direction, isBlocked, hasStation: (i) => i === 0 || i === 2 });
  if (decision.action === "back" || decision.action === "go") {
    const lands = ids[nextNodeIndex(ids.length, nodeIndex, decision.direction)];
    assert.equal(isBlocked(lands), false, `advanceNetwork lands in ${lands}, a blocked system`);
  }
  return decision;
}

test("F2a gate: mid-route, next blocked, way back open = back (lands on the way back)", () => {
  assert.deepEqual(atGate([30], 1, 1), { action: "back", direction: -1 });
});

test("F2a gate: at the origin end, the only way on blocked = dock there, facing the Incursion", () => {
  const decision = atGate([20], 0, 1);
  assert.deepEqual(decision, { action: "dock", direction: -1 });
  assert.equal(-decision.direction, 1, "settleAtStation's flip leaves it facing system 20");
  assert.deepEqual(atGate([20], 0, -1), { action: "dock", direction: -1 }, "same answer from the off-route direction: no oscillation");
});

test("F2a gate: at the far end with direction pointing off the route, a blocked neighbour is never jumped into", () => {
  // cur = last, dir = +1: advanceNetwork would turn round into 20. Must dock, not 'back' into 20.
  const decision = atGate([20], 2, 1);
  assert.equal(decision.action, "dock");
  assert.equal(decision.direction, 1, "settleAtStation's flip leaves it facing system 20");
  assert.equal(atGate([20], 2, -1).action, "dock");
});

test("F2a gate: both ways blocked = hold where it is, direction unchanged", () => {
  assert.deepEqual(atGate([10, 30], 1, 1), { action: "hold", direction: 1 });
  assert.deepEqual(atGate([10, 30], 1, -1), { action: "hold", direction: -1 });
  // An end with no station and its only way blocked also holds, never jumps in.
  const ids = [10, 20, 30];
  assert.equal(decideAtGate({ systemIDs: ids, nodeIndex: 2, direction: 1, isBlocked: (id) => id === 20, hasStation: () => false }).action, "hold");
});

test("F2a gate: nothing blocked ahead = go, and every answer over all states never lands in a blocked system", () => {
  assert.deepEqual(atGate([], 1, 1), { action: "go", direction: 1 });
  for (const blockedIDs of [[10], [20], [30], [10, 20], [20, 30], [10, 30]]) {
    for (const nodeIndex of [0, 1, 2]) {
      if (blockedIDs.includes([10, 20, 30][nodeIndex])) continue; // a flight inside leaves by its way out
      for (const direction of [1, -1]) atGate(blockedIDs, nodeIndex, direction);
    }
  }
});
