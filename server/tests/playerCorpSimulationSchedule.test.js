"use strict";

require("./helpers/testEnv")();

// Member schedules in the background simulation (S-2): an offline member
// settles no idle window and sits in the queue until its next logon; a logoff
// cuts the window pro rata; offline time is never paid or backlog; breaks
// delay a window start; ops and trips win over a logoff; a restart recomputes
// the same deadlines. The schedule and the clock are fakes.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createSimulation, windowLengthMs } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");

const CORP = 98000001;
const MINER_ID = 90000001;
const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const T0 = 1_000_000_000;
const ACTOR = 9000001;
const LEN = windowLengthMs(ACTOR, 1);

const MINER = {
  characterID: MINER_ID, corporationID: CORP, careerRole: "miner", state: "active", actorNumber: ACTOR,
  homeStationID: 60000001, homeSystemID: 1, skills: {}, pilot: { characterName: "Test Pilot" },
  hangar: [{ hullID: "m-1", typeID: 17478, name: "Retriever", source: "issued", itemID: 1, rungID: "miner_2" }],
  activeHullID: "m-1",
};
const ORE_RUNG = { rungID: "miner_2", step: 2, index: 1, hullTypeID: 17478, requirements: [], modules: [{ typeID: 482, quantity: 2 }] };

// A schedule from explicit [start, end] sessions and breaks (ms).
function fakeSchedule({ sessions = [], breaks = [], enabled = true } = {}) {
  const inside = (list, at) => list.find(([a, b]) => a <= at && at < b);
  return {
    enabled: () => enabled,
    stateAt: (id, at) => {
      if (!enabled) return { online: true, onBreak: false, pool: "normal", sessionEndsAtMs: null, nextLogonAtMs: null };
      const current = inside(sessions, at);
      if (current) return { online: true, onBreak: Boolean(inside(breaks, at)), pool: "normal", sessionEndsAtMs: current[1], nextLogonAtMs: null };
      const next = sessions.find(([a]) => a > at);
      return { online: false, onBreak: false, pool: "normal", sessionEndsAtMs: null, nextLogonAtMs: next ? next[0] : null };
    },
    nextChange: (id, at) => {
      if (!enabled) return null;
      const times = [...sessions, ...breaks].flat().filter((time) => time > at);
      return times.length ? Math.min(...times) : null;
    },
  };
}

