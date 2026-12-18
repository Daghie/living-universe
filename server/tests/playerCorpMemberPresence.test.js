"use strict";

require("./helpers/testEnv")();

// Presence follows online hours (member schedules S-4): offline members leave
// Local and corp chat, logon brings them back, a break stays online, a member
// busy past its session end stays online until its hold is released, logons
// and logoffs go out in batches, a restart computes everyone once, and with no
// schedule nothing changes. Fake schedule and clock: nothing waits.

const test = require("node:test");
const assert = require("node:assert/strict");

const { COALESCE_MS, RELEASE_FLUSH_MS, createMemberPresence } = require("../src/_secondary/playerCorporations/members/memberPresence");
const { createPlayerCorpMemberService } = require("../src/_secondary/playerCorporations/playerCorpMemberService");
const { createInterimIdentity } = require("./helpers/playerCorp/interimIdentity");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const T0 = 1_800_000_000_000;
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;
const CORP = 98000001;
const STATION = 60000001;
const SYSTEM = 30000001;

// table: id -> { sessions: [[start, end]], breaks?: [[start, end]] }; an id with no row is always online.
function fakeSchedule(table, { enabled = true } = {}) {
  const edges = (row) => [...row.sessions, ...(row.breaks || [])].flat().sort((a, b) => a - b);
  return {
    enabled: () => enabled,
    stateAt(id, at) {
      const row = table[id];
      if (!row) return { online: true, onBreak: false, pool: "normal", sessionEndsAtMs: null, nextLogonAtMs: null };
      const current = row.sessions.find(([start, end]) => start <= at && at < end);
      return {
        online: Boolean(current),
        onBreak: Boolean(current) && (row.breaks || []).some(([start, end]) => start <= at && at < end),
        pool: "normal",
        sessionEndsAtMs: current ? current[1] : null,
        nextLogonAtMs: null,
      };
    },
    nextChange(id, at) {
      const row = table[id];
      return row ? edges(row).find((time) => time > at) || null : null;
    },
  };
}

function build({ table = {}, busy = new Set(), enabled = true, schedule } = {}) {
  const state = { clock: T0, published: [], timers: [] };
  const presence = createMemberPresence({
    schedule: schedule === undefined ? fakeSchedule(table, { enabled }) : schedule,
    DeadlineQueue,
    isBusy: (id) => busy.has(id),
    publish: (ids) => state.published.push([...ids]),
    now: () => state.clock,
    setTimer: (fn, ms) => {
      const timer = { fn, ms, cleared: false };
      state.timers.push(timer);
      return timer;
    },
    clearTimer: (timer) => { timer.cleared = true; },
  });
  return { presence, state, busy };
}

const at = (state, ms) => { state.clock = ms; };

test("an offline member is not visible; its logon publishes it back, once", () => {
  const { presence, state } = build({ table: { 1: { sessions: [[T0 + HOUR, T0 + 5 * HOUR]] } } });
  presence.start([1]);
  assert.equal(presence.resolve(1, T0), false);
  assert.equal(presence.isShown(1), false);
  at(state, T0 + HOUR + COALESCE_MS);
  assert.deepEqual(presence.tick(state.clock), [1]);
  assert.deepEqual(state.published, [[1]]);
  assert.equal(presence.resolve(1, state.clock), true);
  // The next wake (its logoff) is a change too.
  at(state, T0 + 5 * HOUR + COALESCE_MS);
  assert.deepEqual(presence.tick(state.clock), [1]);
  assert.equal(presence.isShown(1), false);
  assert.deepEqual(state.published, [[1], [1]]);
});

