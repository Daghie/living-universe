"use strict";

require("./helpers/testEnv")();

// The Work Queue page's server side (work queue step 7): queue.page(), the GetWorkQueue bridge read and the
// small summary GetCorp carries for the nav badge.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createWorkQueue, ruleText, scoreWords, setActiveWorkQueue, waitWords } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { buildCorpDependencies } = require("../src/_secondary/playerCorporations/luCommandBridge");
const { withPlans } = require("../src/_secondary/playerCorporations/planner/planningRuntime");

const CORP = 98000001;
const MIN = 60 * 1000;
const NO_HULL = "no free Hauler hull holds it";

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

// 60 open orders (build, haul, pi); the 20 hauls are blocked in the last pass.
async function filled() {
  const clock = { t: 1_000_000_000 };
  const queue = createWorkQueue({
    repo: memRepo(), table: "t", now: () => clock.t,
    members: () => [{ memberID: 90000001, name: "Flyer One", career: "industrialist", sub: "hauler", docked: true }],
  });
  const orders = [];
  for (let index = 0; index < 60; index += 1) {
    const type = ["build", "haul", "pi"][index % 3];
    orders.push({
      orderID: `${type}:${index}`, type, label: `Order ${index}`, priority: index === 0 ? "urgent" : "normal",
      reason: index === 0 ? "member has no ship" : null, readySinceMs: clock.t - index * MIN, needs: { roles: ["industrialist"] },
    });
  }
  queue.publish(CORP, "test", orders);
  queue.consumer({ type: "haul", roles: ["hauler"], fit: () => ({ blocked: NO_HULL }), start: async () => ({ success: true }), finished: () => false });
  await queue.dispatch(CORP);
  return { queue, clock };
}

test("page slices the sorted orders: default 25, at most 50, offset snaps to a page and stays inside the queue", async () => {
  const { queue } = await filled();
  const first = queue.page(CORP, {});
  assert.equal(first.rows.length, 25);
  assert.equal(first.total, 60);
  assert.equal(first.limit, 25);
  assert.equal(first.offset, 0);
  assert.equal(first.rows[0].orderID, "build:0"); // urgent, +4 h head start
  assert.equal(first.rows[0].priority, "urgent");
  assert.equal(first.rows[0].headStartMin, 240);
  assert.equal(first.rows[0].reason, "member has no ship");
  assert.deepEqual(first.counts.byState, { all: 60, open: 60, assigned: 0, blocked: 60, filler: 0 });
  assert.deepEqual(first.counts.byType, { build: 20, haul: 20, pi: 20 });
  assert.equal(queue.page(CORP, { limit: 500 }).rows.length, 50);
  assert.equal(queue.page(CORP, { limit: 0 }).limit, 25);
  assert.equal(queue.page(CORP, { limit: "x" }).limit, 25);
  const second = queue.page(CORP, { offset: 25 });
  assert.equal(second.offset, 25);
  assert.equal(second.rows.length, 25);
  assert.ok(!second.rows.some((row) => first.rows.some((other) => other.orderID === row.orderID)));
  assert.equal(queue.page(CORP, { offset: 50 }).rows.length, 10);
  assert.equal(queue.page(CORP, { offset: 9999 }).offset, 50);
  assert.equal(queue.page(CORP, { offset: 30 }).offset, 25);
  assert.equal(queue.page(CORP, { offset: -4 }).offset, 0);
  assert.equal(queue.page(CORP, { limit: 50, offset: 50 }).rows.length, 10);
});

