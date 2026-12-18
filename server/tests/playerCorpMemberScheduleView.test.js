"use strict";

require("./helpers/testEnv")();

// Online hours in the LU Corp window (member schedules S-6): the Members list gets
// schedule = { state, late } per member, the member detail gets the day plan, and
// with schedules off neither carries anything. Real schedule, fixed clock.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberSchedule } = require("../src/_secondary/playerCorporations/members/memberSchedule");
const { listEntry, detailEntry } = require("../src/_secondary/playerCorporations/members/memberScheduleView");
const { createMemberDetail } = require("../src/_secondary/playerCorporations/members/memberDetail");
const { createPlayerCorpMemberService } = require("../src/_secondary/playerCorporations/playerCorpMemberService");
const { createInterimIdentity } = require("./helpers/playerCorp/interimIdentity");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const DAY = 24 * 3600 * 1000;
const T0 = Date.UTC(2026, 10, 14, 12, 0, 0);
const IDS = [90000001, 90000002, 90000003, 90000004, 90000005, 90000006];

function schedule(settings = {}) {
  return createMemberSchedule({ settings, now: () => T0 });
}

// A time at which the member is online and one at which it is not, found by sweeping the day.
function findTimes(sched, id) {
  let online = null;
  let offline = null;
  for (let t = T0; t < T0 + DAY && (online === null || offline === null); t += 10 * 60 * 1000) {
    if (sched.stateAt(id, t).online) online = online === null ? t : online;
    else offline = offline === null ? t : offline;
  }
  return { online, offline };
}

test("list entry: online, break and offline words, from the schedule", () => {
  const sched = schedule();
  const seen = new Set();
  for (const id of IDS) {
    for (let t = T0; t < T0 + 2 * DAY; t += 15 * 60 * 1000) {
      const state = sched.stateAt(id, t);
      const entry = listEntry(sched, id, t, state.online);
      assert.deepEqual(Object.keys(entry).sort(), ["late", "state"]);
      assert.equal(entry.late, false);
      assert.equal(entry.state, !state.online ? "offline" : state.onBreak ? "break" : "online");
      seen.add(entry.state);
    }
  }
  assert.ok(seen.has("online") && seen.has("offline"), `saw ${[...seen]}`);
});

test("list entry: a member the presence keeps shown past its logoff reads as online (late)", () => {
  const sched = schedule();
  const id = IDS.find((candidate) => findTimes(sched, candidate).offline !== null);
  const { offline } = findTimes(sched, id);
  assert.deepEqual(listEntry(sched, id, offline, true), { state: "online", late: true });
  assert.deepEqual(listEntry(sched, id, offline, false), { state: "offline", late: false });
});

test("schedules off, or no schedule: nothing is sent", () => {
  const off = schedule({ memberSchedules: false });
  assert.equal(listEntry(off, IDS[0], T0, true), null);
  assert.equal(detailEntry(off, IDS[0], T0, true), null);
  assert.equal(listEntry(null, IDS[0], T0, true), null);
  assert.equal(detailEntry(undefined, IDS[0], T0, true), null);
  assert.equal(listEntry({ stateAt() { throw new Error("boom"); } }, IDS[0], T0, true), null);
});

test("detail entry: pool, usual hours, today's plan and the next logon or logoff", () => {
  const sched = schedule();
  for (const id of IDS) {
    const entry = detailEntry(sched, id, T0, sched.stateAt(id, T0).online);
    const plan = sched.dayPlan(id, Math.floor(T0 / DAY) * DAY);
    assert.equal(entry.pool, sched.poolOf(id, T0));
    const dayStart = Math.floor(T0 / DAY) * DAY;
    const before = sched.dayPlan(id, dayStart - DAY);
    assert.deepEqual(entry.sessions, before.sessions.filter((e) => e.endMs > dayStart).map((e) => ({ ...e, carried: true })).concat(plan.sessions));
    assert.deepEqual(entry.breaks, before.breaks.filter((e) => e.endMs > dayStart).map((e) => ({ ...e, carried: true })).concat(plan.breaks));
    assert.equal(entry.dayStartMs, Math.floor(T0 / DAY) * DAY);
    assert.ok(entry.poolRange.minHours > 0 && entry.poolRange.maxHours > entry.poolRange.minHours);
    const state = sched.stateAt(id, T0);
    assert.equal(entry.sessionEndsAtMs, state.sessionEndsAtMs);
    assert.equal(entry.nextLogonAtMs, state.nextLogonAtMs);
    if (entry.usual) {
      assert.ok(entry.usual.startMin >= 0 && entry.usual.startMin < 1440);
      assert.ok(entry.usual.hoursPerDay > 0 && entry.usual.hoursPerDay <= 18);
      assert.equal(entry.usual.days, 14);
    }
  }
});

