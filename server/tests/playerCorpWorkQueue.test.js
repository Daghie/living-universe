"use strict";

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createWorkQueue, professionsOf, FILLER_HEAD_START } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");

const CORP = 98000001;
const HAULER = 90000001;
const BUILDER = 90000002;
const PI_PILOT = 90000003;
const OTHER = 90000004;
const STATION = 60003760;
const MIN = 60 * 1000;

function memRepo() {
  const rows = {};
  return {
    rows,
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

const hauler = (memberID = HAULER, extra = {}) => ({ memberID, career: "industrialist", sub: "hauler", homeStationID: STATION, ...extra });
const builder = (memberID = BUILDER, extra = {}) => ({ memberID, career: "industrialist", homeStationID: STATION, ...extra });

function setup(options = {}) {
  const repo = options.repo || memRepo();
  const clock = options.clock || { t: 1_000_000_000 };
  const state = { members: options.members || [] };
  const ledger = createMemberLedger({ repo, table: "t", now: () => clock.t });
  const infos = [];
  const make = () => createWorkQueue({
    repo,
    table: "t",
    now: () => clock.t,
    ledger,
    members: () => state.members,
    settings: options.settings,
    schedule: options.schedule,
    digestMs: options.digestMs,
    log: { info: (line) => infos.push(line), warn: () => {} },
  });
  return { repo, clock, state, ledger, infos, make, queue: make() };
}

// A consumer that fits everyone (or as told), records starts and finishes on demand.
function addConsumer(queue, type, roles, options = {}) {
  const started = [];
  const finished = new Set();
  queue.consumer({
    type,
    roles,
    fit: options.fit || (() => ({ cost: 0 })),
    start: options.start || (async (corpID, order, member) => {
      started.push({ orderID: order.orderID, memberID: member.memberID });
      return { success: true, ref: `ref:${order.orderID}` };
    }),
    finished: (corpID, order) => finished.has(order.orderID),
    hold: options.hold,
    load: options.load,
    ...(options.kind ? { kind: options.kind } : {}),
    ...(options.ownForAll ? { ownForAll: true } : {}),
  });
  return { started, finished };
}

const order = (orderID, type, extra = {}) => ({ orderID, type, label: orderID, ...extra });

test("publish adds, updates and cancels a producer's open orders", () => {
  const { queue, clock } = setup();
  let result = queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "urgent" }), order("delivery:2", "haul")]);
  assert.deepEqual(result.added.sort(), ["delivery:1", "delivery:2"]);
  assert.equal(queue.get(CORP, "delivery:1").readySinceMs, clock.t, "stamped when no readySinceMs is given");
  assert.equal(queue.get(CORP, "delivery:2").priority, "normal", "priority defaults to normal");

  clock.t += 5 * MIN;
  result = queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "high", reason: "hub out of ore", label: "Ore to hub" })]);
  assert.deepEqual(result, { added: [], updated: ["delivery:1"], cancelled: ["delivery:2"] });
  const updated = queue.get(CORP, "delivery:1");
  assert.equal(updated.priority, "high");
  assert.equal(updated.reason, "hub out of ore");
  assert.equal(updated.label, "Ore to hub");
  assert.equal(updated.readySinceMs, clock.t - 5 * MIN, "the stamp is kept");
  assert.equal(queue.get(CORP, "delivery:2"), null);

  result = queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "high", reason: "hub out of ore", label: "Ore to hub" })]);
  assert.deepEqual(result, { added: [], updated: [], cancelled: [] }, "an unchanged list writes nothing");
});

test("publish keeps a given readySinceMs and leaves other producers' orders alone", () => {
  const { queue } = setup();
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { readySinceMs: 12345 })]);
  queue.publish(CORP, "couriers", [order("courier:7", "courier")]);
  assert.equal(queue.get(CORP, "delivery:1").readySinceMs, 12345);
  queue.publish(CORP, "couriers", []);
  assert.equal(queue.get(CORP, "courier:7"), null);
  assert.ok(queue.get(CORP, "delivery:1"), "another producer's order is not cancelled");
  const taken = queue.publish(CORP, "couriers", [order("delivery:1", "courier")]);
  assert.deepEqual(taken.added, []);
  assert.equal(queue.get(CORP, "delivery:1").type, "haul", "an order of another producer is never taken over");
});

test("assigned orders are never touched by publish", async () => {
  const { queue, state } = setup();
  state.members = [hauler()];
  addConsumer(queue, "haul", ["hauler"]);
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "normal" })]);
  await queue.dispatch(CORP);
  assert.equal(queue.get(CORP, "delivery:1").state, "assigned");

  const result = queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "urgent", label: "changed" })]);
  assert.deepEqual(result, { added: [], updated: [], cancelled: [] });
  assert.equal(queue.get(CORP, "delivery:1").priority, "normal");
  queue.publish(CORP, "deliveries", []);
  assert.equal(queue.get(CORP, "delivery:1").state, "assigned", "not cancelled when the producer drops it");
});

test("stamps survive a new queue on the same repo", () => {
  const first = setup();
  first.queue.publish(CORP, "couriers", [order("courier:1", "courier")]);
  const stamp = first.queue.get(CORP, "courier:1").readySinceMs;
  first.clock.t += 90 * MIN;
  const second = first.make();
  second.publish(CORP, "couriers", [order("courier:1", "courier")]);
  assert.equal(second.get(CORP, "courier:1").readySinceMs, stamp);
  assert.equal(Math.round(second.scoreParts(second.get(CORP, "courier:1")).waitedMin), 90);
});

