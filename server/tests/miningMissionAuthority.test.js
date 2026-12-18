"use strict";

// Which ore, by whom, and where.
//
// Ours had no answer to any of the three: a fleet was spawned into a scene and
// mined whatever was in front of it. These cases pin the layer that answers
// them -- demand in, pilot out, a system chosen because it carries the ore,
// replanning when a belt turns out empty, and a mission that survives a
// restart.
//
// Two of Dhaginator's rules are deliberately not ours and are pinned as such:
// there is no single-mission lock, and the mission never moves a ship itself.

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
  createMiningMissionFleetAdapter,
} = require(path.join(repoRoot, "server/src/_secondary/miningMissions/miningMissionFleetAdapter"));

const VELDSPAR = 1_230;
const WHITE_GLAZE = 16_265;

// A store with the real one's contract and none of its disk.
function createMemoryStore() {
  const missions = new Map();
  return {
    missions,
    listMissions: () => [...missions.values()].map((mission) => JSON.parse(JSON.stringify(mission))),
    getMission: (missionID) => {
      const mission = missions.get(String(missionID));
      return mission ? JSON.parse(JSON.stringify(mission)) : null;
    },
    saveMission: (mission) => {
      missions.set(String(mission.missionID), JSON.parse(JSON.stringify(mission)));
      return { success: true };
    },
    removeMission: (missionID) => missions.delete(String(missionID)),
    pruneClosedMissions: () => 0,
    listDemands: () => [],
    saveDemand: () => ({ success: true }),
    removeDemand: () => true,
    flush: () => ({ success: true }),
  };
}

// A fleet whose miners do exactly what the test says, and which records every
// order the mission layer gives it.
function createStubFleet(options = {}) {
  const systems = options.systems || [{ systemID: 30_000_140, routeID: "mining_a", dutyAnchorID: 40_008_922, resourceFamily: "ore" }];
  const state = {
    claims: [],
    releases: [],
    report: options.report || { mining: false, returning: false, delivered: false },
    free: options.free !== false,
    beltsWithOre: options.beltsWithOre || null,
  };
  return {
    state,
    listMinableSystems: () => systems,
    beltCarriesType: (route) => (
      state.beltsWithOre === null || state.beltsWithOre.includes(route.systemID)
    ),
    claimMiner: (request) => {
      if (!state.free) {
        return { success: false, errorMsg: "NO_FREE_MINER_IN_SYSTEM" };
      }
      state.claims.push(request);
      return { success: true, data: { flightID: `flight-${request.systemID}` } };
    },
    releaseMiner: (flightID) => {
      state.releases.push(flightID);
      return { success: true };
    },
    reportMiner: (flightID) => (
      flightID ? { success: true, data: state.report } : { success: false, errorMsg: "MINER_LOST" }
    ),
  };
}

function createAuthority(overrides = {}) {
  const store = overrides.store || createMemoryStore();
  const fleet = overrides.fleet || createStubFleet();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: overrides.resourceIntelligence || {
      systemsForAsteroidType: () => [30_000_140],
    },
    now: () => 1_000,
    ...overrides.dependencies,
  });
  return { authority, store, fleet };
}

function requestVeldspar(authority, overrides = {}) {
  return authority.requestMission({
    typeID: VELDSPAR,
    reason: "manufacturing-material-requirement",
    requestedUnits: 10_000,
    nowMs: 1_000,
    ...overrides,
  });
}

test("a dead miner's request is durably unassigned for a full hour, then accepts another pilot", () => {
  const f = createAuthority(), id = requestVeldspar(f.authority).data.missionID;
  f.authority.tick({ nowMs: 2000 }); const before = f.fleet.state.claims.length;
  assert.equal(f.authority.holdMission(id, { lossID: "death", holdUntilMs: 3603000, nowMs: 3000, unassign: true }).success, true);
  assert.equal(f.store.getMission(id).flightID, null); assert.equal(f.fleet.state.releases.length, 1);
  const resumed = createAuthority({ store: f.store, fleet: f.fleet }).authority; resumed.resume();
  assert.equal(resumed.holdMission(id, { lossID: "death", holdUntilMs: 9999999, nowMs: 4000, unassign: true }).success, true);
  resumed.tick({ nowMs: 3602999 }); assert.equal(f.fleet.state.claims.length, before);
  resumed.tick({ nowMs: 3603000 }); assert.equal(f.fleet.state.claims.length, before + 1);
  assert.equal(f.store.getMission(id).capsuleerHold.holdUntilMs, 3603000);
});
test("a cancelled mining crew keeps request custody across restart until its actual base return", () => {
  const f = createAuthority(), id = requestVeldspar(f.authority).data.missionID;
  f.authority.tick({ nowMs: 2000 }); const before = f.fleet.state.claims.length;
  f.authority.holdMission(id, { lossID: "crew", holdUntilMs: 3000, nowMs: 3000, unassign: true, deferRelease: true });
  const resumed = createAuthority({ store: f.store, fleet: f.fleet }).authority; resumed.resume();
  resumed.tick({ nowMs: 3603000 }); resumed.tick({ nowMs: 3604000 });
  assert.equal(f.fleet.state.releases.length, 0); assert.equal(f.fleet.state.claims.length, before);
  assert.equal(resumed.completeCapsuleerReturn(id, { lossID: "wrong", stationID: 60000001, nowMs: 3605000 }).success, false);
  const details = { lossID: "crew", stationID: 60000001, nowMs: 3605000 };
  assert.equal(resumed.completeCapsuleerReturn(id, details).success, true);
  assert.equal(resumed.completeCapsuleerReturn(id, details).success, true);
  assert.equal(f.fleet.state.releases.length, 0, "group return already released the real flight claim");
  assert.equal(f.store.getMission(id).capsuleerReturnReceipt.stationID, details.stationID);
  resumed.tick({ nowMs: 3606000 }); assert.equal(f.fleet.state.claims.length, before + 1);
});

test("a failed ore hold flush cannot release its assigned flight; reconstruction adopts the release intent", () => {
  const f = createAuthority(), id = requestVeldspar(f.authority).data.missionID;
  f.authority.tick({ nowMs: 2000 }); let healthy = false;
  f.store.flush = () => ({ success: healthy });
  assert.equal(f.authority.holdMission(id, { lossID: "death", holdUntilMs: 3603000, nowMs: 3000, unassign: true }).success, false);
  assert.equal(f.fleet.state.releases.length, 0); assert.ok(f.store.getMission(id).pendingFlightRelease);
  healthy = true; const resumed = createAuthority({ store: f.store, fleet: f.fleet }).authority;
  assert.equal(resumed.holdMission(id, { lossID: "death", holdUntilMs: 3603000, nowMs: 4000, unassign: true }).success, true);
  assert.equal(f.fleet.state.releases.length, 1); assert.equal(f.store.getMission(id).flightID, null);
});

test("waiting assignments are bounded, fair, and retried after a restart", () => {
  const attempts = [];
  const fleet = createStubFleet();
  fleet.claimMiner = request => {
    attempts.push(request.missionID);
    return { success: false, errorMsg: "NO_FREE_MINER_IN_SYSTEM" };
  };
  const dependencies = { maxPlanningPerTick: 2, planningBudgetMs: 10, clock: () => 0, assignmentRetryMs: 30_000 };
  const { authority, store } = createAuthority({ fleet, dependencies });
  const ids = Array.from({ length: 5 }, () => requestVeldspar(authority).data.missionID);
  authority.tick({ nowMs: 2_000 });
  assert.deepEqual(attempts, ids.slice(0, 2));
  authority.tick({ nowMs: 3_000 });
  authority.tick({ nowMs: 4_000 });
  assert.deepEqual(attempts, ids);
  const resumed = createAuthority({ fleet, store, dependencies }).authority;
  resumed.resume();
  resumed.tick({ nowMs: 5_000 });
  assert.deepEqual(attempts, ids, "restart must retain the retry deadline");
  resumed.tick({ nowMs: 32_000 });
  assert.deepEqual(attempts.slice(5), ids.slice(0, 2));
});

test("a costly assignment yields before the next and still advances active miners", () => {
  let elapsed = 0;
  const fleet = createStubFleet();
  const claim = fleet.claimMiner;
  fleet.claimMiner = request => { elapsed += 20; return claim(request); };
  const { authority, store } = createAuthority({ fleet, dependencies: {
    maxPlanningPerTick: 4, planningBudgetMs: 10, clock: () => elapsed,
  } });
  const ids = Array.from({ length: 3 }, () => requestVeldspar(authority).data.missionID);
  authority.tick({ nowMs: 2_000 });
  assert.equal(fleet.state.claims.length, 1);
  fleet.state.report = { mining: true };
  authority.tick({ nowMs: 3_000 });
  assert.equal(fleet.state.claims.length, 2);
  assert.equal(store.getMission(ids[0]).phase, PHASE.MINING);
  authority.tick({ nowMs: 4_000 });
  assert.equal(fleet.state.claims.length, 3);
});

