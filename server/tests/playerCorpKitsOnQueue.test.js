"use strict";

require("./helpers/testEnv")();

// Ship kits on the work queue (work queue phase 2, P2-3): with a queue, a
// member's ready ship order is a `kit:<characterID>` order; the dispatcher
// has it take the kit at the hub (instant) or start its pickup trip (held
// until the order closes). Reviews and followHome start nothing themselves.
// Without a queue nothing changes (test/shipPickups.test.js, shipOrders.test.js).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberShips, registerKitWork, HULL_SOURCE_ISSUED, PICKUP_HUB_WAIT_LIMIT_MS, WINDOW_MS } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { LOWER_HIGH_ADJUST_MIN } = require("../src/_secondary/playerCorporations/jobs/industryWorker");
const { createSimulation, windowLengthMs } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { tripHoldListener } = require("../src/_secondary/playerCorporations/members/workHolds");

const CORP = 98000001;
const CHAR = 90000001;
const BASE = { stationID: 60000002, solarSystemID: 30000002 };
const HUB = { stationID: 60000001, solarSystemID: 30000001, stationName: "Hub Station" };
const RUNGS = [
  { index: 0, rungID: "combat_1", label: "Combat 1", hullTypeID: 603, hullName: "Merlin", requirements: [], fit: { fittingID: 7, name: "[Auto Corp] Combat 1" }, closed: null, modules: [], charges: [] },
  { index: 1, rungID: "combat_2", label: "Combat 2", hullTypeID: 621, hullName: "Caracal", requirements: [[3330, 3]], fit: { fittingID: 8, name: "[Auto Corp] Combat 2" }, closed: null, modules: [], charges: [] },
];
const merlin = (n, itemID) => ({ hullID: `${CHAR}-${n}`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID, rungID: "combat_1" });
const ORDERS = {
  replacement: { kind: "replacement", rungID: "combat_1", hullTypeID: 603, hullName: "Merlin", placedAtMs: 1 },
  upgrade: { kind: "upgrade", rungID: "combat_2", hullTypeID: 621, hullName: "Caracal", placedAtMs: 1 },
};

function memoryRepo() {
  const rows = new Map();
  return {
    read: (table, path) => {
      if (rows.has(path)) return { success: true, data: JSON.parse(JSON.stringify(rows.get(path))) };
      const data = {};
      for (const [key, value] of rows) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => { rows.set(path, JSON.parse(JSON.stringify(value))); return { success: true }; },
    remove: (table, path) => { rows.delete(path); return { success: true }; },
  };
}

// One member with a ship order, its ships, a ledger and a work queue wired
// as playerCorporations/wiring.js does (queue given: kits only through it).
// ledgerDeps: extra ledger deps (the P2-2 hold listener); takeMs: how long a
// kit take runs (the clock moves on while it awaits).
function setup({ member = {}, base = BASE, ready = true, kit = true, queue: withQueue = true, skillsMet = (requirements) => requirements.length === 0, ledgerDeps = {}, takeMs = 0, clock = 1_000_000, purchases = null } = {}) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active", actorNumber: 0,
    pilot: { characterName: "Test Pilot" },
    homeStationID: base.stationID, homeSystemID: base.solarSystemID, hangar: [], ...member,
  });
  const state = { ready, kit, base, taken: [], warnings: [], clock, wired: true };
  const repo = memoryRepo();
  const ledger = createMemberLedger({ repo, table: "t", now: () => state.clock, ...ledgerDeps });
  const log = { info: () => {}, warn: (line) => state.warnings.push(line) };
  const queue = withQueue ? createWorkQueue({
    repo, table: "t", now: () => state.clock, ledger, log,
    members: () => [...rows.values()].filter((row) => row.state === "active").map((row) => ({
      memberID: row.characterID, career: row.careerRole, docked: !(row.movement && row.movement.kind), homeStationID: row.homeStationID, skills: {},
    })),
  }) : null;
  const deps = {
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
      listMembers: ({ corporationID }) => [...rows.values()].filter((row) => row.corporationID === corporationID).map((row) => JSON.parse(JSON.stringify(row))),
    },
    ladders: { getLadder: () => RUNGS, listCareers: () => ["combat"] },
    training: { requirementsMet: (skills, requirements) => skillsMet(requirements), itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: {
      resolve: () => ({ corporationID: CORP, ...HUB }),
      destroyIssuedHull: () => ({ success: true }),
      locationOf: () => 0,
      moveOwnedShip: () => ({ success: true }),
    },
    baseOf: () => state.base,
    hubOf: () => HUB,
    ledger,
    // As playerCorporations/wiring.js: () -> the queue, null until its dispatcher runs.
    queue: () => (state.wired ? queue : null),
    canTakeKits: () => true,
    kitAvailable: () => state.kit,
    projectSkills: (row) => row.skills || {},
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready: state.ready, status: state.ready ? "ready" : "short", reason: null }),
    takeKit: async (row, order) => {
      state.taken.push([row.homeStationID, order.kind]);
      if (typeof state.onTake === "function") state.onTake();
      state.clock += takeMs;
      return { success: true, data: { itemID: 5000 + state.taken.length, typeID: order.hullTypeID, name: order.hullName } };
    },
    returnShip: async () => ({ success: true }),
    setTimer: () => null,
    clearTimer: () => {},
    now: () => state.clock,
    log,
    ...(purchases ? { purchases } : {}),
  };
  const ships = createMemberShips(deps);
  const producer = queue ? registerKitWork(queue, ships) : null;
  // One corp pass as the industry worker runs it: settle, publish, dispatch.
  const pass = async () => {
    queue.settle(CORP);
    producer.tick(CORP);
    return queue.dispatch(CORP);
  };
  const orders = () => queue.describe(CORP).orders;
  return { ships, rows, state, ledger, queue, pass, orders, deps };
}

