"use strict";
// Item 26b (source fix): a corp flight follows its member's base. Rows F1-F11 of DESIGN-item26b-source-20261216.
// Real modules: createPlayerCorpMemberStore, createMemberShips (relocate / startMove / processDue), createPlayerCorpMemberService
// (relocateCorp), createCorpFlights + createMissionTravel, createDutyFlights, playerCorpOps (rally). Only ports / world data are fakes.
// "No restart" = the same engine; "restart" = a NEW createCorpFlights over the same saved rows.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { createMissionTravel } = require("../src/space/npc/ambientTraffic/livingMissionTravel");
const { createDutyFlights } = require("../src/_secondary/playerCorporations/playerCorpDutyFlights");
const { createPlayerCorpMemberStore } = require("../src/_secondary/playerCorporations/playerCorpMemberStore");
const { createMemberShips, WINDOW_MS, RELOCATION_WINDOWS } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { createPlayerCorpMemberService } = require("../src/_secondary/playerCorporations/playerCorpMemberService");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const opsHarness = require("./helpers/playerCorp/opsHarness");

const OLD_SYSTEM = 30000142, OLD_STATION = 60003142, NEW_SYSTEM = 30000146, NEW_STATION = 60004048;
const THIRD_SYSTEM = 30000150, THIRD_STATION = 60005001, AGENT_STATION = 60000002, RALLY_STATION = 60009001;
const ID = 2129000061, CORP = 98000001;
const clock = { t: 1000 };
const FAR = 10_000_000;            // a clock far past every window and relocation
const copy = value => JSON.parse(JSON.stringify(value));

function memoryRepo() {   // nested like the table repository (a directory read answers its children)
  const tables = {};
  function walk(table, pathArg, create) {
    const segments = String(pathArg).split("/").filter(Boolean);
    let node = tables[table] || (create ? (tables[table] = {}) : null);
    for (const segment of segments.slice(0, -1)) {
      if (!node) return { parent: null };
      if (!(segment in node)) { if (!create) return { parent: null }; node[segment] = {}; }
      node = node[segment];
    }
    return { parent: node, key: segments[segments.length - 1] };
  }
  return {
    read(table, pathArg) {
      const { parent, key } = walk(table, pathArg, false);
      return parent && key in parent ? { success: true, data: copy(parent[key]) } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
    },
    write(table, pathArg, value) { const { parent, key } = walk(table, pathArg, true); parent[key] = copy(value); return { success: true }; },
    remove(table, pathArg) { const { parent, key } = walk(table, pathArg, false); if (parent) delete parent[key]; return { success: true }; },
    flushTableSync: () => ({ success: true }),
  };
}
const memberRow = (characterID, extra = {}) => ({ characterID, corporationID: CORP, allianceID: 0, careerRole: "miner", hullTypeID: 587,
  state: "active", actorNumber: 0, pilot: { characterName: `Pilot ${characterID}` }, hangar: [], movement: null,
  homeSystemID: OLD_SYSTEM, homeStationID: OLD_STATION, ...extra });

function ownerPorts() {
  const stations = [NEW_STATION, OLD_STATION, THIRD_STATION, AGENT_STATION, RALLY_STATION]
    .map((itemID, i) => ({ itemID, kind: "station", position: { x: i, y: 0, z: 0 }, radius: 0 }));
  return { worldData: { getStaticSceneForSystem: () => stations, getStationByID: () => ({}), getStargatesForSystem: () => [] },
    getSceneAnchor: () => null, getSpaceRuntime: () => ({ scenes: new Map() }),
    getGate: (s, t) => (s === t ? null : { itemID: 90000000 + Number(t), kind: "stargate", position: { x: 2, y: 0, z: 0 }, radius: 0 }),
    getJourneyPath: (s, t) => [s, t], validateJourneyPath: () => true, marketTopology: { getShortestPath: (s, t) => [s, t] },
    dangerMap: () => ({ blockedCount: () => 0, isBlocked: () => false }), observed: () => false, pinned: () => false,
    getLiveEntities: () => [], getFlightActors: () => [], capture() {}, detachRoaming() {}, sync() {}, mark() {}, schedule() {}, cleanup() {}, cleanupEntity() {} };
}

const oldDuty = { routeID: `corp-duty:${ID}`, kind: "duty", stationID: OLD_STATION, systemID: OLD_SYSTEM, systemIDs: [OLD_SYSTEM], dutyAnchorID: OLD_STATION };
const endedIntent = { activity: "mine", systemID: OLD_SYSTEM, anchorID: -5, position: { x: 1, y: 0, z: 0 }, hullTypeID: 587, serial: 1,
  ownerID: `corp_work:${ID}`, windowStartMs: 1, windowEndMs: 2 };
const liveIntent = { activity: "mission", systemID: NEW_SYSTEM, anchorID: AGENT_STATION, agentStationID: AGENT_STATION, agentSystemID: NEW_SYSTEM,
  windowStartMs: 500, windowEndMs: 999999, ownerID: `corp_work:${ID}`, missionFlight: { stage: "accepted", acceptDueMs: 2000 } };
// A saved flight row as dev rows have it: no home*, the position and the duty route of the OLD base.
const legacyRow = (extra = {}, characterID = ID) => ({ characterID, serial: 2, flight: { flightID: `corp:${characterID}`, phase: "docked",
  currentSystemID: OLD_SYSTEM, stationID: OLD_STATION, role: "miner", members: [{ characterID, tripKey: "" }],
  corpRoute: { ...oldDuty, routeID: `corp-duty:${characterID}` }, routeID: `corp-duty:${characterID}`, ...extra } });