test("a costly 282-mission queue reaches every older mission through failures, arrivals, and restart", () => {
  let elapsed = 0;
  const attempts = [];
  const retryable = new Set();
  let targetID = null;
  let assignableID = null;
  const fleet = createStubFleet();
  fleet.listMinableSystems = mission => {
    elapsed += 11;
    attempts.push(mission.missionID);
    return retryable.has(mission.missionID) || mission.missionID === targetID ||
      mission.missionID === assignableID
      ? [{ systemID: 30_000_140, routeID: "mining_a", dutyAnchorID: 40_008_922, resourceFamily: "ore" }]
      : [];
  };
  fleet.claimMiner = request => request.missionID === assignableID
    ? { success: true, data: { flightID: "assigned-miner" } }
    : { success: false, errorMsg: "NO_FREE_MINER_IN_SYSTEM" };
  fleet.reportMiner = () => ({
    success: true,
    data: { delivered: true, deliveredUnits: 10_000, deliveryID: "assignment-complete" },
  });
  const dependencies = {
    maxPlanningPerTick: 4,
    planningBudgetMs: 10,
    clock: () => elapsed,
    assignmentRetryMs: 1,
  };
  const store = createMemoryStore();
  let authority = createAuthority({ store, fleet, dependencies }).authority;
  const ids = Array.from({ length: 282 }, () => requestVeldspar(authority).data.missionID);
  ids.slice(0, 12).forEach(missionID => retryable.add(missionID));
  assignableID = ids[12];
  targetID = ids[239];

  // Legacy rows have no durable planning order. Equal creation timestamps also
  // make mission ID the only initial tie breaker.
  for (const mission of store.missions.values()) delete mission.planningQueueOrder;

  let targetTick = 0;
  for (let tick = 1; tick <= 282 && !targetTick; tick += 1) {
    const nowMs = 2_000 + tick * 5_000;
    if (tick === 80) {
      for (let arrival = 0; arrival < 20; arrival += 1) {
        requestVeldspar(authority, { nowMs });
      }
    }
    if (tick === 60) store.removeMission(ids[0]);
    if (tick === 120) {
      authority = createAuthority({ store, fleet, dependencies }).authority;
      authority.resume();
    }
    authority.tick({ nowMs });
    if (attempts.includes(targetID)) targetTick = tick;
  }

  assert.ok(targetTick > 0 && targetTick <= 240, `target first attempted on tick ${targetTick || "never"}`);
  assert.equal(new Set(attempts.slice(0, targetTick)).size, 240);
});

test("a failed planning-result save durably moves that attempt to the back before restart", () => {
  let elapsed = 0;
  const attempts = [];
  const fleet = createStubFleet();
  fleet.listMinableSystems = mission => {
    elapsed += 11;
    attempts.push(mission.missionID);
    return [];
  };
  const store = createMemoryStore();
  const originalSave = store.saveMission;
  let failNextSave = false;
  let failedMissionID = null;
  store.saveMission = mission => {
    if (failNextSave && mission.missionID === failedMissionID) {
      failNextSave = false;
      return { success: false, errorMsg: "TEST_WRITE_FAILED" };
    }
    return originalSave(mission);
  };
  const dependencies = {
    maxPlanningPerTick: 4,
    planningBudgetMs: 10,
    clock: () => elapsed,
  };
  let authority = createAuthority({ store, fleet, dependencies }).authority;
  const ids = Array.from({ length: 2 }, () => requestVeldspar(authority).data.missionID);
  const active = requestVeldspar(authority).data;
  active.phase = PHASE.ASSIGNED;
  active.flightID = "active-flight";
  originalSave(active);
  fleet.state.report = { mining: true };

  failedMissionID = ids[0];
  failNextSave = true;
  const failedTick = authority.tick({ nowMs: 2_000 });
  assert.deepEqual(failedTick.writeFailures, [{ missionID: ids[0], errorMsg: "TEST_WRITE_FAILED" }]);
  assert.equal(store.getMission(active.missionID).phase, PHASE.MINING,
    "active flights must advance before planning persistence stops the pass");

  authority = createAuthority({ store, fleet, dependencies }).authority;
  authority.resume();
  authority.tick({ nowMs: 3_000 });
  assert.deepEqual(attempts, ids, "the failed write must not put the same mission back at the head");
});

test("a miner claimed before a failed planning save is released before the queue marker is written", () => {
  const store = createMemoryStore();
  const originalSave = store.saveMission;
  const fleet = createStubFleet();
  const { authority } = createAuthority({ store, fleet });
  const missionID = requestVeldspar(authority).data.missionID;
  let failResultSave = true;
  store.saveMission = mission => {
    if (failResultSave && mission.missionID === missionID && mission.phase === PHASE.ASSIGNED) {
      failResultSave = false;
      return { success: false, errorMsg: "TEST_WRITE_FAILED" };
    }
    return originalSave(mission);
  };

  const result = authority.tick({ nowMs: 2_000 });

  assert.deepEqual(result.writeFailures, [{ missionID, errorMsg: "TEST_WRITE_FAILED" }]);
  assert.deepEqual(fleet.state.releases, ["flight-30000140"]);
  assert.equal(store.getMission(missionID).phase, PHASE.PLANNING);
  assert.equal(store.getMission(missionID).flightID, null);
  assert.ok(store.getMission(missionID).planningQueueOrder > 0);
});

test("planning stops visibly until a failed queue-order write is durable", () => {
  let elapsed = 0;
  const attempts = [];
  const fleet = createStubFleet();
  fleet.listMinableSystems = mission => {
    elapsed += 11;
    attempts.push(mission.missionID);
    return [];
  };
  const store = createMemoryStore();
  const originalSave = store.saveMission;
  let failedMissionID = null;
  let remainingFailures = 0;
  store.saveMission = mission => {
    if (mission.missionID === failedMissionID && remainingFailures > 0) {
      remainingFailures -= 1;
      return { success: false, errorMsg: "TEST_STORE_OFFLINE" };
    }
    return originalSave(mission);
  };
  const { authority } = createAuthority({ store, fleet, dependencies: {
    maxPlanningPerTick: 4,
    planningBudgetMs: 10,
    clock: () => elapsed,
  } });
  const ids = Array.from({ length: 2 }, () => requestVeldspar(authority).data.missionID);
  failedMissionID = ids[0];
  remainingFailures = 3;

  const first = authority.tick({ nowMs: 2_000 });
  assert.equal(first.planningBlockedByPersistence, true);
  assert.equal(first.writeFailures.length, 2);
  const second = authority.tick({ nowMs: 3_000 });
  assert.equal(second.planningBlockedByPersistence, true);
  assert.deepEqual(attempts, [ids[0]], "another mission ran while queue progress was not durable");
  const recovered = authority.tick({ nowMs: 4_000 });
  assert.equal(recovered.planningBlockedByPersistence, false);
  assert.deepEqual(attempts, ids, "planning did not resume at the durable successor");
});

test("distinct return receipts accumulate across trips and restart without crediting a receipt twice", () => {
  const { authority, store, fleet } = createAuthority();
  const mission = requestVeldspar(authority, { requestedUnits: 100 }).data;
  authority.tick({ nowMs: 1000 });
  fleet.state.report = { delivered: true, deliveredUnits: 40, deliveryID: "return-1" };
  authority.tick({ nowMs: 2000 });
  const revived = createAuthority({ store, fleet }).authority;
  revived.resume(); revived.tick({ nowMs: 3000 }); revived.tick({ nowMs: 4000 });
  assert.equal(store.getMission(mission.missionID).deliveredUnits, 40);
  revived.tick({ nowMs: 5000 });
  fleet.state.report = { delivered: true, deliveredUnits: 60, deliveryID: "return-2" };
  revived.tick({ nowMs: 6000 });
  assert.equal(store.getMission(mission.missionID).deliveredUnits, 100);
  assert.equal(store.getMission(mission.missionID).phase, "complete");
});

test("a demand needs an ore, a reason and a quantity, and says which is missing", () => {
  const { authority } = createAuthority();

  assert.equal(
    authority.requestMission({ reason: "operator-request", requestedUnits: 5 }).errorMsg,
    "ORE_TYPE_REQUIRED",
  );
  assert.equal(
    authority.requestMission({ typeID: VELDSPAR, requestedUnits: 5 }).errorMsg,
    "REASON_REQUIRED",
  );
  assert.equal(
    authority.requestMission({ typeID: VELDSPAR, reason: "because", requestedUnits: 5 }).errorMsg,
    "REASON_NOT_RECOGNISED",
  );
  assert.equal(
    authority.requestMission({ typeID: VELDSPAR, reason: "operator-request" }).errorMsg,
    "REQUESTED_UNITS_REQUIRED",
  );
});

test("many missions run at once -- there is no single-mission lock", () => {
  const { authority, store } = createAuthority();

  // His authority throws C3_CONTROLLED_RESEARCH_MISSION_ALREADY_ACTIVE here.
  // That is a research-harness constraint, and taking it would have capped this
  // server at one mining mission for the whole process.
  for (let index = 0; index < 5; index += 1) {
    assert.equal(requestVeldspar(authority).success, true, `mission ${index} was refused`);
  }
  assert.equal(store.listMissions().length, 5);
  assert.equal(
    new Set(store.listMissions().map((mission) => mission.missionID)).size,
    5,
    "two missions were given the same id",
  );
});

test("a mission picks a system that carries the ore and claims a miner in it", () => {
  const { authority, fleet, store } = createAuthority();
  requestVeldspar(authority);

  authority.tick({ nowMs: 2_000 });

  const [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.ASSIGNED);
  assert.equal(mission.systemID, 30_000_140);
  assert.equal(mission.flightID, "flight-30000140");
  assert.equal(fleet.state.claims.length, 1, "the layer did not claim a miner");
  assert.equal(fleet.state.claims[0].typeID, VELDSPAR);
});