function world({ rows = new Map(), clock = { t: T0 }, schedule = undefined } = {}) {
  const stored = new Map([[MINER_ID, { ...MINER }]]);
  const windows = [];
  const skipped = [];
  const simulation = createSimulation({
    store: {
      getMember: (id) => stored.get(id) || null,
      listMembers: () => [...stored.values()],
      getSimulation: (id) => rows.get(id) || null,
      saveSimulation: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
      getSimulationSettings: () => ({}),
      saveSimulationSettings: () => ({ success: true }),
    },
    members: { settleMember: () => {}, getMemberActor: () => ({ pilotSkills: [] }), reviewShip: async () => {}, recordLoss: () => ({ success: true }) },
    ladders: { getLadder: () => [ORE_RUNG], listCareers: () => ["miner"] },
    idleMining: {
      plan: (request) => ({
        success: true,
        data: { systemID: request.homeSystemID, beltID: 9, jumps: 0, minedMs: 1, cyclesRun: 1, allocations: [{ entityID: 9, requestedQuantity: 5, transferredQuantity: 5, yieldTypeID: 1230 }] },
      }),
      commit: () => ({ success: true, data: { ore: [{ typeID: 1230, quantity: 5 }] } }),
    },
    oreMarket: {
      price: async ({ ore }) => ({ success: true, data: { sales: ore.map((entry) => ({ ...entry, value: 10 * entry.quantity })), marketAnswered: true } }),
      deliver: async () => ({ success: true }),
    },
    wallets: { post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    treasury: { recordWindow: (window) => { windows.push(window); return { success: true }; }, recordSkipped: (corp, ms) => skipped.push(ms) },
    getCorporationRecord: () => ({ corporationID: CORP, taxRate: 0 }),
    DeadlineQueue,
    createRandom: () => () => 0.5,
    systemName: (id) => `System ${id}`,
    systemSecurity: () => 0.9,
    miningHullClassOf: () => "barge",
    now: () => clock.t,
    setTimer: () => null,
    clearTimer: () => {},
    ...(schedule ? { schedule } : {}),
  });
  return {
    simulation, rows, clock, windows, skipped,
    row: () => rows.get(MINER_ID),
    at: (ms) => { clock.t = ms; },
    settle: async () => { await simulation.kick(); },
    dueIn: () => simulation.describeMemberWindow(MINER_ID, clock.t).nextWindowInSeconds,
  };
}

test("an offline member settles nothing and is queued for its next logon", async () => {
  const w = world({ schedule: fakeSchedule({ sessions: [[T0 + 2 * HOUR, T0 + 12 * HOUR]] }) });
  w.simulation.track(MINER_ID);
  assert.equal(w.dueIn(), (2 * HOUR + LEN) / 1000, "due at the end of its first window after logon");
  w.at(T0 + 2 * HOUR - MIN);
  await w.settle();
  assert.equal(w.windows.length, 0);
  assert.equal(w.simulation.stats().pops, 0, "an offline member is never woken");
  w.at(T0 + 2 * HOUR + LEN);
  await w.settle();
  assert.equal(w.windows.length, 1);
  assert.equal(w.row().lastWindow.windowStartMs, T0 + 2 * HOUR, "a fresh window from the logon time");
  assert.equal(w.row().lastWindow.windowEndMs, T0 + 2 * HOUR + LEN);
});

test("a logoff mid-window cuts the window pro rata, and the next one starts at the next logon", async () => {
  const w = world({ schedule: fakeSchedule({ sessions: [[T0 - HOUR, T0 + 10 * MIN], [T0 + 5 * HOUR, T0 + 9 * HOUR]] }) });
  w.simulation.track(MINER_ID);
  assert.equal(w.dueIn(), 10 * 60, "due at the session end, before the natural end");
  w.at(T0 + 10 * MIN);
  await w.settle();
  assert.equal(w.row().lastWindow.windowStartMs, T0);
  assert.equal(w.row().lastWindow.windowEndMs, T0 + 10 * MIN);
  assert.equal(w.row().settledThroughMs, T0 + 10 * MIN);
  w.at(T0 + 4 * HOUR);
  await w.settle();
  assert.equal(w.windows.length, 1, "nothing while offline");
  assert.equal(w.dueIn(), (HOUR + windowLengthMs(ACTOR, 2)) / 1000, "due at the end of its first window after the next logon");
});

test("offline time is never catch-up backlog, also across server downtime", async () => {
  const schedule = fakeSchedule({ sessions: [[T0 - HOUR, T0 + 2 * HOUR], [T0 + 10 * HOUR, T0 + 30 * HOUR]] });
  const w = world({ schedule });
  w.simulation.track(MINER_ID);
  w.row().settledThroughMs; // the row exists
  w.rows.set(MINER_ID, { ...w.row(), settledThroughMs: T0 + 2 * HOUR });
  // Down from T0+2h to T0+12h: 2 h of it online, under the 4 h cap, no skip.
  w.at(T0 + 12 * HOUR);
  await w.settle();
  assert.equal(w.row().skippedMs, 0);
  assert.equal(w.windows[0].windowEndMs, T0 + 10 * HOUR + LEN, "the first window starts at the logon, not before");

  // Down until T0+16h: 6 h online, the oldest 2 h are skipped, not the offline.
  const late = world({ schedule });
  late.simulation.track(MINER_ID);
  late.rows.set(MINER_ID, { ...late.row(), settledThroughMs: T0 + 2 * HOUR });
  late.at(T0 + 16 * HOUR);
  await late.settle();
  assert.equal(late.row().skippedMs, 2 * HOUR);
  assert.equal(late.skipped[0], 2 * HOUR);
  assert.equal(late.windows[0].windowEndMs, T0 + 12 * HOUR + LEN);
});

test("a window that would start during a break starts at the break end, break time unpaid", async () => {
  const w = world({ schedule: fakeSchedule({ sessions: [[T0 - HOUR, T0 + 10 * HOUR]], breaks: [[T0 - 10 * MIN, T0 + 20 * MIN]] }) });
  w.simulation.track(MINER_ID);
  assert.equal(w.dueIn(), (20 * MIN + LEN) / 1000);
  w.at(T0 + 20 * MIN + LEN);
  await w.settle();
  assert.equal(w.row().lastWindow.windowStartMs, T0 + 20 * MIN);
  assert.equal(w.row().lastWindow.windowEndMs, T0 + 20 * MIN + LEN);
});

test("a break starting mid-window does not cut it", async () => {
  const w = world({ schedule: fakeSchedule({ sessions: [[T0 - HOUR, T0 + 10 * HOUR]], breaks: [[T0 + 5 * MIN, T0 + 25 * MIN]] }) });
  w.simulation.track(MINER_ID);
  assert.equal(w.dueIn(), LEN / 1000);
});

test("an op held at session end keeps the member until endOp, then it goes offline", async () => {
  const w = world({ schedule: fakeSchedule({ sessions: [[T0 - HOUR, T0 + 30 * MIN], [T0 + 5 * HOUR, T0 + 9 * HOUR]] }) });
  w.simulation.track(MINER_ID);
  w.at(T0 + 5 * MIN);
  w.simulation.beginOp(MINER_ID, "op-1", T0 + 5 * MIN);
  await w.settle();
  assert.equal(w.windows.length, 1, "the cut window settles");
  w.at(T0 + HOUR); // the session ended at +30m, the op goes on
  await w.settle();
  assert.equal(w.windows.length, 1);
  assert.ok(w.simulation.holdOf(MINER_ID), "still on the op after its session ended");
  w.simulation.endOp(MINER_ID, "op-1", T0 + HOUR);
  assert.equal(w.row().hold, null);
  assert.equal(w.row().settledThroughMs, T0 + HOUR);
  assert.equal(w.row().opMs, 55 * MIN);
  assert.equal(w.dueIn(), (4 * HOUR + windowLengthMs(ACTOR, 2)) / 1000, "no window until the next logon");
  w.at(T0 + 4 * HOUR);
  await w.settle();
  assert.equal(w.windows.length, 1);
});

test("an op taken while offline closes the offline gap so its end never stalls", async () => {
  const w = world({ schedule: fakeSchedule({ sessions: [[T0 - HOUR, T0 - 30 * MIN], [T0 + 5 * HOUR, T0 + 9 * HOUR]] }) });
  w.simulation.track(MINER_ID);
  w.rows.set(MINER_ID, { ...w.row(), settledThroughMs: T0 - 30 * MIN });
  w.simulation.beginOp(MINER_ID, "op-2", T0);
  assert.equal(w.row().settledThroughMs, T0);
  assert.equal(w.row().offlineMs, 30 * MIN, "kept apart from op time");
  w.at(T0 + HOUR);
  w.simulation.endOp(MINER_ID, "op-2", T0 + HOUR);
  assert.equal(w.row().hold, null);
  assert.equal(w.row().opMs, HOUR);
  assert.equal(w.dueIn(), (4 * HOUR + windowLengthMs(ACTOR, 1)) / 1000);
});

test("a restart mid-offline recomputes the same deadline and repeats no window", async () => {
  const schedule = fakeSchedule({ sessions: [[T0 + 3 * HOUR, T0 + 8 * HOUR]] });
  const first = world({ schedule });
  first.simulation.start();
  assert.equal(first.dueIn(), (3 * HOUR + LEN) / 1000);
  const second = world({ schedule, rows: first.rows, clock: { t: T0 + HOUR } });
  const started = second.simulation.start();
  assert.equal(started.data.offline, 1);
  assert.equal(second.dueIn(), (2 * HOUR + LEN) / 1000, "the same absolute deadline");
  second.at(T0 + 3 * HOUR + LEN);
  await second.settle();
  assert.equal(second.windows.length, 1);
  // Restart again mid-session, with the window already settled: nothing repeats.
  const third = world({ schedule, rows: second.rows, clock: { t: T0 + 3 * HOUR + LEN + MIN } });
  third.simulation.start();
  await third.settle();
  assert.equal(third.windows.length, 0);
});

test("without a schedule, or with it disabled, windows run around the clock as before", async () => {
  for (const schedule of [undefined, fakeSchedule({ enabled: false })]) {
    const w = world({ schedule });
    w.simulation.track(MINER_ID);
    assert.equal(w.dueIn(), LEN / 1000);
    w.at(T0 + LEN);
    await w.settle();
    assert.equal(w.windows.length, 1);
    assert.equal(w.simulation.stats().offlineSkips, 0);
  }
});

test("start() reports only members asleep by schedule, not held ones, and counts no skip", async () => {
  const schedule = fakeSchedule({ sessions: [[T0 - HOUR, T0 + 30 * MIN], [T0 + 5 * HOUR, T0 + 9 * HOUR]] });
  const first = world({ schedule });
  first.simulation.track(MINER_ID);
  first.simulation.beginOp(MINER_ID, "op-9", T0 + 5 * MIN);
  await first.settle();
  const second = world({ schedule, rows: first.rows, clock: { t: T0 + HOUR } });
  const started = second.simulation.start();
  assert.equal(started.data.offline, 0, "held on an op, not asleep");
  assert.equal(second.simulation.stats().offlineSkips, 0);
});

test("a hold that ended, and a schedule that then leaves no time before its cut: the member works again at its log on", async () => {
  const sessions = [[T0 - HOUR, T0 + 9 * HOUR]];
  const w = world({ schedule: fakeSchedule({ sessions }) });
  w.simulation.track(MINER_ID);
  w.at(T0 + 5 * MIN);
  w.simulation.beginHold(MINER_ID, "haul:1", w.clock.t, "haul");
  // Over after the undo minute but before the pass that settles the cut window.
  w.at(T0 + 7 * MIN);
  w.simulation.endHold(MINER_ID, "haul:1", w.clock.t);
  assert.ok(w.row().hold.endedAtMs, "left to the cut window");
  sessions[0][0] = T0 + HOUR;
  await w.settle();
  assert.equal(w.row().hold, null);
  w.at(T0 + HOUR + LEN);
  await w.settle();
  assert.deepEqual([w.windows.length, w.row().lastWindow.windowStartMs], [1, T0 + HOUR]);
});

test("a row saved with an ended hold and no idle time before its cut works again once, and the time that it stood still is not paid", async () => {
  const stuck = { characterID: MINER_ID, corporationID: CORP, actorNumber: ACTOR, serial: 7, settledThroughMs: T0 + 5 * HOUR, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null };
  const holds = [
    { hold: { ref: "haul:1", kind: "haul", cutAtMs: T0 + 5 * MIN, endedAtMs: T0 + 9 * HOUR } },
    { op: { opID: "1-1", cutAtMs: T0 + 5 * MIN, endedAtMs: T0 + 9 * HOUR } },
  ];
  for (const held of holds) {
    const boot = T0 + 72 * HOUR;
    const w = world({ rows: new Map([[MINER_ID, { ...stuck, ...held }]]), clock: { t: boot } });
    w.simulation.start();
    await w.settle();
    const row = w.row();
    assert.deepEqual([row.hold, row.op, row.settledThroughMs, row.serial], [null, undefined, boot, 7]);
    assert.equal(w.windows.length, 0, "no catch-up");
    w.at(boot + 2 * HOUR);
    await w.settle();
    assert.ok(w.windows.length >= 1, "it works again");
    assert.ok(w.windows.every((window) => window.windowEndMs > boot), "no window ends before the boot");
    assert.ok(w.row().lastWindow.windowStartMs >= boot, "the time away is not paid");
  }
});

test("a hold that has not ended is never released by the pass, whatever its kind", async () => {
  for (const kind of ["haul", "kit", "op"]) {
    const stuck = {
      characterID: MINER_ID, corporationID: CORP, actorNumber: ACTOR, serial: 7, settledThroughMs: T0 + 5 * HOUR, skippedMs: 0, pending: null, oreOutbox: [], lastWindow: null,
      hold: { ref: `${kind}:1`, kind, cutAtMs: T0 + 5 * MIN },
    };
    const w = world({ rows: new Map([[MINER_ID, stuck]]), clock: { t: T0 + 72 * HOUR } });
    w.simulation.start();
    await w.settle();
    w.at(T0 + 80 * HOUR);
    await w.settle();
    assert.equal(w.row().hold.ref, `${kind}:1`, kind);
    assert.equal(w.windows.length, 0, kind);
  }
});
