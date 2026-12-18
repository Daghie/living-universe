"use strict";

// Played bundle 14 restart (#330): the mining missions ticked eight seconds after boot, before the
// living universe had loaded its flights. Every miner then read as "not found", its mission went
// back to planning still holding the flight, and the ore that flight later brought home was never
// counted on the order.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const root = path.join(__dirname, "..", "src");
const { PHASE, createMiningMissionAuthority } = require(path.join(root, "_secondary/miningMissions/miningMissionAuthority"));

function memoryStore() {
  const missions = new Map();
  const copy = value => JSON.parse(JSON.stringify(value));
  return {
    listMissions: () => [...missions.values()].map(copy),
    getMission: id => (missions.has(String(id)) ? copy(missions.get(String(id))) : null),
    saveMission: mission => { missions.set(String(mission.missionID), copy(mission)); return { success: true }; },
    removeMission: id => missions.delete(String(id)),
    pruneClosedMissions: () => 0,
    listDemands: () => [], saveDemand: () => ({ success: true }), removeDemand: () => true,
    flush: () => ({ success: true }),
  };
}

function setup() {
  const fleet = {
    releases: [], report: () => ({ success: true, data: { mining: true } }), release: () => ({ success: true }),
    listMinableSystems: () => [{ systemID: 30_000_140, routeID: "mining_a", dutyAnchorID: 40_008_922, resourceFamily: "ore" }],
    beltCarriesType: () => true,
    claimMiner: () => ({ success: true, data: { flightID: "flight-a" } }),
    releaseMiner(flightID) { this.releases.push(flightID); return this.release(flightID); },
    reportMiner(flightID) { return this.report(flightID); },
  };
  const store = memoryStore();
  const authority = createMiningMissionAuthority({ store, minerFleet: fleet,
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140] }, now: () => 1_000 });
  authority.requestMission({ typeID: 1_230, reason: "manufacturing-material-requirement", requestedUnits: 7_700, nowMs: 1_000 });
  authority.tick({ nowMs: 2_000 });
  assert.equal(store.listMissions()[0].flightID, "flight-a");
  return { fleet, store, authority };
}

test("before the living universe has loaded, a miner report says so instead of 'not found'", () => {
  const runtime = require(path.join(root, "space/npc/ambientTraffic/livingUniverseRuntime")).createLivingUniverseRuntime();
  const report = runtime.missions.reportMinerFlight("living_flight_0392");
  assert.equal(report.success, false);
  assert.equal(report.errorMsg, "LIVING_UNIVERSE_NOT_READY");
});

test("a mission keeps its miner while the living universe is still loading and is credited later", () => {
  const { fleet, store, authority } = setup();
  const missionID = store.listMissions()[0].missionID;
  fleet.report = () => ({ success: false, errorMsg: "LIVING_UNIVERSE_NOT_READY" });
  authority.tick({ nowMs: 3_000 });
  let [mission] = store.listMissions();
  assert.notEqual(mission.phase, PHASE.PLANNING, "a loading world is not a lost miner");
  assert.equal(mission.flightID, "flight-a");
  assert.deepEqual(fleet.releases, []);
  assert.deepEqual(mission.triedSystemIDs, []);
  fleet.report = () => ({ success: true, data: { missionID, delivered: true, deliveredUnits: 906, deliveryID: "trip-1" } });
  authority.tick({ nowMs: 4_000 });
  [mission] = store.listMissions();
  assert.equal(mission.deliveredUnits, 906);
});

// As the played restart left them: the miner read as lost, its release did not go through, and
// the order went back to planning still holding the flight.
function stuck() {
  const context = setup();
  context.missionID = context.store.listMissions()[0].missionID;
  context.fleet.report = () => ({ success: false, errorMsg: "MINER_FLIGHT_NOT_FOUND" });
  context.fleet.release = () => ({ success: false, errorMsg: "MINER_RELEASE_PENDING" });
  context.authority.tick({ nowMs: 3_000 });
  const [mission] = context.store.listMissions();
  assert.equal(mission.phase, PHASE.PLANNING);
  assert.equal(mission.flightID, "flight-a");
  context.fleet.release = () => ({ success: true });
  context.fleet.releases.length = 0;
  context.fleet.claimMiner = () => ({ success: true, data: { flightID: "flight-b" } });
  return context;
}