test("a mission carries destination custody and ownership into the claim", () => {
  const { authority, fleet, store } = createAuthority();
  requestVeldspar(authority, {
    corporationID: 1000009,
    stationID: 60000880,
    destinationSystemID: 30_002_781,
    factionID: 500001,
  });

  authority.tick({ nowMs: 2_000 });

  const [mission] = store.listMissions();
  assert.equal(mission.stationID, 60000880);
  assert.equal(mission.destinationSystemID, 30_002_781);
  assert.equal(mission.factionID, 500001);
  assert.equal(mission.resourceFamily, "ore");
  assert.equal(fleet.state.claims[0].stationID, 60000880);
  assert.equal(fleet.state.claims[0].factionID, 500001);
  assert.equal(fleet.state.claims[0].resourceFamily, "ore");
});

test("an ice mission uses the family-aware site index and an ice duty route", () => {
  const fleet = createStubFleet({
    systems: [{
      systemID: 30_002_781,
      routeID: "ice_halaima",
      dutyAnchorID: 5_400_027_810_000,
      resourceFamily: "ice",
    }],
  });
  const { authority, store } = createAuthority({
    fleet,
    resourceIntelligence: {
      systemsForResourceType: (typeID, family) => (
        typeID === WHITE_GLAZE && family === "ice" ? [30_002_781] : []
      ),
    },
  });
  const created = authority.requestMission({
    typeID: WHITE_GLAZE,
    typeName: "White Glaze",
    resourceFamily: "ice",
    reason: "corporation-stock-for-future-resale",
    requestedUnits: 500,
    nowMs: 1_000,
  });
  assert.equal(created.success, true);

  authority.tick({ nowMs: 2_000 });

  const [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.ASSIGNED);
  assert.equal(mission.resourceFamily, "ice");
  assert.equal(mission.systemID, 30_002_781);
  assert.equal(fleet.state.claims[0].typeID, WHITE_GLAZE);
  assert.equal(fleet.state.claims[0].resourceFamily, "ice");
});

test("a system the static table lists but whose belt is empty is struck off before anyone flies", () => {
  const fleet = createStubFleet({
    systems: [
      { systemID: 30_000_140, routeID: "mining_a", dutyAnchorID: 1, resourceFamily: "ore" },
      { systemID: 30_000_144, routeID: "mining_b", dutyAnchorID: 2, resourceFamily: "ore" },
    ],
    beltsWithOre: [30_000_144],
  });
  const { authority, store } = createAuthority({
    fleet,
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140, 30_000_144] },
  });
  requestVeldspar(authority);

  authority.tick({ nowMs: 2_000 });

  const [mission] = store.listMissions();
  assert.equal(
    mission.systemID,
    30_000_144,
    "the miner was sent to the system whose belt has no Veldspar on it",
  );
  assert.ok(
    mission.triedSystemIDs.includes(30_000_140),
    "the empty system was not recorded, so the next replan would offer it again",
  );
});

test("a belt that reports no ore replans the mission onto the next system", () => {
  const fleet = createStubFleet({
    systems: [
      { systemID: 30_000_140, routeID: "mining_a", dutyAnchorID: 1, resourceFamily: "ore" },
      { systemID: 30_000_144, routeID: "mining_b", dutyAnchorID: 2, resourceFamily: "ore" },
    ],
  });
  const { authority, store } = createAuthority({
    fleet,
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140, 30_000_144] },
  });
  requestVeldspar(authority);
  authority.tick({ nowMs: 2_000 });
  assert.equal(store.listMissions()[0].systemID, 30_000_140);

  // The miner arrived and its cycle found nothing.
  fleet.state.report = { beltEmpty: true };
  authority.tick({ nowMs: 3_000 });
  assert.equal(store.listMissions()[0].phase, PHASE.PLANNING);
  assert.deepEqual(store.listMissions()[0].triedSystemIDs, [30_000_140]);
  assert.equal(fleet.state.releases.length, 1, "the miner was not released before replanning");

  // The replan goes to the other candidate, not back to the same one.
  fleet.state.report = { mining: true };
  authority.tick({ nowMs: 4_000 });
  assert.equal(store.listMissions()[0].systemID, 30_000_144);
});

test("running out of candidate systems fails the mission rather than looping", () => {
  const fleet = createStubFleet();
  const { authority, store } = createAuthority({
    fleet,
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140] },
  });
  requestVeldspar(authority);
  authority.tick({ nowMs: 2_000 });

  fleet.state.report = { beltEmpty: true };
  authority.tick({ nowMs: 3_000 });
  authority.tick({ nowMs: 4_000 });

  const [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.FAILED);
  assert.equal(mission.lastError, "NO_CANDIDATE_SYSTEMS");
});

test("no free miner is a wait, not a failure", () => {
  const fleet = createStubFleet({ free: false });
  const { authority, store } = createAuthority({ fleet });
  requestVeldspar(authority);

  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });

  const [mission] = store.listMissions();
  assert.equal(
    mission.phase,
    PHASE.PLANNING,
    "a busy fleet closed the demand instead of waiting for a miner to come free",
  );
  assert.equal(mission.lastError, "NO_FREE_MINER_IN_SYSTEM");
});

test("a miner still crossing to the belt is waited for, not written off", () => {
  const fleet = createStubFleet({
    report: { mining: false, returning: false, delivered: false, relocating: true, beltEmpty: true },
  });
  const { authority, store } = createAuthority({ fleet });
  requestVeldspar(authority);
  authority.tick({ nowMs: 2_000 });

  // Well past the ordinary phase timeout, and reporting an empty belt it has
  // not reached yet. Neither may strike the system off.
  authority.tick({ nowMs: 2_000 + DEFAULT_PHASE_TIMEOUT_MS + 60_000 });

  const [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.ASSIGNED);
  assert.equal(mission.lastError, "MINER_RELOCATING");
  assert.deepEqual(mission.triedSystemIDs, [], "a belt the miner never reached was struck off");
  assert.deepEqual(fleet.state.releases, [], "the claim was let go of mid-journey");
});

test("a miner that never arrives is let go of, and its belt is not blamed", () => {
  const fleet = createStubFleet({
    report: { mining: false, returning: false, delivered: false, relocating: true },
  });
  const { authority, store } = createAuthority({ fleet });
  requestVeldspar(authority);
  authority.tick({ nowMs: 2_000 });

  authority.tick({
    nowMs: 2_000 + (DEFAULT_PHASE_TIMEOUT_MS * RELOCATION_TIMEOUT_MULTIPLIER) + 1,
  });

  const [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.PLANNING);
  assert.equal(mission.lastError, "MINER_NEVER_ARRIVED");
  assert.deepEqual(
    mission.triedSystemIDs,
    [],
    "the system was struck off for a journey that failed, not for a belt that was empty",
  );
  assert.equal(fleet.state.releases.length, 1, "the miner stayed claimed by a dead mission");
});

test("a delivery that fills the demand completes the mission and lets the miner go", () => {
  const fleet = createStubFleet();
  const { authority, store } = createAuthority({ fleet });
  requestVeldspar(authority, { requestedUnits: 500 });
  authority.tick({ nowMs: 2_000 });

  fleet.state.report = { delivered: true, deliveredUnits: 500 };
  authority.tick({ nowMs: 3_000 });

  const [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.COMPLETE);
  assert.equal(mission.deliveredUnits, 500);
  assert.equal(fleet.state.releases.length, 1, "a finished mission held on to its miner");
});

test("a delivery that falls short sends the miner out again instead of closing short", () => {
  const fleet = createStubFleet();
  const { authority, store } = createAuthority({ fleet });
  requestVeldspar(authority, { requestedUnits: 10_000 });
  authority.tick({ nowMs: 2_000 });

  fleet.state.report = { delivered: true, deliveredUnits: 400 };
  authority.tick({ nowMs: 3_000 });

  const [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.PLANNING);
  assert.equal(mission.deliveredUnits, 400);
});

test("a mission whose miner vanished replans rather than dying with it", () => {
  const fleet = createStubFleet();
  const { authority, store } = createAuthority({
    fleet,
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140, 30_000_144] },
  });
  requestVeldspar(authority);
  authority.tick({ nowMs: 2_000 });

  fleet.reportMiner = () => ({ success: false, errorMsg: "MINER_FLIGHT_NOT_FOUND" });
  authority.tick({ nowMs: 3_000 });

  const [mission] = store.listMissions();
  assert.equal(mission.phase, PHASE.PLANNING);
  assert.equal(mission.lastError, "MINER_FLIGHT_NOT_FOUND");
});

test("a mission in flight resumes after a restart with its phase and its tried systems", () => {
  const store = createMemoryStore();
  const { authority } = createAuthority({ store });
  requestVeldspar(authority);
  authority.tick({ nowMs: 2_000 });
  const before = store.listMissions()[0];

  // A new process, reading the same rows.
  const revived = createMiningMissionAuthority({
    store,
    minerFleet: createStubFleet(),
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140] },
    now: () => 9_000,
  });
  const resumed = revived.resume();

  assert.equal(resumed.openCount, 1);
  assert.deepEqual(resumed.openMissionIDs, [before.missionID]);
  const after = store.listMissions()[0];
  assert.equal(after.phase, before.phase);
  assert.equal(after.systemID, before.systemID);
  assert.deepEqual(after.triedSystemIDs, before.triedSystemIDs);

  // A resumed process must not mint an id that collides with a mission still
  // in flight.
  const next = revived.requestMission({
    typeID: VELDSPAR,
    reason: "operator-request",
    requestedUnits: 1,
    nowMs: 9_000,
  });
  assert.notEqual(next.data.missionID, before.missionID);
});