const lost = { lossCount: 1, lastLoss: { typeID: 603 } };

test("a ready order at the hub is taken by the dispatcher, not by the review; the hold goes at once", async () => {
  const { ships, rows, state, ledger, pass, orders } = setup({ member: lost, base: HUB });
  rows.set(CHAR, { ...rows.get(CHAR), homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder.kind, "replacement", "the review places the order");
  assert.deepEqual(state.taken, [], "but takes no kit");
  const result = await pass();
  assert.deepEqual(result.assigned.map((entry) => [entry.orderID, entry.memberID]), [[`kit:${CHAR}`, CHAR]]);
  assert.deepEqual(state.taken, [[HUB.stationID, "replacement"]]);
  const row = rows.get(CHAR);
  assert.equal(row.shipOrder, null, "the order closed");
  assert.equal(row.hangar.length, 1);
  assert.equal(row.movement ?? null, null, "no trip");
  assert.equal(ledger.isFree(CORP, CHAR), true, "instant: not held");
  await pass();
  assert.deepEqual(orders(), [], "the queue order is done and none is listed again");
});

test("kit priority follows the planner's ship mapping: grounded urgent, replacement with a hull high, upgrade high +1 h", () => {
  const grounded = setup({ member: { shipOrder: ORDERS.replacement } });
  const [g] = grounded.ships.kitOrders(CORP);
  assert.deepEqual([g.orderID, g.type, g.priority, g.reason, g.headStartAdjustMin], [`kit:${CHAR}`, "kit", "urgent", "a member has no ship", undefined]);
  assert.deepEqual(g.needs, { onlyMemberID: CHAR });
  assert.equal(g.label, "Merlin for Test Pilot");

  const withHull = setup({ member: { hangar: [merlin(1, 700)], activeHullID: `${CHAR}-1`, shipOrder: ORDERS.replacement } });
  const [r] = withHull.ships.kitOrders(CORP);
  assert.deepEqual([r.priority, r.reason, r.headStartAdjustMin], ["high", "a replacement ship", undefined]);

  const upgrade = setup({ member: { hangar: [merlin(1, 700)], activeHullID: `${CHAR}-1`, shipOrder: ORDERS.upgrade } });
  const [u] = upgrade.ships.kitOrders(CORP);
  assert.deepEqual([u.priority, u.reason, u.headStartAdjustMin], ["high", "a ship upgrade", LOWER_HIGH_ADJUST_MIN]);
});

test("each kind is taken by the dispatcher at the hub with its priority on the queue", async () => {
  for (const [name, member, priority] of [
    ["grounded", { shipOrder: ORDERS.replacement }, "urgent"],
    ["replacement with a hull", { hangar: [merlin(1, 700)], activeHullID: `${CHAR}-1`, shipOrder: ORDERS.replacement }, "high"],
    ["upgrade", { hangar: [merlin(1, 700)], activeHullID: `${CHAR}-1`, shipOrder: ORDERS.upgrade }, "high"],
  ]) {
    const env = setup({ member: { ...member, homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID }, base: HUB });
    env.queue.settle(CORP);
    // The producer publishes; the order shows its priority before the dispatcher hands it out.
    registerKitWork(env.queue, env.ships).tick(CORP);
    assert.equal(env.orders()[0].priority, priority, name);
    await env.queue.dispatch(CORP);
    assert.equal(env.state.taken.length, 1, name);
    assert.equal(env.rows.get(CHAR).shipOrder, null, name);
    assert.equal(env.ledger.isFree(CORP, CHAR), true, name);
  }
});

test("a remote member's pickup trip starts only from the queue and holds kit:<id> until the order closes", async () => {
  const { ships, rows, state, ledger, pass, orders } = setup({ member: lost });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder.kind, "replacement");
  assert.equal(rows.get(CHAR).movement ?? null, null, "the review starts no trip");
  // followHome (relocateCorp, boot, arrivals) starts none either.
  assert.equal(ships.followHome(rows.get(CHAR), CORP, state.clock).movement ?? null, null);
  assert.equal(ledger.isFree(CORP, CHAR), true);

  const result = await pass();
  assert.deepEqual(result.assigned.map((entry) => entry.orderID), [`kit:${CHAR}`]);
  let row = rows.get(CHAR);
  assert.equal(row.movement.toStationID, HUB.stationID);
  assert.deepEqual(row.pickup, BASE);
  assert.deepEqual([ledger.holder(CORP, CHAR).kind, ledger.holder(CORP, CHAR).ref], ["kit", `kit:${CHAR}`]);
  assert.equal(orders()[0].state, "assigned");
  await pass();
  assert.equal(orders().length, 1, "the trip's order stays assigned while it flies; no second order");
  assert.equal(orders()[0].state, "assigned");

  // It lands at the hub and reviews there: the kit is taken, the trip turns home.
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  await ships.reviewShip(CHAR);
  assert.deepEqual(state.taken, [[HUB.stationID, "replacement"]]);
  row = rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.equal(row.pickup, undefined);
  assert.equal(row.movement.toStationID, BASE.stationID);
  assert.equal(ledger.isFree(CORP, CHAR), true, "released when the order closes");
  await pass();
  assert.deepEqual(orders(), [], "the queue order is done");
});