test("page filters by state, blocked and type, and rows are short strings", async () => {
  const { queue } = await filled();
  const haul = queue.page(CORP, { type: "haul", limit: 50 });
  assert.equal(haul.total, 20);
  assert.ok(haul.rows.every((row) => row.type === "haul"));
  assert.ok(haul.rows.every((row) => row.blockedBy === NO_HULL));
  // Every order was asked about in the pass and none could be taken.
  assert.equal(queue.page(CORP, { filter: "blocked", limit: 50 }).total, 60);
  // A page is a slice of the last pass's sorted orders: one listed after it shows from the next pass on,
  // and a pass limited to other types lists it without a reason (nobody was asked about it yet).
  queue.publish(CORP, "late", [{ orderID: "pi:late", type: "pi", label: "Late", priority: "normal" }]);
  assert.equal(queue.page(CORP, { filter: "open" }).total, 60);
  await queue.dispatch(CORP, { types: ["haul"] });
  assert.equal(queue.page(CORP, { filter: "blocked", limit: 50 }).total, 60);
  assert.equal(queue.page(CORP, { filter: "blocked", type: "pi" }).total, 20);
  assert.equal(queue.page(CORP, { filter: "open", type: "pi" }).total, 21);
  assert.equal(queue.page(CORP, { filter: "open" }).total, 61);
  assert.equal(queue.page(CORP, { filter: "assigned" }).total, 0);
  assert.equal(queue.page(CORP, { filter: "nonsense" }).total, 61);
  assert.equal(queue.page(CORP, { type: "pi; drop" }).total, 61);
  assert.equal(queue.page(CORP, { type: "nope" }).total, 0);
  assert.deepEqual(queue.page(CORP, { type: "nope" }).rows, []);
  // A filtered type that has emptied out keeps its button (counted at 0); the others are not padded.
  assert.equal(queue.page(CORP, { type: "nope" }).counts.byType.nope, 0);
  assert.equal("nope" in queue.page(CORP, {}).counts.byType, false);
  for (const row of queue.page(CORP, { limit: 50 }).rows) {
    for (const value of Object.values(row)) assert.ok(typeof value === "string" || typeof value === "number" || value === null, JSON.stringify(row));
    assert.ok(!("memberID" in row) && !("ref" in row) && !("score" in row));
  }
});

test("page reads the store only before the first pass, then slices the pass's sorted orders", async () => {
  const repo = memRepo();
  let storeReads = 0;
  const counted = { ...repo, read: (table, path) => {
    if (path.startsWith("/workQueue")) storeReads += 1;
    return repo.read(table, path);
  } };
  const clock = { t: 1_000_000_000 };
  const queue = createWorkQueue({ repo: counted, table: "t", now: () => clock.t });
  queue.publish(CORP, "test", [
    { orderID: "a:1", type: "build", label: "Old", priority: "normal", readySinceMs: clock.t - 90 * MIN },
    { orderID: "a:2", type: "build", label: "New", priority: "normal", readySinceMs: clock.t - 5 * MIN },
  ]);
  storeReads = 0;
  assert.equal(queue.page(CORP, {}).total, 2);
  assert.ok(storeReads > 0, "before any pass the store is read");
  await queue.dispatch(CORP);
  storeReads = 0;
  clock.t += 10 * MIN;
  const view = queue.page(CORP, {});
  assert.equal(storeReads, 0);
  assert.deepEqual(view.rows.map((row) => row.orderID), ["a:1", "a:2"]);
  assert.equal(view.rows[0].waitedMin, 100); // waits are as of the read, not the pass
  // Passes stopped (no stand-in session, say): a view over 10 minutes old is not trusted, the store is read again.
  queue.publish(CORP, "late", [{ orderID: "b:1", type: "build", label: "Late", priority: "normal" }]);
  clock.t += 1 * MIN;
  assert.equal(queue.page(CORP, {}).total, 3);
  assert.equal(queue.summary(CORP).open, 3);
  assert.ok(storeReads > 0);
});