test("a mission that throws is failed on its own, and the rest of the pass still runs", () => {
  const fleet = createStubFleet();
  const { authority, store } = createAuthority({ fleet });
  requestVeldspar(authority);
  requestVeldspar(authority);
  authority.tick({ nowMs: 2_000 });

  let calls = 0;
  fleet.reportMiner = () => {
    calls += 1;
    if (calls === 1) {
      throw new Error("the fleet blew up");
    }
    return { success: true, data: { mining: true } };
  };
  authority.tick({ nowMs: 3_000 });

  const phases = store.listMissions().map((mission) => mission.phase);
  assert.equal(phases.filter((phase) => phase === PHASE.FAILED).length, 1);
  assert.equal(
    phases.filter((phase) => phase === PHASE.MINING).length,
    1,
    "one mission throwing stopped the pass, so the other never advanced",
  );
});

test("a planning pass shares route permissions but refreshes them before the next pass", () => {
  let routeReads = 0;
  let expeditionReads = 0;
  let routes = [{
    routeID: "route-a",
    systemID: 10,
    dutyAnchorID: 100,
    resourceFamily: "ore",
  }];
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: {
      missions: {
        listDutyRoutes: () => {
          routeReads += 1;
          return routes;
        },
        listExpeditionSites: () => {
          expeditionReads += 1;
          return [{
            routeID: `expedition-${expeditionReads}`,
            systemID: 20 + expeditionReads,
            dutyAnchorID: 200 + expeditionReads,
            resourceFamily: "ore",
            expedition: true,
          }];
        },
      },
    },
  });
  const mission = { corporationID: 7, typeID: VELDSPAR, resourceFamily: "ore" };

  adapter.beginPlanningPass();
  assert.deepEqual(adapter.listMinableSystems(mission).map(route => route.routeID), [
    "route-a", "expedition-1",
  ]);
  assert.deepEqual(adapter.listMinableSystems(mission).map(route => route.routeID), [
    "route-a", "expedition-2",
  ]);
  adapter.endPlanningPass();
  assert.equal(routeReads, 1, "one synchronous planning pass repeated its route permission query");
  assert.equal(expeditionReads, 2, "changing expedition availability was cached with route permission");

  routes = [{
    routeID: "route-b",
    systemID: 30,
    dutyAnchorID: 300,
    resourceFamily: "ore",
  }];
  adapter.beginPlanningPass();
  assert.deepEqual(adapter.listMinableSystems(mission).map(route => route.routeID), [
    "route-b", "expedition-3",
  ]);
  adapter.endPlanningPass();
  assert.equal(routeReads, 2, "the next planning pass retained a revoked route answer");
});

test("the fleet adapter claims the emptiest free miner and never a busy one", () => {
  const claimed = [];
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: {
      missions: {
        listDutyRoutes: () => [],
        listMinerFlightSummaries: () => [
          { flightID: "f-busy", systemID: 30_000_140, phase: "duty_live", missionID: null, holdUnits: 0 },
          { flightID: "f-claimed", systemID: 30_000_140, phase: "docked", missionID: "MM-other", holdUnits: 0 },
          { flightID: "f-full", systemID: 30_000_140, phase: "docked", missionID: null, holdUnits: 900 },
          { flightID: "f-empty", systemID: 30_000_140, phase: "docked", missionID: null, holdUnits: 0 },
        ],
        claimMinerFlightForMission: (flightID) => {
          claimed.push(flightID);
          return { success: true, data: { flightID } };
        },
        releaseMinerFlightClaim: () => ({ success: true }),
        reportMinerFlight: () => ({ success: true, data: {} }),
      },
    },
  });

  const result = adapter.claimMiner({ missionID: "MM-1", systemID: 30_000_140 });

  assert.equal(result.success, true);
  assert.deepEqual(
    claimed,
    ["f-empty"],
    "the layer claimed a miner that was mid-trip, already claimed, or carrying somebody else's ore",
  );
});

test("the adapter refuses rather than interrupting a system with no free miner", () => {
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: {
      missions: {
        listDutyRoutes: () => [],
        listMinerFlightSummaries: () => [
          { flightID: "f-busy", systemID: 30_000_140, phase: "duty_live", missionID: null, holdUnits: 0 },
        ],
        claimMinerFlightForMission: () => ({ success: true, data: {} }),
        releaseMinerFlightClaim: () => ({ success: true }),
        reportMinerFlight: () => ({ success: true, data: {} }),
      },
    },
  });

  assert.equal(
    adapter.claimMiner({
      missionID: "MM-1",
      systemID: 30_000_140,
      routeID: "mining_maurasi",
    }).errorMsg,
    "NO_DOCKED_MINER",
  );
});

test("the adapter selects only the requesting corporation and faction", () => {
  const claims = [];
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: {
      missions: {
        listDutyRoutes: () => [],
        listMinerFlightSummaries: () => [
          { flightID: "f-other-corp", systemID: 30_000_140, resourceFamily: "ore", phase: "docked", missionID: null, holdUnits: 0, corporationID: 11, factionID: 20 },
          { flightID: "f-other-faction", systemID: 30_000_140, resourceFamily: "ore", phase: "docked", missionID: null, holdUnits: 0, corporationID: 10, factionID: 21 },
          { flightID: "f-eligible", systemID: 30_000_140, resourceFamily: "ore", phase: "docked", missionID: null, holdUnits: 0, corporationID: 10, factionID: 20 },
        ],
        claimMinerFlightForMission: (...args) => {
          claims.push(args);
          return { success: true, data: { flightID: args[0] } };
        },
        releaseMinerFlightClaim: () => ({ success: true }),
        reportMinerFlight: () => ({ success: true, data: {} }),
      },
    },
  });

  const result = adapter.claimMiner({
    missionID: "MM-1",
    systemID: 30_000_140,
    typeID: VELDSPAR,
    resourceFamily: "ore",
    corporationID: 10,
    factionID: 20,
    stationID: 60000880,
  });

  assert.equal(result.success, true);
  assert.equal(claims[0][0], "f-eligible");
  assert.deepEqual(claims[0][3], {
    typeID: VELDSPAR,
    resourceFamily: "ore",
    corporationID: 10,
    factionID: 20,
    stationID: 60000880,
    destinationSystemID: 0,
    requestedUnits: 0,
  });
});

// ---------------------------------------------------------------------------
// Sending a miner somewhere it is not.
//
// The adapter used to pick among the systems that already had an idle miner in
// them, so a demand for an ore only one system carries simply waited when every
// miner was elsewhere. It can now ask the runtime to move one -- and the two
// things that must hold while it does are that the claim is taken before the
// journey starts, and that a miner already crossing for somebody else is not
// offered again.

function createRelocationSurface(summaries, options = {}) {
  const calls = { claimed: [], released: [], relocated: [] };
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: {
      missions: {
        listDutyRoutes: () => [],
        listMinerFlightSummaries: () => summaries,
        claimMinerFlightForMission: (flightID) => {
          calls.claimed.push(flightID);
          return { success: true, data: { flightID } };
        },
        releaseMinerFlightClaim: (flightID) => {
          calls.released.push(flightID);
          return { success: true };
        },
        relocateMinerFlightToDutyRoute: (flightID, routeID, missionID) => {
          calls.relocated.push({ flightID, routeID, missionID });
          return options.relocate
            ? options.relocate(flightID)
            : { success: true, data: { relocating: true, jumps: 3 } };
        },
        reportMinerFlight: () => ({ success: true, data: {} }),
      },
    },
  });
  return { adapter, calls };
}

test("with nobody in the demanded system, a miner is sent to it", () => {
  const { adapter, calls } = createRelocationSurface([
    { flightID: "f-far", systemID: 30_000_144, phase: "docked", missionID: null, holdUnits: 0 },
  ]);

  const result = adapter.claimMiner({
    missionID: "MM-1",
    systemID: 30_000_140,
    routeID: "mining_maurasi",
  });

  assert.equal(result.success, true);
  assert.equal(result.data.relocating, true);
  assert.equal(result.data.jumps, 3);
  assert.deepEqual(
    calls.claimed,
    ["f-far"],
    "the miner was moved without being claimed first, so two missions could have it",
  );
  assert.deepEqual(calls.relocated, [{
    flightID: "f-far",
    routeID: "mining_maurasi",
    missionID: "MM-1",
  }]);
});

test("a miner in the demanded system is preferred to one that would have to fly", () => {
  const { adapter, calls } = createRelocationSurface([
    { flightID: "f-far", systemID: 30_000_144, phase: "docked", missionID: null, holdUnits: 0 },
    { flightID: "f-here", systemID: 30_000_140, phase: "docked", missionID: null, holdUnits: 0 },
  ]);

  assert.equal(adapter.claimMiner({
    missionID: "MM-1",
    systemID: 30_000_140,
    routeID: "mining_maurasi",
  }).success, true);
  assert.deepEqual(calls.claimed, ["f-here"]);
  assert.deepEqual(calls.relocated, [], "a miner already on the belt was sent on a journey");
});

test("a miner already crossing for another mission is not offered again", () => {
  const { adapter, calls } = createRelocationSurface([
    {
      flightID: "f-crossing",
      systemID: 30_000_144,
      phase: "docked",
      missionID: null,
      relocatingToRouteID: "mining_perimeter",
      holdUnits: 0,
    },
  ]);

  assert.equal(adapter.claimMiner({
    missionID: "MM-1",
    systemID: 30_000_140,
    routeID: "mining_maurasi",
  }).errorMsg, "MINER_ALREADY_CLAIMED");
  assert.deepEqual(calls.claimed, []);
});