test("a member holding a haul gets its kit after the haul", async () => {
  const { rows, state, ledger, pass, orders } = setup({ member: { shipOrder: ORDERS.replacement } });
  assert.equal(ledger.claim(CORP, CHAR, { kind: "haul", ref: "haul:d-1" }).success, true);
  let result = await pass();
  assert.deepEqual(result.assigned, []);
  assert.equal(orders()[0].state, "open");
  assert.equal(orders()[0].blockedBy, "held by haul");
  assert.equal(rows.get(CHAR).movement ?? null, null);
  assert.equal(ledger.holder(CORP, CHAR).ref, "haul:d-1", "the haul's hold is left alone");
  ledger.release(CORP, CHAR, "haul:d-1");
  state.clock += 60 * 1000;
  result = await pass();
  assert.deepEqual(result.assigned.map((entry) => entry.orderID), [`kit:${CHAR}`]);
  assert.equal(rows.get(CHAR).movement.toStationID, HUB.stationID);
  assert.equal(ledger.holder(CORP, CHAR).ref, `kit:${CHAR}`);
});

test("a trip that gives up closes its order; the cool-down keeps the order off the queue, then it returns", async () => {
  const { ships, rows, state, ledger, pass, orders } = setup({ member: { ...lost, shipOrder: ORDERS.replacement } });
  await pass();
  assert.equal(rows.get(CHAR).movement.toStationID, HUB.stationID);
  // The kit is gone when it lands: it gives up at once and flies home.
  state.kit = "not in the hub stock: hull Merlin (1 short)";
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  assert.equal(rows.get(CHAR).pickup, undefined);
  assert.equal(ledger.isFree(CORP, CHAR), true);
  const gaveUpAt = state.clock;
  state.kit = true;
  await pass();
  assert.deepEqual(orders(), [], "closed, and not listed again during the cool-down");
  assert.deepEqual(ships.kitOrders(CORP), []);
  state.clock += WINDOW_MS;
  ships.processDue(state.clock);
  assert.equal(rows.get(CHAR).homeStationID, BASE.stationID, "home again");
  assert.equal(rows.get(CHAR).movement ?? null, null, "arrival starts no trip");
  state.clock = gaveUpAt + PICKUP_HUB_WAIT_LIMIT_MS - 1;
  await ships.reviewShip(CHAR);
  let result = await pass();
  assert.deepEqual(result.assigned, []);
  assert.deepEqual(orders(), []);
  state.clock = gaveUpAt + PICKUP_HUB_WAIT_LIMIT_MS;
  result = await pass();
  assert.deepEqual(result.assigned.map((entry) => entry.orderID), [`kit:${CHAR}`], "after the cool-down it is listed and handed out");
  assert.equal(rows.get(CHAR).movement.toStationID, HUB.stationID);
  assert.equal(ledger.holder(CORP, CHAR).ref, `kit:${CHAR}`);
});