// One world: the real member store + ships over a memory repo, the saved flight rows, and an engine over them.
function world({ members = [memberRow(ID)], rows = null, hq = null, queue = true } = {}) {
  clock.t = 1000;
  const repo = memoryRepo();
  const store = createPlayerCorpMemberStore({ repo });
  for (const row of members) assert.equal(store.saveMember(row).success, true);
  const simRows = new Map(rows || []);
  const logs = [], writes = { n: 0 };
  const w = { repo, store, simRows, logs, writes, hq: hq || { stationID: NEW_STATION, solarSystemID: NEW_SYSTEM }, engine: null, off: null };
  w.ships = createMemberShips({ store, ladders: { getLadder: () => [], listCareers: () => [] },
    training: { requirementsMet: () => true, itemRequirements: () => [] }, wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: { resolve: () => ({ corporationID: CORP, ...w.hq }), moveIssuedHull: () => ({ success: true }) },
    projectSkills: () => ({}), publish: () => {}, DeadlineQueue, now: () => clock.t, setTimer: () => null, clearTimer: () => {} });
  w.boot = () => {            // a (re)start: a NEW engine over the same saved rows, the store observer registered once (wiring.js)
    if (w.off) w.off();
    if (w.engine) w.engine.stop();
    w.engine = createCorpFlights({ ownerPorts: ownerPorts(), createTravel: createMissionTravel,
      getMember: id => store.getMember(id), readRow: id => simRows.get(Number(id)) || null,
      saveRow: row => { writes.n += 1; simRows.set(Number(row.characterID), copy(row)); return { success: true }; }, getRoute: () => null,
      identity: { actorOf: () => ({ actorID: ID, pilot: { characterID: ID } }) },
      log: { info: l => logs.push(String(l)), warn: l => logs.push(String(l)) }, now: () => clock.t });
    // wiring.js: store.observeBase(id => composition.flightsView().followBase(id, "base-changed"))
    w.off = typeof store.observeBase === "function" ? store.observeBase(id => w.engine.followBase && w.engine.followBase(id, "base-changed")) : null;
    return w.engine;
  };
  w.boot();
  w.duty = () => createDutyFlights({ flights: w.engine, role: "miner", activity: "mine", now: () => clock.t, log: { warn() {}, info() {} } });
  // The next duty window (what the simulation's window start does): the member row as the store has it now.
  w.window = (extra = {}) => w.duty().start({ member: store.getMember(ID), row: simRows.get(ID), windowStartMs: clock.t,
    windowEndMs: clock.t + 100_000, systemID: OLD_SYSTEM, activity: "mine", hullTypeID: 587, at: clock.t, ...extra });
  w.mover = (id = ID) => w.engine.get(id);
  w.relocateStaged = (id, target) => {      // the work queue's relocation: startMove(relocate:true), then the landing
    const moved = w.ships.startMove(id, target, { relocate: true });
    assert.equal(moved.success, true, `startMove (${moved.errorMsg})`);
    return moved;
  };
  w.land = () => { clock.t += RELOCATION_WINDOWS * WINDOW_MS + 1; return w.ships.processDue(clock.t); };
  // The flight finished its window: back home, retired and docked (the journey engine's own arrival is not under test).
  w.finishWindow = (id = ID) => {
    const mover = w.engine.get(id), j = mover.missionJourney;
    if (j) j.status = "arrived";
    const docked = w.engine.dockAt(id, mover.homeStationID || mover.stationID, clock.t);
    assert.equal(docked.success, true, `dockAt (${docked.errorMsg})`);
  };
  return w;
}
const homeOf = mover => mover.missionJourney && mover.missionJourney.home && mover.missionJourney.home.systemID;
const snap = mover => copy({ cur: mover.currentSystemID, stn: mover.stationID, phase: mover.phase, j: mover.missionJourney, lj: mover.lastMissionJourney,
  intent: mover.intent, route: mover.corpRoute, routeID: mover.routeID, hs: mover.homeSystemID, hst: mover.homeStationID });
const NEW_BASE = { stationID: NEW_STATION, solarSystemID: NEW_SYSTEM };

test("F1 no mid-flight move: a base change while the flight is in space defers (IN_SPACE); the next window after it docks flies from the NEW base", () => {
  const w = world({ rows: [[ID, { characterID: ID, serial: 1 }]] });
  const first = w.window();
  assert.equal(first.success, true, `window 1 (${first.errorMsg})`);
  const mover = w.mover();
  assert.equal(homeOf(mover), OLD_SYSTEM);
  clock.t = 500_000;                                    // the window is over; the pilot is still in space
  const before = snap(mover), writesBefore = w.writes.n;
  w.relocateStaged(ID, NEW_BASE); w.land();             // P1 lands while the journey is outbound
  assert.equal(w.store.getMember(ID).homeStationID, NEW_STATION, "the member landed at the new base");
  assert.deepEqual(snap(mover), before, "position/journey untouched while it flew");
  assert.equal(w.writes.n, writesBefore, "a deferral writes nothing");
  assert.ok(w.logs.some(l => /base follow deferred: IN_SPACE/.test(l)), `IN_SPACE logged: ${JSON.stringify(w.logs)}`);
  w.finishWindow();
  clock.t += 1000;
  const next = w.window();
  assert.equal(next.success, true, `window 2 (${next.errorMsg})`);
  assert.equal(homeOf(w.mover()), NEW_SYSTEM, "journey.home.systemID is the NEW base system");
  w.engine.stop();
});