test("a miner carrying somebody else's ore is never flown across the map", () => {
  const { adapter, calls } = createRelocationSurface([
    { flightID: "f-loaded", systemID: 30_000_144, phase: "docked", missionID: null, holdUnits: 900 },
  ]);

  assert.equal(adapter.claimMiner({
    missionID: "MM-1",
    systemID: 30_000_140,
    routeID: "mining_maurasi",
  }).errorMsg, "MINER_HOLD_NOT_EMPTY");
  assert.deepEqual(calls.claimed, []);
});

test("a claim that bought no journey is let go of again", () => {
  const { adapter, calls } = createRelocationSurface(
    [
      { flightID: "f-a", systemID: 30_000_144, phase: "docked", missionID: null, holdUnits: 0 },
      { flightID: "f-b", systemID: 30_000_145, phase: "docked", missionID: null, holdUnits: 0 },
    ],
    {
      relocate: (flightID) => (flightID === "f-a"
        ? { success: false, errorMsg: "NO_ROUTE_TO_DUTY_SYSTEM" }
        : { success: true, data: { relocating: true, jumps: 5 } }),
    },
  );

  const result = adapter.claimMiner({
    missionID: "MM-1",
    systemID: 30_000_140,
    routeID: "mining_maurasi",
  });

  assert.equal(result.success, true);
  assert.equal(result.data.flightID, "f-b");
  assert.deepEqual(
    calls.released,
    ["f-a"],
    "a miner that could not go stayed claimed, so no other mission could have it",
  );
});

// ---------------------------------------------------------------------------
// Dynamic known-space ice journeys.

function createDynamicIceFleet(options = {}) {
  const state = {
    plans: [],
    claims: [],
    releases: [],
    report: { relocating: true },
  };
  const generationKey = options.generationKey || "91:2";
  const [instanceID, rotationIndex] = generationKey.split(":").map(Number);
  return {
    state,
    beginPlanningPass() {},
    endPlanningPass() {},
    planKnownSpaceIce(request) {
      state.plans.push(JSON.parse(JSON.stringify(request)));
      if (options.plan) return options.plan(request, state);
      return {
        success: true,
        data: {
          flightID: "specialist-ice-miner",
          supplierCorporationID: 98190101,
          systemID: 30_002_781,
          siteID: 5_400_027_810_000,
          instanceID,
          rotationIndex,
          generationKey,
          typeID: request.typeID,
          typeName: request.typeName,
          remainingUnits: 20_000,
          committedUnits: 0,
          freeUnits: 20_000,
          reservedUnits: request.requestedUnits,
          routeID: `known-space-ice:${instanceID}:${rotationIndex}:${request.typeID}`,
          pathSystemIDs: [30_000_142, 30_002_781],
          jumpCount: 1,
          travelCostMs: 1_100,
          field: {
            systemID: 30_002_781,
            siteID: 5_400_027_810_000,
            instanceID,
            rotationIndex,
          },
          claim: {
            claimID: `${request.missionID}:${generationKey}:${request.typeID}`,
            missionID: request.missionID,
            status: "active",
            generationKey,
            instanceID,
            rotationIndex,
            systemID: 30_002_781,
            siteID: 5_400_027_810_000,
            typeID: request.typeID,
            reservedUnits: request.requestedUnits,
            remainingUnits: request.requestedUnits,
            supplierCorporationID: 98190101,
            flightID: "specialist-ice-miner",
          },
          diagnostics: { liveFieldsVisited: 1, materializations: 1 },
        },
      };
    },
    claimMiner(request) {
      state.claims.push(JSON.parse(JSON.stringify(request)));
      options.events?.push("claim-flight");
      return {
        success: true,
        data: { flightID: "specialist-ice-miner", supplierCorporationID: 98190101 },
      };
    },
    releaseMiner(flightID, details) {
      state.releases.push({ flightID, ...details });
      return { success: true };
    },
    reportMiner: () => ({ success: true, data: state.report }),
  };
}

function requestDynamicIce(authority, overrides = {}) {
  return authority.requestMission({
    typeID: WHITE_GLAZE,
    typeName: "White Glaze",
    resourceFamily: "ice",
    reason: "corporation-stock-for-future-resale",
    requestedUnits: 5_000,
    corporationID: 1000009,
    stationID: 60000880,
    destinationSystemID: 30_002_781,
    factionID: 500001,
    nowMs: 1_000,
    ...overrides,
  });
}

const CONFIGURED_RAW_ICE = Object.freeze([
  [16_262, "Clear Icicle"],
  [16_263, "Glacial Mass"],
  [16_264, "Blue Ice"],
  [16_265, "White Glaze"],
  [16_266, "Glare Crust"],
  [16_267, "Dark Glitter"],
  [16_268, "Gelidus"],
  [16_269, "Krystallos"],
  [17_975, "Blue Ice IV-Grade"],
  [17_976, "White Glaze IV-Grade"],
  [17_977, "Glacial Mass IV-Grade"],
  [17_978, "Clear Icicle IV-Grade"],
]);

test("all twelve raw ice request contracts reach dynamic journey assignment", async t => {
  for (const [typeID, typeName] of CONFIGURED_RAW_ICE) {
    await t.test(typeName, () => {
      const store = createMemoryStore();
      const fleet = createDynamicIceFleet();
      const authority = createMiningMissionAuthority({
        store,
        minerFleet: fleet,
        resourceIntelligence: {},
        clock: () => 0,
      });
      const created = requestDynamicIce(authority, { typeID, typeName });
      assert.equal(created.success, true);
      authority.tick({ nowMs: 2_000 });
      authority.tick({ nowMs: 3_000 });
      const mission = store.getMission(created.data.missionID);
      assert.equal(mission.phase, PHASE.ASSIGNED);
      assert.equal(mission.iceClaim.typeID, typeID);
      assert.equal(fleet.state.claims[0].routeID, `known-space-ice:91:2:${typeID}`);
    });
  }
});

test("an ice field claim is durable before the temporary journey is assigned", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  const created = requestDynamicIce(authority);

  authority.tick({ nowMs: 2_000 });
  let mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.PLANNING);
  assert.equal(mission.iceClaim.status, "active");
  assert.equal(mission.iceClaim.remainingUnits, 5_000);
  assert.equal(fleet.state.claims.length, 0, "flight moved before the supply claim was saved");

  authority.tick({ nowMs: 3_000 });
  mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.ASSIGNED);
  assert.equal(mission.flightID, "specialist-ice-miner");
  assert.equal(mission.supplierCorporationID, 98190101);
  assert.equal(fleet.state.claims.length, 1);
});

test("competing requests see the first durable ice reservation", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet({
    plan(request) {
      const committed = (request.claims || [])
        .filter(claim => claim.generationKey === "91:2")
        .reduce((sum, claim) => sum + Number(claim.remainingUnits || 0), 0);
      if (committed + request.requestedUnits > 5_000) {
        return { success: false, errorMsg: "ICE_SUPPLY_RESERVED", data: {
          diagnostics: { reservedFields: 1 },
        } };
      }
      return createDynamicIceFleet().planKnownSpaceIce(request);
    },
  });
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
    maxPlanningPerTick: 4,
  });
  const first = requestDynamicIce(authority, { nowMs: 1_000 });
  const second = requestDynamicIce(authority, {
    corporationID: 1000010,
    stationID: 60000881,
    nowMs: 1_001,
  });

  authority.tick({ nowMs: 2_000 });

  assert.equal(store.getMission(first.data.missionID).iceClaim.status, "active");
  assert.equal(store.getMission(second.data.missionID).phase, PHASE.PLANNING);
  assert.equal(store.getMission(second.data.missionID).lastError, "ICE_SUPPLY_RESERVED");
  assert.equal(fleet.state.claims.length, 0);
});

test("partial ice receipts survive restart and a replayed receipt credits once", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  let authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });

  fleet.state.report = {
    delivered: true,
    deliveredUnits: 2_000,
    deliveryID: "LEM-ice-trip-1",
  };
  authority.tick({ nowMs: 4_000 });
  assert.equal(store.getMission(created.data.missionID).deliveredUnits, 2_000);
  assert.equal(store.getMission(created.data.missionID).iceClaim.remainingUnits, 3_000);

  authority.tick({ nowMs: 5_000 });
  authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  authority.resume();
  // Replaying the first durable receipt after process separation cannot add it
  // to deliveredUnits again.
  authority.tick({ nowMs: 6_000 });
  assert.equal(store.getMission(created.data.missionID).deliveredUnits, 2_000);

  authority.tick({ nowMs: 7_000 });
  fleet.state.report = {
    delivered: true,
    deliveredUnits: 3_000,
    deliveryID: "LEM-ice-trip-2",
  };
  authority.tick({ nowMs: 8_000 });
  const complete = store.getMission(created.data.missionID);
  assert.equal(complete.phase, PHASE.COMPLETE);
  assert.equal(complete.deliveredUnits, 5_000);
  assert.deepEqual(complete.deliveryReceipts, {
    "LEM-ice-trip-1": 2_000,
    "LEM-ice-trip-2": 3_000,
  });
  assert.equal(complete.iceClaim.status, "fulfilled");
});

