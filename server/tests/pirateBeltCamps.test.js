"use strict";
// C3 belt camps (combat-w4): the roaming kernel may camp a belt where miners work; nothing else about camps changes.
const test = require("node:test");
const assert = require("node:assert/strict");
const kernel = require("../src/space/npc/ambientTraffic/livingRoamingKernel");
const { createPirateGangsRuntime } = require("../src/space/npc/ambientTraffic/livingPirateGangsRuntime");

const SYSTEMS = [30000001, 30000002, 30000003];
function pirateGroup(overrides = {}) {
  return { groupID: "g1", factionKey: "angel", systemIDs: SYSTEMS, engagementRole: "aggressor",
    memberFlightIDs: ["f1"], directionPolicy: "forward",
    route: { routeID: "r", systemIDs: SYSTEMS, gateIDs: [5001, 5002], reverseGateIDs: [6001, 6002], transitMsByEdge: [{ minMs: 1000, maxMs: 1000 }, { minMs: 1000, maxMs: 1000 }] },
    timing: { initialDelay: 1_000, dwell: 1_000, transit: 1_000, camp: 5_000, cooldown: 1_000 },
    campPolicy: { enabled: true, probability: 1, requireLocations: true, locations: [], systemIDs: SYSTEMS, edgeIndexes: [0, 1], edgeWeights: [4, 4] },
    ...overrides };
}
function run(adapters, specOverrides) {
  const state = kernel.createState({ seed: 7 });
  kernel.upsertTaskGroup(state, pirateGroup(specOverrides), 0);
  const camps = [];
  for (let nowMs = 0; nowMs <= 60_000; nowMs += 500) {
    kernel.tick(state, nowMs, adapters, { maxActiveCamps: 6 });
    for (const g of Object.values(state.groups)) if (g.phase === kernel.PHASE.CAMPING) camps.push({ nowMs, gateID: g.currentGateID, systemID: g.currentSystemID });
  }
  return { state, camps };
}

test("without gate locations and without a worked belt a pirate group never camps (today's rule)", () => {
  assert.equal(run({}).camps.length, 0);
  assert.equal(run({ beltCampSite: () => 0 }).camps.length, 0);
});

test("a worked belt in the system lets the group camp there, with the belt in the gate slot", () => {
  const asked = [];
  const { camps } = run({ beltCampSite: (group, edge) => { asked.push(edge.fromSystemID); return 40000123; } });
  assert.ok(camps.length > 0, "camps at the belt");
  assert.ok(camps.every(c => c.gateID === "40000123" || c.gateID === 40000123));
  assert.ok(asked.length > 0);
});

test("one camp per belt: a second group does not camp the same belt", () => {
  const state = kernel.createState({ seed: 7 });
  kernel.upsertTaskGroup(state, pirateGroup(), 0);
  kernel.upsertTaskGroup(state, pirateGroup({ groupID: "g2", memberFlightIDs: ["f2"] }), 0);
  let both = 0;
  for (let nowMs = 0; nowMs <= 60_000; nowMs += 500) {
    kernel.tick(state, nowMs, { beltCampSite: () => 40000123 }, { maxActiveCamps: 6 });
    const onBelt = Object.values(state.groups).filter(g => g.phase === kernel.PHASE.CAMPING && String(g.currentGateID) === "40000123");
    if (onBelt.length > 1) both += 1;
  }
  assert.equal(both, 0);
});

function runtimeWith(over = {}) {
  const flights = { f1: { flightID: "f1", family: "pirate" } };
  return createPirateGangsRuntime({
    workedBelts: () => [40000002, 40000001], openSpace: () => true, permits: () => true,
    groupFlight: () => flights.f1, campingBelts: () => [], listFlights: () => [], scene: () => null, startAllowed: () => true,
    tackleFit: () => false, setRole() {}, join() {}, log() {}, onPlayerLanded: () => () => {}, onPlayerLeft: () => () => {}, ...over });
}

test("belt site: low/null only, the faction's own area only, worked belts only, at most 2 belt camps", () => {
  const edge = { fromSystemID: 30000001 }, group = { operationNumber: 0, memberFlightIDs: ["f1"] };
  assert.equal(runtimeWith().beltSite(group, edge), 40000001, "deterministic: lowest id first for operation 0");
  assert.equal(runtimeWith().beltSite({ ...group, operationNumber: 1 }, edge), 40000002);
  assert.equal(runtimeWith({ openSpace: () => false }).beltSite(group, edge), 0, "never highsec");
  assert.equal(runtimeWith({ permits: () => false }).beltSite(group, edge), 0, "outside the faction's own area");
  assert.equal(runtimeWith({ workedBelts: () => [] }).beltSite(group, edge), 0, "no miner working");
  assert.equal(runtimeWith({ campingBelts: () => [40000001] }).beltSite(group, edge), 40000002, "a belt with a camp is skipped");
  assert.equal(runtimeWith({ campingBelts: () => [7, 8] }).beltSite(group, edge), 0, "two belt camps already");
});

// A camp that left on a chase goes back to camp and camps out its original time (livingMissionTravel.resume -> kernel.resumeCamp).
test("a camp that detached for a chase resumes at the same site and ends at its ORIGINAL deadline", () => {
  const state = kernel.createState({ seed: 7 });
  kernel.upsertTaskGroup(state, pirateGroup({ timing: { initialDelay: 1_000, dwell: 1_000, transit: 1_000, camp: 20_000, cooldown: 1_000 } }), 0);
  const adapters = { beltCampSite: () => 40000123 };
  let campedAt = null;
  for (let nowMs = 0; nowMs <= 60_000 && campedAt === null; nowMs += 500) {
    kernel.tick(state, nowMs, adapters, { maxActiveCamps: 6 });
    if (state.groups.g1.phase === kernel.PHASE.CAMPING) campedAt = nowMs;
  }
  assert.notEqual(campedAt, null);
  const saved = JSON.parse(JSON.stringify(state.groups.g1));
  const startedCamps = state.metrics.campsStarted;
  // the chase takes the group out of the kernel ...
  kernel.removeTaskGroup(state, "g1", campedAt + 3_000);
  assert.equal(state.activeCampCount, 0);
  // ... and gives it back as 'dwelling' at the camp's system (what the journey's resume does)
  const cursor = saved.route.systemIDs.indexOf(saved.currentSystemID);
  state.groups.g1 = { ...saved, phase: "dwelling", routeCursor: cursor, currentGateID: "", presence: null, currentEdgeIndex: -1,
    nextActionAtMs: campedAt + 30_000 };
  kernel.rebuildIndexes(state); kernel.rebuildDeadlineHeap(state);
  const back = campedAt + 30_000 - 20_000 + 5_000;           // 5 s of camp time are left at the original deadline
  const untilMs = saved.nextActionAtMs;
  assert.equal(kernel.resumeCamp(state, "g1", { gateID: saved.currentGateID, untilMs }, untilMs - 5_000, adapters), true);
  assert.equal(state.groups.g1.phase, kernel.PHASE.CAMPING);
  assert.equal(String(state.groups.g1.currentGateID), String(saved.currentGateID), "the same belt");
  assert.equal(state.groups.g1.nextActionAtMs, untilMs, "the original deadline, not a fresh camp time");
  assert.equal(state.activeCampCount, 1);
  assert.equal(state.metrics.campsStarted, startedCamps, "a resume is not a new camp");
  void back;
  // no time left: no resume
  assert.equal(kernel.resumeCamp(state, "g1", { gateID: saved.currentGateID, untilMs: 0 }, 5_000, adapters), false);
});