test("F2 no fight with a staged relocation: while the member travels the flight is not touched (MEMBER_TRAVELLING); after the landing the next window flies from the NEW base", () => {
  const w = world({ members: [memberRow(ID, { homeSystemID: NEW_SYSTEM, homeStationID: NEW_STATION })], rows: [[ID, legacyRow({ intent: endedIntent })]] });
  w.engine.stop(); w.boot();                               // loaded with the member already NEW and the saved position OLD (legacy)
  w.logs.length = 0;
  // a further staged relocation is under way: the flight (still OLD) must not move under it
  w.hq = { stationID: THIRD_STATION, solarSystemID: THIRD_SYSTEM };
  w.relocateStaged(ID, { stationID: THIRD_STATION, solarSystemID: THIRD_SYSTEM });
  assert.ok(w.store.getMember(ID).movement, "the member is travelling");
  const rowBefore = copy(w.simRows.get(ID)), writesBefore = w.writes.n;
  const mover = w.engine.ensure(w.store.getMember(ID), clock.t);   // a use while travelling
  assert.equal(mover.currentSystemID, OLD_SYSTEM, "the flight did not move while the member travels");
  assert.deepEqual(w.simRows.get(ID), rowBefore, "no row written");
  assert.equal(w.writes.n, writesBefore);
  assert.ok(w.logs.some(l => /deferred: MEMBER_TRAVELLING/.test(l)), `MEMBER_TRAVELLING logged: ${JSON.stringify(w.logs)}`);
  w.land();
  clock.t += 1000;
  const next = w.window({ systemID: THIRD_SYSTEM });
  assert.equal(next.success, true, `window after the landing (${next.errorMsg})`);
  assert.equal(homeOf(w.mover()), THIRD_SYSTEM, "flies from the base the member landed at");
  w.engine.stop();
});

test("F3 just-started order kept: a live window is never wiped by a base change (LIVE_WINDOW); the next window flies from the NEW base", () => {
  const w = world({ rows: [[ID, legacyRow({ currentSystemID: NEW_SYSTEM, stationID: AGENT_STATION, intent: copy(liveIntent) })]] });
  w.engine.stop(); w.boot();
  const mover = w.engine.ensure(w.store.getMember(ID), clock.t);
  const before = snap(mover);
  assert.equal(w.ships.relocate(ID, NEW_STATION, NEW_SYSTEM).success, true);        // P4: instant
  assert.deepEqual(snap(mover), before, "position and the live intent untouched");
  assert.deepEqual(mover.intent, liveIntent, "intent intact");
  assert.ok(w.logs.some(l => /deferred: LIVE_WINDOW/.test(l)), `LIVE_WINDOW logged: ${JSON.stringify(w.logs)}`);
  clock.t = 1_000_000;                                                               // the window is over
  const next = w.window({ systemID: NEW_SYSTEM });
  assert.equal(next.success, true, `next window (${next.errorMsg})`);
  assert.equal(homeOf(w.mover()), NEW_SYSTEM, "the next window flies from the NEW base");
  assert.equal(w.mover().intent.windowStartMs, 1_000_000, "the NEW intent is intact");
  w.engine.stop();
});

test("F4 instant relocate (center haul): the flight follows in the same step and the next window flies from the NEW base", () => {
  const w = world({ rows: [[ID, legacyRow({ intent: endedIntent })]] });
  w.engine.stop(); w.boot();
  w.engine.ensure(w.store.getMember(ID), clock.t);                                   // loaded while the base was still OLD
  const rel = w.ships.relocate(ID, NEW_STATION, NEW_SYSTEM, { hullID: 1 });
  assert.equal(rel.success, true, `relocate (${rel.errorMsg})`);
  assert.equal(w.simRows.get(ID).flight.homeStationID, NEW_STATION, "the saved flight carries the new base in the same step");
  assert.equal(w.mover().stationID, NEW_STATION);
  assert.deepEqual(w.mover().intent, endedIntent, "intent not wiped");
  clock.t += 1000;
  const res = w.window({ systemID: NEW_SYSTEM });
  assert.equal(res.success, true, `window (${res.errorMsg})`);
  assert.equal(homeOf(w.mover()), NEW_SYSTEM);
  w.engine.stop();
});

test("F4b the delivery flight ARRIVED at the new station: it is berthed there and the next window flies from the NEW base", () => {
  const arrived = { ownerID: `corp_work:${ID}`, kind: "corp_work", status: "arrived", destination: { systemID: NEW_SYSTEM, anchorID: NEW_STATION },
    systemIDs: [OLD_SYSTEM, NEW_SYSTEM], cursor: 1, home: { systemID: OLD_SYSTEM, anchorID: OLD_STATION } };
  const w = world({ rows: [[ID, legacyRow({ phase: "mission_waiting", currentSystemID: NEW_SYSTEM, missionJourney: arrived, intent: endedIntent })]] });
  w.engine.stop(); w.boot();
  w.engine.ensure(w.store.getMember(ID), clock.t);
  assert.equal(w.ships.relocate(ID, NEW_STATION, NEW_SYSTEM, { hullID: 1 }).success, true);
  const mover = w.mover();
  assert.equal(mover.phase, "docked");
  assert.equal(mover.stationID, NEW_STATION, "berthed at the new base");
  assert.equal(mover.missionJourney, null, "the arrived journey is retired");
  clock.t += 1000;
  const res = w.window({ systemID: NEW_SYSTEM });
  assert.equal(res.success, true, `window (${res.errorMsg})`);
  assert.equal(homeOf(w.mover()), NEW_SYSTEM);
  w.engine.stop();
});