test("the score, the waits and the explanation come in words (3.11)", async () => {
  const mid = "\u00b7";
  assert.equal(scoreWords({ priority: "urgent", headStartMin: 240, waitedMin: 80 }), `Urgent (+4 h) ${mid} waited 1 h 20 min`);
  assert.equal(scoreWords({ priority: "high", headStartMin: 120, waitedMin: 0 }), `High (+2 h) ${mid} waited 0 min`);
  assert.equal(scoreWords({ priority: "normal", headStartMin: 0, waitedMin: 59.9 }), `Normal ${mid} waited 59 min`);
  assert.equal(scoreWords({ priority: "low", headStartMin: -120, waitedMin: 61 }), `Low (-2 h) ${mid} waited 1 h 1 min`);
  assert.equal(scoreWords({ priority: "filler", headStartMin: -100000, waitedMin: 600 }), `Filler ${mid} waited 10 h`);
  assert.equal(waitWords(135), "2 h 15 min");
  assert.equal(ruleText({ urgent: 240, high: 120, normal: 0, low: -120 }),
    "Work is done in order of priority plus waiting time. Urgent work counts as if it had already waited 4 hours, " +
    "high 2 hours, normal none, and low starts 2 hours behind. Every order gains one minute for every minute it " +
    "waits, so older work always catches up on other work. Work meant for one named member waits until that member " +
    "is online, docked and free. Filler work (sale builds) is only done when nothing else is waiting.");
  // A corp's own head starts show in the explanation.
  assert.match(ruleText({ urgent: 180, high: 60, normal: 30, low: -90 }),
    /waited 3 hours, high 1 hour, normal 30 minutes, and low starts 90 minutes behind\./);
  // One minute is singular, and a head start that rounds to nothing is none.
  assert.match(ruleText({ urgent: 1, high: 0.4, normal: 0, low: -1 }),
    /waited 1 minute, high none, normal none, and low starts 1 minute behind\./);

  const { queue } = await filled();
  const view = queue.page(CORP, { type: "pi" });
  assert.equal(view.rows[0].words, `Normal ${mid} waited 59 min`); // pi:59, the oldest
  assert.deepEqual(view.chips.states, [["all", "All 60"], ["open", "Open 60"], ["assigned", "Taken 0"], ["blocked", "Blocked 60"]]);
  assert.deepEqual(view.chips.types, [["", "All types 60"], ["build", "Build 20"], ["haul", "Haul 20"], ["pi", "PI 20"]]);
  assert.match(view.rule, /^Work is done in order of priority plus waiting time\./);
  assert.equal(view.medianWords, "");
});

test("page names the member of an assigned order and cuts long text", async () => {
  const clock = { t: 5_000_000 };
  const queue = createWorkQueue({
    repo: memRepo(), table: "t", now: () => clock.t,
    members: () => [{ memberID: 90000001, name: "Flyer One", career: "industrialist", docked: true }],
  });
  queue.publish(CORP, "test", [{ orderID: "a:1", type: "build", label: "x".repeat(500), priority: "high", reason: "y".repeat(500), needs: { roles: ["industrialist"] } }]);
  queue.consumer({ type: "build", roles: ["industrialist"], fit: () => ({ cost: 0 }), start: async () => ({ success: true, ref: "r" }), finished: () => false });
  await queue.dispatch(CORP);
  const view = queue.page(CORP, { filter: "assigned" });
  assert.equal(view.total, 1);
  assert.equal(view.rows[0].state, "assigned");
  assert.equal(view.rows[0].member, "Flyer One");
  assert.ok(view.rows[0].label.length <= 120 && view.rows[0].reason.length <= 120);
  assert.equal(view.rows[0].blockedBy, undefined);
});

test("page takes names from memberName when given and does not read the members for them", async () => {
  const clock = { t: 5_000_000 };
  let memberReads = 0;
  let dispatching = true;
  const queue = createWorkQueue({
    repo: memRepo(), table: "t", now: () => clock.t,
    members: () => {
      if (!dispatching) memberReads += 1;
      return [{ memberID: 90000001, name: "Flyer One", career: "industrialist", docked: true }];
    },
    memberName: (memberID) => (memberID === 90000001 ? "Flyer Uno" : null),
  });
  queue.publish(CORP, "test", [{ orderID: "a:1", type: "build", label: "x", priority: "high", needs: { roles: ["industrialist"] } }]);
  queue.consumer({ type: "build", roles: ["industrialist"], fit: () => ({ cost: 0 }), start: async () => ({ success: true, ref: "r" }), finished: () => false });
  await queue.dispatch(CORP);
  dispatching = false;
  assert.equal(queue.page(CORP, { filter: "assigned" }).rows[0].member, "Flyer Uno");
  assert.equal(memberReads, 0);
});

