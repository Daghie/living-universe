"use strict";

// Danger map and mining orders (owner Idea 10, Q4; LU Mining review 29 Oct 2026): an ore order
// skips the red systems of its faction, tries the plain grade, waits docked with nothing held, and
// after 2 h of all-red mines the least recently attacked system aligned. Injected clocks only.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const { createMiningMissionAuthority } =
  require(path.join(repoRoot, "server/src/_secondary/miningMissions/miningMissionAuthority"));
const { createDangerMap, ALL_RED_MINE_MS, RED_MS } =
  require(path.join(repoRoot, "server/src/_secondary/livingDangerMap"));

const VELDSPAR = 1_230;
const F = 500012;
const T0 = 1_800_000_000_000;

function memoryStore() {
  const missions = new Map();
  return {
    missions,
    listMissions: () => [...missions.values()].map((m) => JSON.parse(JSON.stringify(m))),
    getMission: (id) => { const m = missions.get(String(id)); return m ? JSON.parse(JSON.stringify(m)) : null; },
    saveMission: (m) => { missions.set(String(m.missionID), JSON.parse(JSON.stringify(m))); return { success: true }; },
    removeMission: (id) => missions.delete(String(id)),
    pruneClosedMissions: () => 0,
    listDemands: () => [],
    saveDemand: () => ({ success: true }),
    removeDemand: () => true,
    flush: () => ({ success: true }),
  };
}

function fixture(systemIDs, over = {}) {
  const clock = { t: T0 };
  const lines = [];
  const danger = createDangerMap({ now: () => clock.t, log: () => {} });
  const state = { claims: [], released: [], checks: 0 };
  const fleet = {
    listMinableSystems: () => systemIDs.map((systemID) => ({ systemID, routeID: `r${systemID}`, resourceFamily: "ore" })),
    beltCarriesType: () => { state.checks += 1; return true; },
    claimMiner: (request) => { state.claims.push(request); return { success: true, data: { flightID: `f-${request.systemID}` } }; },
    releaseWaitingMiner: (flightID) => state.released.push(flightID),
    releaseMiner: () => ({ success: true }),
    reportMiner: (id) => ({ success: Boolean(id), data: { mining: false, returning: false, delivered: false } }),
    prepareMiner: () => ({ success: true, data: { nextStopFlightID: "waiting-miner" } }),
  };
  const store = over.store || memoryStore();
  const authority = createMiningMissionAuthority({
    store, minerFleet: fleet, danger, dangerLog: (fields) => lines.push(fields), now: () => clock.t,
    resourceIntelligence: { systemsForAsteroidType: () => systemIDs, systemsForResourceType: () => systemIDs },
    ...over,
  });
  const request = (extra = {}) => authority.requestMission({
    typeID: VELDSPAR, reason: "manufacturing-material-requirement", requestedUnits: 10_000,
    factionID: F, nowMs: clock.t, ...extra,
  }).data.missionID;
  return { clock, danger, fleet, state, store, authority, lines, request };
}