test("F5 pilot 61 path: staged relocation arrival, THEN a restart: the first load repairs it and the next duty window starts from the NEW base", () => {
  // legacy row (old base, old duty route, a stale intent); the member relocated while no engine observed it
  const w = world({ rows: [[ID, legacyRow({ intent: endedIntent })]] });
  w.engine.stop();
  w.relocateStaged(ID, NEW_BASE); w.land();
  assert.equal(w.store.getMember(ID).homeStationID, NEW_STATION);
  w.boot();                                                                          // the restart
  const res = w.window({ systemID: NEW_SYSTEM });
  assert.equal(res.success, true, `duty.start (${res.errorMsg})`);
  assert.equal(homeOf(w.mover()), NEW_SYSTEM, "journey from the NEW base");
  w.engine.stop();
});

test("F6 center change: three members, the real relocateCorp: each flight follows its member's landing; the member whose base did not change is untouched", () => {
  const ids = [ID, ID + 1, ID + 2];
  const w = world({ members: [memberRow(ids[0]), memberRow(ids[1]), memberRow(ids[2], { homeSystemID: NEW_SYSTEM, homeStationID: NEW_STATION })],
    rows: [[ids[0], legacyRow({ intent: endedIntent }, ids[0])], [ids[1], legacyRow({ intent: endedIntent }, ids[1])],
      [ids[2], { characterID: ids[2], serial: 1, flight: { ...legacyRow({}, ids[2]).flight, currentSystemID: NEW_SYSTEM, stationID: NEW_STATION,
        corpRoute: { ...oldDuty, routeID: `corp-duty:${ids[2]}`, stationID: NEW_STATION, systemID: NEW_SYSTEM, systemIDs: [NEW_SYSTEM], dutyAnchorID: NEW_STATION } } }]] });
  w.engine.stop(); w.boot();
  for (const id of ids) w.engine.ensure(w.store.getMember(id), clock.t);
  const untouched = copy(w.simRows.get(ids[2])), writesBefore = w.writes.n;
  const service = createPlayerCorpMemberService({
    store: w.store,
    pilotDirectory: { syncActorChanges: () => ({ pilots: [] }), syncActors: () => ({ pilots: [] }), prepareActorIdentities: () => [], getPilotRecord: () => null, removePilots() {} },
    chatRuntime: { upsertSyntheticCorporationMembers() {}, syncSyntheticCorporationMembers() {}, removeSyntheticPilotMembers() {} },
    getCorporationRecord: id => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: NEW_STATION } : null),
    getStationByID: id => (id === NEW_STATION ? { stationID: id, solarSystemID: NEW_SYSTEM, stationName: "New" } : null),
    sourceID: "test", ladders: { getLadder: () => [], listCareers: () => [], isAvailable: () => true },
    training: { settle: (skills, through) => ({ skills, trainedThroughMs: through }), toPilotSkills: () => [], describe: () => ({}), seedSkills: () => ({}) },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) }, queue: () => null, defer: () => {}, DeadlineQueue,
    now: () => clock.t, setTimer: () => null, clearTimer: () => {},
  });
  const moved = service.relocateCorp(CORP);
  assert.equal(moved.data.moving, 2, "two members set off");
  assert.equal(w.store.getMember(ids[0]).homeStationID, OLD_STATION, "still travelling: the base is where it was");
  clock.t += RELOCATION_WINDOWS * WINDOW_MS + 1;
  assert.equal(service.processArrivals(clock.t).length, 2);
  for (const id of ids.slice(0, 2)) assert.equal(w.simRows.get(id).flight.homeStationID, NEW_STATION, `flight ${id} follows its landing`);
  assert.deepEqual(w.simRows.get(ids[2]), untouched, "the member whose base did not change: row deepEqual");
  clock.t += 1000;
  for (const id of ids.slice(0, 2)) {
    const res = w.duty().start({ member: w.store.getMember(id), row: w.simRows.get(id), windowStartMs: clock.t, windowEndMs: clock.t + 100_000,
      systemID: NEW_SYSTEM, activity: "mine", hullTypeID: 587, at: clock.t });
    assert.equal(res.success, true, `window ${id} (${res.errorMsg})`);
    assert.equal(homeOf(w.mover(id)), NEW_SYSTEM, `${id} flies from the NEW base`);
  }
  assert.ok(w.writes.n > writesBefore);
  w.engine.stop();
});