test("GetWorkQueue reads the active queue and refuses cleanly without one", async () => {
  const { GetWorkQueue } = buildCorpDependencies().calls;
  setActiveWorkQueue(null);
  assert.equal(GetWorkQueue({ corporationID: CORP, payload: {} }).ok, false);
  const { queue } = await filled();
  setActiveWorkQueue(queue);
  try {
    const reply = GetWorkQueue({ corporationID: CORP, payload: { filter: "open", type: "pi", offset: 0, limit: 5 } });
    assert.equal(reply.ok, true);
    assert.equal(reply.data.rows.length, 5);
    assert.equal(reply.data.total, 20);
    assert.equal(reply.data.limit, 5);
    assert.deepEqual(Object.keys(reply.data).sort(),
      ["chips", "counts", "limit", "medianWords", "medians", "offset", "rows", "rule", "total"]);
    assert.equal(GetWorkQueue({ corporationID: CORP, payload: null }).data.rows.length, 25);
    assert.equal(GetWorkQueue({ corporationID: CORP, payload: { limit: 9999 } }).data.rows.length, 50);
  } finally {
    setActiveWorkQueue(null);
  }
});

test("filler is listed last under Open, named on its chip, never blocked, and the badge leaves it out", async () => {
  const clock = { t: 1_000_000_000 };
  const queue = createWorkQueue({ repo: memRepo(), table: "t", now: () => clock.t });
  queue.publish(CORP, "industry", [
    { orderID: "filler:1", type: "sale", label: "Sale build", priority: "filler", reason: "nothing else to do", readySinceMs: clock.t - 600 * MIN },
    { orderID: "deliver:1", type: "deliver", label: "Deliver job", priority: "high", readySinceMs: clock.t - 5 * MIN },
    { orderID: "batch:1", type: "build", label: "Build", priority: "normal", readySinceMs: clock.t - 30 * MIN },
    { orderID: "science:1", type: "science", label: "Research", priority: "low", readySinceMs: clock.t - 61 * MIN },
  ]);
  await queue.dispatch(CORP);
  const open = queue.page(CORP, { filter: "open" });
  assert.deepEqual(open.rows.map((row) => row.orderID), ["deliver:1", "batch:1", "science:1", "filler:1"]);
  assert.deepEqual(open.rows.map((row) => row.words), [
    "High (+2 h) \u00b7 waited 5 min", "Normal \u00b7 waited 30 min", "Low (-2 h) \u00b7 waited 1 h 1 min", "Filler \u00b7 waited 10 h \u00b7 done when a member has nothing else",
  ]);
  // Nobody took any of them (no consumers): the real work is blocked, the filler only waits.
  assert.deepEqual(open.rows.map((row) => Boolean(row.blockedBy)), [true, true, true, false]);
  assert.equal(open.counts.byState.blocked, 3);
  assert.deepEqual(queue.page(CORP, { filter: "blocked" }).rows.map((row) => row.orderID), ["deliver:1", "batch:1", "science:1"]);
  assert.equal(open.counts.byState.filler, 1);
  assert.deepEqual(open.chips.states[1], ["open", "Open 4 (1 filler)"]);
  assert.deepEqual(queue.summary(CORP), { open: 3, assigned: 0, oldestWaitMin: 61 });
});

test("the badge counts the same last pass the page lists, with waits as of now", async () => {
  const { queue, clock } = await filled();
  queue.publish(CORP, "late", [{ orderID: "pi:late", type: "pi", label: "Late", priority: "normal" }]);
  clock.t += 5 * MIN;
  assert.equal(queue.summary(CORP).open, 60);
  assert.equal(queue.summary(CORP).oldestWaitMin, 64); // waits as of now
  await queue.dispatch(CORP);
  assert.equal(queue.summary(CORP).open, 61);
  assert.equal(queue.page(CORP, { filter: "open" }).total, 61);
});

test("GetCorp carries only { open, assigned, oldestWaitMin } of the queue", async () => {
  const service = Object.freeze({ describeCorporation: () => ({ success: true, data: { corporationID: CORP, members: [] } }) });
  const wrapped = withPlans(service, { describe: () => ({ goals: [] }) });
  setActiveWorkQueue(null);
  assert.equal("workQueue" in wrapped.describeCorporation({ corporationID: CORP }).data, false);
  const { queue } = await filled();
  setActiveWorkQueue(queue);
  try {
    const data = wrapped.describeCorporation({ corporationID: CORP }).data;
    assert.deepEqual(Object.keys(data.workQueue).sort(), ["assigned", "oldestWaitMin", "open"]);
    assert.equal(data.workQueue.open, 60);
    assert.equal(data.workQueue.oldestWaitMin, 59);
    assert.ok(JSON.stringify(data.workQueue).length < 60);
  } finally {
    setActiveWorkQueue(null);
  }
});
