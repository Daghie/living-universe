"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  createMemberSchedule, PLAY_HOURS, DAY_OFF_RATE, BREAKS, DEFAULT_SETTINGS, HOUR, MINUTE, DAY,
} = require("../src/_secondary/playerCorporations/members/memberSchedule");

// Synthetic ids only.
const FIRST_ID = 2129000001;
const ids = (count, from = FIRST_ID) => Array.from({ length: count }, (_, i) => from + i);
// A Monday, 00:00 UTC.
const MONDAY = Date.UTC(2026, 10, 9);
const make = (settings) => createMemberSchedule({ settings });

test("same inputs give the same plan, also from a fresh instance", () => {
  const a = make();
  const b = make();
  for (const id of ids(50)) {
    const plan = a.dayPlan(id, MONDAY + 3 * DAY);
    assert.deepEqual(a.dayPlan(id, MONDAY + 3 * DAY), plan);
    assert.deepEqual(b.dayPlan(id, MONDAY + 3 * DAY), plan);
    assert.deepEqual(b.stateAt(id, MONDAY + 5 * HOUR), a.stateAt(id, MONDAY + 5 * HOUR));
    assert.equal(b.poolOf(id, MONDAY), a.poolOf(id, MONDAY));
  }
});

test("a time anywhere in the day names the same plan", () => {
  const s = make();
  assert.deepEqual(s.dayPlan(FIRST_ID, MONDAY + 17 * HOUR), s.dayPlan(FIRST_ID, MONDAY));
});

test("the pool mix follows the weights", () => {
  const s = make();
  const count = { hardcore: 0, normal: 0, slacker: 0 };
  for (const id of ids(5000)) count[s.poolOf(id, MONDAY)] += 1;
  assert.ok(Math.abs(count.hardcore / 5000 - 0.2) < 0.04, JSON.stringify(count));
  assert.ok(Math.abs(count.normal / 5000 - 0.65) < 0.04, JSON.stringify(count));
  assert.ok(Math.abs(count.slacker / 5000 - 0.15) < 0.04, JSON.stringify(count));
  const custom = make({ scheduleMixHardcore: 50, scheduleMixNormal: 0, scheduleMixSlacker: 50 });
  // Before drift starts (2024) everyone is in the pool they were dealt.
  const pools = ids(2000).map((id) => custom.poolOf(id, Date.UTC(2023, 5, 1)));
  const share = (pool) => pools.filter((x) => x === pool).length / pools.length;
  assert.ok(Math.abs(share("hardcore") - 0.5) < 0.05 && Math.abs(share("slacker") - 0.5) < 0.05 && share("normal") === 0);
});

function stats(s, members, days) {
  const byPool = {};
  for (const id of members) {
    for (let d = 0; d < days; d += 1) {
      const plan = s.dayPlan(id, MONDAY + d * DAY);
      const row = byPool[plan.pool] || (byPool[plan.pool] = { days: 0, off: 0, onlineMs: 0, breakMs: 0 });
      row.days += 1;
      if (plan.dayOff) row.off += 1;
      for (const session of plan.sessions) row.onlineMs += session.endMs - session.startMs;
      for (const entry of plan.breaks) row.breakMs += entry.endMs - entry.startMs;
    }
  }
  return byPool;
}

test("average play time per pool falls inside the pool's range", () => {
  const rows = stats(make(), ids(600), 28);
  for (const pool of Object.keys(PLAY_HOURS)) {
    const row = rows[pool];
    assert.ok(row && row.days > 0, pool);
    // Per day worked: breaks are on top of play time.
    const playHours = (row.onlineMs - row.breakMs) / HOUR / (row.days - row.off);
    assert.ok(playHours >= PLAY_HOURS[pool].min && playHours <= PLAY_HOURS[pool].max, `${pool} plays ${playHours.toFixed(2)} h`);
  }
});

test("days off happen at about each pool's rate", () => {
  const rows = stats(make(), ids(800), 56);
  for (const pool of Object.keys(DAY_OFF_RATE)) {
    const rate = rows[pool].off / rows[pool].days;
    assert.ok(Math.abs(rate - DAY_OFF_RATE[pool]) < DAY_OFF_RATE[pool] * 0.35, `${pool} off ${rate.toFixed(3)}`);
  }
});

test("days off are likelier on weekdays", () => {
  const s = make();
  let weekday = 0;
  let weekend = 0;
  for (const id of ids(1500)) {
    for (let d = 0; d < 7; d += 1) {
      if (!s.dayPlan(id, MONDAY + d * DAY).dayOff) continue;
      if (d >= 5) weekend += 1;
      else weekday += 1;
    }
  }
  // Per day: five weekdays against two weekend days.
  assert.ok(weekday / 5 > weekend / 2, `${weekday} weekday, ${weekend} weekend`);
});