test("F7 a haul pickup never triggers a move: a hauler whose base did not change, with a haul route starting at the pickup, stays put; the saved row carries the base", () => {
  const haulRoute = { routeID: `corp_route:${ID}:3`, kind: "corp", characterID: ID, stationID: AGENT_STATION, systemIDs: [OLD_SYSTEM, NEW_SYSTEM],
    endpointStationIDs: [AGENT_STATION, OLD_STATION], direction: 1 };
  const w = world({ members: [memberRow(ID, { careerRole: "hauler" })], rows: [[ID, legacyRow({ corpRoute: haulRoute, routeID: haulRoute.routeID, role: "hauler" })]] });
  w.engine.stop(); w.boot();
  w.logs.length = 0;
  const mover = w.engine.ensure(w.store.getMember(ID), clock.t);
  const before = snap(mover);
  w.engine.ensure(w.store.getMember(ID), clock.t);                                   // a use
  assert.deepEqual(snap(mover), before, "position deepEqual");
  assert.equal(w.logs.some(l => /base \d+\/\d+->/.test(l)), false, `no base log: ${JSON.stringify(w.logs)}`);
  const res = w.engine.assign(ID, { kind: "corp_work", destination: { systemID: OLD_SYSTEM, anchorID: OLD_STATION } }, clock.t);
  assert.notEqual(res && res.success, false, `assign (${res && res.errorMsg})`);
  assert.equal(w.simRows.get(ID).flight.homeStationID, OLD_STATION, "the saved row now carries the base");
  assert.equal(w.simRows.get(ID).flight.homeSystemID, OLD_SYSTEM);
  assert.equal(w.mover().stationID, OLD_STATION, "never moved to the pickup");
  w.engine.stop();
});

test("F8 startup repair (pilot 61 state): old system/station + old duty route + a STALE intent, member NEW: the load moves it once, the intent is kept, the next window flies", () => {
  const w = world({ members: [memberRow(ID, { homeSystemID: NEW_SYSTEM, homeStationID: NEW_STATION })], rows: [[ID, legacyRow({ intent: endedIntent })]] });
  w.engine.stop(); w.logs.length = 0; w.boot();
  const mover = w.engine.ensure(w.store.getMember(ID), clock.t);                      // the first load
  assert.equal(mover.currentSystemID, NEW_SYSTEM, "moved at load");
  assert.equal(mover.stationID, NEW_STATION);
  assert.deepEqual(mover.intent, endedIntent, "the stale intent is kept, not wiped");
  assert.equal(w.logs.filter(l => /base \d+\/\d+->/.test(l)).length, 1, `one log line: ${JSON.stringify(w.logs)}`);
  clock.t += 1000;
  const res = w.window({ systemID: NEW_SYSTEM });
  assert.equal(res.success, true, `next window (${res.errorMsg})`);
  assert.equal(homeOf(w.mover()), NEW_SYSTEM);
  w.engine.stop();
});

test("F8b the same with a LIVE intent: deferred at load, that window flies as today, the next window after it ends flies from the NEW base", () => {
  const w = world({ members: [memberRow(ID, { homeSystemID: NEW_SYSTEM, homeStationID: NEW_STATION })],
    rows: [[ID, legacyRow({ intent: { ...endedIntent, windowEndMs: 999999 } })]] });
  w.engine.stop(); w.boot();
  const mover = w.engine.ensure(w.store.getMember(ID), clock.t);
  assert.equal(mover.currentSystemID, OLD_SYSTEM, "deferred: the live window finishes where it started");
  assert.ok(w.logs.some(l => /deferred: LIVE_WINDOW/.test(l)), JSON.stringify(w.logs));
  const during = w.window({ systemID: OLD_SYSTEM });
  assert.equal(during.success, true, `the live window still flies (${during.errorMsg})`);
  assert.equal(homeOf(w.mover()), OLD_SYSTEM);
  clock.t = 2_000_000;
  w.finishWindow();
  const next = w.window({ systemID: NEW_SYSTEM });
  assert.equal(next.success, true, `next window (${next.errorMsg})`);
  assert.equal(homeOf(w.mover()), NEW_SYSTEM);
  w.engine.stop();
});

test("F9 pilot 61, op rally and release after the repair: one load, then the op rally is issued from the NEW base and the release flies home to it", () => {
  const roster = [{ ...opsHarness.member(ID, "Pilot 61", "combat"), state: "active", homeSystemID: NEW_SYSTEM, homeStationID: NEW_STATION }];
  const logs = [];
  const simRows = new Map([[ID, legacyRow({ intent: endedIntent })]]);
  let opsWorld = null;
  const engine = createCorpFlights({ ownerPorts: ownerPorts(), createTravel: createMissionTravel,
    getMember: id => roster.find(entry => entry.characterID === Number(id)) || null, readRow: id => simRows.get(Number(id)) || null,
    saveRow: row => { simRows.set(Number(row.characterID), copy(row)); return { success: true }; }, getRoute: () => null,
    identity: { actorOf: () => ({ actorID: ID, pilot: { characterID: ID } }) },
    log: { info: l => logs.push(String(l)), warn: l => logs.push(String(l)) }, now: () => (opsWorld ? opsWorld.clock.nowMs : 1_800_000_000_000) });
  opsWorld = opsHarness.buildOps({ roster, corpFlights: engine, flightsEnabled: () => true, stagingStationOf: () => RALLY_STATION,
    simulation: { describeMemberWindow: () => ({ inProgress: null, nextWindowInSeconds: null }),
      beginOp: () => ({ success: true, data: { cutAtMs: 0 } }), endOp: () => ({ success: true, data: { held: false } }) } });
  engine.ensure(roster[0], opsWorld.clock.nowMs);                                    // the ONE load
  const created = opsWorld.ops.create({ ...opsWorld.base, type: "fleet", stagingSystemID: NEW_SYSTEM, target: { kind: "hold" }, jumpRange: 0 });
  assert.equal(created.success, true, created.errorMsg);
  const opID = created.data.op.opID;
  const called = opsWorld.ops.callOp({ ...opsWorld.base, opID });
  assert.equal(called.success, true, called.errorMsg);
  const attendee = called.data.op.attendees[ID];
  opsWorld.clock.nowMs = attendee.rallyAtMs;
  opsWorld.ops.processDue(opsWorld.clock.nowMs);
  const saved = opsWorld.ops.getOp(CORP, opID).attendees[ID];
  assert.equal(saved.rallyRetryAtMs, undefined, `the rally was not refused: ${JSON.stringify(saved)} ${JSON.stringify(logs)}`);
  const mover = engine.get(ID);
  assert.equal(String(mover.opID), String(opID), "the op holds the flight");
  assert.equal(homeOf(mover), NEW_SYSTEM, "the rally journey leaves from the NEW base");
  assert.equal(mover.missionJourney.destination.anchorID, RALLY_STATION);
  const back = engine.returnHome(ID, "", opsWorld.clock.nowMs);                      // the release
  assert.notEqual(back && back.success, false, `release flies home (${back && back.errorMsg})`);
  assert.equal(homeOf(engine.get(ID)), NEW_SYSTEM);
  engine.stop();
});

