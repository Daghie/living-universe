"use strict";

require("./helpers/testEnv")();

// Ops and member schedules (S-3): an offline member is refused for an op
// ("offline"), a member on a break is not; a member who logs on while the op
// runs joins it; an attendee whose session ends leaves after its pool's
// overtime cap (hardcore stays), also across a restart. Fake schedules and a
// test clock: nothing waits.

const assert = require("node:assert/strict");
const test = require("node:test");

const { CORP_ID, buildOps, member, memoryRepo, startFleetOp } = require("./helpers/playerCorp/opsHarness");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { OVERTIME_CAPS_MS } = require("../src/_secondary/playerCorporations/playerCorpOps");

const A = 90000010;
const B = 90000011;
const T0 = 1_800_000_000_000;
const HOUR = 3600 * 1000;
const MIN = 60 * 1000;

// table: characterID -> { pool, sessions: [[startMs, endMs]], breaks?: [[startMs, endMs]] }
function fakeSchedule(table, { enabled = true } = {}) {
  return {
    enabled: () => enabled,
    stateAt(id, at) {
      const row = table[id] || { pool: "normal", sessions: [[0, Infinity]] };
      const current = row.sessions.find(([start, end]) => start <= at && at < end);
      const next = row.sessions.find(([start]) => start > at);
      return {
        online: Boolean(current),
        onBreak: Boolean(current) && (row.breaks || []).some(([start, end]) => start <= at && at < end),
        pool: row.pool,
        sessionEndsAtMs: current ? current[1] : null,
        nextLogonAtMs: current ? null : (next ? next[0] : null),
      };
    },
    nextChange: () => null,
  };
}

function setup(table, extra = {}) {
  const repo = extra.repo || memoryRepo();
  const ledger = createMemberLedger({ repo, table: "t" });
  const schedule = fakeSchedule(table);
  const harness = buildOps({ repo, ledger, schedule, startMs: T0, roster: [member(A, "Pilot A"), member(B, "Pilot B")], ...extra });
  return { ...harness, ledger, schedule };
}

function longOp(harness) {
  const opID = startFleetOp(harness);
  assert.equal(harness.ops.setLimit({ ...harness.base, opID, minutes: 480 }).success, true);
  return opID;
}

const stateOf = (harness, opID, id) => (harness.ops.getOp(CORP_ID, opID).attendees[id] || {}).state;

test("an offline member is refused with reason offline; one on a break is accepted", () => {
  const harness = setup({
    [A]: { pool: "normal", sessions: [[T0 - HOUR, T0 + 5 * HOUR]], breaks: [[T0 - MIN, T0 + 10 * MIN]] },
    [B]: { pool: "normal", sessions: [[T0 + 3 * HOUR, T0 + 8 * HOUR]] },
  });
  const created = harness.ops.create({ ...harness.base, type: "fleet", stagingSystemID: 30000142, target: { kind: "hold" }, jumpRange: 0 });
  const opID = created.data.op.opID;
  const called = harness.ops.callOp({ ...harness.base, opID });
  assert.equal(called.success, true);
  assert.equal(called.data.attending, 1);
  assert.deepEqual(Object.keys(harness.ops.getOp(CORP_ID, opID).attendees), [String(A)], "the member on a break is in");
  const offline = called.data.refused.filter((entry) => entry.reason === "offline");
  assert.equal(offline.length, 1, "the offline members are one summary entry");
  assert.equal(offline[0].count, 1);
  assert.equal(harness.ops.getOp(CORP_ID, opID).refusedAtCall.filter((entry) => entry.reason === "offline").length, 1);
  assert.deepEqual(harness.ops.getOp(CORP_ID, opID).awaitLogon, [B], "the op waits for the member's logon");
});