test("a refused mission-row save replays the station receipt without double credit", () => {
  const store = createMemoryStore();
  const save = store.saveMission;
  let refuseReceiptSave = false;
  store.saveMission = mission => {
    if (refuseReceiptSave && mission.deliveryReceipts?.["LEM-refused-save"]) {
      refuseReceiptSave = false;
      return { success: false, errorMsg: "TEST_SAVE_REFUSED" };
    }
    return save(mission);
  };
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });
  fleet.state.report = {
    delivered: true,
    deliveredUnits: 2_000,
    deliveryID: "LEM-refused-save",
  };

  refuseReceiptSave = true;
  const refused = authority.tick({ nowMs: 4_000 });
  assert.equal(refused.writeFailures[0].errorMsg, "TEST_SAVE_REFUSED");
  assert.equal(store.getMission(created.data.missionID).deliveredUnits, 0);

  authority.tick({ nowMs: 5_000 });
  const recovered = store.getMission(created.data.missionID);
  assert.equal(recovered.deliveredUnits, 2_000);
  assert.deepEqual(recovered.deliveryReceipts, { "LEM-refused-save": 2_000 });
});

test("ice in transit reduces the field claim before station credit", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });

  fleet.state.report = {
    returning: true,
    pendingCargoUnits: 2_000,
    deliveredUnits: 0,
  };
  authority.tick({ nowMs: 4_000 });
  let mission = store.getMission(created.data.missionID);
  assert.equal(mission.deliveredUnits, 0);
  assert.equal(mission.iceClaim.remainingUnits, 3_000);
  const status = authority.getStatus({ nowMs: 4_001 }).missions
    .find(row => row.missionID === created.data.missionID);
  assert.equal(status.remainingUnits, 5_000);
  assert.equal(status.pendingCargoUnits, 2_000);

  fleet.state.report = {
    delivered: true,
    deliveredUnits: 2_000,
    deliveryID: "LEM-ice-in-transit",
    pendingCargoUnits: 0,
  };
  authority.tick({ nowMs: 5_000 });
  mission = store.getMission(created.data.missionID);
  assert.equal(mission.deliveredUnits, 2_000);
  assert.equal(mission.iceClaim.remainingUnits, 3_000);
});

test("denied station credit preserves the mission and recoverable cargo", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
    phaseTimeoutMs: 1_000,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });

  fleet.state.report = {
    returning: true,
    custodyPending: true,
    pendingCargoUnits: 2_000,
    depositID: "LEM-denied-credit",
    blocker: "ICE_DESTINATION_DENIED",
  };
  authority.tick({ nowMs: 30_000 });
  const mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.RETURNING);
  assert.equal(mission.lastError, "ICE_DESTINATION_DENIED");
  assert.equal(mission.deliveredUnits, 0);
  assert.equal(Number(mission.lostUnits || 0), 0);
  assert.equal(mission.iceClaim.status, "active");
  assert.equal(mission.iceClaim.remainingUnits, 3_000);
  assert.equal(fleet.state.releases.length, 0);
});

test("returned recovery cargo remains committed without reducing station demand", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
    phaseTimeoutMs: 1_000,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });

  fleet.state.report = {
    recoveringCargo: true,
    custodyPending: true,
    pendingCargoUnits: 2_000,
    deliveredUnits: 0,
    blocker: "ICE_DELIVERY_ROUTE_NOT_PERMITTED",
  };
  authority.tick({ nowMs: 30_000 });
  const mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.RETURNING);
  assert.equal(mission.lastError, "ICE_DELIVERY_ROUTE_NOT_PERMITTED");
  assert.equal(mission.deliveredUnits, 0);
  assert.equal(Number(mission.lostUnits || 0), 0);
  assert.equal(mission.iceClaim.status, "active");
  assert.equal(mission.iceClaim.remainingUnits, 3_000);
  assert.equal(fleet.state.releases.length, 0);
  const status = authority.getStatus({ nowMs: 30_001 }).missions
    .find(row => row.missionID === created.data.missionID);
  assert.equal(status.remainingUnits, 5_000);
  assert.equal(status.pendingCargoUnits, 2_000);
});

test("mission release marker survives until the fleet release succeeds", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  let releaseAllowed = false;
  fleet.releaseMiner = (flightID, details) => {
    fleet.state.releases.push({ flightID, ...details });
    return releaseAllowed
      ? { success: true }
      : { success: false, errorMsg: "ICE_FLIGHT_RELEASE_PERSISTENCE_PENDING" };
  };
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });
  fleet.state.report = {
    delivered: true,
    deliveredUnits: 5_000,
    deliveryID: "LEM-release-boundary",
  };

  const pending = authority.tick({ nowMs: 4_000 });
  let mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.COMPLETE);
  assert.equal(mission.pendingFlightRelease.flightID, "specialist-ice-miner");
  assert.equal(pending.writeFailures[0].errorMsg, "MINER_RELEASE_PENDING");

  releaseAllowed = true;
  authority.tick({ nowMs: 5_000 });
  mission = store.getMission(created.data.missionID);
  assert.equal(mission.pendingFlightRelease, undefined);
  assert.equal(mission.flightID, null);
  assert.equal(fleet.state.releases.length, 2);
});

test("a replayed destruction receipt reduces no station demand twice", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });
  fleet.state.report = {
    lost: true,
    blocker: "ICE_FLEET_LOST",
    lostUnits: 2_000,
    lossID: "ICE-LOSS-MM-ice-trip-1",
  };

  authority.tick({ nowMs: 4_000 });
  let mission = store.getMission(created.data.missionID);
  assert.equal(mission.deliveredUnits, 0);
  assert.equal(mission.lostUnits, 2_000);
  assert.deepEqual(mission.lossReceipts, { "ICE-LOSS-MM-ice-trip-1": 2_000 });

  // A process can see the same terminal operation again before its external
  // fleet release is durable. The stable loss receipt makes that replay inert.
  mission.phase = PHASE.ASSIGNED;
  mission.flightID = "specialist-ice-miner";
  delete mission.pendingFlightRelease;
  store.saveMission(mission);
  authority.tick({ nowMs: 5_000 });
  mission = store.getMission(created.data.missionID);
  assert.equal(mission.lostUnits, 2_000);
  assert.equal(Object.keys(mission.lossReceipts).length, 1);
});

test("successive casualty maps survive authority reconstruction without double-counting scalar compatibility", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  const dependencies = { store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0 };
  const authority = createMiningMissionAuthority(dependencies);
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });
  fleet.state.report = { custodyPending: true, pendingCargoUnits: 1200,
    lossReceipts: { "casualty-a": 800 }, lostUnits: 800 };
  authority.tick({ nowMs: 4_000 });
  assert.equal(store.getMission(created.data.missionID).lostUnits, 800);
  const reconstructed = createMiningMissionAuthority(dependencies);
  reconstructed.tick({ nowMs: 5_000 });
  fleet.state.report = { custodyPending: true, pendingCargoUnits: 0,
    lossReceipts: { "casualty-a": 800, "casualty-b": 1200 },
    lostUnits: 2000, lossID: "casualty-b" };
  reconstructed.tick({ nowMs: 6_000 });
  reconstructed.tick({ nowMs: 7_000 });
  const mission = store.getMission(created.data.missionID);
  assert.equal(mission.lostUnits, 2000);
  assert.equal(mission.deliveredUnits, 0);
  assert.deepEqual(mission.lossReceipts, { "casualty-a": 800, "casualty-b": 1200 });
});

test("cancelled mission records final cargo losses before releasing its recovery flight", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  let releaseAllowed = false;
  fleet.releaseMiner = () => ({ success: releaseAllowed, errorMsg: "CARGO_PENDING" });
  const dependencies = { store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0 };
  const authority = createMiningMissionAuthority(dependencies);
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });
  authority.cancelMission(created.data.missionID, { nowMs: 4_000 });
  fleet.state.report = { lossReceipts: { "cancelled-cargo-loss": 2000 }, lostUnits: 2000 };
  releaseAllowed = true;
  const restarted = createMiningMissionAuthority(dependencies);
  restarted.tick({ nowMs: 5_000 });
  const mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.FAILED);
  assert.equal(mission.deliveredUnits, 0);
  assert.equal(mission.lostUnits, 2000);
  assert.deepEqual(mission.lossReceipts, { "cancelled-cargo-loss": 2000 });
  assert.equal(mission.pendingFlightRelease, undefined);
});

test("cancelled mission retains successful recovery credit without becoming complete or reopening demand", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  let releaseAllowed = false;
  fleet.releaseMiner = () => ({ success: releaseAllowed, errorMsg: "CARGO_PENDING" });
  const dependencies = { store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0 };
  const authority = createMiningMissionAuthority(dependencies);
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });
  authority.cancelMission(created.data.missionID, { nowMs: 4_000 });
  const closed = store.getMission(created.data.missionID);
  fleet.state.report = { delivered: true, deliveredUnits: 2000, deliveryID: "recovered-after-cancel" };
  authority.tick({ nowMs: 5_000 });
  releaseAllowed = true;
  createMiningMissionAuthority(dependencies).tick({ nowMs: 6_000 });
  const mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.FAILED);
  assert.equal(mission.closedAtMs, closed.closedAtMs);
  assert.equal(mission.deliveredUnits, 2000);
  assert.deepEqual(mission.deliveryReceipts, { "recovered-after-cancel": 2000 });
  assert.equal(mission.pendingFlightRelease, undefined);
  assert.notEqual(mission.iceClaim?.status, "active");
});