test("a break stays visible: no publish at a break's edges", () => {
  const { presence, state } = build({ table: { 1: { sessions: [[T0 - HOUR, T0 + 5 * HOUR]], breaks: [[T0 + HOUR, T0 + HOUR + 15 * MIN]] } } });
  presence.start([1]);
  assert.equal(presence.resolve(1, T0 + HOUR + MIN), true);
  for (const time of [T0 + HOUR + COALESCE_MS, T0 + HOUR + 15 * MIN + COALESCE_MS]) {
    at(state, time);
    assert.deepEqual(presence.tick(time), []);
  }
  assert.deepEqual(state.published, []);
  assert.equal(presence.isShown(1), true);
});

test("a member busy past its session end stays visible until its hold is released", () => {
  const busy = new Set([1]);
  const { presence, state } = build({ table: { 1: { sessions: [[T0 - 4 * HOUR, T0 + HOUR]] } }, busy });
  presence.start([1]);
  assert.equal(presence.isShown(1), true);
  // Session over, still held: stays shown, nothing published.
  at(state, T0 + HOUR + COALESCE_MS);
  assert.deepEqual(presence.tick(state.clock), []);
  assert.equal(presence.resolve(1, state.clock), true);
  // The hold is released: offline within the flush window.
  busy.delete(1);
  presence.release(1);
  at(state, state.clock + RELEASE_FLUSH_MS);
  assert.deepEqual(presence.tick(state.clock), [1]);
  assert.deepEqual(state.published, [[1]]);
  assert.equal(presence.isShown(1), false);
});

test("a release while the member is still in session changes nothing", () => {
  const { presence, state } = build({ table: { 1: { sessions: [[T0 - HOUR, T0 + 5 * HOUR]] } } });
  presence.start([1]);
  presence.release(1);
  at(state, T0 + RELEASE_FLUSH_MS);
  assert.deepEqual(presence.tick(state.clock), []);
  assert.deepEqual(state.published, []);
});

test("logons falling close together go out as one publish; a release flush batches too", () => {
  const table = {};
  const ids = [];
  for (let i = 1; i <= 50; i += 1) {
    table[i] = { sessions: [[T0 + HOUR + i * 1000, T0 + 6 * HOUR]] };
    ids.push(i);
  }
  const { presence, state } = build({ table });
  presence.start(ids);
  assert.equal(presence.stats().queued, 50);
  // Armed once for the earliest logon plus the coalesce window.
  const live = state.timers.filter((timer) => !timer.cleared);
  assert.equal(live.length, 1);
  assert.equal(live[0].ms, HOUR + 1000 + COALESCE_MS);
  at(state, T0 + HOUR + 50 * 1000 + COALESCE_MS);
  presence.tick(state.clock);
  assert.equal(state.published.length, 1);
  assert.equal(state.published[0].length, 50);
  assert.equal(presence.stats().publishes, 1);
});

test("a member who is not due yet is left for the next wake", () => {
  const { presence, state } = build({ table: { 1: { sessions: [[T0 + HOUR, T0 + 2 * HOUR]] }, 2: { sessions: [[T0 + 3 * HOUR, T0 + 4 * HOUR]] } } });
  presence.start([1, 2]);
  at(state, T0 + HOUR + COALESCE_MS);
  assert.deepEqual(presence.tick(state.clock), [1]);
  assert.equal(presence.isShown(2), false);
});

test("restart: everyone is resolved from the schedule, the queue is armed, nothing is pushed", () => {
  const table = { 1: { sessions: [[T0 - HOUR, T0 + HOUR]] }, 2: { sessions: [[T0 + HOUR, T0 + 2 * HOUR]] }, 3: { sessions: [[T0 - 2 * HOUR, T0 - HOUR]] } };
  const { presence, state } = build({ table });
  presence.start([1, 2, 3]);
  assert.deepEqual([1, 2, 3].map((id) => presence.isShown(id)), [true, false, false]);
  assert.equal(presence.stats().queued, 3);
  assert.deepEqual(state.published, []);
  // Id 3 has nothing ahead (schedule gives no next change): re-checked on the fallback, not dropped.
  assert.equal(state.timers.filter((timer) => !timer.cleared).length, 1);
});