test("weekends run longer for most members", () => {
  const s = make();
  let longer = 0;
  let total = 0;
  for (const id of ids(300)) {
    let week = 0;
    let end = 0;
    let weekDays = 0;
    let endDays = 0;
    for (let d = 0; d < 56; d += 1) {
      const plan = s.dayPlan(id, MONDAY + d * DAY);
      if (plan.dayOff) continue;
      const hours = plan.sessions.reduce((sum, x) => sum + (x.endMs - x.startMs), 0) / HOUR;
      if (d % 7 >= 5) { end += hours; endDays += 1; } else { week += hours; weekDays += 1; }
    }
    if (!weekDays || !endDays) continue;
    total += 1;
    if (end / endDays > week / weekDays) longer += 1;
  }
  assert.ok(longer / total > 0.7, `${longer} of ${total}`);
});

test("breaks: hardcore and normal only, always inside a session, on top of play time", () => {
  const s = make();
  const seen = { hardcore: 0, normal: 0, slacker: 0 };
  for (const id of ids(300)) {
    for (let d = 0; d < 14; d += 1) {
      const plan = s.dayPlan(id, MONDAY + d * DAY);
      if (!BREAKS[plan.pool]) assert.equal(plan.breaks.length, 0, `${plan.pool} must not take breaks`);
      seen[plan.pool] += plan.breaks.length;
      for (const entry of plan.breaks) {
        assert.ok(entry.endMs > entry.startMs);
        const inside = plan.sessions.some((x) => x.startMs < entry.startMs && entry.endMs < x.endMs);
        assert.ok(inside, "break lies strictly inside a session");
        const length = entry.endMs - entry.startMs;
        assert.ok(length >= BREAKS[plan.pool].lengthMin && length <= BREAKS[plan.pool].lengthMax);
      }
    }
  }
  assert.ok(seen.hardcore > 0 && seen.normal > 0);
  assert.equal(seen.slacker, 0);
});

test("a member on break is online and flagged onBreak, and takes no new work", () => {
  const s = make();
  let checked = 0;
  for (const id of ids(100)) {
    const plan = s.dayPlan(id, MONDAY);
    for (const entry of plan.breaks) {
      const mid = Math.floor((entry.startMs + entry.endMs) / 2);
      const state = s.stateAt(id, mid);
      assert.equal(state.online, true);
      assert.equal(state.onBreak, true);
      assert.equal(s.stateAt(id, entry.endMs).onBreak, false);
      checked += 1;
    }
  }
  assert.ok(checked > 10);
});

test("sessions are ordered and do not overlap within a day, and total play is sane", () => {
  const s = make();
  for (const id of ids(300)) {
    for (let d = 0; d < 14; d += 1) {
      const plan = s.dayPlan(id, MONDAY + d * DAY);
      assert.ok(plan.sessions.length <= 2);
      if (plan.dayOff) assert.equal(plan.sessions.length, 0);
      for (let i = 0; i < plan.sessions.length; i += 1) {
        const x = plan.sessions[i];
        if (i === 0) assert.ok(x.startMs >= MONDAY + d * DAY && x.startMs < MONDAY + (d + 1) * DAY, "first session starts inside its day");
        assert.ok(x.endMs > x.startMs);
        if (i > 0) assert.ok(x.startMs > plan.sessions[i - 1].endMs);
      }
    }
  }
});

test("some days are two sessions, most are one", () => {
  const s = make();
  let one = 0;
  let two = 0;
  for (const id of ids(300)) for (let d = 0; d < 14; d += 1) {
    const n = s.dayPlan(id, MONDAY + d * DAY).sessions.length;
    if (n === 1) one += 1;
    if (n === 2) two += 1;
  }
  assert.ok(two > 0 && one > two * 1.5, `${one} one-session days, ${two} two-session days`);
});

test("logon time moves a little from day to day", () => {
  const s = make();
  const dayOf = (ms) => ms - Math.floor(ms / DAY) * DAY;
  for (const id of ids(100)) {
    const starts = [];
    // A pool change moves the member's evening, so leave drifting members out.
    if (s.poolOf(id, MONDAY) !== s.poolOf(id, MONDAY + 10 * DAY)) continue;
    for (let d = 0; d < 10; d += 1) {
      const plan = s.dayPlan(id, MONDAY + d * DAY);
      if (!plan.dayOff) starts.push(dayOf(plan.sessions[0].startMs));
    }
    // Compare on a circle so a logon near midnight does not read as a jump.
    for (let i = 1; i < starts.length; i += 1) {
      const gap = Math.abs(starts[i] - starts[0]);
      assert.ok(Math.min(gap, DAY - gap) <= 90 * MINUTE + 1, "within the +/-45 minute window");
    }
    assert.ok(new Set(starts).size > 1 || starts.length < 2);
  }
});

