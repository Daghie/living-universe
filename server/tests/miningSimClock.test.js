"use strict";

// LU Mining's rule for the sim clock (30 Oct): ONE clock domain. Every stored mining
// timestamp (createdAtMs, phaseEnteredAtMs, nextAssignmentAtMs, a hold's holdUntilMs,
// a trip's start) comes from simNow, and with offset 0 (every played world) the
// results are the same as on the wall clock.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  PHASE,
  DEFAULT_PHASE_TIMEOUT_MS,
  RELOCATION_TIMEOUT_MULTIPLIER,
  createMiningMissionAuthority,
} = require(path.join(repoRoot, "server/src/_secondary/miningMissions/miningMissionAuthority"));
const {
  createLivingSimClock,
  setDefaultLivingSimClock,
} = require(path.join(repoRoot, "server/src/space/npc/ambientTraffic/livingSimClock"));

const VELDSPAR = 1_230;
const HOUR = 3_600_000;

function memoryStore() {
  const missions = new Map();
  return {
    missions,
    listMissions: () => [...missions.values()].map((mission) => JSON.parse(JSON.stringify(mission))),
    getMission: (id) => {
      const mission = missions.get(String(id));
      return mission ? JSON.parse(JSON.stringify(mission)) : null;
    },
    saveMission: (mission) => { missions.set(String(mission.missionID), JSON.parse(JSON.stringify(mission))); return { success: true }; },
    removeMission: (id) => missions.delete(String(id)),
    pruneClosedMissions: () => 0,
    listDemands: () => [],
    saveDemand: () => ({ success: true }),
    removeDemand: () => true,
    flush: () => ({ success: true }),
  };
}

function stubFleet(options = {}) {
  const state = { claims: [], releases: [], report: options.report || { mining: false, returning: false, delivered: false }, free: options.free !== false };
  return {
    state,
    listMinableSystems: () => [{ systemID: 30_000_140, routeID: "mining_a", dutyAnchorID: 40_008_922, resourceFamily: "ore" }],
    beltCarriesType: () => true,
    claimMiner: (request) => {
      if (!state.free) return { success: false, errorMsg: "NO_FREE_MINER_IN_SYSTEM" };
      state.claims.push(request);
      return { success: true, data: { flightID: `flight-${request.systemID}` } };
    },
    releaseMiner: (flightID) => { state.releases.push(flightID); return { success: true }; },
    reportMiner: (flightID) => (flightID ? { success: true, data: state.report } : { success: false, errorMsg: "MINER_LOST" }),
  };
}

// An authority that is given NO clock of its own: it must take the Living Universe's.
function defaultClockAuthority(fleet = stubFleet()) {
  const store = memoryStore();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140] },
  });
  return { authority, store, fleet };
}