test("F10 idempotent: a second restart over the saved rows writes nothing and logs no base line", () => {
  const w = world({ members: [memberRow(ID, { homeSystemID: NEW_SYSTEM, homeStationID: NEW_STATION })], rows: [[ID, legacyRow({ intent: endedIntent })]] });
  w.engine.stop(); w.boot();
  const first = w.engine.ensure(w.store.getMember(ID), clock.t);
  assert.equal(first.currentSystemID, NEW_SYSTEM, "the first load repaired it");
  assert.equal(w.simRows.get(ID).flight.homeStationID, NEW_STATION, "the repair is saved");
  const rowAfterFirst = copy(w.simRows.get(ID)), moverAfterFirst = snap(first);
  w.engine.stop(); w.logs.length = 0; w.writes.n = 0;
  w.boot();
  const second = w.engine.ensure(w.store.getMember(ID), clock.t);                    // the second load
  assert.equal(w.writes.n, 0, "followBase wrote nothing on the second load");
  assert.equal(w.logs.some(l => /base \d+\/\d+->|deferred/.test(l)), false, `no base log: ${JSON.stringify(w.logs)}`);
  assert.deepEqual(w.simRows.get(ID), rowAfterFirst);
  assert.deepEqual(snap(second), moverAfterFirst, "mover deepEqual");
  w.engine.stop();
});

test("F11 op AWAY and wing: a flight that LEFT its berth for an op does not move (OP_AWAY); an idle wing follows whole once every member is at the new base, one with a member elsewhere waits (WING)", () => {
  const w = world({ rows: [[ID, legacyRow({ intent: endedIntent })]] });
  w.engine.stop(); w.boot();
  w.engine.ensure(w.store.getMember(ID), clock.t);
  assert.equal(w.engine.claimOp(ID, 7).success, true);
  w.mover().stationID = RALLY_STATION;                                                // docked AT the rally station: it left its berth
  const before = snap(w.mover()), writesBefore = w.writes.n;
  assert.equal(w.ships.relocate(ID, NEW_STATION, NEW_SYSTEM).success, true);
  assert.deepEqual(snap(w.mover()), before, "op away: nothing moved");
  assert.equal(w.writes.n, writesBefore, "op away: nothing written");
  assert.ok(w.logs.some(l => /deferred: OP_AWAY/.test(l)), JSON.stringify(w.logs));
  w.engine.clearOp(ID);
  w.engine.ensure(w.store.getMember(ID), clock.t);                                    // the next use
  assert.equal(w.mover().stationID, NEW_STATION, "released: follows at the next use");
  w.engine.stop();
  // an idle wing of three at one center follows whole, at the event of its last member
  const ids = [ID, ID + 1, ID + 2];
  const wing = world({ members: ids.map(id => memberRow(id)), rows: ids.map((id, i) => [id, i === 0 ? legacyRow({ intent: endedIntent }) : legacyRow({}, id)]) });
  wing.engine.stop(); wing.boot();
  for (const id of ids) wing.engine.ensure(wing.store.getMember(id), clock.t);
  assert.equal(wing.engine.formWing(ID, ids.slice(1), clock.t).success, true);
  assert.equal(wing.mover().members.length, 3);
  const wingBefore = snap(wing.mover()), wingWrites = wing.writes.n;
  assert.equal(wing.ships.relocate(ID, NEW_STATION, NEW_SYSTEM).success, true);
  assert.deepEqual(snap(wing.mover()), wingBefore, "wing with a member elsewhere: nothing moved");
  assert.equal(wing.writes.n, wingWrites, "wing with a member elsewhere: nothing written");
  assert.ok(wing.logs.some(l => /deferred: WING/.test(l)), JSON.stringify(wing.logs));
  assert.equal(wing.ships.relocate(ids[1], NEW_STATION, NEW_SYSTEM).success, true);
  assert.equal(wing.mover().stationID, OLD_STATION, "still waiting for the third member");
  assert.equal(wing.ships.relocate(ids[2], NEW_STATION, NEW_SYSTEM).success, true);
  assert.equal(wing.mover().stationID, NEW_STATION, "the idle wing follows whole");
  assert.equal(wing.mover().members.length, 3, "the roster is kept");
  assert.equal(wing.simRows.get(ID).flight.homeStationID, NEW_STATION);
  wing.engine.stop();
  // a wing with a killed member entry is never followed (the loss owners decide)
  const lost = world({ members: ids.map(id => memberRow(id)), rows: ids.map((id, i) => [id, i === 0 ? legacyRow({ intent: endedIntent }) : legacyRow({}, id)]) });
  lost.engine.stop(); lost.boot();
  for (const id of ids) lost.engine.ensure(lost.store.getMember(id), clock.t);
  assert.equal(lost.engine.formWing(ID, ids.slice(1), clock.t).success, true);
  lost.mover().members[1].killed = { atMs: 5 };
  const lostBefore = snap(lost.mover());
  for (const id of ids) assert.equal(lost.ships.relocate(id, NEW_STATION, NEW_SYSTEM).success, true);
  assert.deepEqual(snap(lost.mover()), lostBefore, "a wing with a killed member does not move");
  lost.engine.stop();
});