test("a replaced field generation replans in the same system without inheriting its claim", () => {
  const store = createMemoryStore();
  let generation = "91:2";
  const fleet = createDynamicIceFleet({
    plan(request) {
      return createDynamicIceFleet({ generationKey: generation }).planKnownSpaceIce(request);
    },
  });
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });
  fleet.state.report = { beltEmpty: true, blocker: "ICE_FIELD_GENERATION_CHANGED" };
  authority.tick({ nowMs: 4_000 });

  generation = "92:0";
  fleet.state.report = { relocating: true };
  authority.tick({ nowMs: 5_000 });
  const mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.PLANNING);
  assert.equal(mission.iceClaim.generationKey, "92:0");
  assert.deepEqual(mission.triedSystemIDs, [], "a respawned slot was blacklisted with its old field");
  assert.equal(mission.iceClaimHistory[0].generationKey, "91:2");
  assert.equal(mission.iceClaimHistory[0].status, "released");
});

test("a failed durable flush blocks flight assignment until storage recovers", () => {
  const events = [];
  const store = createMemoryStore();
  let flushAllowed = true;
  store.flush = () => {
    events.push("flush");
    return flushAllowed
      ? { success: true }
      : { success: false, errorMsg: "TEST_FLUSH_FAILED" };
  };
  const fleet = createDynamicIceFleet({ events });
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: fleet,
    resourceIntelligence: {},
    clock: () => 0,
  });
  requestDynamicIce(authority);
  flushAllowed = false;

  const failed = authority.tick({ nowMs: 2_000 });
  assert.equal(failed.writeFailures[0].errorMsg, "TEST_FLUSH_FAILED");
  authority.tick({ nowMs: 3_000 });
  assert.equal(fleet.state.claims.length, 0);

  flushAllowed = true;
  events.length = 0;
  authority.tick({ nowMs: 4_000 });
  assert.equal(fleet.state.claims.length, 0);
  assert.equal(store.listMissions()[0].iceClaim.status, "active");
  authority.tick({ nowMs: 5_000 });
  assert.equal(fleet.state.claims.length, 1);
  assert.ok(events.indexOf("flush") < events.indexOf("claim-flight"));
});

test("capability and permission blockers preserve the ice demand for a bounded planning lifetime", () => {
  for (const blocker of [
    "NO_ICE_CAPABLE_FLEET",
    "NO_AUTHORIZED_ICE_SUPPLIER",
    "NO_REACHABLE_PERMITTED_ICE_FIELD",
  ]) {
    const store = createMemoryStore();
    const fleet = createDynamicIceFleet({
      plan: () => ({ success: false, errorMsg: blocker, data: { diagnostics: {} } }),
    });
    const authority = createMiningMissionAuthority({
      store,
      minerFleet: fleet,
      resourceIntelligence: {},
      clock: () => 0,
      assignmentRetryMs: 30_000,
      icePlanningLifetimeMs: 3_600_000,
    });
    const created = requestDynamicIce(authority);
    authority.tick({ nowMs: 2_000 });
    let mission = store.getMission(created.data.missionID);
    assert.equal(mission.phase, PHASE.PLANNING, blocker);
    assert.equal(mission.lastError, blocker);
    assert.equal(fleet.state.claims.length, 0);

    // The wait backs off instead of retrying every 30 s for ever...
    assert.equal(mission.nextAssignmentAtMs, 32_000);
    authority.tick({ nowMs: 32_000 });
    mission = store.getMission(created.data.missionID);
    assert.equal(mission.nextAssignmentAtMs, 32_000 + 60_000);
    const planned = fleet.state.plans.length;
    authority.tick({ nowMs: 60_000 });
    assert.equal(fleet.state.plans.length, planned, "a backed-off mission is not replanned early");

    // ...and is bounded: the request closes so its demand key stops deduping
    // later, right-sized requests into a request nothing can serve.
    authority.tick({ nowMs: 1_000 + 3_600_000 });
    mission = store.getMission(created.data.missionID);
    assert.equal(mission.phase, PHASE.FAILED, blocker);
    assert.equal(mission.lastError, `ICE_PLANNING_TIMED_OUT:${blocker}`);
    const later = requestDynamicIce(authority, { nowMs: 1_000 + 3_700_000 });
    assert.notEqual(later.duplicate, true);
    assert.notEqual(later.data.missionID, created.data.missionID);
  }
});

test("an oversized ice request is clamped to the largest satisfiable field instead of waiting for ever", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet({
    plan(request) {
      if (request.requestedUnits > 2_000) {
        return { success: false, errorMsg: "INSUFFICIENT_UNCOMMITTED_ICE",
          data: { diagnostics: { largestFreeUnits: 2_000, insufficientFields: 1 } } };
      }
      return createDynamicIceFleet().planKnownSpaceIce(request);
    },
  });
  const authority = createMiningMissionAuthority({
    store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0,
  });
  const created = requestDynamicIce(authority, { requestedUnits: 5_000 });
  authority.tick({ nowMs: 2_000 });
  let mission = store.getMission(created.data.missionID);
  assert.equal(mission.requestedUnits, 2_000);
  assert.equal(mission.requestedUnitsBeforeClamp, 5_000);
  assert.equal(mission.phase, PHASE.PLANNING);

  authority.tick({ nowMs: 3_000 });
  authority.tick({ nowMs: 4_000 });
  mission = store.getMission(created.data.missionID);
  assert.equal(mission.phase, PHASE.ASSIGNED);
  assert.equal(fleet.state.claims[0].requestedUnits, 2_000);

  // The economy keeps asking for 5,000; that must not undo the clamp.
  const replay = requestDynamicIce(authority, { requestedUnits: 5_000, nowMs: 5_000 });
  assert.equal(replay.duplicate, true);
  assert.equal(replay.requestedUnitsIgnored, 5_000);
  assert.equal(store.getMission(created.data.missionID).requestedUnits, 2_000);
});

test("a larger repeated request raises a mission that is still being planned and reports otherwise", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0,
  });
  const created = requestDynamicIce(authority, { requestedUnits: 5_000 });
  const raised = requestDynamicIce(authority, { requestedUnits: 8_000, nowMs: 1_500 });
  assert.equal(raised.duplicate, true);
  assert.equal(raised.requestedUnitsRaised, true);
  assert.equal(store.getMission(created.data.missionID).requestedUnits, 8_000);

  authority.tick({ nowMs: 2_000 });
  const reserved = requestDynamicIce(authority, { requestedUnits: 9_000, nowMs: 2_500 });
  assert.equal(reserved.requestedUnitsIgnored, 9_000);
  assert.equal(store.getMission(created.data.missionID).requestedUnits, 8_000);
});

test("persisted ice discovery keeps counts and a few samples, not a row per ineligible flight", () => {
  const store = createMemoryStore();
  const rejections = Array.from({ length: 600 }, (_, index) => ({
    flightID: `flight-${index}`,
    reason: index % 2 ? "NO_ICE_HARVESTING_CAPABILITY" : "DESTINATION_NOT_AUTHORIZED",
  }));
  const fleet = createDynamicIceFleet({
    plan: () => ({ success: false, errorMsg: "NO_ICE_CAPABLE_FLEET",
      data: { diagnostics: { candidateSystems: 4, fleetRejections: rejections } } }),
  });
  const authority = createMiningMissionAuthority({
    store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  const mission = store.getMission(created.data.missionID);
  assert.equal(mission.lastDiscovery.candidateSystems, 4);
  assert.equal(mission.lastDiscovery.fleetRejections, undefined);
  assert.equal(mission.lastDiscovery.fleetRejectionCount, 600);
  assert.deepEqual(mission.lastDiscovery.fleetRejectionsByReason,
    { NO_ICE_HARVESTING_CAPABILITY: 300, DESTINATION_NOT_AUTHORIZED: 300 });
  assert.equal(mission.lastDiscovery.fleetRejectionSamples.length, 3);
  assert.ok(JSON.stringify(mission).length < 3_000);
});

test("ice claim history is capped across reserve and release cycles", () => {
  const store = createMemoryStore();
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  let nowMs = 2_000;
  for (let cycle = 0; cycle < 14; cycle += 1) {
    fleet.state.report = { relocating: true };
    authority.tick({ nowMs }); nowMs += 1_000;
    authority.tick({ nowMs }); nowMs += 1_000;
    fleet.state.report = { replan: true, blocker: "ICE_TRIP_FAILED" };
    authority.tick({ nowMs }); nowMs += 1_000;
  }
  const mission = store.getMission(created.data.missionID);
  assert.equal(mission.iceClaimHistory.length, 8);
  assert.equal(mission.iceClaimHistory.at(-1).status, "released");
});

test("a healthy ice mission is not rewritten or flushed when only its clock moved", () => {
  const store = createMemoryStore();
  let saves = 0;
  let flushes = 0;
  const save = store.saveMission;
  store.saveMission = (mission) => { saves += 1; return save(mission); };
  store.flush = () => { flushes += 1; return { success: true }; };
  const fleet = createDynamicIceFleet();
  const authority = createMiningMissionAuthority({
    store, minerFleet: fleet, resourceIntelligence: {}, clock: () => 0,
  });
  const created = requestDynamicIce(authority);
  authority.tick({ nowMs: 2_000 });
  authority.tick({ nowMs: 3_000 });
  authority.tick({ nowMs: 4_000 });
  assert.equal(store.getMission(created.data.missionID).phase, PHASE.ASSIGNED);

  saves = 0;
  flushes = 0;
  for (let nowMs = 9_000; nowMs <= 29_000; nowMs += 5_000) authority.tick({ nowMs });
  assert.equal(saves, 0);
  assert.equal(flushes, 0);

  fleet.state.report = { mining: true };
  authority.tick({ nowMs: 34_000 });
  assert.equal(store.getMission(created.data.missionID).phase, PHASE.MINING);
  assert.equal(saves, 1);
  assert.equal(flushes, 1);
});

test("the store never prunes a closed mission that still owes a flight release", () => {
  const closedPhases = new Set([PHASE.COMPLETE, PHASE.FAILED]);
  const store = createMiningMissionStore({ maxClosedMissions: 50 });
  const pendingID = "MM-prune-pending-0001";
  store.saveMission({ missionID: pendingID, phase: PHASE.FAILED, resourceFamily: "ice",
    createdAtMs: 1, closedAtMs: 1, pendingFlightRelease: { flightID: "f-1", missionID: pendingID } });
  for (let index = 0; index < 60; index += 1) {
    store.saveMission({ missionID: `MM-prune-${String(index).padStart(4, "0")}`,
      phase: PHASE.COMPLETE, createdAtMs: 10 + index, closedAtMs: 10 + index });
  }
  const removed = store.pruneClosedMissions(closedPhases);
  assert.ok(removed >= 10);
  assert.ok(store.getMission(pendingID), "the oldest closed row owed a release and must survive");
  assert.equal(store.getMission("MM-prune-0000"), null);
  assert.ok(store.listUnsettledMissions(closedPhases).some(mission => mission.missionID === pendingID));
});

test("repeated shortage submission returns the open mission instead of duplicating it", () => {
  const store = createMemoryStore();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: createDynamicIceFleet(),
    resourceIntelligence: {},
  });
  const first = requestDynamicIce(authority);
  const replay = requestDynamicIce(authority, { nowMs: 2_000 });

  assert.equal(replay.success, true);
  assert.equal(replay.duplicate, true);
  assert.equal(replay.data.missionID, first.data.missionID);
  assert.equal(store.listMissions().length, 1);
});