function withClock(rows, run) {
  const store = {
    read: (table, pth) => {
      const key = pth.replace(/^\//, "");
      return key in rows ? { success: true, data: rows[key] } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write: (table, pth, value) => { rows[pth.replace(/^\//, "")] = value; return { success: true }; },
  };
  const clock = createLivingSimClock({ store });
  setDefaultLivingSimClock(clock);
  try {
    return run(clock);
  } finally {
    setDefaultLivingSimClock(null);
  }
}

function stamps(mission) {
  return ["createdAtMs", "phaseEnteredAtMs", "nextAssignmentAtMs"]
    .filter((key) => Number(mission[key]) > 0)
    .map((key) => [key, Number(mission[key])]);
}

test("offset 0: an authority with no clock of its own stamps wall time and behaves as before", () => {
  withClock({}, (clock) => {
    const { authority, store, fleet } = defaultClockAuthority();
    authority.requestMission({ typeID: VELDSPAR, reason: "manufacturing-material-requirement", requestedUnits: 10_000 });
    authority.tick();
    const [mission] = store.listMissions();
    assert.equal(mission.phase, PHASE.ASSIGNED);
    assert.equal(fleet.state.claims.length, 1);
    for (const [key, value] of stamps(mission)) {
      assert.ok(Math.abs(value - Date.now()) < 60_000, `${key} is wall time`);
    }
    assert.equal(clock.getOffsetMs(), 0);
  });
});

test("offset +3 h: every stored mission timestamp is on the sim clock, none lands in the past or future by the offset", () => {
  withClock({ livingSimClock: { e2eWorld: true, offsetMs: 0 } }, (clock) => {
    clock.advance(3 * HOUR);
    const fleet = stubFleet({ free: false });
    const { authority, store } = defaultClockAuthority(fleet);
    authority.requestMission({ typeID: VELDSPAR, reason: "manufacturing-material-requirement", requestedUnits: 10_000 });
    authority.tick();
    const [mission] = store.listMissions();
    assert.equal(mission.phase, PHASE.PLANNING, "no free miner: it waits");
    const found = stamps(mission);
    assert.ok(found.length >= 2, "the mission carries stamps");
    for (const [key, value] of found) {
      const delta = value - clock.now();
      assert.ok(delta > -60_000 && delta < 120_000, `${key} is ${delta} ms from sim now`);
    }
  });
});

test("offset +3 h: a phase timeout runs on sim time, so advancing the clock times a relocating miner out", () => {
  withClock({ livingSimClock: { e2eWorld: true, offsetMs: 0 } }, (clock) => {
    clock.advance(3 * HOUR);
    const fleet = stubFleet({ report: { mining: false, returning: false, delivered: false, relocating: true } });
    const { authority, store } = defaultClockAuthority(fleet);
    authority.requestMission({ typeID: VELDSPAR, reason: "manufacturing-material-requirement", requestedUnits: 10_000 });
    authority.tick();
    assert.equal(store.listMissions()[0].phase, PHASE.ASSIGNED);
    authority.tick();
    assert.equal(store.listMissions()[0].phase, PHASE.ASSIGNED, "not timed out yet at the same sim time");
    clock.advance(DEFAULT_PHASE_TIMEOUT_MS * RELOCATION_TIMEOUT_MULTIPLIER + 1);
    authority.tick();
    const [mission] = store.listMissions();
    assert.equal(mission.phase, PHASE.PLANNING);
    assert.equal(mission.lastError, "MINER_NEVER_ARRIVED");
    assert.equal(fleet.state.releases.length, 1);
  });
});

test("offset +3 h: a delivery credits the order once, however often the mission is ticked", () => {
  withClock({ livingSimClock: { e2eWorld: true, offsetMs: 0 } }, (clock) => {
    clock.advance(3 * HOUR);
    const fleet = stubFleet();
    const { authority, store } = defaultClockAuthority(fleet);
    authority.requestMission({ typeID: VELDSPAR, reason: "manufacturing-material-requirement", requestedUnits: 100 });
    authority.tick();
    fleet.state.report = { delivered: true, deliveredUnits: 40, deliveryID: "return-1" };
    authority.tick();
    authority.tick();
    clock.advance(1_000);
    authority.tick();
    const [mission] = store.listMissions();
    assert.equal(mission.deliveredUnits, 40, "the same receipt is not credited twice");
    for (let index = 0; index < 3; index += 1) { clock.advance(1_000); authority.tick(); }
    fleet.state.report = { delivered: true, deliveredUnits: 60, deliveryID: "return-2" };
    clock.advance(1_000);
    authority.tick();
    assert.equal(store.listMissions()[0].deliveredUnits, 100);
    assert.equal(store.listMissions()[0].phase, PHASE.COMPLETE);
  });
});

test("offset +3 h: the 2 h planning lifetime runs on sim time, not on the wall", () => {
  withClock({ livingSimClock: { e2eWorld: true, offsetMs: 0 } }, (clock) => {
    clock.advance(3 * HOUR);
    const fleet = stubFleet({ free: false });
    const { authority, store } = defaultClockAuthority(fleet);
    authority.requestMission({ typeID: VELDSPAR, reason: "manufacturing-material-requirement", requestedUnits: 10_000 });
    authority.tick();
    clock.advance(HOUR + 60_000);
    authority.tick();
    assert.equal(store.listMissions()[0].phase, PHASE.PLANNING, "an hour of sim time is inside the lifetime");
    clock.advance(HOUR);
    authority.tick();
    const [mission] = store.listMissions();
    assert.notEqual(mission.phase, PHASE.PLANNING, "two hours of sim time ended the planning");
    assert.match(String(mission.lastError || ""), /PLANNING_TIMED_OUT/);
  });
});