test("a kit not whole at one office, or not ready, makes no order", async () => {
  const split = setup({ member: { shipOrder: ORDERS.replacement }, kit: false });
  assert.deepEqual(split.ships.kitOrders(CORP), []);
  await split.pass();
  assert.deepEqual(split.orders(), []);
  assert.equal(split.rows.get(CHAR).movement ?? null, null);
  const noTaker = setup({ member: { shipOrder: ORDERS.replacement }, kit: null });
  assert.deepEqual(noTaker.ships.kitOrders(CORP), [], "no kit taker yet");
  const notReady = setup({ member: { shipOrder: ORDERS.replacement }, ready: false });
  assert.deepEqual(notReady.ships.kitOrders(CORP), []);
  // An open order whose kit splits again is cancelled at the next publish.
  const env = setup({ member: { shipOrder: ORDERS.replacement } });
  assert.equal(env.ledger.claim(CORP, CHAR, { kind: "op", ref: `op:1:${CHAR}` }).success, true);
  await env.pass();
  assert.equal(env.orders().length, 1);
  env.state.kit = false;
  await env.pass();
  assert.deepEqual(env.orders(), []);
});

test("the fit re-reads the member: an order changed or a member travelling is not started", async () => {
  const env = setup({ member: { shipOrder: ORDERS.replacement } });
  const [order] = env.ships.kitOrders(CORP);
  const member = { memberID: CHAR };
  assert.deepEqual(env.ships.kitFit(CORP, order, member), { cost: 1, data: { at: "trip" } });
  env.rows.set(CHAR, { ...env.rows.get(CHAR), shipOrder: ORDERS.upgrade });
  assert.equal(env.ships.kitFit(CORP, order, member).blocked, "its ship order changed");
  env.rows.set(CHAR, { ...env.rows.get(CHAR), shipOrder: ORDERS.replacement, homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID });
  assert.deepEqual(env.ships.kitFit(CORP, order, member), { cost: 0, data: { at: "hub" } });
  env.state.ready = false;
  assert.equal(env.ships.kitFit(CORP, order, member).blocked, "its kit is not ready");
  const started = await env.ships.kitStart(CORP, order, member, { at: "hub" });
  assert.equal(started.success, false);
  assert.deepEqual(env.state.taken, []);
});