test("a member who logs on while the op runs joins it, found at its logon", () => {
  const harness = setup({
    [A]: { pool: "hardcore", sessions: [[T0 - HOUR, T0 + 20 * HOUR]] },
    [B]: { pool: "normal", sessions: [[T0 + 3 * HOUR, T0 + 9 * HOUR]] },
  });
  const opID = longOp(harness);
  assert.equal(stateOf(harness, opID, B), undefined);
  // Before the logon nothing happens.
  harness.clock.nowMs = T0 + 2 * HOUR;
  harness.ops.processDue(harness.clock.nowMs);
  assert.equal(stateOf(harness, opID, B), undefined);
  assert.equal(harness.ledger.isFree(CORP_ID, B), true);
  // At the logon the op's deadline joins it.
  harness.clock.nowMs = T0 + 3 * HOUR;
  harness.ops.processDue(harness.clock.nowMs);
  assert.ok(["travelling", "staged", "docked"].includes(stateOf(harness, opID, B)), `joined: ${stateOf(harness, opID, B)}`);
  assert.equal(harness.ledger.holder(CORP_ID, B).kind, "op");
  assert.deepEqual(harness.ops.getOp(CORP_ID, opID).awaitLogon, []);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[B].overtimeUntilMs, T0 + 9 * HOUR + OVERTIME_CAPS_MS.normal);
});

test("a member that stays busy with other work at its logon is not pulled in, and is dropped from the wait", () => {
  const harness = setup({
    [A]: { pool: "hardcore", sessions: [[T0 - HOUR, T0 + 20 * HOUR]] },
    [B]: { pool: "normal", sessions: [[T0 + 3 * HOUR, T0 + 9 * HOUR]] },
  });
  const opID = longOp(harness);
  harness.ledger.claim(CORP_ID, B, { kind: "courier", ref: "courier:1" });
  harness.clock.nowMs = T0 + 3 * HOUR;
  harness.ops.processDue(harness.clock.nowMs);
  assert.equal(stateOf(harness, opID, B), undefined);
  assert.equal(harness.ledger.holder(CORP_ID, B).ref, "courier:1");
  assert.deepEqual(harness.ops.getOp(CORP_ID, opID).awaitLogon, []);
});

function overtimeCase(pool, atMsAfterEnd) {
  const end = T0 + HOUR;
  const harness = setup({
    [A]: { pool, sessions: [[T0 - 2 * HOUR, end]] },
    [B]: { pool: "hardcore", sessions: [[T0 - 2 * HOUR, T0 + 40 * HOUR]] },
  });
  const opID = longOp(harness);
  assert.equal(harness.ops.getOp(CORP_ID, opID).attendees[A].overtimeUntilMs, pool === "hardcore" ? null : end + OVERTIME_CAPS_MS[pool]);
  harness.clock.nowMs = end + atMsAfterEnd;
  harness.ops.processDue(harness.clock.nowMs);
  return { harness, opID, end };
}

test("a normal member leaves the op 2 h after its session ends, not before", () => {
  const early = overtimeCase("normal", 2 * HOUR - MIN);
  assert.equal(stateOf(early.harness, early.opID, A), "staged");
  const late = overtimeCase("normal", 2 * HOUR);
  assert.equal(stateOf(late.harness, late.opID, A), "returning");
  assert.equal(stateOf(late.harness, late.opID, B), "staged", "the hardcore member stays");
  assert.match(late.harness.ops.getOp(CORP_ID, late.opID).events.slice(-1)[0].text, /Session ended/);
});

test("a slacker leaves the op 1 h after its session ends", () => {
  const early = overtimeCase("slacker", HOUR - MIN);
  assert.equal(stateOf(early.harness, early.opID, A), "staged");
  const late = overtimeCase("slacker", HOUR);
  assert.equal(stateOf(late.harness, late.opID, A), "returning");
});

test("a hardcore member stays as long as needed", () => {
  const { harness, opID } = overtimeCase("hardcore", 6 * HOUR);
  assert.equal(stateOf(harness, opID, A), "staged");
  assert.equal(harness.ledger.holder(CORP_ID, A).kind, "op");
});

test("a member sent home by overtime is released when it lands", () => {
  const { harness, opID } = overtimeCase("slacker", HOUR);
  harness.clock.nowMs += HOUR;
  harness.ops.advanceOp(CORP_ID, opID, harness.clock.nowMs);
  assert.equal(harness.ledger.isFree(CORP_ID, A), true);
});