test("clusters concentrate logons in the evening; flat spreads them", () => {
  const evening = (s) => {
    // Share of members online at 20:00 UTC (EU prime) against 08:00 UTC.
    let peak = 0;
    let trough = 0;
    for (const id of ids(1500)) {
      if (s.stateAt(id, MONDAY + 2 * DAY + 20 * HOUR).online) peak += 1;
      if (s.stateAt(id, MONDAY + 2 * DAY + 8 * HOUR).online) trough += 1;
    }
    return { peak, trough };
  };
  const clusters = evening(make());
  assert.ok(clusters.peak > clusters.trough * 1.3, JSON.stringify(clusters));
  const flat = evening(make({ scheduleSpread: "flat" }));
  assert.ok(Math.abs(flat.peak - flat.trough) < 0.2 * Math.max(flat.peak, flat.trough), JSON.stringify(flat));
});

test("pools drift over the weeks, but rarely", () => {
  const s = make();
  const members = ids(2000);
  const before = members.map((id) => s.poolOf(id, MONDAY));
  const moved = (days) => members.filter((id, i) => s.poolOf(id, MONDAY + days * DAY) !== before[i]).length;
  const afterWeek = moved(7);
  const afterQuarter = moved(90);
  assert.ok(afterQuarter > 0, "somebody drifts within three months");
  assert.ok(afterQuarter / members.length < 0.5, `${afterQuarter} moved in 90 days`);
  assert.ok(afterWeek < afterQuarter);
  // The mix stays near its settings after a year.
  const count = { hardcore: 0, normal: 0, slacker: 0 };
  for (const id of members) count[s.poolOf(id, MONDAY + 365 * DAY)] += 1;
  assert.ok(Math.abs(count.hardcore / members.length - 0.2) < 0.06, JSON.stringify(count));
  assert.ok(Math.abs(count.slacker / members.length - 0.15) < 0.06, JSON.stringify(count));
});

test("drift moves one step at a time and never skips hardcore <-> slacker", () => {
  const s = make();
  for (const id of ids(1500)) {
    let last = s.poolOf(id, MONDAY);
    for (let d = 1; d <= 120; d += 1) {
      const now = s.poolOf(id, MONDAY + d * DAY);
      assert.ok(!(last === "hardcore" && now === "slacker") && !(last === "slacker" && now === "hardcore"), `${last} -> ${now}`);
      last = now;
    }
  }
});

test("disabled: everyone is always online, never on break, nothing changes", () => {
  const s = make({ memberSchedules: false });
  assert.equal(s.enabled(), false);
  for (const id of ids(40)) {
    for (const at of [MONDAY, MONDAY + 3 * HOUR + 17 * MINUTE, MONDAY + 3 * DAY + 22 * HOUR]) {
      const state = s.stateAt(id, at);
      assert.equal(state.online, true);
      assert.equal(state.onBreak, false);
      assert.equal(state.sessionEndsAtMs, null);
      assert.equal(state.nextLogonAtMs, null);
      assert.equal(s.nextChange(id, at), null);
    }
    assert.equal(s.dayPlan(id, MONDAY).breaks.length, 0);
  }
  assert.equal(make().enabled(), true);
});

test("the clock is used when no time is given", () => {
  const s = createMemberSchedule({ now: () => MONDAY + 9 * HOUR });
  assert.deepEqual(s.stateAt(FIRST_ID), s.stateAt(FIRST_ID, MONDAY + 9 * HOUR));
});

test("stateAt agrees with the day plans, and online members say when they log off", () => {
  const s = make();
  for (const id of ids(60)) {
    for (let step = 0; step < 24 * 7; step += 1) {
      const at = MONDAY + step * HOUR + 7 * MINUTE;
      const state = s.stateAt(id, at);
      const inSession = [-1, 0, 1].some((back) => s.dayPlan(id, at + back * DAY).sessions.some((x) => x.startMs <= at && at < x.endMs));
      assert.equal(state.online, inSession);
      if (state.online) {
        assert.ok(state.sessionEndsAtMs > at);
        assert.equal(state.nextLogonAtMs, null);
      } else {
        assert.equal(state.sessionEndsAtMs, null);
        assert.ok(state.nextLogonAtMs > at);
        assert.equal(state.onBreak, false);
      }
    }
  }
});