test("score: head start plus minutes waiting; urgent and normal cross at 240 minutes", () => {
  const { queue, clock } = setup();
  const nowMs = clock.t;
  const normal = (waited) => ({ orderID: "n", type: "haul", priority: "normal", readySinceMs: nowMs - waited * MIN, state: "open" });
  const urgent = { orderID: "u", type: "haul", priority: "urgent", readySinceMs: nowMs, state: "open" };
  assert.equal(queue.score(urgent, nowMs), 240);
  assert.equal(queue.score(normal(239), nowMs), 239);
  assert.ok(queue.score(urgent, nowMs) > queue.score(normal(239), nowMs));
  assert.ok(queue.score(urgent, nowMs) < queue.score(normal(241), nowMs));
  assert.equal(queue.score({ ...urgent, priority: "high" }, nowMs), 120);
  assert.equal(queue.score({ ...urgent, priority: "low" }, nowMs), -120);
  const parts = queue.scoreParts({ ...urgent, readySinceMs: nowMs - 80 * MIN }, nowMs);
  assert.deepEqual(parts, { priority: "urgent", headStartMin: 240, waitedMin: 80, rate: 1, score: 320 });
});

test("settings override head starts and rates; missing values keep the defaults", () => {
  const { queue, clock } = setup({ settings: () => ({ headStartMinutes: { urgent: 60 }, rate: { haul: 2 } }) });
  const nowMs = clock.t;
  assert.equal(queue.score({ type: "haul", priority: "urgent", readySinceMs: nowMs - 10 * MIN }, nowMs), 80);
  assert.equal(queue.score({ type: "courier", priority: "high", readySinceMs: nowMs - 10 * MIN }, nowMs), 130);
});

test("dispatch takes orders by score: age against head start, then older, then orderID", async () => {
  const { queue, state, clock } = setup();
  state.members = [hauler()];
  const { started } = addConsumer(queue, "haul", ["hauler"]);
  queue.publish(CORP, "deliveries", [
    order("delivery:urgent", "haul", { priority: "urgent", readySinceMs: clock.t - 10 * MIN }),
    order("delivery:old", "haul", { priority: "normal", readySinceMs: clock.t - 300 * MIN }),
  ]);
  await queue.dispatch(CORP);
  assert.deepEqual(started.map((entry) => entry.orderID), ["delivery:old"], "a normal order waiting 300 min beats an urgent one at 250");

  const next = setup();
  next.state.members = [hauler()];
  const second = addConsumer(next.queue, "haul", ["hauler"]);
  next.queue.publish(CORP, "deliveries", [
    order("delivery:b", "haul", { readySinceMs: next.clock.t - 5 * MIN }),
    order("delivery:a", "haul", { readySinceMs: next.clock.t - 5 * MIN }),
    order("delivery:c", "haul", { readySinceMs: next.clock.t - 6 * MIN }),
  ]);
  const described = next.queue.describe(CORP).orders.map((row) => row.orderID);
  assert.deepEqual(described, ["delivery:c", "delivery:a", "delivery:b"], "equal scores: older first, then orderID");
  await next.queue.dispatch(CORP);
  assert.deepEqual(second.started.map((entry) => entry.orderID), ["delivery:c"]);
});

test("filler is never ahead of other work, however long it waits", async () => {
  const { queue, state, clock } = setup();
  state.members = [builder()];
  const { started } = addConsumer(queue, "sale", ["industrialist"]);
  addConsumer(queue, "build", ["industrialist"]);
  queue.publish(CORP, "planner", [
    order("sale:1", "sale", { priority: "filler", readySinceMs: clock.t - 365 * 24 * 60 * MIN }),
    order("batch:1", "build", { priority: "low" }),
  ]);
  const parts = queue.scoreParts(queue.get(CORP, "sale:1"));
  assert.equal(parts.score, FILLER_HEAD_START, "filler does not climb");
  assert.deepEqual(queue.describe(CORP).orders.map((row) => row.orderID), ["batch:1", "sale:1"]);
  await queue.dispatch(CORP);
  assert.deepEqual(started, [], "the only member builds instead");
  assert.equal(queue.get(CORP, "batch:1").state, "assigned");
});

test("own work first: a Hauler with only a delivery waiting does not build", async () => {
  const { queue, state } = setup();
  state.members = [hauler()];
  const builds = addConsumer(queue, "build", ["industrialist"]);
  const hauls = addConsumer(queue, "haul", ["hauler"]);
  queue.publish(CORP, "planner", [order("batch:1", "build", { priority: "urgent", needs: { roles: ["industrialist"] } })]);
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "low" })]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(builds.started, [], "the urgent build goes first but the Hauler keeps itself for the haul");
  assert.deepEqual(hauls.started.map((entry) => entry.orderID), ["delivery:1"]);
  assert.match(result.blocked.find((entry) => entry.orderID === "batch:1").blockedBy, /own work/);

  // With no haul waiting, the same Hauler builds.
  const next = setup();
  next.state.members = [hauler()];
  const nextBuilds = addConsumer(next.queue, "build", ["industrialist"]);
  addConsumer(next.queue, "haul", ["hauler"]);
  next.queue.publish(CORP, "planner", [order("batch:1", "build", { needs: { roles: ["industrialist"] } })]);
  await next.queue.dispatch(CORP);
  assert.deepEqual(nextBuilds.started.map((entry) => entry.orderID), ["batch:1"]);
});