test("no schedule, or schedules off: always visible, nothing queued or published", () => {
  for (const options of [{ schedule: null }, { table: { 1: { sessions: [] } }, enabled: false }]) {
    const { presence, state } = build(options);
    presence.start([1]);
    presence.track(2);
    assert.equal(presence.resolve(1, T0), true);
    assert.equal(presence.stats().queued, 0);
    at(state, T0 + 10 * HOUR);
    assert.deepEqual(presence.tick(state.clock), []);
    assert.deepEqual(state.published, []);
    assert.equal(state.timers.length, 0);
  }
});

test("a publish from elsewhere is recorded, so a later logon is never missed", () => {
  const { presence, state } = build({ table: { 1: { sessions: [[T0 + HOUR, T0 + 5 * HOUR]] } } });
  presence.start([1]);
  assert.equal(presence.resolve(1, T0), false); // another publish pushed offline
  at(state, T0 + HOUR + COALESCE_MS);
  assert.deepEqual(presence.tick(state.clock), [1]);
});

test("untrack drops the member's deadline", () => {
  const { presence, state } = build({ table: { 1: { sessions: [[T0 + HOUR, T0 + 2 * HOUR]] } } });
  presence.start([1]);
  presence.untrack(1);
  assert.equal(presence.stats().queued, 0);
  at(state, T0 + HOUR + COALESCE_MS);
  assert.deepEqual(presence.tick(state.clock), []);
});

// ---- the member service: what core is given ----------------------------

function serviceWorld({ presenceVisible, flightOf }) {
  const rows = new Map();
  const identity = createInterimIdentity();
  const chat = [];
  const store = {
    listMembers: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory: identity.pilotDirectory,
    chatRuntime: { ...identity.chatRuntime, upsertSyntheticCorporationMembers: (pilots) => chat.push(pilots.map((pilot) => ({ id: pilot.characterID, chat: pilot.corporationChatVisible, local: pilot.localVisible }))), syncSyntheticCorporationMembers() {} },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: 1, stationID: STATION } : null),
    getStationByID: (id) => (id === STATION ? { stationID: id, solarSystemID: SYSTEM, stationName: "Home" } : null),
    sourceID: "test",
    presenceVisible,
    ...(flightOf ? { flightOf } : {}),
    ladders: { getLadder: () => [], listCareers: () => [], isAvailable: () => true },
    training: { settle: (skills, through) => ({ skills, trainedThroughMs: through }), toPilotSkills: () => [], describe: () => ({}), seedSkills: () => ({}) },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    defer: () => {},
    DeadlineQueue,
    now: () => T0,
  });
  for (const id of [11, 12]) {
    rows.set(id, {
      characterID: id, corporationID: CORP, careerRole: "combat", state: "active", actorNumber: id,
      pilot: { characterID: id, characterName: `Pilot ${id}` }, homeStationID: STATION, homeSystemID: SYSTEM, hangar: [],
    });
  }
  return { service, identity, chat };
}

test("the directory record and corp chat follow presence: offline hides both, logon shows both, in one batch", () => {
  const offline = new Set([12]);
  const world = serviceWorld({ presenceVisible: (id) => !offline.has(id) });
  world.service.publishPresence([11, 12]);
  const first = world.identity.pilotDirectory.getPilotRecord(11);
  const second = world.identity.pilotDirectory.getPilotRecord(12);
  assert.equal(first.localVisible, true);
  assert.equal(first.corporationChatVisible, true);
  assert.equal(second.localVisible, false);
  assert.equal(second.corporationChatVisible, false);
  assert.equal(second.presenceState, "offline");
  assert.equal(world.chat.length, 1, "one chat upsert for the whole batch");
  assert.deepEqual(world.chat[0].find((pilot) => pilot.id === 12), { id: 12, chat: false, local: false });
  // Logon.
  offline.delete(12);
  world.service.publishPresence([12]);
  assert.equal(world.identity.pilotDirectory.getPilotRecord(12).localVisible, true);
  assert.equal(world.identity.pilotDirectory.getPilotRecord(12).corporationChatVisible, true);
  assert.equal(world.chat.length, 2);
});