test("detail entry: a day off has no sessions", () => {
  const sched = schedule();
  let found = null;
  for (const id of IDS.concat(Array.from({ length: 200 }, (_, index) => 91000000 + index))) {
    for (let d = 0; d < 20 && !found; d += 1) {
      const dayMs = Math.floor(T0 / DAY) * DAY + d * DAY;
      if (sched.dayPlan(id, dayMs).dayOff && sched.dayPlan(id, dayMs - DAY).sessions.every((e) => e.endMs <= dayMs)) found = { id, at: dayMs + 12 * 3600 * 1000 };
    }
    if (found) break;
  }
  assert.ok(found, "some member has a day off in the next 20 days");
  const entry = detailEntry(sched, found.id, found.at, false);
  assert.equal(entry.dayOff, true);
  assert.deepEqual(entry.sessions, []);
});

test("detail entry: a session from yesterday that runs past midnight is listed today", () => {
  const dayStart = Math.floor(T0 / DAY) * DAY;
  const late = { startMs: dayStart - 2 * 3600 * 1000, endMs: dayStart + 90 * 60 * 1000 };
  const fake = {
    stateAt: () => ({ online: true, onBreak: false, sessionEndsAtMs: late.endMs, nextLogonAtMs: null }),
    dayPlan: (id, ms) => (ms < dayStart
      ? { pool: "casual", dayOff: false, sessions: [late], breaks: [] }
      : { pool: "casual", dayOff: true, sessions: [], breaks: [] }),
  };
  const entry = detailEntry(fake, IDS[0], dayStart + 3600 * 1000, true);
  assert.deepEqual(entry.sessions, [{ ...late, carried: true }]);
  assert.equal(entry.dayOff, false);
});

test("GetMemberDetail data carries the schedule, also without fits, and leaves it out when schedules are off", () => {
  const member = { characterID: IDS[0], corporationID: 98000001, careerRole: "miner", skills: {}, hangar: [] };
  const ladders = { getLadder: () => [], getBranchLadder: () => [], branchesFor: () => [], listCareers: () => [], trainingPlan: () => null, fitOnlines: () => ({ ok: true }) };
  const training = { settle: (skills) => ({ skills }), levelOf: () => 0, expandTargets: () => [], describe: () => ({}) };
  const make = (sched, shown) => createMemberDetail({
    getMember: (id) => (id === member.characterID ? member : null), ladders, training, now: () => T0,
    schedule: sched, isShownOnline: () => shown,
  });
  const on = make(schedule(), true).describe(98000001, IDS[0], { fits: false });
  assert.ok(on.schedule && on.schedule.pool, JSON.stringify(on));
  assert.ok(Array.isArray(on.schedule.sessions));
  assert.ok(make(schedule(), true).describe(98000001, IDS[0]).schedule);
  const off = make(schedule({ memberSchedules: false }), true).describe(98000001, IDS[0], { fits: false });
  assert.equal(off.schedule, undefined);
  assert.equal(make(null, true).describe(98000001, IDS[0], { fits: false }).schedule, undefined);
});

function serviceWorld(sched) {
  const rows = new Map();
  const identity = createInterimIdentity();
  const store = {
    listMembers: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory: identity.pilotDirectory,
    chatRuntime: { ...identity.chatRuntime, upsertSyntheticCorporationMembers() {}, syncSyntheticCorporationMembers() {} },
    getCorporationRecord: (id) => (id === 98000001 ? { corporationID: id, ceoID: 1, stationID: 60000001, corporationName: "C", tickerName: "C" } : null),
    getStationByID: (id) => ({ stationID: id, solarSystemID: 30000001, stationName: "Home" }),
    sourceID: "test",
    schedule: sched,
    presenceVisible: (id, at) => sched.stateAt(id, at).online,
    ladders: { getLadder: () => [], listCareers: () => [], isAvailable: () => true },
    training: { settle: (skills, through) => ({ skills, trainedThroughMs: through }), toPilotSkills: () => [], describe: () => ({}), seedSkills: () => ({}) },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    defer: () => {},
    DeadlineQueue,
    now: () => T0,
  });
  for (const id of IDS) {
    rows.set(id, {
      characterID: id, corporationID: 98000001, careerRole: "combat", state: "active", actorNumber: id,
      pilot: { characterID: id, characterName: `Pilot ${id}` }, homeStationID: 60000001, homeSystemID: 30000001, hangar: [],
    });
  }
  return service;
}

test("the Members list payload: each member has schedule { state, late } matching the schedule; off sends null", () => {
  const sched = schedule();
  const members = serviceWorld(sched).describeCorporation({ corporationID: 98000001, characterID: 1 }).data.members;
  assert.equal(members.length, IDS.length);
  for (const member of members) {
    const state = sched.stateAt(member.characterID, T0);
    assert.deepEqual(member.schedule, { state: !state.online ? "offline" : state.onBreak ? "break" : "online", late: false });
    // The list stays light: no plan in it.
    assert.equal(member.schedule.sessions, undefined);
  }
  const off = schedule({ memberSchedules: false });
  const plain = serviceWorld(off).describeCorporation({ corporationID: 98000001, characterID: 1 }).data.members;
  for (const member of plain) assert.equal(member.schedule, null);
});
