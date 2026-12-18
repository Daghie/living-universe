"use strict";

require("./helpers/testEnv")();

// The work queue and member schedules (S-3): an offline member, or one on a
// break, is not free and is given no new work; work it already holds is not
// touched; without a schedule nothing changes. A fake schedule and a test
// clock: nothing waits.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");

const CORP = 98000001;
const ONE = 90000001;
const TWO = 90000002;
const STATION = 60003760;

function memRepo() {
  const rows = {};
  return {
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

const member = (memberID) => ({ memberID, career: "industrialist", sub: "hauler", homeStationID: STATION });

function world({ offline = new Set(), onBreak = new Set(), withSchedule = true, enabled = true } = {}) {
  const repo = memRepo();
  const clock = { t: 1_000_000_000 };
  const asked = [];
  const schedule = {
    enabled: () => enabled,
    stateAt: (id, at) => {
      asked.push([id, at]);
      return { online: !offline.has(id), onBreak: onBreak.has(id) };
    },
  };
  const ledger = createMemberLedger({ repo, table: "t", now: () => clock.t });
  const queue = createWorkQueue({
    repo, table: "t", now: () => clock.t, ledger, members: () => [member(ONE), member(TWO)],
    ...(withSchedule ? { schedule } : {}),
  });
  const started = [];
  queue.consumer({
    type: "haul",
    roles: ["hauler"],
    fit: () => ({ cost: 0 }),
    start: async (corpID, order, who) => {
      started.push([order.orderID, who.memberID]);
      return { success: true, ref: `ref:${order.orderID}` };
    },
    finished: () => false,
  });
  return { queue, ledger, offline, onBreak, started, asked, clock };
}

const haul = (id) => ({ orderID: id, type: "haul", label: id });

test("an offline member, or one on a break, is given no new work", async () => {
  const w = world({ offline: new Set([ONE]), onBreak: new Set([TWO]) });
  w.queue.publish(CORP, "p", [haul("h1")]);
  const out = await w.queue.dispatch(CORP);
  assert.deepEqual(out.assigned, []);
  assert.deepEqual(w.started, []);
  assert.equal(w.queue.get(CORP, "h1").state, "open");
  // The break ends: that member takes it.
  w.onBreak.clear();
  const next = await w.queue.dispatch(CORP);
  assert.deepEqual(next.assigned.map((entry) => entry.memberID), [TWO]);
});

test("the queue asks the schedule at its own clock", async () => {
  const w = world();
  w.queue.publish(CORP, "p", [haul("h1")]);
  await w.queue.dispatch(CORP);
  assert.ok(w.asked.length > 0);
  assert.ok(w.asked.every(([, at]) => at === w.clock.t));
});

test("an order the member already holds finishes: going offline touches neither the order nor the hold", async () => {
  const w = world();
  w.queue.publish(CORP, "p", [haul("h1")]);
  const first = await w.queue.dispatch(CORP);
  const holder = first.assigned[0].memberID;
  w.offline.add(holder);
  w.queue.publish(CORP, "p", [haul("h1"), haul("h2")]);
  const second = await w.queue.dispatch(CORP);
  assert.equal(w.queue.get(CORP, "h1").state, "assigned");
  assert.equal(w.queue.get(CORP, "h1").memberID, holder);
  assert.equal(w.ledger.isFree(CORP, holder), false, "the hold stays");
  assert.deepEqual(second.assigned.map((entry) => entry.memberID).filter((id) => id === holder), [], "nothing new for the offline member");
});

test("work waits for logon when everyone is offline, and is taken when someone logs on", async () => {
  const w = world({ offline: new Set([ONE, TWO]) });
  w.queue.publish(CORP, "p", [haul("h1")]);
  assert.deepEqual((await w.queue.dispatch(CORP)).assigned, []);
  w.offline.delete(TWO);
  assert.deepEqual((await w.queue.dispatch(CORP)).assigned.map((entry) => entry.memberID), [TWO]);
});

test("without a schedule, or with schedules off, every free member is free as before", async () => {
  for (const options of [{ withSchedule: false, offline: new Set([ONE, TWO]) }, { enabled: false, offline: new Set([ONE, TWO]) }]) {
    const w = world(options);
    w.queue.publish(CORP, "p", [haul("h1")]);
    assert.equal((await w.queue.dispatch(CORP)).assigned.length, 1);
  }
});