test("filler own work never keeps a member from other work", async () => {
  const { queue, state } = setup();
  state.members = [hauler()];
  const sales = addConsumer(queue, "sale", ["hauler"]);
  const builds = addConsumer(queue, "build", ["industrialist"]);
  queue.publish(CORP, "planner", [
    order("sale:1", "sale", { priority: "filler" }),
    order("batch:1", "build", { priority: "urgent", needs: { roles: ["industrialist"] } }),
  ]);
  await queue.dispatch(CORP);
  assert.deepEqual(builds.started.map((entry) => entry.orderID), ["batch:1"]);
  assert.deepEqual(sales.started, []);
});

test("ownForAll: work of no profession is every member's own, so a trip of it is offered to any career", async () => {
  const miner = { memberID: OTHER, career: "miner", homeStationID: STATION };
  const plain = setup();
  plain.state.members = [miner];
  const plainTrips = addConsumer(plain.queue, "outing", [], { kind: "travel" });
  plain.queue.publish(CORP, "p", [order("outing:1", "outing")]);
  await plain.queue.dispatch(CORP);
  assert.deepEqual(plainTrips.started, [], "a trip is only a member's own work");

  const shared = setup();
  shared.state.members = [miner];
  const sharedTrips = addConsumer(shared.queue, "outing", [], { kind: "travel", ownForAll: true });
  shared.queue.publish(CORP, "p", [order("outing:1", "outing")]);
  await shared.queue.dispatch(CORP);
  assert.deepEqual(sharedTrips.started.map((entry) => entry.memberID), [OTHER]);
});

test("ownForAll work never keeps a member from other work, and is not passed over for a member's own", async () => {
  // A Hauler (own work: hauls) fits an urgent build and a reprocess order.
  const { queue, state } = setup();
  state.members = [hauler()];
  const builds = addConsumer(queue, "build", ["industrialist"]);
  const reprocess = addConsumer(queue, "reprocess", [], { kind: "reprocess", ownForAll: true });
  queue.publish(CORP, "planner", [order("batch:1", "build", { priority: "urgent", needs: { roles: ["industrialist"] } })]);
  queue.publish(CORP, "reprocessing", [order("reprocess:1", "reprocess", { priority: "low" })]);
  await queue.dispatch(CORP);
  assert.deepEqual(builds.started.map((entry) => entry.orderID), ["batch:1"], "not held back for the reprocess order");
  assert.deepEqual(reprocess.started, []);

  // A Hauler with a haul waiting still takes reprocessing that comes first.
  const next = setup();
  next.state.members = [hauler()];
  const nextReprocess = addConsumer(next.queue, "reprocess", [], { kind: "reprocess", ownForAll: true });
  addConsumer(next.queue, "haul", ["hauler"]);
  next.queue.publish(CORP, "reprocessing", [order("reprocess:1", "reprocess", { priority: "urgent" })]);
  next.queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "low" })]);
  await next.queue.dispatch(CORP);
  assert.deepEqual(nextReprocess.started.map((entry) => entry.orderID), ["reprocess:1"]);
});

test("an order cancelled while an earlier start awaits is not started", async () => {
  const { queue, state, ledger } = setup();
  state.members = [hauler(), hauler(OTHER)];
  let cancelOnce = true;
  const hauls = addConsumer(queue, "haul", ["hauler"], {
    start: async (corpID, given, member) => {
      if (cancelOnce) {
        cancelOnce = false;
        queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "urgent" })]);
      }
      hauls.started.push({ orderID: given.orderID, memberID: member.memberID });
      return { success: true, ref: `ref:${given.orderID}` };
    },
  });
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul", { priority: "urgent" }), order("delivery:2", "haul")]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(hauls.started.map((entry) => entry.orderID), ["delivery:1"]);
  assert.equal(queue.get(CORP, "delivery:2"), null, "a cancelled order stays gone");
  assert.match(result.blocked.find((entry) => entry.orderID === "delivery:2").blockedBy, /ORDER_GONE/);
  assert.ok(ledger.isFree(CORP, OTHER), "the member claimed for it is let go");
});

test("own work first does not hold a member for own work it cannot fit", async () => {
  const { queue, state } = setup();
  state.members = [hauler()];
  const builds = addConsumer(queue, "build", ["industrialist"]);
  addConsumer(queue, "haul", ["hauler"], { fit: () => ({ blocked: "no free Hauler's hull holds it" }) });
  queue.publish(CORP, "planner", [order("batch:1", "build", { needs: { roles: ["industrialist"] } })]);
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(builds.started.map((entry) => entry.orderID), ["batch:1"]);
  assert.equal(result.blocked.find((entry) => entry.orderID === "delivery:1").blockedBy, "no free Hauler's hull holds it",
    "the consumer's reason is kept");
  assert.equal(queue.describe(CORP).orders.find((row) => row.orderID === "delivery:1").blockedBy, "no free Hauler's hull holds it");
});

test("blockedBy is the reason of the member that came closest, not the first one asked", async () => {
  const { queue, state } = setup();
  state.members = [hauler(HAULER), hauler(OTHER)];
  addConsumer(queue, "courier", ["hauler"], {
    fit: (corpID, order, member) => (member.memberID === HAULER
      ? { blocked: "no free Hauler's hull holds it" }
      : { blocked: "collateral is more than any free Hauler has", closeness: 1 }),
  });
  queue.publish(CORP, "couriers", [order("courier:1", "courier")]);
  const result = await queue.dispatch(CORP);
  assert.equal(result.blocked[0].blockedBy, "collateral is more than any free Hauler has");
  assert.equal(queue.describe(CORP).orders[0].blockedBy, "collateral is more than any free Hauler has");

  // On a tie the first member asked gives the reason.
  const tie = setup();
  tie.state.members = [hauler(HAULER), hauler(OTHER)];
  addConsumer(tie.queue, "courier", ["hauler"], { fit: (corpID, order, member) => ({ blocked: `reason of ${member.memberID}` }) });
  tie.queue.publish(CORP, "couriers", [order("courier:1", "courier")]);
  assert.equal((await tie.queue.dispatch(CORP)).blocked[0].blockedBy, `reason of ${HAULER}`);
});