test("nextChange is the first moment stateAt differs", () => {
  const s = make();
  for (const id of ids(40)) {
    let at = MONDAY + 13 * MINUTE;
    for (let hop = 0; hop < 40; hop += 1) {
      const before = s.stateAt(id, at);
      const change = s.nextChange(id, at);
      assert.ok(change > at, "strictly in the future");
      const a = s.stateAt(id, change - 1);
      const b = s.stateAt(id, change);
      // Nothing changes before it, and something does at it.
      assert.equal(a.online, before.online);
      assert.equal(a.onBreak, before.onBreak);
      assert.ok(b.online !== a.online || b.onBreak !== a.onBreak, `no transition at ${change}`);
      at = change;
    }
  }
});

test("online members end their session exactly at nextChange or earlier (a break)", () => {
  const s = make();
  for (const id of ids(40)) {
    for (let step = 0; step < 48; step += 1) {
      const at = MONDAY + step * HOUR;
      const state = s.stateAt(id, at);
      if (!state.online) continue;
      assert.ok(s.nextChange(id, at) <= state.sessionEndsAtMs);
    }
  }
});

test("a session can run across midnight and the next day still sees it", () => {
  const s = make();
  let found = 0;
  for (const id of ids(400)) {
    for (let d = 0; d < 7 && found < 20; d += 1) {
      const dayStart = MONDAY + d * DAY;
      const plan = s.dayPlan(id, dayStart);
      const crossing = plan.sessions.find((x) => x.endMs > dayStart + DAY + 10 * MINUTE);
      if (!crossing) continue;
      found += 1;
      const after = dayStart + DAY + 5 * MINUTE;
      const state = s.stateAt(id, after);
      assert.equal(state.online, true, "still online just after midnight");
      assert.ok(state.sessionEndsAtMs >= crossing.endMs, "reports the session's end");
      // And the other side: just before midnight is the same session.
      assert.equal(s.stateAt(id, dayStart + DAY - 5 * MINUTE).online, true);
    }
  }
  assert.ok(found > 0, "found sessions that cross midnight");
});

test("a time that is not a finite number is refused instead of hanging or poisoning the cache", () => {
  const schedule = make({});
  for (const bad of [NaN, Infinity, -Infinity, "soon"]) {
    assert.throws(() => schedule.stateAt(FIRST_ID, bad), TypeError);
    assert.throws(() => schedule.nextChange(FIRST_ID, bad), TypeError);
    assert.throws(() => schedule.poolOf(FIRST_ID, bad), TypeError);
    assert.throws(() => schedule.dayPlan(FIRST_ID, bad), TypeError);
  }
});

test("stateAt and nextChange stay consistent for many members, past the plan cache bound", () => {
  const schedule = make({ scheduleSpread: "flat" });
  for (const id of ids(1500)) {
    for (let d = 0; d < 20; d += 1) {
      const at = MONDAY + d * DAY + 7 * HOUR;
      const state = schedule.stateAt(id, at);
      const change = schedule.nextChange(id, at);
      assert.ok(change > at);
      if (state.online && !state.onBreak) assert.ok(change <= state.sessionEndsAtMs);
      if (!state.online && state.nextLogonAtMs !== null) assert.ok(change <= state.nextLogonAtMs);
    }
  }
});

test("the last moment of every session is still online, however long it ran", () => {
  const schedule = make({ scheduleSpread: "flat" });
  let checked = 0;
  for (const id of ids(300)) {
    for (let d = 0; d < 20; d += 1) {
      for (const session of schedule.dayPlan(id, MONDAY + d * DAY).sessions) {
        const state = schedule.stateAt(id, session.endMs - 1);
        assert.equal(state.online, true);
        assert.ok(state.sessionEndsAtMs >= session.endMs);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 1000);
});

test("LU's config carries the schedule settings", () => {
  const { settingsFromConfig } = require("../src/_secondary/playerCorporations/config");
  const defaults = settingsFromConfig({});
  assert.equal(defaults.memberSchedules, true);
  assert.equal(defaults.scheduleMixHardcore, DEFAULT_SETTINGS.scheduleMixHardcore);
  assert.equal(defaults.scheduleMixNormal, DEFAULT_SETTINGS.scheduleMixNormal);
  assert.equal(defaults.scheduleMixSlacker, DEFAULT_SETTINGS.scheduleMixSlacker);
  assert.equal(defaults.scheduleSpread, DEFAULT_SETTINGS.scheduleSpread);
  const set = settingsFromConfig({ playerCorpMemberSchedulesEnabled: false, playerCorpScheduleMixHardcore: 40, playerCorpScheduleSpread: "flat" });
  assert.equal(set.memberSchedules, false);
  assert.equal(set.scheduleMixHardcore, 40);
  assert.equal(set.scheduleSpread, "flat");
  assert.equal(settingsFromConfig({ playerCorpScheduleSpread: "sideways" }).scheduleSpread, "clusters");
});