test("a failed take at the hub puts the order back open and leaves no hold", async () => {
  // A kit taker that refuses once.
  let refuse = true;
  const failing = setup({ member: { shipOrder: ORDERS.replacement, homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID }, base: HUB });
  const { rows, ledger } = failing;
  const wrapped = {
    ...failing.ships,
    kitStart: async (...args) => (refuse ? (refuse = false, { success: false, errorMsg: "TEST_TAKE_REFUSED" }) : failing.ships.kitStart(...args)),
  };
  const fresh = createWorkQueue({
    repo: memoryRepo(), table: "t", now: () => failing.state.clock, ledger, log: { info: () => {}, warn: () => {} },
    members: () => [{ memberID: CHAR, career: "combat", docked: true, homeStationID: HUB.stationID, skills: {} }],
  });
  const producer = registerKitWork(fresh, wrapped);
  producer.tick(CORP);
  let result = await fresh.dispatch(CORP);
  assert.deepEqual(result.assigned, []);
  assert.equal(fresh.describe(CORP).orders[0].state, "open");
  assert.equal(ledger.isFree(CORP, CHAR), true, "the dispatcher let the hold go");
  producer.tick(CORP);
  result = await fresh.dispatch(CORP);
  assert.deepEqual(result.assigned.map((entry) => entry.orderID), [`kit:${CHAR}`]);
  assert.equal(rows.get(CHAR).shipOrder, null);
  assert.equal(ledger.isFree(CORP, CHAR), true);
});

test("no member is left held: a member gone mid-trip finishes the order and its hold goes", async () => {
  const { rows, ledger, pass, orders } = setup({ member: { shipOrder: ORDERS.replacement } });
  await pass();
  assert.equal(ledger.holder(CORP, CHAR).ref, `kit:${CHAR}`);
  rows.set(CHAR, { ...rows.get(CHAR), state: "departed" });
  await pass();
  assert.deepEqual(orders(), []);
  assert.equal(ledger.isFree(CORP, CHAR), true);
});

test("without a queue the review takes the kit at the hub and starts trips itself, as before", async () => {
  const atHub = setup({ member: { ...lost, homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID }, base: HUB, queue: false });
  await atHub.ships.reviewShip(CHAR);
  assert.deepEqual(atHub.state.taken, [[HUB.stationID, "replacement"]]);
  const remote = setup({ member: lost, queue: false });
  await remote.ships.reviewShip(CHAR);
  assert.equal(remote.rows.get(CHAR).movement.toStationID, HUB.stationID);
  assert.equal(remote.ledger.holder(CORP, CHAR).ref, `kit:${CHAR}`);
});

