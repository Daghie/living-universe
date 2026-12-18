"use strict";
// b22 B5 item 4 (SPEC r6 C4, 9th file): a group journey whose saved owner id carries :small: is retired home on resume, never re-issued as native.
// The fixture below is copied from livingCapsuleerGroupResume.test.js.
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

const SMALL = [
  ["hunt", { ownerID: "pirate-hunt:f:5:small:", kind: "pirate_hunt", roles: ["salvager", "escort"], flight: {} }],
  ["call", { ownerID: "protection:call:ab12cd:call-7:small:", kind: "security_response", roles: ["salvager", "escort"], flight: {} }],
];
for (const [name, task] of SMALL) {
  test(`8 restart: a ':small:' ${name} owner on a group journey is retired home, not handed back`, () => {
    const f = fixture(task); const now = fallBackAndReinforce(f);
    const j = f.flight.missionJourney;
    assert.notEqual(j?.ownerID, task.ownerID, "the SMALL owner's order is not re-issued");
    assert.notEqual(j?.kind, task.kind);
    assert.deepEqual(f.groups.get(f.flight).phase, "complete");
    assert.ok(!j || ["returning", "returned", "arrived"].includes(j.status), JSON.stringify(j));
    assert.ok(!j || j.destination?.systemID !== 3 || j.status === "returning", "it does not carry on to the old destination");
    assert.ok(now >= 0);
  });
}
test("8 control: an untagged hunt-shaped owner still resumes as today", () => {
  const f = fixture({ ownerID: "pirate-hunt:f:5", kind: "pirate_hunt", roles: ["salvager", "escort"], flight: {} });
  fallBackAndReinforce(f);
  assert.equal(f.flight.missionJourney.ownerID, "pirate-hunt:f:5");
});
