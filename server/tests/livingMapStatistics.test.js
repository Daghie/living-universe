"use strict";

// #391 (b22 D6): the in-game Map "Statistics" modes show Living Universe traffic.
//
// Client contract, read from the installed client's mapSvc.GetInfoOnPilotsBySolarSystemIDs:
//   sol, sta, statDivisor = GetClusterGameStatisticsForClient('EVE', ({}, {}, 0))
//   for key in sol: docked = sta.get(key, 0); inSpace = sol[key] - docked; system = key + 30000000
// so sol = all pilots in the system, sta = docked ones only, key = solarSystemID - 30000000.
//
// The rows live in 24 hourly buckets. startPersistence() saves them (J3), so they survive a restart.
// No world, no DB: the pilots, sessions, clock and runtime are fixtures.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { performance } = require("node:perf_hooks");
const activity = require("../src/services/map/livingMapActivity");
const MapService = require("../src/services/map/mapService");
const mapTelemetryState = require("../src/services/map/mapTelemetryState");
const MachoNetService = require("../src/services/machoNet/machoNetService");
const { createLivingUniverseRuntime } = require(path.join(
  __dirname, "../src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const world = require("./helpers/livingWorld");

const HOUR = 3_600_000;
const T0 = 1_800_000_000_000;
const KEY = 30_000_000;
const S1 = 30001044, S2 = 30001045, S3 = 30001046;
const entriesOf = (dict) => Object.fromEntries(dict.entries.map(([k, v]) => [k, v]));

test.beforeEach(() => activity._testing.reset());

// The directory's own count, over a fixture list (what countPilotsBySystem returns for these pilots).
function countsOf(pilots) {
  const counts = new Map();
  for (const pilot of pilots) {
    if (pilot.localVisible === false) continue; // only an explicit false hides a pilot (an undefined one counts, as before #391)
    const row = counts.get(pilot.solarSystemID) || [0, 0];
    row[0] += 1;
    if (pilot.presenceState === "docked" || pilot.stationID) row[1] += 1;
    counts.set(pilot.solarSystemID, row);
  }
  return counts;
}

// ---- P1: pilots in space / docked ------------------------------------------------------------

function pilotFixture(spy = { walks: 0 }) {
  const pilot = (solarSystemID, presenceState, extra = {}) => ({
    localVisible: true, solarSystemID, presenceState,
    stationID: presenceState === "docked" ? 60000001 : null, ...extra,
  });
  let nextCharacterID = 9;
  const player = (solarsystemid2, stationid) => ({ characterID: nextCharacterID++, solarsystemid2, stationid, socket: { destroyed: false } });
  activity._testing.setDeps({
    countPilotsBySystem: () => {
      spy.walks += 1;
      return countsOf([
        pilot(S1, "in_space"), pilot(S1, "in_space"), pilot(S1, "docked"),
        pilot(S2, "docked"),
        pilot(S3, "in_space", { localVisible: false }), // hidden from Local: not on the map either
      ]);
    },
    getSessions: () => [player(S1, null), player(S2, 60000002)],
  });
  return spy;
}

test("P1: sol counts everyone in the system, sta only the docked, keys are solarSystemID - 30000000", () => {
  pilotFixture();
  const [sol, sta, divisor] = new MachoNetService().Handle_GetClusterGameStatisticsForClient([], {});
  assert.equal(divisor, 1);
  assert.deepEqual(entriesOf(sol), { [S1 - KEY]: 4, [S2 - KEY]: 2 });
  assert.deepEqual(entriesOf(sta), { [S1 - KEY]: 1, [S2 - KEY]: 2 });
  for (const [key, docked] of Object.entries(entriesOf(sta))) {
    assert.ok(docked <= entriesOf(sol)[key], "sta stays a subset of sol (client: inSpace = sol - sta)");
  }
});

// #504: the star map counts like stock EveJS 261115.2 / retail: known space only, one count per character, and a
// pilot docked in a player structure is docked.
test("#504: wormhole and abyssal space (31M and up) is not on the star map", () => {
  activity._testing.setDeps({ countPilotsBySystem: () => new Map([[S1, [2, 0]], [31000005, [3, 1]], [32000001, [1, 0]]]),
    getSessions: () => [{ characterID: 40, solarsystemid2: 31000006 }, { characterID: 41, solarsystemid2: S2 }] });
  const [sol, sta] = new MachoNetService().Handle_GetClusterGameStatisticsForClient([], {});
  assert.deepEqual(entriesOf(sol), { [S1 - KEY]: 2, [S2 - KEY]: 1 });
  assert.deepEqual(entriesOf(sta), {});
});

test("#504: a character with two sessions counts once", () => {
  activity._testing.setDeps({ countPilotsBySystem: () => new Map(), getSessions: () => [
    { characterID: 50, solarsystemid2: S1 }, { characterID: 50, solarsystemid2: S1 },
    { characterID: 51, solarsystemid2: S1, stationid: 60000001 }, { characterID: 51, solarsystemid2: S1, stationid: 60000001 },
    { characterID: 0, solarsystemid2: S1 }] });
  const [sol, sta] = new MachoNetService().Handle_GetClusterGameStatisticsForClient([], {});
  assert.deepEqual(entriesOf(sol), { [S1 - KEY]: 2 });
  assert.deepEqual(entriesOf(sta), { [S1 - KEY]: 1 });
});

test("#504: a pilot docked in a player structure is docked, not in space", () => {
  activity._testing.setDeps({ countPilotsBySystem: () => new Map(), getSessions: () => [
    { characterID: 60, solarsystemid2: S1, structureid: 1_000_000_000_001 },
    { characterID: 61, solarsystemid2: S1, structureID: 1_000_000_000_002 },
    { characterID: 62, solarsystemid2: S1 }] });
  const [sol, sta] = new MachoNetService().Handle_GetClusterGameStatisticsForClient([], {});
  assert.deepEqual(entriesOf(sol), { [S1 - KEY]: 3 });
  assert.deepEqual(entriesOf(sta), { [S1 - KEY]: 2 }, "two structure-docked; the third is in space");
});

test("P1 control: an empty universe still answers ({}, {}, 1)", () => {
  activity._testing.setDeps({ countPilotsBySystem: () => new Map(), getSessions: () => [] });
  const [sol, sta, divisor] = new MachoNetService().Handle_GetClusterGameStatisticsForClient([], {});
  assert.deepEqual([sol.entries, sta.entries, divisor], [[], [], 1]);
});

test("P1: the answer is memoised for 60 s, then the directory is walked again", () => {
  const spy = pilotFixture();
  let now = T0;
  activity._testing.setClock(() => now);
  const service = new MachoNetService();
  service.Handle_GetClusterGameStatisticsForClient([], {});
  now += 59_000;
  service.Handle_GetClusterGameStatisticsForClient([], {});
  assert.equal(spy.walks, 1, "inside 60 s no directory walk");
  now += 2_000;
  service.Handle_GetClusterGameStatisticsForClient([], {});
  assert.equal(spy.walks, 2, "after 60 s it walks again");
});

test("P1 invariants: key offset exact (30000142 -> 142), integer values, sta[k] <= sol[k], no sta key without sol", () => {
  const lu = (solarSystemID, presenceState) => ({ localVisible: true, solarSystemID, presenceState, stationID: presenceState === "docked" ? 60003760 : null });
  activity._testing.setDeps({
    countPilotsBySystem: () => countsOf([lu(30000142, "docked"), lu(30000142, "docked"), lu(30000144, "in_space"), lu(30000144, "docked"), lu(30002187, "docked")]),
    getSessions: () => [{ characterID: 5, solarsystemid2: 30000142, stationid: 60003760, socket: { destroyed: false } },
      { characterID: 6, solarsystemid2: 30002187, socket: { destroyed: false } }],
  });
  const [sol, sta, divisor] = new MachoNetService().Handle_GetClusterGameStatisticsForClient([], {});
  const solMap = entriesOf(sol), staMap = entriesOf(sta);
  assert.equal(divisor, 1);
  assert.deepEqual(solMap, { 142: 3, 144: 2, 2187: 2 });
  assert.deepEqual(staMap, { 142: 3, 144: 1, 2187: 1 });
  for (const [key, value] of [...Object.entries(solMap), ...Object.entries(staMap)]) {
    assert.ok(Number.isInteger(Number(key)) && Number.isInteger(value), `integer key/value ${key}=${value}`);
  }
  for (const [key, docked] of Object.entries(staMap)) {
    assert.ok(key in solMap, `sta key ${key} has a sol key`);
    assert.ok(docked <= solMap[key], `sta[${key}] <= sol[${key}]`);
  }
});

test("P1: no pilot counter registered (LU off) -> ({}, {}, 1), no throw", () => {
  const was = activity._testing.unregisterPilotCounter();
  try {
    activity._testing.reset(); // default deps: the registered counter (none) + the real session registry (no players here)
    const [sol, sta, divisor] = new MachoNetService().Handle_GetClusterGameStatisticsForClient([], {});
    assert.deepEqual([sol.entries, sta.entries, divisor], [[], [], 1]);
  } finally {
    activity.registerPilotCounter(was);
  }
});

// ---- J1 / K1: LU jumps and off-grid kills -----------------------------------------------------

const PREV = 30001044, SYSTEM = 30001045, NEXT = 30001046;
const GATE_OUT = 50002840, GATE_IN = 50002839, GATE_NEXT_SIDE = 50002841;
const STATION = 60009001, HULL = 7001, NOW = 1_800_000_000_000;

// A hauler at its gate, as tests/livingFlightEscape.test.js builds it, trimmed to a jump.
function luFixture(actorCount = 1) {
  const hull = { itemID: HULL, kind: "ship", nativeNpc: true, systemID: SYSTEM, typeID: 653,
    livingUniverseFlightID: "flight", livingUniverseActorID: "hauler-actor", npcRole: "hauler",
    position: { x: 0, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 }, mode: "STOP", radius: 100,
    lockedTargets: new Map(), activeModuleEffects: new Map() };
  const statics = [
    { itemID: GATE_OUT, kind: "stargate", destinationSolarSystemID: NEXT, radius: 15000, position: { x: 0, y: 0, z: 0 } },
    { itemID: GATE_IN, kind: "stargate", destinationSolarSystemID: PREV, radius: 15000, position: { x: 9e11, y: 0, z: 0 } },
    { itemID: STATION, kind: "station", radius: 20000, ownerID: 1000135, position: { x: 3e11, y: 0, z: 0 } },
  ];
  const entities = new Map([[HULL, hull]]);
  const scene = { systemID: SYSTEM, sessions: new Map(), staticEntities: statics,
    getEntityByID: id => entities.get(id) || null, hasQueuedWarpOrder: () => false,
    removeDynamicEntity: id => entities.delete(id), getSortedPendingTargetLocks: () => [] };
  const space = { scenes: new Map([[SYSTEM, scene]]), warpDynamicEntityToPoint: () => ({ success: true }) };
  const controller = { entityID: HULL, runtimeKind: "nativeCombat", lastAggressedAtMs: 0, lastAggressorID: 0 };
  const runtime = createLivingUniverseRuntime({
    logPilotState: () => {},
    config: { livingConflictEnabled: true, livingConflictProtectionEnabled: true }, spaceRuntime: space,
    npcService: { getControllerByEntityID: id => id === HULL ? controller : null,
      destroyNpcControllerByEntityID: id => entities.delete(id), setBehaviorOverrides: () => ({ success: true }) },
    nativeNpcStore: { getNativeEntity: () => null, listNativeModulesForEntity: () => [], listNativeCargoForEntity: () => [] },
    npcData: { getNpcProfile: () => ({ shipTypeID: 653 }), getNpcLoadout: () => ({ modules: [], cargo: [] }) },
    livingStateStore: { writeState: () => ({ success: true }), flushDurably: () => ({ success: true }) },
    // The capsuleer layer books every loss through its own storage; without a fixture one the loss stays
    // CAPSULEER_RECORD_SAVE_PENDING and is never counted (as livingCapsuleerConflict.test.js injects).
    capsuleerStorage: (() => { const rows = {}; return { list: c => structuredClone(rows[c] || {}),
      put(c, id, row) { (rows[c] ||= {})[id] = structuredClone(row); return structuredClone(row); } }; })(),
    worldData: { ...require("../src/space/worldData"),
      getStationByID: id => id === STATION ? { stationID: STATION, solarSystemID: SYSTEM } : null,
      getSolarSystemByID: () => ({ security: 0.3 }), getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] },
    livingEconomyRuntime: { registerReplacementLoss: () => [], registerSalvageOpportunity: () => {},
      shouldHoldReplacementFlight: () => false, notifyStationArrival: () => {}, getFlightCargo: () => [] },
  });
  const actors = Array.from({ length: actorCount }, (_, index) => world.actor(`hauler-actor${index ? `-${index}` : ""}`, {
    liveEntityID: HULL, flightID: "flight", currentSystemID: SYSTEM, role: "hauler", corporationID: 1000135,
    factionID: 500011, homeStationID: STATION, homeSystemID: SYSTEM, pilot: { characterID: HULL + 100 + index }, shipTypeID: 653 }));
  const flight = world.flight("flight", actors, { family: "hauler", routeID: "route", currentSystemID: SYSTEM,
    currentNodeIndex: 1, direction: 1, materialized: true, entityIDs: [HULL], leadEntityID: HULL, phase: "gate_dwell",
    nextTransitionAtMs: NOW + 6000, homeCorporationID: 1000135, homeStationID: STATION, homeSystemID: SYSTEM });
  world.installUniverse({ runtime, actors, flights: [flight], nowMs: NOW });
  const route = { routeID: "route", kind: "network", systemIDs: [PREV, SYSTEM, NEXT], endpointStationIDs: [60000001, 60000002],
    edges: [{ sourceSystemID: PREV, destinationSystemID: SYSTEM, sourceGateID: 50000001, destinationGateID: GATE_IN },
      { sourceSystemID: SYSTEM, destinationSystemID: NEXT, sourceGateID: GATE_OUT, destinationGateID: GATE_NEXT_SIDE }] };
  runtime._testing.setRouteDefinitionsForTest([route]);
  const jump = () => {
    for (let now = NOW; now <= NOW + 15_000 && flight.materialized; now += 1000) runtime.machines.tickPhysical(space, route, flight, now);
  };
  return { runtime, flight, actors, jump };
}

// GetHistory's rows as a client gets them at time `at`: the service reads the clock itself.
function historyRowsAt(statID, hours, at) {
  const clock = Date.now;
  Date.now = () => at;
  try { return MapService._testing.buildHistoryRows(statID, hours); } finally { Date.now = clock; }
}

test("J1: a LU gate jump counts once per hull at the system it arrives in", () => {
  activity._testing.setClock(() => T0);
  const f = luFixture(2);
  f.jump();
  assert.equal(f.flight.currentSystemID, NEXT, "the fixture flight jumped");
  assert.equal(activity.listJumpCounts(1, T0).get(NEXT), 2, "two hulls = 2 jumps (hull weighted)");
  assert.equal(activity.listJumpCounts(1, T0).get(SYSTEM) || 0, 0, "nothing at the system it left");
});

test("J1: the LU path never calls the persisted recordSolarSystemJump (full-table write per jump)", (t) => {
  activity._testing.setClock(() => T0);
  const persisted = t.mock.method(mapTelemetryState, "recordSolarSystemJump", () => {});
  const f = luFixture(1);
  f.jump();
  assert.equal(activity.listJumpCounts(1, T0).get(NEXT), 1);
  assert.equal(persisted.mock.callCount(), 0);
});

test("J1 control: GetHistory jumps still carry the persisted player jumps and add the LU ones", (t) => {
  activity._testing.setClock(() => T0);
  t.mock.method(mapTelemetryState, "listJumpHistoryRows", () => [[S1, 2, 0, 0], [S2, 1, 0, 0]]);
  activity.recordJump(S2, 3, T0);
  activity.recordJump(S3, 1, T0);
  const rows = historyRowsAt(1, 1, T0);
  assert.deepEqual(rows.map((row) => row.slice(0, 2)), [[S1, 2], [S2, 4], [S3, 1]]);
});

test("K1: an off-grid LU conflict loss counts one kill at its system", () => {
  activity._testing.setClock(() => T0);
  const f = luFixture(1);
  f.runtime.machines.recordShipDestruction(f.actors[0], "conflict", { nowMs: NOW, systemID: SYSTEM });
  assert.equal(activity.listKillCounts(1, T0).get(SYSTEM), 1);
});

test("K1: a physical loss has a killmail already and adds nothing to the bucket", () => {
  activity._testing.setClock(() => T0);
  const f = luFixture(2);
  // recordShipLossTelemetry itself, as the killmail recorder calls it for a physical loss (:10422).
  assert.equal(f.runtime._testing.recordShipLossTelemetryForTest(f.actors[0], "physical", { nowMs: NOW, systemID: SYSTEM }), true,
    "the loss was booked (so a zero below is the source check, not a skipped call)");
  assert.equal(activity.listKillCounts(1, T0).get(SYSTEM) || 0, 0, "no double count");
  assert.equal(f.runtime._testing.recordShipLossTelemetryForTest(f.actors[1], "conflict", { nowMs: NOW + 1, systemID: SYSTEM }), true);
  assert.equal(activity.listKillCounts(1, T0 + 61_000).get(SYSTEM), 1, "the conflict loss next to it does count (read past the 60 s memo)");
});

test("K1: GetHistory kills add the LU losses as ship kills (not faction, not pod)", (t) => {
  activity._testing.setClock(() => T0);
  activity.recordKill(S1, T0);
  activity.recordKill(S1, T0);
  const rows = historyRowsAt(3, 1, T0);
  assert.deepEqual(rows.find((row) => row[0] === S1), [S1, 2, 0, 0]);
});

// ---- J2: 24 hourly buckets -------------------------------------------------------

test("J2: a jump 25 h ago is gone, one 23 h ago is still counted; narrower windows narrow", () => {
  activity.recordJump(S1, 1, T0);
  assert.equal(activity.listJumpCounts(24, T0 + 23 * HOUR).get(S1), 1);
  assert.equal(activity.listJumpCounts(24, T0 + 25 * HOUR).get(S1) || 0, 0);
  assert.equal(activity.listJumpCounts(1, T0 + 2 * HOUR).get(S1) || 0, 0);
});

test("J2: old buckets are dropped as new ones open (a ring of 24), and a restart starts empty", () => {
  for (let hour = 0; hour < 60; hour += 1) activity.recordJump(S1, 1, T0 + hour * HOUR);
  assert.ok(activity._testing.bucketCount() <= 24, `held ${activity._testing.bucketCount()}`);
  activity._testing.reset(); // a restart without persistence: the ring starts empty
  assert.equal(activity.listJumpCounts(24, T0 + 60 * HOUR).size, 0);
});

// ---- J3: the ring survives a restart ------------------------------------------------------

function fakeStore() {
  const rows = {};
  const writes = [];
  return {
    rows, writes,
    // what the table hands back after a restart: plain data, no Maps
    load: () => JSON.parse(JSON.stringify(rows)),
    saveSlot(index, row) { writes.push(index); rows[index] = JSON.parse(JSON.stringify(row)); return true; },
  };
}
const noShutdown = () => () => {};

test("J3: jumps and kills recorded before a restart are still in GetHistory after it", () => {
  const store = fakeStore();
  activity.startPersistence({ store, registerShutdown: noShutdown, nowMs: T0 });
  activity.recordJump(S1, 3, T0);
  activity.recordKill(S2, T0);
  assert.equal(activity.flush(), 1, "one dirty slot written");
  activity._testing.reset(); // the restart
  assert.equal(activity.listJumpCounts(24, T0).size, 0, "empty before the boot load");
  const started = activity.startPersistence({ store, registerShutdown: noShutdown, nowMs: T0 + 10 * 60_000 });
  assert.equal(started.loaded, 1);
  assert.equal(activity.listJumpCounts(1, T0 + 10 * 60_000).get(S1), 3);
  assert.equal(activity.listKillCounts(1, T0 + 10 * 60_000).get(S2), 1);
});

test("J3: a slot older than 24 h is dropped at boot; one 23 h old is kept", () => {
  const store = fakeStore();
  activity.startPersistence({ store, registerShutdown: noShutdown, nowMs: T0 });
  activity.recordJump(S1, 1, T0);
  activity.recordJump(S2, 1, T0 + 2 * HOUR);
  activity.flush();
  activity._testing.reset();
  activity.startPersistence({ store, registerShutdown: noShutdown, nowMs: T0 + 25 * HOUR });
  assert.equal(activity.listJumpCounts(24, T0 + 25 * HOUR).get(S1) || 0, 0, "T0 is 25 h old");
  assert.equal(activity.listJumpCounts(24, T0 + 25 * HOUR).get(S2), 1, "T0+2h is 23 h old");
});

test("J3: a bump never writes; a flush writes only the dirty slots", () => {
  const store = fakeStore();
  activity.startPersistence({ store, registerShutdown: noShutdown, nowMs: T0 });
  for (let i = 0; i < 50; i += 1) activity.recordJump(S1, 1, T0);
  assert.equal(store.writes.length, 0, "no store call inside recordJump");
  activity.flush();
  assert.equal(store.writes.length, 1);
  activity.flush();
  assert.equal(store.writes.length, 1, "nothing dirty, nothing written");
  activity.recordJump(S1, 1, T0 + HOUR);
  activity.flush();
  assert.equal(store.writes.length, 2, "only the new hour's slot");
});

test("J3: a failed write stays dirty and is retried; an unreadable store starts empty", () => {
  const store = fakeStore();
  let fail = true;
  const flaky = { load: () => { throw new Error("boom"); }, saveSlot: (i, r) => (fail ? false : store.saveSlot(i, r)) };
  assert.doesNotThrow(() => activity.startPersistence({ store: flaky, registerShutdown: noShutdown, nowMs: T0 }));
  activity.recordJump(S1, 1, T0);
  assert.equal(activity.flush(), 0);
  assert.equal(activity._testing.dirtyCount(), 1);
  fail = false;
  assert.equal(activity.flush(), 1);
  assert.equal(activity._testing.dirtyCount(), 0);
});

test("J3: the shutdown hook flushes", () => {
  const store = fakeStore();
  let hook = null;
  activity.startPersistence({ store, registerShutdown: (fn) => { hook = fn; return () => {}; }, nowMs: T0 });
  activity.recordKill(S1, T0);
  hook();
  assert.equal(store.writes.length, 1);
});

// ---- Cost -------------------------------------------------------------------------------------

test("cost: 100k bumps and cold history reads stay within loose median budgets", () => {
  const bumpMs = median(() => {
    for (let i = 0; i < 100_000; i += 1) activity.recordJump(30_000_000 + (i % 4000), 1, T0 + (i % 24) * HOUR);
  }, 5);
  assert.ok(bumpMs < 500, `median 100k bumps took ${bumpMs.toFixed(1)} ms`);
  const samples = [];
  for (let hours = 18; hours <= 24; hours += 1) { // a different window each time: every read is cold
    const at = performance.now();
    activity.listJumpCounts(hours, T0 + 23 * HOUR);
    samples.push(performance.now() - at);
  }
  samples.sort((a, b) => a - b);
  assert.ok(samples[3] <= 25, `median read ${samples[3].toFixed(2)} ms`);
  assert.equal([...activity.listJumpCounts(24, T0 + 23 * HOUR).values()].reduce((sum, n) => sum + n, 0), 500_000, "all five 100k-bump samples are counted");
  console.log(`cost medians: 100k bumps ${bumpMs.toFixed(2)} ms (< 500), cold read ${samples[3].toFixed(2)} ms (<= 25)`);
});

// ---- Perf M1-M6 (f97edd35, binding): one row each, costs printed -----------------------------------

const median = (fn, runs = 7) => {
  const samples = [];
  for (let i = 0; i < runs; i += 1) { const at = performance.now(); fn(i); samples.push(performance.now() - at); }
  samples.sort((a, b) => a - b);
  return samples[Math.floor(runs / 2)];
};

test("M1: a bump into the current hour adds a Map entry only for a new system, nothing else", () => {
  activity.recordJump(S1, 1, T0);
  const slot = activity._testing.slotAt(Math.floor(T0 / HOUR));
  const jumps = slot.jumps;
  for (let i = 0; i < 10_000; i += 1) activity.recordJump(S1, 1, T0 + i);
  assert.equal(activity._testing.slotAt(Math.floor(T0 / HOUR)).jumps, jumps, "same Map, no per-jump allocation of a new one");
  assert.equal(jumps.size, 1);
  assert.equal(jumps.get(S1), 10_001);
  const ms = median(() => { for (let i = 0; i < 1000; i += 1) activity.recordJump(S1, 1, T0); });
  console.log(`M1 median 1000 bumps: ${ms.toFixed(3)} ms`);
  assert.ok(ms < 1, `1000 bumps ${ms} ms`);
});

test("M2: the hour roll replaces the slot in O(1); it never scans the expiring entries", () => {
  for (let i = 0; i < 100_000; i += 1) activity.recordJump(30_000_000 + i, 1, T0);
  const old = activity._testing.slotAt(Math.floor(T0 / HOUR));
  const ms = median((run) => activity.recordJump(S1, 1, T0 + 24 * HOUR * (run + 1)), 1);
  // One roll over a 100k-entry slot: replaced, not walked.
  activity._testing.reset();
  for (let i = 0; i < 100_000; i += 1) activity.recordJump(30_000_000 + i, 1, T0);
  const at = performance.now();
  activity.recordJump(S1, 1, T0 + 24 * HOUR);
  const rollMs = performance.now() - at;
  console.log(`M2 roll over a 100k-entry slot: ${rollMs.toFixed(3)} ms (first ${ms.toFixed(3)} ms)`);
  assert.ok(rollMs < 0.5, `roll took ${rollMs} ms`);
  assert.notEqual(activity._testing.slotAt(Math.floor(T0 / HOUR)), old, "the slot object was replaced");
  assert.equal(activity._testing.slotAt(Math.floor(T0 / HOUR)).jumps.size, 1);
});

test("M3: the pilots answer is a memo hit when warm (<= 1 ms) and walks once per 60 s", () => {
  const spy = pilotFixture();
  let now = T0;
  activity._testing.setClock(() => now);
  activity.buildClusterStatistics();
  const ms = median(() => activity.buildClusterStatistics());
  console.log(`M3 warm median: ${ms.toFixed(4)} ms, walks ${spy.walks}`);
  assert.equal(spy.walks, 1);
  assert.ok(ms <= 1);
});

test("M3 equality: countPilotsBySystem matches the counts taken from listPilots()", () => {
  const directory = require("../src/space/npc/ambientTraffic/livingUniversePilotDirectory");
  directory.clear();
  const actors = Array.from({ length: 300 }, (_, i) => world.actor(`eq-${i}`, {
    currentSystemID: 30_000_000 + (i % 7), role: "hauler", pilot: { characterID: 91_000_000 + i } }));
  // A third of them docked, a few hidden from Local: the count must agree on both.
  const resolvePresence = (actor) => {
    const n = Number(String(actor.actorID).split("-")[1]);
    return n % 3 === 0 ? { stationID: 60000001, state: "docked" } : n % 11 === 0 ? { localVisible: false } : {};
  };
  directory.syncActors(actors, { resolvePresence });
  const expected = countsOf(directory.listPilots());
  const actual = directory.countPilotsBySystem();
  directory.clear();
  assert.ok(expected.size > 0);
  assert.ok([...expected.values()].some((row) => row[1] > 0), "the fixture has docked pilots");
  assert.deepEqual([...actual].sort((a, b) => a[0] - b[0]), [...expected].sort((a, b) => a[0] - b[0]));
});

test("M3: a cold pilots build at 20k LU pilots is <= 20 ms and never clones the directory (listPilots not called)", (t) => {
  const directory = require("../src/space/npc/ambientTraffic/livingUniversePilotDirectory");
  directory.clear();
  const actors = Array.from({ length: 20_000 }, (_, i) => world.actor(`m3-${i}`, {
    currentSystemID: 30_000_000 + (i % 5000), role: "hauler", pilot: { characterID: 90_000_000 + i } }));
  directory.syncActors(actors, {});
  const cloning = t.mock.method(directory, "listPilots");
  const ms = median(() => { activity._testing.reset(); activity.buildClusterStatistics(); }, 5);
  const stats = activity.buildClusterStatistics();
  console.log(`M3 cold median at 20k: ${ms.toFixed(2)} ms`);
  directory.clear();
  assert.equal(cloning.mock.callCount(), 0, "listPilots (clones every record) is not on the path");
  assert.equal(stats.sol.reduce((sum, [, n]) => sum + n, 0), 20_000, "every pilot counted");
  assert.ok(ms <= 20, `cold build ${ms.toFixed(1)} ms`);
});

test("M4: GetHistory visits each requested bucket entry at most once, and none inside the 60 s memo", (t) => {
  const persisted = t.mock.method(mapTelemetryState, "listJumpHistoryRows", () => []);
  const systems = 4166;
  for (let hour = 0; hour < 24; hour += 1) for (let i = 0; i < systems; i += 1) activity.recordJump(KEY + i, 1, T0 + hour * HOUR);
  let visited = 0;
  for (let hour = 0; hour < 24; hour += 1) {
    const jumps = activity._testing.slotAt(Math.floor(T0 / HOUR) + hour).jumps;
    const entries = jumps[Symbol.iterator].bind(jumps);
    t.mock.method(jumps, Symbol.iterator, function* () {
      for (const row of entries()) { visited += 1; yield row; }
    });
  }
  const now = T0 + 23 * HOUR;
  const read = (hours, at, maxVisits) => {
    const before = visited, calls = persisted.mock.callCount();
    const rows = historyRowsAt(1, hours, at);
    assert.deepEqual(rows, Array.from({ length: systems }, (_, i) => [KEY + i, hours, 0, 0]), "every system has the requested hours of jumps");
    assert.equal(persisted.mock.callCount() - calls, 1, "one persisted player-history read per request");
    if (maxVisits > 0) assert.ok(visited > before, "the cold-read spy observed bucket entries");
    assert.ok(visited - before <= maxVisits, `GetHistory visited ${visited - before} bucket entries; bound ${maxVisits}`);
    console.log(`M4 GetHistory ${hours} h: ${visited - before} bucket entries visited (bound ${maxVisits})`);
  };
  read(24, now, 24 * systems);
  const first = activity.listJumpCounts(24, now);
  read(24, now + 59_000, 0);
  assert.equal(activity.listJumpCounts(24, now + 59_000), first, "same answer inside 60 s");
  read(24, now + 61_000, 24 * systems);
  assert.notEqual(activity.listJumpCounts(24, now + 61_000), first, "rebuilt after 60 s");
  read(18, now + 120_000, 18 * systems);
});

test("M5: a repeat client call inside the memo does no work beyond the memo hit", () => {
  const spy = pilotFixture();
  const service = new MachoNetService();
  const first = service.Handle_GetClusterGameStatisticsForClient([], {});
  for (let i = 0; i < 100; i += 1) service.Handle_GetClusterGameStatisticsForClient([], {});
  assert.equal(spy.walks, 1, "100 calls, one walk");
  assert.deepEqual(first[0].entries.length, 2);
});

test("M6: the ring is bounded: 60 h of traffic at 4000 systems holds <= 24 x 2 x 4000 entries", () => {
  for (let hour = 0; hour < 60; hour += 1) for (let i = 0; i < 4000; i += 4) {
    activity.recordJump(30_000_000 + i, 1, T0 + hour * HOUR); activity.recordKill(30_000_000 + i, T0 + hour * HOUR);
  }
  const held = activity._testing.entryCount();
  console.log(`M6 entries held after 60 h: ${held} (bound ${24 * 2 * 4000})`);
  assert.ok(held <= 24 * 2 * 4000);
  assert.ok(activity._testing.bucketCount() <= 24);
});