// The member's idle-work simulation wired to the setup's ledger as
// playerCorporations/wiring.js does (the P2-2 trip-hold listener), over the same member rows.
function withSimulation(options = {}) {
  let simulation = null;
  const env = setup({ ...options, ledgerDeps: tripHoldListener(() => simulation) });
  const simRows = new Map();
  const windows = [];
  simulation = createSimulation({
    store: {
      getMember: (id) => (env.rows.has(id) ? JSON.parse(JSON.stringify(env.rows.get(id))) : null),
      listMembers: () => [...env.rows.values()],
      getSimulation: (id) => simRows.get(id) || null,
      saveSimulation: (row) => { simRows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
      getSimulationSettings: () => ({}),
      saveSimulationSettings: () => ({ success: true }),
    },
    members: { settleMember: () => {}, getMemberActor: () => ({ pilotSkills: [] }), reviewShip: async () => {}, recordLoss: () => ({ success: true }) },
    ladders: { getLadder: () => [], listCareers: () => ["combat"] },
    // Nothing to earn: a combat pilot with no ratting deps idles (a window of no income).
    idleMining: { plan: () => ({ success: false, errorMsg: "TEST_NO_MINING" }), commit: () => ({ success: false }) },
    oreMarket: { price: async () => ({ success: true, data: { sales: [], marketAnswered: true } }), deliver: async () => ({ success: true }) },
    wallets: { post: () => ({ success: true }) },
    corpWallet: { adjust: async () => ({ success: true }) },
    treasury: { recordWindow: (window) => { windows.push(window); return { success: true }; }, recordSkipped: () => {} },
    getCorporationRecord: () => ({ corporationID: CORP, taxRate: 0 }),
    DeadlineQueue,
    createRandom: () => () => 0.5,
    systemName: (id) => `System ${id}`,
    systemSecurity: () => 0.9,
    now: () => env.state.clock,
    setTimer: () => null,
    clearTimer: () => {},
  });
  return { ...env, simulation, simRow: () => simRows.get(CHAR), windows };
}

test("an instant take at the hub does not cut the member's idle window (the P2-2 grace undoes its kit hold)", async () => {
  const T0 = 1_000_000_000;
  const env = withSimulation({
    member: { ...lost, shipOrder: ORDERS.replacement, actorNumber: 9000001, homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID },
    base: HUB, clock: T0, takeMs: 5000,
  });
  const { simulation, state, ledger } = env;
  simulation.track(CHAR);
  const natural = windowLengthMs(env.simRow().actorNumber, env.simRow().serial);
  state.clock += 5 * 60 * 1000;
  // While the kit is taken the hold is real: the listener cut the window there.
  let during = null;
  state.onTake = () => { during = simulation.holdOf(CHAR); };
  const result = await env.pass();
  assert.deepEqual(result.assigned.map((entry) => entry.orderID), [`kit:${CHAR}`]);
  assert.deepEqual(state.taken, [[HUB.stationID, "replacement"]]);
  assert.deepEqual(during, { ref: `kit:${CHAR}`, kind: "kit", cutAtMs: T0 + 5 * 60 * 1000 }, "the take held the member while it ran");
  // Released five seconds later, inside the minute's grace: undone.
  assert.equal(ledger.isFree(CORP, CHAR), true);
  assert.equal(simulation.holdOf(CHAR), null, "no hold left on the row");
  const row = env.simRow();
  assert.equal(row.settledThroughMs, T0, "nothing settled early");
  assert.equal(row.heldMs ?? 0, 0, "no held time");
  // The window runs to its natural end, uncut.
  state.clock = T0 + natural - 1;
  await simulation.kick();
  assert.equal(env.simRow().serial, 1, "not settled at the cut or a minute after it");
  state.clock = T0 + natural;
  await simulation.kick();
  assert.equal(env.simRow().serial, 2, "settled at its natural end");
  const window = env.simRow().lastWindow;
  assert.equal(window.windowEndMs - window.windowStartMs, natural, "a whole window");
  assert.equal(window.cutBy, undefined, "not cut by the kit");
});

test("a pickup trip the queue starts does cut the idle window (a real trip hold)", async () => {
  const T0 = 1_000_000_000;
  const env = withSimulation({ member: { ...lost, shipOrder: ORDERS.replacement, actorNumber: 9000001 }, clock: T0 });
  const { simulation, state } = env;
  simulation.track(CHAR);
  state.clock += 5 * 60 * 1000;
  await env.pass();
  assert.equal(env.rows.get(CHAR).movement.toStationID, HUB.stationID);
  assert.deepEqual(simulation.holdOf(CHAR), { ref: `kit:${CHAR}`, kind: "kit", cutAtMs: T0 + 5 * 60 * 1000 });
});

test("a queue wired late: a trip started before it carries on, gets no second kit order, and its hold goes when the order closes", async () => {
  const { ships, rows, state, ledger, pass, orders } = setup({ member: lost });
  state.wired = false;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).movement.toStationID, HUB.stationID, "no queue yet: the review starts the trip itself");
  assert.equal(ledger.holder(CORP, CHAR).ref, `kit:${CHAR}`);
  state.wired = true;
  await pass();
  assert.deepEqual(orders(), [], "no kit order while its trip runs");
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  await ships.reviewShip(CHAR);
  assert.deepEqual(state.taken, [[HUB.stationID, "replacement"]], "taken once, on arrival");
  assert.equal(ledger.isFree(CORP, CHAR), true);
  await pass();
  assert.deepEqual(orders(), []);
  assert.deepEqual(state.taken.length, 1);
});