test("without a presence dependency everyone stays visible as before", () => {
  const world = serviceWorld({ presenceVisible: undefined });
  world.service.publishPresence([11, 12]);
  for (const id of [11, 12]) {
    const record = world.identity.pilotDirectory.getPilotRecord(id);
    assert.equal(record.localVisible, true);
    assert.equal(record.corporationChatVisible, true);
    assert.equal(record.presenceState, "docked_online");
  }
});

test("a hold only the simulation knows about is noticed by the periodic re-check, with no release call", () => {
  const { presence, state, busy } = build({ table: { 1: { sessions: [[T0 - HOUR, T0 + HOUR]] } } });
  busy.add(1);
  presence.start([1]);
  at(state, T0 + HOUR + COALESCE_MS);
  assert.deepEqual(presence.tick(state.clock), []);
  assert.equal(presence.isShown(1), true);
  busy.delete(1);
  at(state, T0 + HOUR + COALESCE_MS + 11 * MIN + COALESCE_MS);
  assert.deepEqual(presence.tick(state.clock), [1]);
  assert.equal(presence.isShown(1), false);
});

test("recheckOffline re-evaluates members published offline once their holds are known", () => {
  const { presence, state, busy } = build({ table: { 1: { sessions: [[T0 + HOUR, T0 + 5 * HOUR]] } } });
  presence.start([1]);
  assert.equal(presence.resolve(1, T0), false);
  busy.add(1);
  presence.recheckOffline();
  at(state, T0 + RELEASE_FLUSH_MS);
  assert.deepEqual(presence.tick(state.clock), [1]);
  assert.equal(presence.isShown(1), true);
});

test("a schedule that answers with past, NaN or zero times never makes the timer spin", () => {
  for (const bad of [0, NaN, T0 - HOUR, undefined, Infinity]) {
    const schedule = {
      enabled: () => true,
      stateAt: () => ({ online: true, onBreak: false, sessionEndsAtMs: bad, nextLogonAtMs: bad }),
      nextChange: () => bad,
    };
    const { presence, state } = build({ schedule });
    presence.start([1, 2]);
    presence.track(3);
    let ticks = 0;
    let time = T0;
    for (; ticks < 5; ticks += 1) {
      at(state, time);
      presence.tick(time);
      const live = state.timers.filter((t) => !t.cleared).pop();
      assert.ok(live && live.ms >= RELEASE_FLUSH_MS - 1, `next wake is in the future (bad=${bad})`);
      time += live.ms;
    }
  }
});

test("a member untracked while queued or pending is never published", () => {
  const { presence, state } = build({ table: { 1: { sessions: [[T0 + HOUR, T0 + 5 * HOUR]] } } });
  presence.start([1]);
  presence.release(1);
  presence.untrack(1);
  at(state, T0 + 2 * HOUR);
  assert.deepEqual(presence.tick(state.clock), []);
  assert.deepEqual(state.published, []);
  assert.equal(presence.stats().queued, 0);
});

test("peek answers like resolve but records nothing: a window read cannot hide a change from the next tick", () => {
  const { presence, state } = build({ table: { 1: { sessions: [[T0 - HOUR, T0 + HOUR]] } } });
  presence.start([1]);
  assert.equal(presence.isShown(1), true);
  at(state, T0 + HOUR + COALESCE_MS);
  assert.equal(presence.peek(1, state.clock), false);
  assert.equal(presence.isShown(1), true);
  assert.deepEqual(presence.tick(state.clock), [1]);
  assert.deepEqual(state.published, [[1]]);
});