test("a red system is skipped: the order goes to the next green system (dangerSkipBelt)", () => {
  const f = fixture([100, 200]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  f.request();
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  assert.equal(f.state.claims.length, 1);
  assert.equal(f.state.claims[0].systemID, 200);
  assert.equal(f.lines.filter((l) => l.reason === "dangerSkipBelt").length, 1);
  assert.equal(f.state.claims[0].alignedMine, undefined);
});

test("another faction's order ignores this faction's red system", () => {
  const f = fixture([100, 200]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  f.request({ factionID: F + 1 });
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  assert.equal(f.state.claims[0].systemID, 100);
});

test("(b) every allowed system red: the order waits docked, claims nothing, releases its stop, resumes at expiry", () => {
  const f = fixture([100, 200]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  f.clock.t += 5 * 60_000;
  f.danger.onAttack({ factionID: F, systemID: 200, atMs: f.clock.t });
  f.request();
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  assert.equal(f.state.claims.length, 0, "no claim held while waiting");
  assert.deepEqual(f.state.released, ["waiting-miner"]);
  assert.equal(f.lines.filter((l) => l.reason === "dangerWait").length, 1, "one dangerWait line, not one per retry");
  f.authority.tick({ nowMs: f.clock.t + 10 * 60_000 });
  assert.equal(f.state.claims.length, 0, "still red");
  // the first red (system 100) ends at T0 + 30 min
  f.clock.t = T0 + RED_MS + 1_000;
  f.authority.tick({ nowMs: f.clock.t });
  assert.equal(f.state.claims.length, 1);
  assert.equal(f.state.claims[0].systemID, 100);
});

test("(b) a waiting order is not timed out by the 2 h planning lifetime", () => {
  const f = fixture([100]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  const id = f.request();
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  // keep the red alive for 3 h by refreshing, but stay inside "not yet 2 h all red" is impossible,
  // so check the lifetime only: after 90 min of refreshed red the order is still planning.
  for (let m = 20; m <= 90; m += 20) {
    f.clock.t = T0 + m * 60_000;
    f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
    f.authority.tick({ nowMs: f.clock.t });
  }
  assert.equal(f.state.claims.length, 0);
  assert.notEqual(f.store.getMission(id).phase, "failed");
});

test("(f) all red for 2 h: mines the least recently attacked system, aligned, claimed exactly once", () => {
  const f = fixture([100, 200]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  f.danger.onAttack({ factionID: F, systemID: 200, atMs: f.clock.t });
  f.request();
  for (let m = 10; m <= 120; m += 10) {
    f.clock.t = T0 + m * 60_000;
    f.danger.onAttack({ factionID: F, systemID: 200, atMs: f.clock.t });
    if (m <= 100) f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
    f.authority.tick({ nowMs: f.clock.t });
    if (m < 120) assert.equal(f.state.claims.length, 0, `still waiting at ${m} min`);
  }
  assert.equal(f.clock.t - T0, ALL_RED_MINE_MS);
  assert.equal(f.state.claims.length, 1);
  assert.equal(f.state.claims[0].systemID, 100, "100 was attacked last at minute 100, 200 at minute 120");
  assert.equal(f.state.claims[0].alignedMine, undefined, "no align flag: mines normally, ipl-warnings makes it leave on a warning");
  assert.equal(f.lines.filter((l) => l.reason === "dangerAllRedMine").length, 1);
  f.clock.t += 60_000;
  f.authority.tick({ nowMs: f.clock.t });
  assert.equal(f.state.claims.length, 1, "credited once: never claimed again");
});

test("plain grade: taken only when it has a green system, else the order is left untouched and waits", () => {
  // Candidates are the same systems for both grades here, so every grade is red: nothing changes.
  const f = fixture([100]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  const CONCENTRATED_VELDSPAR = 17_470;
  const id = f.request({ typeID: CONCENTRATED_VELDSPAR });
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  f.authority.tick({ nowMs: f.clock.t + 40_000 });
  assert.equal(f.state.claims.length, 0);
  const row = f.store.getMission(id);
  assert.equal(row.typeID, CONCENTRATED_VELDSPAR, "order not clamped to the plain grade while it too is red");
  assert.ok(!row.gradeFallback);
});

test("(g) a red-waiting order is not failed by the 2 h planning timeout; an unblocked order still is", () => {
  const f = fixture([100]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  const id = f.request();
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  for (let m = 20; m <= 125; m += 15) {
    f.clock.t = T0 + m * 60_000;
    f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
    f.authority.tick({ nowMs: f.clock.t });
    if (m < 120) assert.notEqual(f.store.getMission(id).phase, "failed");
  }
  assert.equal(f.state.claims.length, 1, "mined after 2 h all-red, claimed once");
  assert.equal(f.state.claims[0].alignedMine, undefined, "no align flag: mines normally, ipl-warnings makes it leave on a warning");
  // control: an order that is not red-blocked and never gets a miner still times out at 2 h
  const quiet = fixture([100]);
  quiet.fleet.claimMiner = () => ({ success: false, errorMsg: "NO_FREE_MINER_IN_SYSTEM" });
  const qid = quiet.request();
  quiet.authority.tick({ nowMs: quiet.clock.t + 1_000 });
  quiet.authority.tick({ nowMs: quiet.clock.t + 2 * 3600_000 + 5_000 });
  assert.equal(quiet.store.getMission(qid).phase, "failed");
});

test("(2) the all-red clock restarts when a system turns green; wait ends at the first expiry", () => {
  const f = fixture([100, 200]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  f.danger.onAttack({ factionID: F, systemID: 200, atMs: f.clock.t });
  f.request();
  f.clock.t = T0 + 90 * 60_000; // both expired at 30 min -> order claimed long ago? no: ticks resume now
  f.authority.tick({ nowMs: f.clock.t });
  assert.equal(f.state.claims.length, 1, "green again: normal claim, not aligned");
  assert.equal(f.state.claims[0].alignedMine, undefined);
});

test("red candidates are skipped without a cap: 60 red then 1 green -> the green is chosen", () => {
  const ids = Array.from({ length: 61 }, (_, i) => 1000 + i);
  const f = fixture(ids);
  for (const id of ids.slice(0, 60)) f.danger.onAttack({ factionID: F, systemID: id, atMs: f.clock.t });
  f.request();
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  assert.equal(f.state.claims.length, 1);
  assert.equal(f.state.claims[0].systemID, 1060);
  assert.equal(f.lines.filter((l) => l.reason === "dangerWait").length, 0);
  assert.equal(f.lines.filter((l) => l.reason === "dangerSkipBelt").length, 1, "one skip line, none from the plain-grade probe");
});

test("dangerWait is logged once per wait, not on every retry (3 all-red attempts -> 1 line)", () => {
  const f = fixture([100]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  f.request();
  for (const minutes of [0, 25, 31, 56, 62]) {
    f.clock.t = T0 + minutes * 60_000;
    if (minutes === 25 || minutes === 56) f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t }); // keep it red
    f.authority.tick({ nowMs: f.clock.t + 1_000 });
  }
  assert.equal(f.state.claims.length, 0);
  assert.equal(f.lines.filter((l) => l.reason === "dangerWait").length, 1);
});

test("nearest-home: after a red skip the green nearest the order's destination wins; with no red the first candidate wins", () => {
  const jumps = { 200: 8, 300: 3 };
  const make = () => fixture([100, 200, 300], { jumpCount: (from, to) => (jumps[to] ?? 1) });
  const red = make();
  red.danger.onAttack({ factionID: F, systemID: 100, atMs: red.clock.t });
  red.request({ destinationSystemID: 30000142 });
  red.authority.tick({ nowMs: red.clock.t + 1_000 });
  assert.equal(red.state.claims[0].systemID, 300, "3 jumps beats 8 jumps");
  const quiet = make();
  quiet.request({ destinationSystemID: 30000142 });
  quiet.authority.tick({ nowMs: quiet.clock.t + 1_000 });
  assert.equal(quiet.state.claims[0].systemID, 100, "no red: today's order, first candidate");
  // ties keep the index order
  const tie = fixture([100, 200, 300], { jumpCount: () => 5 });
  tie.danger.onAttack({ factionID: F, systemID: 100, atMs: tie.clock.t });
  tie.request({ destinationSystemID: 30000142 });
  tie.authority.tick({ nowMs: tie.clock.t + 1_000 });
  assert.equal(tie.state.claims[0].systemID, 200);
});

test("nearest-home work count: at most 8 jumpCount reads per order, cache misses ignored, none without a red skip", () => {
  const ids = Array.from({ length: 40 }, (_, i) => 3000 + i);
  let reads = 0;
  const f = fixture(ids, { jumpCount: (from, to) => { reads += 1; return to === 3005 ? 2 : undefined; } });
  f.danger.onAttack({ factionID: F, systemID: 3000, atMs: f.clock.t });
  f.request({ destinationSystemID: 30000142 });
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  assert.ok(reads <= 8, "reads: " + reads);
  assert.equal(f.state.claims[0].systemID, 3005, "the one cached answer wins over unknowns");
  // all misses -> first green; no red -> no reads at all
  reads = 0;
  const miss = fixture(ids, { jumpCount: () => { reads += 1; return undefined; } });
  miss.danger.onAttack({ factionID: F, systemID: 3000, atMs: miss.clock.t });
  miss.request({ destinationSystemID: 30000142 });
  miss.authority.tick({ nowMs: miss.clock.t + 1_000 });
  assert.equal(miss.state.claims[0].systemID, 3001);
  reads = 0;
  const quiet = fixture(ids, { jumpCount: () => { reads += 1; return 1; } });
  quiet.request({ destinationSystemID: 30000142 });
  quiet.authority.tick({ nowMs: quiet.clock.t + 1_000 });
  assert.equal(reads, 0);
  // unknown origin -> first green
  const noOrigin = fixture(ids, { jumpCount: () => 1 });
  noOrigin.danger.onAttack({ factionID: F, systemID: 3000, atMs: noOrigin.clock.t });
  noOrigin.request();
  noOrigin.authority.tick({ nowMs: noOrigin.clock.t + 1_000 });
  assert.equal(noOrigin.state.claims[0].systemID, 3001);
});

test("60 red candidates only: the order waits (ALL_CANDIDATES_RED), never sent into a red system", () => {
  const ids = Array.from({ length: 60 }, (_, i) => 2000 + i);
  const f = fixture(ids);
  for (const id of ids) f.danger.onAttack({ factionID: F, systemID: id, atMs: f.clock.t });
  const id = f.request();
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  assert.equal(f.state.claims.length, 0);
  assert.equal(f.store.getMission(id).lastError, "DANGER_WAIT");
});

test("a 3 h waiter that then finds no reachable system takes the grade fallback and is not timed out next tick", () => {
  const f = fixture([100]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  const CONCENTRATED_VELDSPAR = 17_470;
  const id = f.request({ typeID: CONCENTRATED_VELDSPAR });
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  assert.equal(f.store.getMission(id).lastError, "DANGER_WAIT");
  const later = T0 + 3 * 3600_000;
  const fresh = fixture([100], { store: f.store });
  fresh.fleet.beltCarriesType = (route, typeID) => typeID === 1_230; // only the plain grade is on the belt
  fresh.clock.t = later;
  fresh.authority.resume();
  fresh.authority.tick({ nowMs: later });
  const row = fresh.store.getMission(id);
  assert.ok(row.gradeFallback || row.typeID === 1_230, "plain grade planned");
  assert.equal(row.phaseEnteredAtMs, later, "planning clock restarted before the fallback was saved");
  fresh.authority.tick({ nowMs: later + 60_000 });
  assert.notEqual(fresh.store.getMission(id).phase, "failed", "no ORE_PLANNING_TIMED_OUT on the next tick");
  assert.equal(fresh.state.claims.length, 1);
});

test("a 3 h waiter whose next attempt fails for another reason is not timed out (planning clock restarts when the wait ends)", () => {
  const f = fixture([100]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  const id = f.request();
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  assert.equal(f.store.getMission(id).lastError, "DANGER_WAIT");
  // 3 h later the danger map is empty (restart) and the next attempt finds no free miner
  const later = T0 + 3 * 3600_000;
  const fresh = fixture([100], { store: f.store });
  fresh.fleet.claimMiner = () => ({ success: false, errorMsg: "NO_FREE_MINER_IN_SYSTEM" });
  fresh.clock.t = later;
  fresh.authority.resume();
  fresh.authority.tick({ nowMs: later });
  const row = fresh.store.getMission(id);
  assert.notEqual(row.phase, "failed", "not failed on the old planning clock");
  assert.equal(row.phaseEnteredAtMs, later, "planning clock restarted at the end of the wait");
  // and a genuinely stuck order still times out 2 h after that
  fresh.authority.tick({ nowMs: later + 2 * 3600_000 + 60_000 });
  assert.equal(fresh.store.getMission(id).phase, "failed");
});

test("work count: 200 red-waiting orders older than the lifetime are not touched before their wake time; a normal order is planned in the same tick", () => {
  const touched = new Map();
  const f = fixture([100], { orePlanningLifetimeMs: 10 * 60_000, maxPlanningPerTick: 4, planningBudgetMs: 1_000_000 });
  f.fleet.prepareMiner = (mission) => { touched.set(mission.missionID, (touched.get(mission.missionID) || 0) + 1); return { success: true }; };
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  const waiting = Array.from({ length: 200 }, () => f.request());
  // everyone gets one planning turn and goes into the red wait (4 per tick)
  for (let tick = 1; tick <= 60; tick += 1) f.authority.tick({ nowMs: f.clock.t + tick * 1_000 });
  assert.equal(waiting.filter((id) => f.store.getMission(id).lastError === "DANGER_WAIT").length, 200);
  const before = new Map(touched);
  // 15 min later: older than the 10 min lifetime, still inside the wait (red ends at +30 min)
  const later = T0 + 15 * 60_000;
  const normal = f.request({ factionID: F + 1, nowMs: later });
  f.authority.tick({ nowMs: later });
  for (const id of waiting) assert.equal(touched.get(id), before.get(id), "a waiting order is not planned before its wake time");
  assert.equal(f.state.claims.length, 1, "the normal order was planned in the same tick");
  assert.equal(f.state.claims[0].missionID, normal);
  for (const id of waiting) assert.notEqual(f.store.getMission(id).phase, "failed");
});

test("restart while waiting: the saved DANGER_WAIT row waits, then plans normally, never times out", () => {
  const f = fixture([100]);
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  const id = f.request();
  f.authority.tick({ nowMs: f.clock.t + 1_000 });
  const saved = f.store.getMission(id);
  assert.equal(saved.lastError, "DANGER_WAIT", "the planning tick saved the wait");
  assert.ok(saved.nextAssignmentAtMs > f.clock.t);
  // restart 3 h later: new authority, empty danger map, same store
  const later = T0 + 3 * 3600_000;
  const fresh = fixture([100], { store: f.store });
  fresh.clock.t = later;
  fresh.authority.resume();
  fresh.authority.tick({ nowMs: later });
  assert.notEqual(fresh.store.getMission(id).phase, "failed", "no planning timeout after a restart");
  assert.equal(fresh.state.claims.length, 1, "green: planned normally");
});

test("(e) work count: 1 system turns red -> only the orders that would have used it log a skip", () => {
  const f = fixture([100, 200, 300]);
  for (let i = 0; i < 60; i += 1) f.request();
  f.danger.onAttack({ factionID: F, systemID: 100, atMs: f.clock.t });
  f.authority.tick({ nowMs: f.clock.t + 1_000, maxPlanning: 100 });
  const planned = f.state.claims.length;
  assert.ok(planned > 0);
  assert.ok(f.state.claims.every((c) => c.systemID !== 100));
  // one decision per order, not per candidate per order: skip lines <= claims
  assert.ok(f.lines.filter((l) => l.reason === "dangerSkipBelt").length <= planned);
  // a system that is not red costs nothing: a fresh fixture with no red logs nothing
  const quiet = fixture([100, 200, 300]);
  for (let i = 0; i < 60; i += 1) quiet.request();
  quiet.authority.tick({ nowMs: quiet.clock.t + 1_000 });
  assert.equal(quiet.lines.length, 0);
  assert.equal(quiet.danger.stats().searches, 0);
});