test("a dispatch limited to some types keeps the last blocked reasons of the others", async () => {
  const { queue, state } = setup();
  state.members = [hauler()];
  addConsumer(queue, "haul", ["hauler"], { fit: () => ({ blocked: "no free Hauler's hull holds it" }) });
  addConsumer(queue, "pi", ["pi"]);
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
  queue.publish(CORP, "pi", [order("pi:1", "pi")]);
  await queue.dispatch(CORP, { types: ["haul"] });
  await queue.dispatch(CORP, { types: ["pi"] });
  const rows = queue.describe(CORP).orders;
  assert.equal(rows.find((row) => row.orderID === "delivery:1").blockedBy, "no free Hauler's hull holds it");
  assert.ok(rows.find((row) => row.orderID === "pi:1").blockedBy, "the pi pass gives its own reason");

  // A full pass replaces them all.
  queue.publish(CORP, "deliveries", []);
  await queue.dispatch(CORP);
  assert.equal(queue.describe(CORP).orders.find((row) => row.orderID === "delivery:1"), undefined);
});

test("onlyMemberID: only that member takes it, and it is that member's own work", async () => {
  const { queue, state } = setup();
  state.members = [builder(BUILDER), builder(PI_PILOT, { isPiPilot: true })];
  const pi = addConsumer(queue, "pi", ["pi"]);
  const builds = addConsumer(queue, "build", ["industrialist"]);
  queue.publish(CORP, "pi", [order(`pi:${PI_PILOT}:40000001`, "pi", { priority: "low", needs: { onlyMemberID: PI_PILOT } })]);
  queue.publish(CORP, "planner", [
    order("batch:1", "build", { priority: "urgent" }),
    order("batch:2", "build", { priority: "urgent" }),
  ]);
  await queue.dispatch(CORP);
  assert.deepEqual(pi.started, [{ orderID: `pi:${PI_PILOT}:40000001`, memberID: PI_PILOT }]);
  assert.deepEqual(builds.started, [{ orderID: "batch:1", memberID: BUILDER }], "the PI pilot goes on its pickup, not the second build");

  const next = setup();
  next.state.members = [builder(BUILDER)];
  addConsumer(next.queue, "pi", ["pi"]);
  next.queue.publish(CORP, "pi", [order(`pi:${PI_PILOT}:40000001`, "pi", { needs: { onlyMemberID: PI_PILOT } })]);
  const result = await next.queue.dispatch(CORP);
  assert.deepEqual(result.assigned, [], "nobody else takes another member's pickup");
  assert.equal(result.blocked[0].blockedBy, "its member took other work this pass", "a member that is not in the list is never called busy");
});