test("overtime survives a restart: the cap is read from the saved op, not a timer", () => {
  const end = T0 + HOUR;
  const table = {
    [A]: { pool: "normal", sessions: [[T0 - 2 * HOUR, end]] },
    [B]: { pool: "hardcore", sessions: [[T0 - 2 * HOUR, T0 + 40 * HOUR]] },
  };
  const first = setup(table);
  const opID = longOp(first);
  // Down through the cap; the second process starts 2 h 30 min after the session ended.
  const second = setup(table, { repo: first.repo, startMs: end + 2.5 * HOUR });
  second.ops.start();
  assert.equal(stateOf(second, opID, A), "returning", "start() found the cap passed");
  assert.equal(stateOf(second, opID, B), "staged");
  // And a restart before the cap leaves it for the deadline.
  const third = setup(table, { repo: memoryRepo() });
  const id2 = longOp(third);
  const fourth = setup(table, { repo: third.repo, startMs: end + HOUR });
  fourth.ops.start();
  assert.equal(stateOf(fourth, id2, A), "staged");
  fourth.clock.nowMs = end + 2 * HOUR;
  fourth.ops.processDue(fourth.clock.nowMs);
  assert.equal(stateOf(fourth, id2, A), "returning");
});

test("a member online again in a later session keeps its place, with the cap counted from that session", () => {
  const end = T0 + HOUR;
  const harness = setup({
    [A]: { pool: "slacker", sessions: [[T0 - 2 * HOUR, end], [end + 30 * MIN, end + 5 * HOUR]] },
    [B]: { pool: "hardcore", sessions: [[T0 - 2 * HOUR, T0 + 40 * HOUR]] },
  });
  const opID = longOp(harness);
  harness.clock.nowMs = end + HOUR;
  harness.ops.processDue(harness.clock.nowMs);
  const attendee = harness.ops.getOp(CORP_ID, opID).attendees[A];
  assert.equal(attendee.state, "staged");
  assert.equal(attendee.overtimeUntilMs, end + 5 * HOUR + OVERTIME_CAPS_MS.slacker);
});

test("without a schedule, or with schedules off, ops behave as before", () => {
  const plain = buildOps({ startMs: T0, roster: [member(A, "Pilot A"), member(B, "Pilot B")] });
  const plainID = startFleetOp(plain);
  assert.equal(Object.keys(plain.ops.getOp(CORP_ID, plainID).attendees).length, 2);
  assert.equal(plain.ops.getOp(CORP_ID, plainID).awaitLogon, undefined);
  const off = buildOps({ startMs: T0, roster: [member(A, "Pilot A"), member(B, "Pilot B")], schedule: fakeSchedule({ [A]: { pool: "normal", sessions: [] } }, { enabled: false }) });
  const offID = startFleetOp(off);
  assert.equal(Object.keys(off.ops.getOp(CORP_ID, offID).attendees).length, 2);
  assert.equal(off.ops.getOp(CORP_ID, offID).attendees[A].overtimeUntilMs, null);
});

test("many offline members do not crowd out the other refusals: one summary entry", () => {
  const ids = Array.from({ length: 60 }, (_, index) => 90001000 + index);
  const table = { [A]: { pool: "hardcore", sessions: [[T0 - HOUR, T0 + 20 * HOUR]] } };
  for (const id of ids) table[id] = { pool: "normal", sessions: [[T0 + 3 * HOUR, T0 + 9 * HOUR]] };
  const harness = setup(table, { roster: [member(A, "Pilot A"), ...ids.map((id) => member(id, `Pilot ${id}`))] });
  const opID = startFleetOp(harness);
  const op = harness.ops.getOp(CORP_ID, opID);
  assert.ok(op.refusedAtCall.length <= 40);
  const summary = op.refusedAtCall.filter((entry) => entry.reason === "offline");
  assert.equal(summary.length, 1);
  assert.equal(summary[0].count, 60);
  assert.equal(op.awaitLogon.length, 60);
});