// Item 87 (lane A2, F7a presence order op > relocation/pod > flight > home):
// presence comes from the member's corp flight. A flying member is in space at
// the flight's system; a docked one is at the flight's berth, not at home.
test("item 87: the flight's state places the member: in space at its system, docked at its berth", () => {
  const flights = new Map([
    [11, { characterID: 11, phase: "mission_waiting", currentSystemID: 30_000_144, stationID: 0, materialized: false }],
    [12, { characterID: 12, phase: "docked", currentSystemID: SYSTEM, stationID: 60_000_002 }],
  ]);
  const world = serviceWorld({ presenceVisible: undefined, flightOf: (id) => flights.get(id) || null });
  world.service.publishPresence([11, 12]);
  const flying = world.identity.pilotDirectory.getPilotRecord(11);
  const berthed = world.identity.pilotDirectory.getPilotRecord(12);
  assert.equal(flying.presenceState, "in_space");
  assert.equal(flying.solarSystemID, 30_000_144, "the flight's system, not home");
  assert.equal(flying.stationID, null);
  assert.equal(berthed.presenceState, "docked_online");
  assert.equal(berthed.stationID, 60_000_002, "the flight's berth, not home");
  assert.equal(berthed.solarSystemID, SYSTEM);
  // The flight docks: the next publish returns it to the berth at home.
  flights.set(11, { characterID: 11, phase: "docked", currentSystemID: SYSTEM, stationID: STATION });
  world.service.publishPresence([11]);
  const back = world.identity.pilotDirectory.getPilotRecord(11);
  assert.equal(back.presenceState, "docked_online");
  assert.equal(back.stationID, STATION);
});

// Item 87 fixR6 (FINAL-87 X3; design section 4: Local/guests = REAL ship state).
// The wiring gave the member service no flightOf and nothing republished
// presence on a flight transition, so a pilot flying in system X stayed listed
// docked at home. Dynamic row: the REAL composition (its onPresence feeds the
// REAL member service, its flightOf is the service's flightOf - the pair
// wiring.js passes) over the REAL engine: undock -> in space at the system,
// dock -> berthed, one upsert per transition.
test("fixR6 X3: Local follows the flight through the composition (undock -> in space, dock -> berth), one upsert per transition", () => {
  const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
  const { corpActorShape } = require("../src/space/npc/ambientTraffic/corp/corpHulls");
  const { createCorpRouteBook } = require("../src/_secondary/playerCorporations/playerCorpFlightRoutes");
  const { createCorpFlightComposition } = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");
  let composition = null;
  const world = serviceWorld({ presenceVisible: undefined, flightOf: (id) => (composition ? composition.flightOf(id) : null) });
  const member = { characterID: 11, corporationID: CORP, careerRole: "combat", state: "active", homeStationID: STATION, homeSystemID: SYSTEM,
    activeHullID: "h", hangar: [{ hullID: "h", typeID: 602 }] };
  const rows = new Map([[11, { characterID: 11, serial: 1 }]]);
  const store = {
    getMember: (id) => (Number(id) === 11 ? member : null),
    getSimulation: (id) => rows.get(Number(id)) || null,
    saveSimulation: (row) => { rows.set(Number(row.characterID), JSON.parse(JSON.stringify(row))); return { success: true }; },
    listMembers: () => [member],
  };
  let engine = null;
  const journeys = {
    assign(flightID, spec, at) {
      const mover = engine.list().find((entry) => entry.flightID === String(flightID));
      mover.phase = "mission_outbound";
      mover.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, destination: { ...spec.destination }, status: "outbound", systemIDs: [SYSTEM, spec.destination.systemID], cursor: 0 };
      mover.currentSystemID = spec.destination.systemID;
      mover.nextTransitionAtMs = at + 1000;
      return { success: true };
    },
    divert() { return { success: true }; },
    returnHome() { return { success: true }; },
    timing: () => ({ etaMs: 1000, jumps: 1, stepMs: 1000 }),
    pathTo: (a, b) => [a, b],
    tick() { return false; },
  };
  const published = [];
  const system = (id) => { const record = world.identity.pilotDirectory.getPilotRecord(id); return record && [record.presenceState, record.solarSystemID, record.stationID]; };
  engine = createCorpFlights({
    ownerPorts: {}, createTravel: () => ({ journeys }), getMember: (id) => store.getMember(id),
    readRow: (id) => store.getSimulation(id), saveRow: (row) => store.saveSimulation(row),
    identity: { actorOf: () => corpActorShape(member), fittedShipOf: () => null }, now: () => T0,
  });
  composition = createCorpFlightComposition({
    store, flights: engine, now: () => T0, wingsEnabled: () => false,
    routes: createCorpRouteBook({ getShortestPath: (a, b) => [a, b], gateBetween: () => ({ sourceGateID: 1, destinationGateID: 2 }), now: () => T0 }),
    onPresence: (ids) => { published.push([...ids]); return world.service.publishPresence(ids); },
  });
  world.service.publishPresence([11]);
  assert.deepEqual(system(11), ["docked_online", SYSTEM, STATION], "docked at home before the window");
  assert.deepEqual(published, [], "a docked member's first sight publishes nothing");

  composition.roles().startForMember(member, {
    member, row: rows.get(11), windowStartMs: T0, windowEndMs: T0 + 30 * MIN, systemID: 30_000_144, activity: "ratting", at: T0,
  });
  assert.deepEqual(published, [[11]], "the undock is one upsert");
  assert.deepEqual(system(11), ["in_space", 30_000_144, null], "in space at the flight's system in Local");

  // A tick that changes nothing publishes nothing; the dock publishes once.
  composition.notePresenceOf(engine.get(11));
  assert.equal(published.length, 1, "no transition, no upsert");
  const mover = engine.get(11);
  mover.phase = "docked"; mover.stationID = 60_000_002; mover.currentSystemID = 30_000_144;
  composition.notePresenceOf(mover);
  composition.notePresenceOf(mover);
  assert.equal(published.length, 2, "the dock is one upsert");
  assert.deepEqual(system(11), ["docked_online", SYSTEM, 60_000_002], "berthed at the flight's station (the station list is the home one in this fixture)");
});