test("a member who took an order earlier in the pass is busy for its other orders, not unable to take them", async () => {
  const { queue, state } = setup();
  state.members = [builder(PI_PILOT, { isPiPilot: true })];
  addConsumer(queue, "pi", ["pi"]);
  const needs = { onlyMemberID: PI_PILOT };
  queue.publish(CORP, "pi", [
    order(`pi:${PI_PILOT}:40000001`, "pi", { priority: "high", needs }),
    order(`pi:${PI_PILOT}:40000002`, "pi", { needs }),
  ]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(result.assigned.map((entry) => entry.orderID), [`pi:${PI_PILOT}:40000001`]);
  assert.deepEqual(result.blocked, [{ orderID: `pi:${PI_PILOT}:40000002`, blockedBy: `held by pi:${PI_PILOT}:40000001` }]);
});

const pinnedPi = (memberID = PI_PILOT) => order(`pi:${memberID}:40000001`, "pi", { needs: { onlyMemberID: memberID } });
const clockHHMM = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`; };

test("F1: a pinned order of an OFFLINE member says offline with the back time, never busy", async () => {
  const backMs = 1_000_000_000 + 3 * 60 * MIN;
  const schedule = { enabled: () => true, stateAt: () => ({ online: false, onBreak: false, nextLogonAtMs: backMs }) };
  const { queue, state } = setup({ schedule });
  state.members = [builder(PI_PILOT, { isPiPilot: true })];
  addConsumer(queue, "pi", ["pi"]);
  queue.publish(CORP, "pi", [pinnedPi()]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(result.assigned, []);
  assert.equal(result.blocked[0].blockedBy, `its member is offline (back ~${clockHHMM(backMs)})`);
  assert.doesNotMatch(result.blocked[0].blockedBy, /busy/);
});

test("F1: an offline member with no known return time says only offline", async () => {
  const schedule = { enabled: () => true, stateAt: () => ({ online: false, onBreak: false, nextLogonAtMs: null }) };
  const { queue, state } = setup({ schedule });
  state.members = [builder(PI_PILOT, { isPiPilot: true })];
  addConsumer(queue, "pi", ["pi"]);
  queue.publish(CORP, "pi", [pinnedPi()]);
  const result = await queue.dispatch(CORP);
  assert.equal(result.blocked[0].blockedBy, "its member is offline");
});

test("F1: a pinned order of an UNDOCKED member says undocked", async () => {
  const { queue, state } = setup();
  state.members = [builder(PI_PILOT, { isPiPilot: true, docked: false })];
  addConsumer(queue, "pi", ["pi"]);
  queue.publish(CORP, "pi", [pinnedPi()]);
  const result = await queue.dispatch(CORP);
  assert.equal(result.blocked[0].blockedBy, "undocked");
});

test("F1: a pinned order of a member held by other work says held by <work>", async () => {
  const { queue, state, ledger } = setup();
  state.members = [builder(PI_PILOT, { isPiPilot: true })];
  addConsumer(queue, "pi", ["pi"]);
  assert.equal(ledger.claim(CORP, PI_PILOT, { kind: "courier", ref: "courier:9", label: "courier run" }).success, true);
  queue.publish(CORP, "pi", [pinnedPi()]);
  const result = await queue.dispatch(CORP);
  assert.equal(result.blocked[0].blockedBy, "held by courier run");
  assert.doesNotMatch(result.blocked[0].blockedBy, /busy/);
});

test("F1: one digest INFO line per throttle window, with open by type, top-3 reasons and oldest wait", async () => {
  const schedule = { enabled: () => true, stateAt: () => ({ online: false, onBreak: false, nextLogonAtMs: null }) };
  const { queue, state, infos, clock } = setup({ schedule, digestMs: 10 * MIN });
  state.members = [builder(PI_PILOT, { isPiPilot: true }), builder(OTHER, { isPiPilot: true, docked: false })];
  addConsumer(queue, "pi", ["pi"]);
  queue.publish(CORP, "pi", [pinnedPi(PI_PILOT), pinnedPi(OTHER), { ...pinnedPi(PI_PILOT), orderID: "pi:x:2" }].map((entry, index) => ({ ...entry, readySinceMs: clock.t - (index + 1) * 60 * MIN })));
  await queue.dispatch(CORP);
  await queue.dispatch(CORP);
  let lines = infos.filter((line) => line.includes("digest:"));
  assert.equal(lines.length, 1, "the second pass inside the window logs nothing");
  assert.match(lines[0], /digest: open 3 \(pi 3\); top blocked: 2x its member is offline; 1x undocked; oldest wait 3 h/);
  clock.t += 11 * MIN;
  await queue.dispatch(CORP);
  lines = infos.filter((line) => line.includes("digest:"));
  assert.equal(lines.length, 2, "a new window logs one more line");
});

test("tie-break: lowest cost, then the member who fits the fewest other orders, then the lowest memberID", async () => {
  // Cost decides first.
  let s = setup();
  s.state.members = [hauler(HAULER), hauler(OTHER)];
  let hauls = addConsumer(s.queue, "haul", ["hauler"], { fit: (corpID, o, member) => ({ cost: member.memberID === OTHER ? 1 : 5 }) });
  s.queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
  await s.queue.dispatch(CORP);
  assert.deepEqual(hauls.started, [{ orderID: "delivery:1", memberID: OTHER }]);

  // Equal cost: the flexible member (fits both orders) is kept for the order only it can do.
  s = setup();
  s.state.members = [hauler(HAULER, { hulls: ["big"] }), hauler(OTHER, { hulls: ["small"] })];
  hauls = addConsumer(s.queue, "haul", ["hauler"], {
    fit: (corpID, o, member) => (o.payload.big && !member.hulls.includes("big") ? null : { cost: 0 }),
  });
  s.queue.publish(CORP, "deliveries", [
    order("delivery:small", "haul", { priority: "urgent", payload: { big: false } }),
    order("delivery:big", "haul", { priority: "normal", payload: { big: true } }),
  ]);
  await s.queue.dispatch(CORP);
  assert.deepEqual(hauls.started, [
    { orderID: "delivery:small", memberID: OTHER },
    { orderID: "delivery:big", memberID: HAULER },
  ]);

  // All equal: the lowest memberID, every time.
  for (let i = 0; i < 3; i += 1) {
    s = setup();
    s.state.members = [hauler(OTHER), hauler(HAULER)];
    hauls = addConsumer(s.queue, "haul", ["hauler"]);
    s.queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
    await s.queue.dispatch(CORP);
    assert.deepEqual(hauls.started, [{ orderID: "delivery:1", memberID: HAULER }]);
  }
});

test("free members: the ledger and docked decide; a member takes one order per pass", async () => {
  const { queue, state, ledger } = setup();
  state.members = [hauler(HAULER), hauler(OTHER, { docked: false }), builder(BUILDER)];
  ledger.claim(CORP, BUILDER, { kind: "op", ref: "op:1" });
  const hauls = addConsumer(queue, "haul", ["hauler", "industrialist"]);
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul"), order("delivery:2", "haul")]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(hauls.started, [{ orderID: "delivery:1", memberID: HAULER }]);
  assert.deepEqual(result.blocked, [{ orderID: "delivery:2", blockedBy: "no free hauler or industrialist can take it" }]);
});

test("needs: roles, station and skills are checked against the member", async () => {
  const { queue, state } = setup();
  state.members = [builder(BUILDER, { skills: { 3380: 4 } }), builder(OTHER, { homeStationID: 60008494, skills: { 3380: 5 } })];
  const builds = addConsumer(queue, "build", ["industrialist"]);
  queue.publish(CORP, "planner", [order("batch:1", "build", { needs: { stationID: STATION, skills: [{ typeID: 3380, level: 5 }] } })]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(builds.started, [], "one lacks the skill, the other is at another station");
  assert.equal(result.blocked[0].orderID, "batch:1");
});

test("the dispatcher claims the member in the ledger before start and releases it when start fails", async () => {
  const { queue, state, ledger } = setup();
  state.members = [hauler()];
  let heldDuringStart = null;
  let fail = true;
  addConsumer(queue, "haul", ["hauler"], {
    hold: (corpID, o) => ({ ref: `haul:${o.payload.deliveryID}` }),
    start: async (corpID, o, member) => {
      heldDuringStart = ledger.holder(corpID, member.memberID);
      return fail ? { success: false, errorMsg: "GOODS_GONE" } : { success: true, ref: `/deliveries/${corpID}/7` };
    },
  });
  queue.publish(CORP, "deliveries", [order("delivery:7", "haul", { payload: { deliveryID: 7 } })]);
  let result = await queue.dispatch(CORP);
  assert.equal(heldDuringStart.kind, "haul");
  assert.equal(heldDuringStart.ref, "haul:7", "the consumer's hold ref, so its own record matches the ledger");
  assert.ok(ledger.isFree(CORP, HAULER), "released after the failed start");
  assert.equal(queue.get(CORP, "delivery:7").state, "open");
  assert.equal(result.blocked[0].blockedBy, "could not start: GOODS_GONE");

  fail = false;
  result = await queue.dispatch(CORP);
  assert.deepEqual(result.assigned, [{ orderID: "delivery:7", memberID: HAULER, ref: `/deliveries/${CORP}/7` }]);
  const assigned = queue.get(CORP, "delivery:7");
  assert.equal(assigned.state, "assigned");
  assert.equal(assigned.memberID, HAULER);
  assert.equal(assigned.ref, `/deliveries/${CORP}/7`);
  assert.equal(ledger.holder(CORP, HAULER).ref, "haul:7", "the hold stays with the consumer after a start");
});

test("a member taken by another system since the pass began is skipped for the next candidate", async () => {
  const { queue, state, ledger } = setup();
  state.members = [hauler(HAULER), hauler(OTHER)];
  const hauls = addConsumer(queue, "haul", ["hauler"], {
    fit: (corpID, o, member) => {
      // Another system (an op) takes HAULER between the free check and the claim.
      if (member.memberID === OTHER) ledger.claim(corpID, HAULER, { kind: "op", ref: "op:1" });
      return { cost: 0 };
    },
  });
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
  await queue.dispatch(CORP);
  assert.deepEqual(hauls.started, [{ orderID: "delivery:1", memberID: OTHER }]);
  assert.equal(ledger.holder(CORP, HAULER).ref, "op:1", "the other system's hold is untouched");
});

test("a start failing with memberTurnOver ends that member's pass and offers the order to the next candidate", async () => {
  const { queue, state, ledger } = setup();
  state.members = [builder(BUILDER), builder(OTHER)];
  const tries = [];
  queue.consumer({
    type: "build",
    roles: ["industrialist"],
    fit: () => ({ cost: 0 }),
    start: async (corpID, o, member) => {
      tries.push([o.orderID, member.memberID]);
      return member.memberID === BUILDER ? { success: false, errorMsg: "INSTALL_FAILED", memberTurnOver: true } : { success: true, ref: o.orderID };
    },
    finished: () => false,
  });
  queue.publish(CORP, "planner", [order("batch:1", "build", { readySinceMs: 1 }), order("batch:2", "build", { readySinceMs: 2 })]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(tries, [["batch:1", BUILDER], ["batch:1", OTHER]], "BUILDER's failure passes batch:1 on; BUILDER is asked nothing more");
  assert.deepEqual(result.assigned.map((entry) => [entry.orderID, entry.memberID]), [["batch:1", OTHER]]);
  assert.equal(queue.get(CORP, "batch:2").state, "open");
  assert.ok(ledger.isFree(CORP, BUILDER));
});

test("a start that throws counts as failed", async () => {
  const { queue, state, ledger } = setup();
  state.members = [hauler()];
  addConsumer(queue, "haul", ["hauler"], { start: async () => { throw new Error("boom"); } });
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
  const result = await queue.dispatch(CORP);
  assert.equal(result.blocked[0].blockedBy, "could not start: boom");
  assert.ok(ledger.isFree(CORP, HAULER));
  assert.equal(queue.get(CORP, "delivery:1").state, "open");
});

test("finished marks the order done: it leaves the store and its hold is released", async () => {
  const { queue, state, ledger, clock } = setup();
  state.members = [hauler()];
  const hauls = addConsumer(queue, "haul", ["hauler"]);
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
  await queue.dispatch(CORP);
  assert.equal(ledger.holder(CORP, HAULER).ref, "delivery:1");

  clock.t += 30 * MIN;
  let result = await queue.dispatch(CORP);
  assert.deepEqual(result.done, [], "not finished yet");
  assert.equal(queue.get(CORP, "delivery:1").state, "assigned");

  hauls.finished.add("delivery:1");
  result = await queue.dispatch(CORP);
  assert.deepEqual(result.done, ["delivery:1"]);
  assert.equal(queue.get(CORP, "delivery:1"), null);
  assert.ok(ledger.isFree(CORP, HAULER));
});

test("settle closes finished orders before a publish, so the same work listed again is a new open order", async () => {
  const { queue, state, ledger } = setup();
  state.members = [builder()];
  const builds = addConsumer(queue, "build", ["industrialist"]);
  queue.publish(CORP, "planner", [order("batch:1", "build")]);
  await queue.dispatch(CORP);
  assert.equal(queue.get(CORP, "batch:1").state, "assigned");
  // While assigned, a publish leaves it alone.
  queue.publish(CORP, "planner", [order("batch:1", "build")]);
  assert.equal(queue.get(CORP, "batch:1").state, "assigned");
  builds.finished.add("batch:1");
  assert.deepEqual(queue.settle(CORP), ["batch:1"]);
  assert.ok(ledger.isFree(CORP, BUILDER));
  builds.finished.delete("batch:1");
  queue.publish(CORP, "planner", [order("batch:1", "build")]);
  assert.equal(queue.get(CORP, "batch:1").state, "open", "listed again: new work");
});

test("dispatch with types only runs those types", async () => {
  const { queue, state } = setup();
  state.members = [hauler(HAULER), builder(BUILDER)];
  const builds = addConsumer(queue, "build", ["industrialist"]);
  const hauls = addConsumer(queue, "haul", ["hauler"]);
  queue.publish(CORP, "planner", [order("batch:1", "build")]);
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
  await queue.dispatch(CORP, { types: ["haul", "courier"] });
  assert.deepEqual(hauls.started.map((entry) => entry.orderID), ["delivery:1"]);
  assert.deepEqual(builds.started, []);
  assert.equal(queue.get(CORP, "batch:1").state, "open");
});

test("a second dispatch for the same corp while one runs is skipped", async () => {
  const { queue, state } = setup();
  state.members = [hauler()];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  addConsumer(queue, "haul", ["hauler"], { start: async () => { await gate; return { success: true, ref: "r" }; } });
  queue.publish(CORP, "deliveries", [order("delivery:1", "haul")]);
  const first = queue.dispatch(CORP);
  const second = await queue.dispatch(CORP);
  assert.equal(second.skipped, "DISPATCH_RUNNING");
  // A producer that drops the order mid-start does not cancel it.
  queue.publish(CORP, "deliveries", []);
  release();
  const done = await first;
  assert.equal(done.assigned.length, 1);
  assert.equal(queue.get(CORP, "delivery:1").state, "assigned");
});

test("an order with no consumer stays open and says why", async () => {
  const { queue, state } = setup();
  state.members = [hauler()];
  queue.publish(CORP, "trader", [order("sale:1", "trade")]);
  const result = await queue.dispatch(CORP);
  assert.deepEqual(result.blocked, [{ orderID: "sale:1", blockedBy: "no consumer for trade" }]);
});

test("describe gives the score as parts, who has it or why not, counts and median waits", async () => {
  const { queue, state, clock, infos } = setup();
  state.members = [hauler()];
  addConsumer(queue, "haul", ["hauler"]);
  addConsumer(queue, "courier", ["hauler"]);
  queue.publish(CORP, "deliveries", [
    order("delivery:1", "haul", { priority: "urgent", reason: "member has no ship", readySinceMs: clock.t - 80 * MIN }),
    order("delivery:2", "haul", { readySinceMs: clock.t - 20 * MIN }),
  ]);
  queue.publish(CORP, "couriers", [order("courier:1", "courier", { readySinceMs: clock.t - 5 * MIN })]);
  await queue.dispatch(CORP);
  assert.match(infos[0], /corp=98000001 delivery:1 -> member 90000001 waited 80 min score 320/);

  clock.t += 10 * MIN;
  const view = queue.describe(CORP);
  assert.deepEqual(view.counts, { byState: { open: 2, assigned: 1 }, byType: { haul: 2, courier: 1 } });
  assert.deepEqual(view.orders.map((row) => row.orderID), ["delivery:2", "courier:1", "delivery:1"], "open first, by score");
  const assigned = view.orders.find((row) => row.orderID === "delivery:1");
  assert.equal(assigned.priority, "urgent");
  assert.equal(assigned.headStartMin, 240);
  assert.equal(assigned.waitedMin, 80, "the wait stops at assignment");
  assert.equal(assigned.reason, "member has no ship");
  assert.equal(assigned.memberID, HAULER);
  assert.equal(assigned.blockedBy, null);
  const open = view.orders.find((row) => row.orderID === "delivery:2");
  assert.equal(open.waitedMin, 30);
  assert.equal(open.headStartMin, 0);
  assert.equal(open.memberID, null);
  assert.equal(open.blockedBy, "no free hauler can take it");
  assert.deepEqual(view.medians, { haul: 80 });
  assert.deepEqual(view.summary, { open: 2, assigned: 1, oldestWaitMin: 30 });
});

test("the wait log keeps the median per type over 24 hours", async () => {
  const { queue, state, clock } = setup();
  const hauls = addConsumer(queue, "haul", ["hauler"]);
  for (const [i, waited] of [10, 30, 50].entries()) {
    state.members = [hauler(HAULER + 10 + i)];
    queue.publish(CORP, "deliveries", [order(`delivery:${i}`, "haul", { readySinceMs: clock.t - waited * MIN })]);
    await queue.dispatch(CORP);
  }
  assert.equal(hauls.started.length, 3);
  assert.deepEqual(queue.medians(CORP), { haul: 30 });
  clock.t += 25 * 60 * MIN;
  assert.deepEqual(queue.medians(CORP), {}, "older than 24 hours drops out");
});

test("professionsOf: career, sub and the PI track; own roles are the sub and PI, else the career", () => {
  assert.deepEqual(professionsOf({ career: "industrialist", sub: "hauler" }), { roles: ["industrialist", "hauler"], own: ["hauler"] });
  assert.deepEqual(professionsOf({ career: "industrialist", isPiPilot: true }), { roles: ["industrialist", "pi"], own: ["pi"] });
  assert.deepEqual(professionsOf({ career: "miner" }), { roles: ["miner"], own: ["miner"] });
  assert.deepEqual(professionsOf({ career: "industrialist", sub: "hauler", isPiPilot: true }).own, ["hauler", "pi"]);
  assert.deepEqual(professionsOf({ roles: ["industrialist", "scientist"], ownRoles: ["industrialist"] }).own, ["industrialist"]);
});

test("consumer needs a type, fit, start and a ledger kind", () => {
  const { queue } = setup();
  assert.throws(() => queue.consumer({ type: "haul" }), TypeError);
  assert.throws(() => queue.consumer({ type: "mystery", fit: () => null, start: async () => ({}), finished: () => false }), /ledger kind/);
  assert.throws(() => queue.consumer({ type: "mystery", kind: "trade", fit: () => null, start: async () => ({}) }), /finished/);
  assert.throws(() => queue.consumer({ type: "mystery", kind: "build", fit: () => null, start: async () => ({}), finished: () => false }), /ledger kind/);
  queue.consumer({ type: "mystery", kind: "trade", fit: () => null, start: async () => ({}), finished: () => false });
});

test("tie-break: after cost and flexibility the member with the fewest running jobs, then the lowest memberID", async () => {
  const s = setup();
  s.state.members = [builder(BUILDER), builder(OTHER), builder(HAULER)];
  const running = { [BUILDER]: 3, [OTHER]: 1, [HAULER]: 1 };
  const loads = [];
  const builds = addConsumer(s.queue, "build", ["industrialist"], { load: (corpID, member) => {
    loads.push(member.memberID);
    return running[member.memberID];
  } });
  s.queue.publish(CORP, "planner", [order("batch:a", "build", { priority: "high" }), order("batch:b", "build"), order("batch:c", "build", { priority: "low" })]);
  await s.queue.dispatch(CORP);
  // HAULER and OTHER tie on one running job: the lower memberID (HAULER) first; the busiest goes last.
  assert.deepEqual(builds.started.map((entry) => entry.memberID), [HAULER, OTHER, BUILDER]);
  assert.equal(new Set(loads).size, 3, "read for the members that could take the order");

  // A cost difference still beats the load.
  const t = setup();
  t.state.members = [builder(BUILDER), builder(OTHER)];
  const costly = addConsumer(t.queue, "build", ["industrialist"], {
    fit: (corpID, o, member) => ({ cost: member.memberID === BUILDER ? 0 : 1 }),
    load: (corpID, member) => (member.memberID === BUILDER ? 9 : 0),
  });
  t.queue.publish(CORP, "planner", [order("batch:a", "build")]);
  await t.queue.dispatch(CORP);
  assert.deepEqual(costly.started, [{ orderID: "batch:a", memberID: BUILDER }]);

  // A load that throws counts as 0, and the pass goes on.
  const u = setup();
  u.state.members = [builder(BUILDER), builder(OTHER)];
  const broken = addConsumer(u.queue, "build", ["industrialist"], { load: (corpID, member) => {
    if (member.memberID === BUILDER) throw new Error("unreadable");
    return 2;
  } });
  u.queue.publish(CORP, "planner", [order("batch:a", "build")]);
  await u.queue.dispatch(CORP);
  assert.deepEqual(broken.started, [{ orderID: "batch:a", memberID: BUILDER }]);
});

test("headStartAdjustMin: added to the head start, kept on update, shown in the row words, ahead of normal and behind plain high", () => {
  const { queue, clock } = setup();
  const nowMs = clock.t;
  queue.publish(CORP, "p", [
    order("plain", "build", { priority: "high" }),
    order("lower", "build", { priority: "high", headStartAdjustMin: -60 }),
    order("normal", "build", { priority: "normal" }),
    order("junk", "build", { priority: "high", headStartAdjustMin: "x" }),
  ]);
  const byID = Object.fromEntries(queue.list(CORP).map((row) => [row.orderID, row]));
  const head = (id) => queue.scoreParts(byID[id], nowMs).headStartMin;
  assert.equal(head("plain"), 120);
  assert.equal(head("lower"), 60);
  assert.equal(head("junk"), 120, "a non-number adjustment counts as none");
  assert.ok(queue.score(byID.lower, nowMs) > queue.score(byID.normal, nowMs) && queue.score(byID.lower, nowMs) < queue.score(byID.plain, nowMs));
  const words = Object.fromEntries(queue.page(CORP, {}).rows.map((row) => [row.orderID, row.words]));
  assert.match(words.lower, /^High \(\+1 h\)/);
  assert.match(words.plain, /^High \(\+2 h\)/);
  // A republish keeps it, and dropping it from the producer's list clears it.
  assert.deepEqual(queue.publish(CORP, "p", [order("lower", "build", { priority: "high", headStartAdjustMin: -60 })]).updated, []);
  queue.publish(CORP, "p", [order("lower", "build", { priority: "high" })]);
  assert.equal(queue.scoreParts(queue.get(CORP, "lower"), nowMs).headStartMin, 120);
});

test("page() after a dispatch shows and sorts by the head start adjustment", async () => {
  const { queue, state, clock } = setup();
  state.members = [hauler()];
  addConsumer(queue, "haul", ["hauler"]);
  queue.publish(CORP, "deliveries", [
    order("delivery:a", "haul", { priority: "high", headStartAdjustMin: -60, readySinceMs: clock.t }),
    order("delivery:b", "haul", { priority: "normal", readySinceMs: clock.t - 90 * MIN }),
  ]);
  // A type nobody consumes, so both stay open and the pass still builds its view.
  queue.publish(CORP, "other", [order("other:1", "nobody", { priority: "low", readySinceMs: clock.t })]);
  await queue.dispatch(CORP, { types: ["nobody"] });
  const rows = queue.page(CORP, {}).rows;
  const a = rows.find((row) => row.orderID === "delivery:a");
  assert.equal(a.headStartMin, 60);
  assert.match(a.words, /^High \(\+1 h\)/);
  assert.deepEqual(rows.map((row) => row.orderID).slice(0, 2), ["delivery:b", "delivery:a"], "60 + 0 waited ranks below 90 waited");
});