test("F12 pilot 2129000061 FIRST boot: old berth + old duty route + stale intent + op claim + wing [61,68,74] (and solo): ONE load fixes it; the op release works; the next window flies from the NEW base; a second load writes nothing", () => {
  for (const variant of ["wing", "solo"]) {
    const ids = variant === "wing" ? [ID, ID + 7, ID + 13] : [ID];
    const flight = { opID: "98000001-15", intent: endedIntent, role: "miner",
      ...(variant === "wing" ? { flightID: `corp_wing:${ID}`, leadCharacterID: ID, wing: true, members: ids.map(characterID => ({ characterID, tripKey: "" })) } : {}) };
    const rows = ids.map((id, i) => [id, i === 0 ? legacyRow(flight) : legacyRow({ flightID: `corp_wing:${ID}`, wingLeadID: ID, role: "miner" }, id)]);
    const w = world({ members: ids.map(id => memberRow(id)), rows });
    w.engine.stop();
    for (const id of ids) w.relocateStaged(id, NEW_BASE);                              // the work queue's relocation
    w.land();
    for (const id of ids) assert.equal(w.store.getMember(id).homeStationID, NEW_STATION, `${variant}: ${id} landed at 60004048`);
    w.logs.length = 0; w.boot();                                                       // the ONE load (first boot after the install)
    const mover = w.engine.ensure(w.store.getMember(ID), clock.t);
    assert.equal(mover.stationID, NEW_STATION, `${variant}: at 60004048`);
    assert.equal(mover.currentSystemID, NEW_SYSTEM);
    assert.equal(String(mover.opID), "98000001-15", `${variant}: the op claim is kept`);
    assert.deepEqual(mover.intent, endedIntent, `${variant}: the stale intent is kept`);
    assert.equal(mover.members.length, ids.length, `${variant}: the roster is kept`);
    assert.equal(w.logs.filter(l => /base \d+\/\d+->/.test(l)).length, 1, `${variant}: one log line ${JSON.stringify(w.logs)}`);
    // the op release (releaseFlightFromOp: assign to the saved pre-op target, then clearOp): live line JOURNEY_HOME_NOT_ON_ROUTE
    const owner = w.engine.ownerOf(ID);
    const sent = w.engine.assign(ID, { ownerID: owner, kind: "corp_work", destination: { systemID: NEW_SYSTEM, anchorID: RALLY_STATION }, delayMs: 0 }, clock.t);
    assert.notEqual(sent && sent.success, false, `${variant}: the release is taken (${sent && sent.errorMsg})`);
    assert.equal(homeOf(w.mover()), NEW_SYSTEM, `${variant}: the release leaves from the NEW base`);
    assert.equal(w.engine.clearOp(ID).success, true);
    assert.equal(w.mover().opID, null, `${variant}: the op can close`);
    clock.t += 1000;
    w.finishWindow();
    const next = w.window({ systemID: NEW_SYSTEM });
    assert.equal(next.success, true, `${variant}: next miner window (${next.errorMsg})`);
    assert.equal(homeOf(w.mover()), NEW_SYSTEM, `${variant}: flies from 60004048`);
    // a second load over the saved rows writes nothing
    w.engine.stop(); w.logs.length = 0; w.writes.n = 0; w.boot();
    w.engine.ensure(w.store.getMember(ID), clock.t);
    assert.equal(w.writes.n, 0, `${variant}: the second load writes nothing`);
    assert.equal(w.logs.some(l => /base \d+\/\d+->|deferred/.test(l)), false, `${variant}: ${JSON.stringify(w.logs)}`);
    w.engine.stop();
  }
});