test("an order closed mid-trip: the member lands, turns home, and the queue order and hold go", async () => {
  const { ships, rows, state, ledger, pass, orders } = setup({ member: { ...lost, shipOrder: ORDERS.replacement } });
  await pass();
  assert.equal(orders()[0].state, "assigned");
  rows.set(CHAR, { ...rows.get(CHAR), shipOrder: null });
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  const row = rows.get(CHAR);
  assert.equal(row.pickup, undefined);
  assert.equal(row.movement.toStationID, BASE.stationID, "back to its base");
  assert.equal(ledger.isFree(CORP, CHAR), true);
  await pass();
  assert.deepEqual(orders(), []);
  assert.deepEqual(state.taken, []);
});

test("a restart mid-trip: a new runtime over the same rows and queue finishes the trip's order", async () => {
  const first = setup({ member: { ...lost, shipOrder: ORDERS.replacement } });
  await first.pass();
  assert.equal(first.orders()[0].state, "assigned");
  // A new member-ships runtime over the same rows, ledger and queue store.
  const second = createMemberShips({ ...first.deps, queue: () => first.queue });
  second.track(first.rows.get(CHAR)); // boot schedules the member's arrival
  first.state.clock += 3 * WINDOW_MS;
  second.processDue(first.state.clock);
  await second.reviewShip(CHAR);
  assert.deepEqual(first.state.taken, [[HUB.stationID, "replacement"]]);
  assert.equal(first.ledger.isFree(CORP, CHAR), true);
  first.queue.settle(CORP);
  assert.deepEqual(first.orders(), []);
});

test("a member on a work trip gets no kit order, and followHome (even with startTrip) follows the trip", async () => {
  const STOP = { stationID: 60000003, solarSystemID: 30000003 };
  const workTrip = { ref: "travel:t-1", stationID: STOP.stationID, solarSystemID: STOP.solarSystemID, base: BASE, leg: "out" };
  const { ships, rows, state, pass, orders } = setup({ member: { ...lost, shipOrder: ORDERS.replacement, workTrip } });
  assert.deepEqual(ships.kitOrders(CORP), []);
  await pass();
  assert.deepEqual(orders(), []);
  for (const options of [{}, { startTrip: true }]) {
    const next = ships.followHome(rows.get(CHAR), CORP, state.clock, options);
    assert.equal(next.movement.toStationID, STOP.stationID, "the work trip's stop, not the hub");
    assert.equal(next.pickup, undefined);
  }
});

// Second review (N9): a kit the queue takes at the hub whose charge waits at the debt cap is the queue's
// work done: no pickup is left, the order stands with its ship, and no second kit is taken.
test("LU: a queue take whose charge waits at the debt cap settles, keeps its order and takes nothing again", async () => {
  const charges = [];
  const purchases = {
    buyKit: (member, order) => { charges.push(order.kind); return { success: false, errorMsg: "PLAYER_CORP_DEBT_CAP" }; },
    roomOf: () => Infinity, estimate: () => 0, paid: () => false, boughtOf: () => null,
  };
  const { ships, rows, state, ledger, pass } = setup({ base: HUB, purchases, skillsMet: () => true,
    member: { hangar: [merlin(1, 4001)], activeHullID: `${CHAR}-1`, nextHullSerial: 2 } });
  rows.set(CHAR, { ...rows.get(CHAR), homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder.kind, "upgrade");
  await pass();
  assert.deepEqual(state.taken, [[HUB.stationID, "upgrade"]]);
  const row = rows.get(CHAR);
  assert.equal(row.shipOrder.ship.itemID, 5001, "the taken ship waits on its order");
  assert.equal(row.pickup ?? null, null, "no pickup left");
  assert.equal(ledger.isFree(CORP, CHAR), true, "not held");
  assert.deepEqual(row.hangar.map((hull) => hull.itemID), [4001]);
  // Further passes and reviews take nothing again; each docked review asks the charge again.
  await pass();
  await ships.reviewShip(CHAR);
  assert.deepEqual(state.taken, [[HUB.stationID, "upgrade"]]);
  assert.ok(charges.length >= 2, "charged again at a later review");
});