test("the fleet adapter claims a specialist before starting a dynamic ice journey", () => {
  const calls = [];
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: { missions: {
      listDutyRoutes: () => [],
      claimMinerFlightForMission(flightID, missionID, typeID, options) {
        calls.push(["claim", flightID, missionID, typeID, options]);
        return { success: true, data: { flightID } };
      },
      claimKnownSpaceIce(request) {
        calls.push(["journey", request.icePlan.flightID]);
        return { success: true, data: {
          flightID: request.icePlan.flightID,
          supplierCorporationID: 98190101,
        } };
      },
      releaseMinerFlightClaim: () => ({ success: true }),
    } },
  });
  const result = adapter.claimMiner({
    missionID: "MM-ice",
    typeID: WHITE_GLAZE,
    resourceFamily: "ice",
    corporationID: 1000009,
    factionID: 500001,
    stationID: 60000880,
    destinationSystemID: 30_002_781,
    requestedUnits: 2_000,
    routeID: `known-space-ice:91:2:${WHITE_GLAZE}`,
    icePlan: { flightID: "specialist" },
  });

  assert.equal(result.success, true);
  assert.deepEqual(calls.map(row => row[0]), ["claim", "journey"]);
  assert.equal(calls[0][4].corporationID, 1000009);
  assert.equal(calls[0][4].resourceFamily, "ice");
  assert.equal(calls[0][4].dynamicIceJourney, true);
});

test("a dynamic journey refusal rolls its flight claim back", () => {
  const released = [];
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: { missions: {
      listDutyRoutes: () => [],
      claimMinerFlightForMission: flightID => ({ success: true, data: { flightID } }),
      claimKnownSpaceIce: () => ({ success: false, errorMsg: "ICE_FIELD_SUPPLY_CHANGED" }),
      releaseMinerFlightClaim: (flightID, missionID) => {
        released.push([flightID, missionID]);
        return { success: true };
      },
    } },
  });
  const result = adapter.claimMiner({
    missionID: "MM-ice",
    typeID: WHITE_GLAZE,
    resourceFamily: "ice",
    routeID: `known-space-ice:91:2:${WHITE_GLAZE}`,
    icePlan: { flightID: "specialist" },
  });

  assert.equal(result.errorMsg, "ICE_FIELD_SUPPLY_CHANGED");
  assert.deepEqual(released, [["specialist", "MM-ice"]]);
});

test("a dynamic ice release keeps the flight claim while cargo recovery is pending", () => {
  const released = [];
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: { missions: {
      listDutyRoutes: () => [],
      releaseKnownSpaceIce: () => ({
        success: false,
        errorMsg: "ICE_CARGO_RECOVERY_PENDING",
      }),
      releaseMinerFlightClaim(flightID, missionID) {
        released.push([flightID, missionID]);
        return { success: true };
      },
    } },
  });

  const result = adapter.releaseMiner("specialist", {
    missionID: "MM-ice",
    resourceFamily: "ice",
    nowMs: 1_000,
  });
  assert.equal(result.success, false);
  assert.equal(result.errorMsg, "ICE_CARGO_RECOVERY_PENDING");
  assert.deepEqual(released, []);
});

test("a dynamic ice release is retried until the fleet claim is durable", () => {
  const calls = [];
  let durable = false;
  const adapter = createMiningMissionFleetAdapter({
    livingUniverse: { missions: {
      listDutyRoutes: () => [],
      releaseKnownSpaceIce(flightID, missionID) {
        calls.push(["journey-release", flightID, missionID]);
        return true;
      },
      releaseMinerFlightClaim(flightID, missionID) {
        calls.push(["claim-release", flightID, missionID]);
        return { success: true };
      },
      checkpointKnownSpaceIce() {
        calls.push(["checkpoint", durable]);
        return durable;
      },
    } },
  });

  const pending = adapter.releaseMiner("specialist", {
    missionID: "MM-ice",
    resourceFamily: "ice",
    nowMs: 1_000,
  });
  assert.equal(pending.success, false);
  assert.equal(pending.errorMsg, "ICE_FLIGHT_RELEASE_PERSISTENCE_PENDING");

  durable = true;
  const released = adapter.releaseMiner("specialist", {
    missionID: "MM-ice",
    resourceFamily: "ice",
    nowMs: 2_000,
  });
  assert.equal(released.success, true);
  assert.equal(calls.filter(row => row[0] === "checkpoint").length, 2);
});

// The real store, against the real gameStore table. The cases above run on a
// memory stub so they stay fast; these two prove the table exists, is owned by
// service:mining, and holds a mission across a read.
const {
  createMiningMissionStore,
} = require(path.join(repoRoot, "server/src/_secondary/miningMissions/miningMissionStore"));

test("a mission written to the gameStore table reads back whole", async t => {
  const store = createMiningMissionStore();
  const authority = createMiningMissionAuthority({
    store,
    minerFleet: createStubFleet(),
    resourceIntelligence: { systemsForAsteroidType: () => [30_000_140] },
    now: () => 5_000,
  });

  const created = requestVeldspar(authority, { nowMs: 5_000 });
  assert.equal(created.success, true, created.errorMsg);
  authority.tick({ nowMs: 6_000 });

  const stored = store.getMission(created.data.missionID);
  assert.ok(stored, "the mission did not survive the write");
  assert.equal(stored.phase, PHASE.ASSIGNED);
  assert.equal(stored.typeID, VELDSPAR);
  assert.equal(stored.systemID, 30_000_140);
  assert.ok(stored.planningQueueOrder > 0, "the durable queue order was not stored with the mission");
  // #457: a slow worker can still own the write when the tick's wait budget runs out.
  // Wait for that batch once, without submitting the mission again.
  let flushed = store.flush();
  if (flushed.pending === true) {
    t.diagnostic(`Waiting for the mission save (${flushed.errorMsg})`);
    await require("./helpers/finishPending").waitForSave(store.MISSION_TABLE);
    flushed = store.flush();
  }
  assert.equal(flushed.success, true, "the table would not flush durably");
  const saved = require("../src/gameStore").readPersisted(store.MISSION_TABLE, `/missionsByID/${stored.missionID}`);
  assert.equal(saved.success, true, saved.errorMsg);
  assert.deepEqual(saved.data, stored);
});

test("a mission id with a path separator in it is refused rather than written elsewhere", () => {
  const store = createMiningMissionStore();
  assert.equal(
    store.saveMission({ missionID: "MM-1/../demandsByID", phase: "planning" }).errorMsg,
    "UNSAFE_ROW_KEY",
  );
});

test("the service ships ON (b30) and builds", () => {
  const service = require(path.join(repoRoot, "server/src/_secondary/miningMissions/server"));

  // The claim is about the *shipped* default, so read the schema rather than
  // `service.enabled`, which resolves the operator's merged config. b30: ships ON
  // (ice missions seen working in the b29 proof run).
  const schema = require(path.join(repoRoot, "server/src/config/schema/xeve"));
  const entry = schema.find((row) => row.key === "miningMissionsEnabled");
  assert.equal(
    entry.defaultValue,
    true,
    "b30: the mining mission layer ships ON",
  );
  assert.equal(service.serviceName, "miningMissions");
  // exec is a no-op while it is off, which is what the loader relies on. Only
  // meaningful on an install that has not enabled the layer; on one that has,
  // exec would start a real tick and this case is not the place for that.
  if (!service._testing.isEnabled()) {
    assert.doesNotThrow(() => service.exec({}));
  }

  // Built by hand, because building it is where the wiring either resolves or
  // does not: the living universe surface, the ore index, the persisted belts.
  const built = service._testing.build();
  assert.equal(typeof built.requestMission, "function");
  assert.equal(typeof built.tick, "function");
  assert.equal(built.resume().missionCount >= 0, true);
});