test("PR1 legacy row: berth OLD + a saved duty route of the NEW base (written by a refused duty.start): the first load repairs it and the next duty window flies", () => {
  const newDuty = { routeID: `corp-duty:${ID}`, kind: "duty", stationID: NEW_STATION, systemID: NEW_SYSTEM, systemIDs: [NEW_SYSTEM], dutyAnchorID: NEW_STATION };
  const row = { characterID: ID, serial: 3, flight: { flightID: `corp:${ID}`, phase: "docked", currentSystemID: OLD_SYSTEM, stationID: OLD_STATION,
    role: "combat", members: [{ characterID: ID, tripKey: "" }], corpRoute: newDuty, routeID: newDuty.routeID,
    intent: { activity: "ratting", systemID: NEW_SYSTEM, anchorID: -5, windowStartMs: 1, windowEndMs: 2, ownerID: `corp_work:${ID}` } } };
  const w = world({ members: [memberRow(ID, { careerRole: "combat", homeSystemID: NEW_SYSTEM, homeStationID: NEW_STATION })], rows: [[ID, row]] });
  w.engine.stop(); w.boot();
  const mover = w.engine.ensure(w.store.getMember(ID), clock.t);
  assert.equal(`${mover.currentSystemID}/${mover.stationID}`, `${NEW_SYSTEM}/${NEW_STATION}`, "the load moved the berth to the NEW base");
  assert.equal(`${mover.homeSystemID}/${mover.homeStationID}`, `${NEW_SYSTEM}/${NEW_STATION}`);
  clock.t += 1000;
  const duty = createDutyFlights({ flights: w.engine, role: "combat", activity: "ratting", now: () => clock.t, log: { warn() {}, info() {} } });
  const res = duty.start({ member: w.store.getMember(ID), row: w.simRows.get(ID), windowStartMs: clock.t, windowEndMs: clock.t + 100_000,
    systemID: NEW_SYSTEM, activity: "ratting", hullTypeID: 587, at: clock.t });
  assert.equal(res.success, true, `duty window after the first load: ${res.errorMsg}`);
  w.engine.stop();
});

test("PR3 a DEFERRED legacy row (WING) whose saved route does not hold the berth: the release assign still works", () => {
  const ids = [ID, ID + 7, ID + 13];
  const members = ids.map((id, i) => memberRow(id, { homeSystemID: NEW_SYSTEM, homeStationID: i === 2 ? AGENT_STATION : NEW_STATION }));
  const minerRoute = { routeID: `corp_route:${ID}:7`, kind: "corp", characterID: ID, stationID: NEW_STATION, systemIDs: [NEW_SYSTEM, THIRD_SYSTEM],
    endpointStationIDs: [NEW_STATION], direction: 1 };
  const rows = ids.map((id, i) => [id, i === 0
    ? { characterID: id, serial: 51, flight: { flightID: `corp_wing:${ID}`, leadCharacterID: ID, wing: true, phase: "docked", currentSystemID: OLD_SYSTEM,
      stationID: OLD_STATION, role: "miner", opID: "98000001-15", members: ids.map(c => ({ characterID: c, tripKey: "" })), corpRoute: minerRoute,
      routeID: minerRoute.routeID, intent: { activity: "mine", systemID: THIRD_SYSTEM, anchorID: -5, windowStartMs: 1, windowEndMs: 2 } } }
    : { characterID: id, serial: 1, flight: { flightID: `corp_wing:${ID}`, wingLeadID: ID, role: "miner" } }]);
  const w = world({ members, rows });
  w.engine.stop(); w.boot();
  const mover = w.engine.ensure(w.store.getMember(ID), clock.t);
  assert.ok(w.logs.some(l => /base follow deferred: WING/.test(l)), "the follow is deferred (WING)");
  assert.equal(`${mover.currentSystemID}/${mover.stationID}`, `${OLD_SYSTEM}/${OLD_STATION}`, "the berth stays");
  assert.ok(mover.corpRoute.systemIDs.includes(OLD_SYSTEM), "the route holds the berth (realigned at load)");
  const sent = w.engine.assign(ID, { ownerID: w.engine.ownerOf(ID), kind: "corp_work", destination: { systemID: NEW_SYSTEM, anchorID: NEW_STATION }, delayMs: 0 }, clock.t);
  assert.notEqual(sent && sent.success, false, `the release from the deferred state: ${sent && sent.errorMsg}`);
  w.engine.stop();
});

test("G1 a member that is not active (or has no base) is not followed (NO_MEMBER); nothing is written", () => {
  const w = world({ rows: [[ID, legacyRow({ intent: endedIntent })]] });
  w.engine.stop(); w.boot();
  w.engine.ensure(w.store.getMember(ID), clock.t);
  const before = snap(w.mover()), writesBefore = w.writes.n;
  assert.equal(w.store.saveMember({ ...w.store.getMember(ID), state: "departed", homeStationID: NEW_STATION, homeSystemID: NEW_SYSTEM }).success, true);
  assert.deepEqual(snap(w.mover()), before, "departed member: the flight stays");
  assert.equal(w.writes.n, writesBefore);
  assert.equal(w.engine.followBase(ID, "use", clock.t).deferred, "NO_MEMBER");
  w.engine.stop();
});

test("the composition's flightsView carries followBase and the store observer survives a throwing observer", () => {
  const w = world({});
  const off = w.store.observeBase(() => { throw new Error("flight failure"); });
  assert.equal(w.store.saveMember({ ...w.store.getMember(ID), homeStationID: NEW_STATION, homeSystemID: NEW_SYSTEM }).success, true, "a flight failure never fails a member save");
  off();
  const { createCorpFlightComposition } = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");
  const composition = createCorpFlightComposition({ store: w.store, flights: w.engine, log: { info() {}, warn() {} }, ops: () => null,
    centers: { baseOf: () => null }, basePlacement: null, wingsEnabled: () => false, onPresence: () => {} });
  assert.equal(typeof composition.flightsView().followBase, "function");
  assert.deepEqual(composition.flightsView().followBase(ID, "use"), { changed: false }, "no mover yet: nothing to follow");
  w.engine.stop();
});