// fixR6 X3, the wiring seam: wiring.js must pass the flight to the member service
// and the composition/engine must tell the service when the flight moved. The
// dynamic row above proves the pair works; this proves wiring.js builds the pair.
test("fixR6 X3: wiring.js hands the member service flightOf and feeds presence from the composition and the engine tick", () => {
  const source = require("node:fs").readFileSync(require("node:path").join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  const serviceBlock = source.slice(source.indexOf("createPlayerCorpMemberService({"), source.indexOf("createPlayerCorpMemberService({") + 6000);
  assert.match(serviceBlock, /flightOf:\s*\(characterID\)\s*=>\s*\(activeCorpFlightComposition\s*\?\s*activeCorpFlightComposition\.flightOf\(characterID\)/,
    "the member service is given the composition's flightOf");
  assert.match(source, /createCorpFlightComposition\(\{[\s\S]{0,1500}onPresence:\s*\(characterIDs\)\s*=>\s*service\.publishPresence\(characterIDs\)/,
    "the composition republishes presence through the member service");
  // 87-perf: the tick queues the transition, the pass end publishes the whole pass in ONE call.
  assert.match(source, /onTicked:\s*\(mover\)\s*=>\s*\{\s*if\s*\(activeCorpFlightComposition\)\s*activeCorpFlightComposition\.queuePresenceOf\(mover\)/,
    "the engine tick tells the composition when a flight moved");
  assert.match(source, /onPassEnd:\s*\(\)\s*=>\s*\{\s*if\s*\(activeCorpFlightComposition\)\s*activeCorpFlightComposition\.flushPresence\(\)/,
    "the pass end publishes the queued presence once");
});