test("a planning mission still holding a miner whose trip closed counts that delivery once, then lets it go", () => {
  const { fleet, store, authority, missionID } = stuck();
  fleet.report = () => ({ success: true, data: { missionID, delivered: true, deliveredUnits: 906, deliveryID: "trip-1" } });
  for (let now = 4_000; now <= 7_000; now += 1_000) authority.tick({ nowMs: now });
  const [mission] = store.listMissions();
  assert.equal(mission.deliveredUnits, 906, "the delivery reaches the order");
  assert.deepEqual(mission.deliveryReceipts, { "trip-1": 906 });
  assert.equal(mission.flightID === "flight-a", false, "the miner is let go after its delivery is counted");
  assert.deepEqual(fleet.releases, ["flight-a"]);
});

test("a planning mission still holding a miner whose trip is under way follows it again and is credited when it docks", () => {
  const { fleet, store, authority, missionID } = stuck();
  fleet.report = () => ({ success: true, data: { missionID, returning: true, oreTripActive: true } });
  authority.tick({ nowMs: 4_000 });
  let [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.RETURNING, "the order follows its miner home");
  assert.equal(mission.flightID, "flight-a");
  assert.deepEqual(fleet.releases, [], "a miner mid-trip is not let go");
  fleet.report = () => ({ success: true, data: { missionID, delivered: true, deliveredUnits: 7_700, deliveryID: "trip-1" } });
  authority.tick({ nowMs: 5_000 });
  authority.tick({ nowMs: 6_000 });
  [mission] = store.listMissions();
  assert.equal(mission.deliveredUnits, 7_700);
  assert.equal(mission.phase, PHASE.COMPLETE);
  assert.deepEqual(mission.deliveryReceipts, { "trip-1": 7_700 });
});

test("a planning mission whose held miner is gone lets it go and plans again", () => {
  const { fleet, store, authority } = stuck();
  fleet.report = () => ({ success: false, errorMsg: "MINER_FLIGHT_NOT_FOUND" });
  fleet.release = () => ({ success: false, errorMsg: "MINER_FLIGHT_NOT_FOUND" });
  authority.tick({ nowMs: 4_000 });
  authority.tick({ nowMs: 5_000 });
  const [mission] = store.listMissions();
  assert.equal(mission.flightID === "flight-a", false);
  assert.equal(fleet.releases.includes("flight-a"), true, "the old claim is let go, not leaked");
  assert.equal(mission.deliveredUnits, 0);
});

test("a planning mission whose held miner now flies another order's trip neither credits nor cancels it", () => {
  const { fleet, store, authority } = stuck();
  const released = [];
  fleet.report = () => ({ success: true, data: { missionID: "MM-other", delivered: true, deliveredUnits: 500,
    deliveryID: "other-trip", lossReceipts: { "other-loss": 3 } } });
  // As the expedition and duty claims answer for a flight another order owns.
  fleet.release = flightID => { released.push(flightID); return { success: false, errorMsg: "MINER_CLAIMED_ELSEWHERE" }; };
  for (let now = 4_000; now <= 6_000; now += 1_000) authority.tick({ nowMs: now });
  const [mission] = store.listMissions();
  assert.equal(mission.deliveredUnits, 0, "another order's delivery is not counted here");
  assert.equal(mission.deliveryReceipts?.["other-trip"], undefined);
  assert.equal(mission.lossReceipts?.["other-loss"], undefined);
  assert.equal(mission.flightID === "flight-a", false, "the order drops the miner and plans again");
  assert.equal(mission.pendingFlightRelease, undefined);
  assert.deepEqual(released, ["flight-a"], "one release attempt, answered as someone else's");
});
