"use strict";

require("./helpers/testEnv")();

// Relocations on the work queue (work queue phase 2, P2-4): with a queue, a
// docked member whose base moved is a `relocate:<characterID>` order; the
// dispatcher claims relocate:<characterID> and sets the member off, the hold
// lasts the whole flight and goes when it lands. followHome (relocateCorp,
// boot, arrivals) then only retargets members already travelling. Without a
// queue nothing changes (test/basePlacement.test.js, operationCenters.test.js).

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberShips, registerRelocationWork, RELOCATION_WINDOWS, WINDOW_MS } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { createPlayerCorpMemberService } = require("../src/_secondary/playerCorporations/playerCorpMemberService");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { createSimulation, windowLengthMs } = require("../src/_secondary/playerCorporations/playerCorpSimulation");
const { tripHoldListener } = require("../src/_secondary/playerCorporations/members/workHolds");

const CORP = 98000001;
const CHAR = 90000001;
const OLD = { stationID: 60000001, solarSystemID: 30000001 };
const NEW = { stationID: 60000002, solarSystemID: 30000002 };
const THIRD = { stationID: 60000003, solarSystemID: 30000003 };
const NAMES = { [OLD.stationID]: "Old Station", [NEW.stationID]: "New Station", [THIRD.stationID]: "Third Station" };
const FLIGHT_MS = RELOCATION_WINDOWS * WINDOW_MS; // longer than any relocation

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

function memberRow(characterID, extra = {}) {
  return {
    characterID, corporationID: CORP, careerRole: "combat", state: "active", actorNumber: 0,
    pilot: { characterName: `Pilot ${characterID}` },
    homeStationID: OLD.stationID, homeSystemID: OLD.solarSystemID, hangar: [], ...extra,
  };
}

// Members, ships, a ledger and a work queue wired as playerCorporations/wiring.js does
// (queue given: relocations only through it). state.base is every member's
// base (baseOf); state.wired false is a runtime with no queue.
function setup({ members = [memberRow(CHAR)], queue: withQueue = true, ledgerDeps = {}, clock = 1_000_000 } = {}) {
  const rows = new Map(members.map((row) => [row.characterID, row]));
  const state = { base: NEW, clock, wired: withQueue, warnings: [] };
  const repo = memoryRepo();
  const ledger = createMemberLedger({ repo, table: "t", now: () => state.clock, ...ledgerDeps });
  const log = { info: () => {}, warn: (line) => state.warnings.push(line) };
  const queue = createWorkQueue({
    repo, table: "t", now: () => state.clock, ledger, log,
    members: () => [...rows.values()].filter((row) => row.state === "active").map((row) => ({
      memberID: row.characterID, career: row.careerRole, docked: !(row.movement && row.movement.kind), homeStationID: row.homeStationID, skills: {},
    })),
  });
  const deps = {
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
      listMembers: ({ corporationID }) => [...rows.values()].filter((row) => row.corporationID === corporationID).map((row) => JSON.parse(JSON.stringify(row))),
    },
    ladders: { getLadder: () => [], listCareers: () => ["combat"] },
    training: { requirementsMet: () => true, itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: {
      resolve: () => ({ corporationID: CORP, ...OLD }),
      destroyIssuedHull: () => ({ success: true }),
      locationOf: () => 0,
      moveOwnedShip: () => ({ success: true }),
    },
    baseOf: () => state.base,
    stationName: (stationID) => NAMES[stationID] || null,
    ledger,
    queue: () => (state.wired ? queue : null),
    projectSkills: (row) => row.skills || {},
    publish: () => {},
    DeadlineQueue,
    setTimer: () => null,
    clearTimer: () => {},
    now: () => state.clock,
    log,
  };
  const ships = createMemberShips(deps);
  const producer = registerRelocationWork(queue, ships);
  // One corp pass as the industry worker runs it: reconcile, settle, publish, dispatch.
  const pass = async () => {
    ledger.reconcile(CORP);
    queue.settle(CORP);
    producer.tick(CORP);
    return queue.dispatch(CORP);
  };
  const orders = () => queue.describe(CORP).orders;
  // relocateCorp as the member service runs it: followHome for every member, saved.
  const relocateCorp = () => {
    let moving = 0;
    for (const row of deps.store.listMembers({ corporationID: CORP })) {
      const next = ships.followHome(row, CORP, state.clock);
      if (next === row) continue;
      deps.store.saveMember(next);
      ships.track(next);
      moving += 1;
    }
    return moving;
  };
  // Lands everyone due by then.
  const land = (atMs) => {
    state.clock = atMs;
    return ships.processDue(atMs);
  };
  return { ships, rows, state, ledger, queue, repo, pass, orders, relocateCorp, land, deps };
}

test("a base change makes one relocate: order; the dispatcher sets the member off and holds it", async () => {
  const { ships, rows, ledger, pass, orders, relocateCorp } = setup();
  assert.equal(relocateCorp(), 0, "followHome starts no relocation with a queue");
  assert.equal(rows.get(CHAR).movement ?? null, null);

  const listed = ships.relocationOrders(CORP);
  assert.equal(listed.length, 1);
  const [order] = listed;
  assert.deepEqual(
    [order.orderID, order.type, order.priority, order.reason, order.label],
    [`relocate:${CHAR}`, "relocate", "normal", "its base moved to New Station", `Pilot ${CHAR} to New Station`],
  );
  assert.deepEqual(order.needs, { onlyMemberID: CHAR });

  const result = await pass();
  assert.deepEqual(result.assigned.map((entry) => [entry.orderID, entry.memberID]), [[`relocate:${CHAR}`, CHAR]]);
  const row = rows.get(CHAR);
  assert.equal(row.movement.kind, "relocating");
  assert.equal(row.movement.toStationID, NEW.stationID);
  assert.equal(row.movement.relocate, true);
  const held = ledger.holder(CORP, CHAR);
  assert.deepEqual([held.kind, held.ref, held.label], ["relocate", `relocate:${CHAR}`, "Relocation to New Station"]);

  await pass();
  assert.equal(orders().length, 1, "no second order while it flies");
  assert.equal(orders()[0].state, "assigned");
  assert.equal(ledger.holder(CORP, CHAR).ref, `relocate:${CHAR}`, "the source keeps the hold through reconcile");
});

test("the hold covers the whole move and goes on arrival; the order then closes", async () => {
  const { rows, ledger, pass, orders, land, state } = setup();
  await pass();
  const arrivesAtMs = rows.get(CHAR).movement.arrivesAtMs;
  land(arrivesAtMs - 1);
  assert.equal(rows.get(CHAR).movement.kind, "relocating", "not landed a moment early");
  assert.equal(ledger.holder(CORP, CHAR).ref, `relocate:${CHAR}`);
  land(arrivesAtMs);
  const row = rows.get(CHAR);
  assert.equal(row.movement, null);
  assert.equal(row.homeStationID, NEW.stationID);
  assert.equal(ledger.isFree(CORP, CHAR), true, "landed: the hold goes");
  await pass();
  assert.deepEqual(orders(), [], "finished and not listed again");
  assert.equal(state.warnings.length, 0, state.warnings.join("\n"));
});

test("a member on a haul relocates only after the haul ends", async () => {
  const { rows, ledger, pass, orders } = setup();
  assert.equal(ledger.claim(CORP, CHAR, { kind: "haul", ref: "haul:d-1", label: "Center delivery" }).success, true);
  let result = await pass();
  assert.deepEqual(result.assigned, []);
  assert.equal(orders().length, 1);
  assert.equal(orders()[0].state, "open", "the order waits");
  assert.equal(rows.get(CHAR).movement ?? null, null, "it stays put while it hauls");
  assert.equal(ledger.holder(CORP, CHAR).ref, "haul:d-1");

  ledger.release(CORP, CHAR, "haul:d-1");
  result = await pass();
  assert.deepEqual(result.assigned.map((entry) => entry.orderID), [`relocate:${CHAR}`]);
  assert.equal(rows.get(CHAR).movement.toStationID, NEW.stationID);
  assert.equal(ledger.holder(CORP, CHAR).ref, `relocate:${CHAR}`);
});

test("a Hauler that lands at a delivery's destination moves there at once, with or without a queue", () => {
  for (const queue of [true, false]) {
    const { ships, rows, ledger, state } = setup({ queue });
    state.base = NEW; // the hauler's base is now where it delivered
    const moved = ships.relocate(CHAR, NEW.stationID, NEW.solarSystemID);
    assert.equal(moved.success, true);
    assert.equal(rows.get(CHAR).homeStationID, NEW.stationID, `queue=${queue}`);
    assert.equal(rows.get(CHAR).movement ?? null, null, `queue=${queue}: instant`);
    assert.deepEqual(ships.relocationOrders(CORP), [], `queue=${queue}: nothing left to relocate`);
    assert.equal(ledger.isFree(CORP, CHAR), true);
  }
});

test("an HQ move with ten members makes ten orders, and all ten set off", async () => {
  const ids = Array.from({ length: 10 }, (_, index) => CHAR + index);
  const { ships, rows, ledger, pass, orders, relocateCorp } = setup({ members: ids.map((id) => memberRow(id, { actorNumber: id })) });
  assert.equal(relocateCorp(), 0);
  assert.equal(ships.relocationOrders(CORP).length, 10);
  const result = await pass();
  assert.equal(result.assigned.length, 10);
  for (const id of ids) {
    assert.equal(rows.get(id).movement.toStationID, NEW.stationID, `member ${id}`);
    assert.equal(ledger.holder(CORP, id).ref, `relocate:${id}`);
  }
  assert.equal(orders().length, 10);
  assert.ok(orders().every((order) => order.state === "assigned"));
});

test("a pod flying home is not an order, and still flies to the base that moved", async () => {
  const pod = { kind: "podded", fromStationID: null, fromSystemID: 30000009, toStationID: OLD.stationID, toSystemID: OLD.solarSystemID, startedAtMs: 1, arrivesAtMs: 1_000_000 + WINDOW_MS };
  const { ships, rows, ledger, pass, orders, relocateCorp, land } = setup({ members: [memberRow(CHAR, { movement: pod })] });
  assert.deepEqual(ships.relocationOrders(CORP), []);
  await pass();
  assert.deepEqual(orders(), []);
  assert.equal(relocateCorp(), 1, "the pod is retargeted");
  assert.equal(rows.get(CHAR).movement.kind, "podded");
  assert.equal(rows.get(CHAR).movement.toStationID, NEW.stationID);
  land(pod.arrivesAtMs);
  assert.equal(rows.get(CHAR).homeStationID, NEW.stationID);
  assert.equal(ledger.isFree(CORP, CHAR), true);
  await pass();
  assert.deepEqual(orders(), [], "landed at its base: nothing to relocate");
});

test("a pickup trip's way home and a work trip are not relocation orders", async () => {
  const workTrip = { ref: "travel:t-1", stationID: THIRD.stationID, solarSystemID: THIRD.solarSystemID, base: OLD, leg: "out" };
  // A member waiting at the hub on its pickup trip, one flying home from the
  // hub after it (a move the queue did not start), and one on a work trip.
  const homeLeg = { kind: "relocating", fromStationID: THIRD.stationID, fromSystemID: THIRD.solarSystemID, toStationID: NEW.stationID, toSystemID: NEW.solarSystemID, startedAtMs: 1, arrivesAtMs: 1_000_000 + WINDOW_MS };
  const { ships, ledger, pass, orders } = setup({ members: [
    memberRow(CHAR, { homeStationID: THIRD.stationID, homeSystemID: THIRD.solarSystemID, pickup: { ...OLD } }),
    memberRow(CHAR + 1, { movement: homeLeg }),
    memberRow(CHAR + 2, { workTrip }),
  ] });
  assert.deepEqual(ships.relocationOrders(CORP), []);
  assert.deepEqual(ships.activeRelocations(CORP), []);
  await pass();
  assert.deepEqual(orders(), []);
  assert.equal(ledger.isFree(CORP, CHAR + 1), true, "the way home is free, as before");
  assert.equal(ledger.isFree(CORP, CHAR + 2), true);
});

test("a base that changes again mid-move retargets without a second order; the hold goes on landing", async () => {
  const { rows, ledger, pass, orders, relocateCorp, land, state } = setup();
  await pass();
  assert.equal(rows.get(CHAR).movement.toStationID, NEW.stationID);
  state.base = THIRD;
  assert.equal(relocateCorp(), 1, "the traveller is retargeted");
  let row = rows.get(CHAR);
  assert.equal(row.movement.toStationID, THIRD.stationID);
  assert.equal(row.movement.relocate, true, "still the queue's relocation");
  await pass();
  assert.equal(orders().length, 1, "no second order");
  assert.equal(orders()[0].state, "assigned");
  assert.equal(ledger.holder(CORP, CHAR).ref, `relocate:${CHAR}`);
  land(row.movement.arrivesAtMs);
  row = rows.get(CHAR);
  assert.equal(row.homeStationID, THIRD.stationID);
  assert.equal(ledger.isFree(CORP, CHAR), true);
  await pass();
  assert.deepEqual(orders(), []);
});

test("a base that moves back to where the member set off from stops the move and frees it", async () => {
  const { rows, ledger, pass, orders, relocateCorp, state } = setup();
  await pass();
  state.base = OLD;
  relocateCorp();
  const row = rows.get(CHAR);
  assert.equal(row.movement, null, "it never left");
  assert.equal(row.homeStationID, OLD.stationID);
  assert.equal(ledger.isFree(CORP, CHAR), true);
  await pass();
  assert.deepEqual(orders(), []);
});

test("a ship lost mid-move: the pod flies home and the relocation's hold goes", async () => {
  const { ships, rows, ledger, pass, orders } = setup({ members: [memberRow(CHAR, { hangar: [{ hullID: `${CHAR}-1`, typeID: 603, name: "Merlin", source: "purchased" }], activeHullID: `${CHAR}-1` })] });
  await pass();
  assert.equal(ledger.holder(CORP, CHAR).ref, `relocate:${CHAR}`);
  const lost = ships.recordLoss(rows.get(CHAR), { solarSystemID: 30000009 });
  assert.equal(lost.success, true);
  assert.equal(rows.get(CHAR).movement.kind, "podded");
  assert.equal(ledger.isFree(CORP, CHAR), true);
  await pass();
  assert.deepEqual(orders(), []);
});

test("a restart mid-move stays held and releases on landing", async () => {
  const first = setup();
  await first.pass();
  const arrivesAtMs = first.rows.get(CHAR).movement.arrivesAtMs;
  // A new runtime: a ledger and member ships over the same rows and store.
  const ledger = createMemberLedger({ repo: first.repo, table: "t", now: () => first.state.clock });
  const second = createMemberShips({ ...first.deps, ledger });
  second.track(first.rows.get(CHAR)); // boot schedules the arrival
  ledger.reconcile(CORP);
  ledger.reconcile(CORP);
  assert.equal(ledger.holder(CORP, CHAR).ref, `relocate:${CHAR}`, "reconcile keeps it: the source still reports it");
  first.state.clock = arrivesAtMs;
  assert.deepEqual(second.processDue(arrivesAtMs), [CHAR]);
  assert.equal(first.rows.get(CHAR).homeStationID, NEW.stationID);
  assert.equal(ledger.isFree(CORP, CHAR), true);
  first.queue.settle(CORP);
  assert.deepEqual(first.orders(), []);
});

test("a hold whose relocation is gone from the row (written elsewhere) is not left behind", async () => {
  const { rows, ledger, pass, orders } = setup();
  await pass();
  // The row changes behind the module's back: docked, no relocation.
  rows.set(CHAR, { ...rows.get(CHAR), movement: null, homeStationID: NEW.stationID, homeSystemID: NEW.solarSystemID });
  await pass();
  assert.deepEqual(orders(), [], "the order is finished");
  assert.equal(ledger.isFree(CORP, CHAR), true, "and its hold released");
});

test("without a queue nothing changes: followHome sets off at once, unmarked and unheld", async () => {
  const { ships, rows, ledger, relocateCorp } = setup({ queue: false });
  assert.equal(relocateCorp(), 1);
  const row = rows.get(CHAR);
  assert.equal(row.movement.kind, "relocating");
  assert.equal(row.movement.toStationID, NEW.stationID);
  assert.equal(row.movement.relocate, undefined);
  ledger.reconcile(CORP);
  ledger.reconcile(CORP);
  assert.equal(ledger.isFree(CORP, CHAR), true, "the ledger source claims no relocation it did not start");
  assert.deepEqual(ships.activeRelocations(CORP), []);
});

test("a member with no base yet is simply based there, with or without a queue", () => {
  for (const queue of [true, false]) {
    const { ships, rows, state } = setup({ queue, members: [memberRow(CHAR, { homeStationID: 0, homeSystemID: 0 })] });
    const next = ships.followHome(rows.get(CHAR), CORP, state.clock);
    assert.equal(next.homeStationID, NEW.stationID, `queue=${queue}`);
    assert.equal(next.movement ?? null, null, `queue=${queue}`);
  }
});

// The member's idle-work simulation wired to the setup's ledger as
// playerCorporations/wiring.js does (the P2-2 trip-hold listener).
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

test("the idle window is cut when the relocation starts and resumes when it lands", async () => {
  const T0 = 1_000_000_000;
  const env = withSimulation({ members: [memberRow(CHAR, { actorNumber: 9000001 })], clock: T0 });
  const { simulation, state, rows } = env;
  simulation.track(CHAR);
  const natural = windowLengthMs(env.simRow().actorNumber, env.simRow().serial);
  state.clock = T0 + 5 * 60 * 1000;
  await env.pass();
  const cutAtMs = T0 + 5 * 60 * 1000;
  assert.deepEqual(simulation.holdOf(CHAR), { ref: `relocate:${CHAR}`, kind: "relocate", cutAtMs });
  // The cut window settles at the cut (after the hold's undo grace), not at its natural end.
  state.clock = cutAtMs + 2 * 60 * 1000;
  await simulation.kick();
  assert.equal(env.simRow().settledThroughMs, cutAtMs, "settled at the cut");
  assert.ok(cutAtMs - T0 < natural);
  assert.equal(env.simRow().lastWindow.windowEndMs, cutAtMs);
  // Held through the whole flight: no new window starts.
  const arrivesAtMs = rows.get(CHAR).movement.arrivesAtMs;
  assert.ok(arrivesAtMs - cutAtMs <= FLIGHT_MS);
  state.clock = arrivesAtMs - 1;
  await simulation.kick();
  assert.equal(env.simRow().settledThroughMs, cutAtMs, "nothing settles while it flies");
  assert.deepEqual(simulation.holdOf(CHAR), { ref: `relocate:${CHAR}`, kind: "relocate", cutAtMs });
  // It lands: the hold goes and windows resume from the landing.
  env.land(arrivesAtMs);
  assert.equal(env.ledger.isFree(CORP, CHAR), true);
  assert.equal(simulation.holdOf(CHAR), null);
  const row = env.simRow();
  assert.equal(row.settledThroughMs, arrivesAtMs, "windows resume from the landing");
  assert.equal(row.heldMs, arrivesAtMs - cutAtMs, "the flight is held time, not idle time");
});

// ---- the member service: relocateCorp with a queue ----------------------

function serviceWorld({ queue = true, queueFn = null, pace = null, placement = null } = {}) {
  const rows = new Map();
  const state = { hq: OLD.stationID, clock: 9_000 };
  const STATIONS = { [OLD.stationID]: OLD.solarSystemID, [NEW.stationID]: NEW.solarSystemID };
  const store = {
    listMembers: ({ corporationID } = {}) => [...rows.values()].filter((row) => !corporationID || row.corporationID === corporationID).map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveMember: (row) => { rows.set(row.characterID, JSON.parse(JSON.stringify(row))); return { success: true }; },
  };
  const service = createPlayerCorpMemberService({
    store,
    pilotDirectory: { syncActorChanges: () => ({ pilots: [] }), syncActors: (actors) => { state.synced = actors.map((actor) => actor.actorID); return { pilots: [] }; }, prepareActorIdentities: () => [], getPilotRecord: () => null, removePilots(ids) { state.removedPilots = [...(state.removedPilots || []), ...ids]; } },
    chatRuntime: { upsertSyntheticCorporationMembers() {}, syncSyntheticCorporationMembers() {}, removeSyntheticPilotMembers() {} },
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CHAR - 1, stationID: state.hq } : null),
    getStationByID: (id) => (STATIONS[id] ? { stationID: id, solarSystemID: STATIONS[id], stationName: NAMES[id] } : null),
    sourceID: "test",
    ladders: { getLadder: () => [], listCareers: () => [], isAvailable: () => true },
    training: { settle: (skills, through) => ({ skills, trainedThroughMs: through }), toPilotSkills: () => [], describe: () => ({}), seedSkills: () => ({}) },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    queue: queueFn || (() => (queue ? { publish: () => {} } : null)),
    defer: () => {},
    DeadlineQueue,
    now: () => state.clock,
    setTimer: () => null,
    clearTimer: () => {},
    ...(pace ? { pace } : {}),
    ...(placement ? { placement } : {}),
  });
  return { service, rows, state };
}

test("relocateCorp with a queue retargets only members already travelling; without one, everyone sets off", () => {
  const travelling = { kind: "relocating", fromStationID: 60000009, fromSystemID: 30000009, toStationID: OLD.stationID, toSystemID: OLD.solarSystemID, startedAtMs: 1, arrivesAtMs: 50_000, relocate: true };
  for (const queue of [true, false]) {
    const { service, rows, state } = serviceWorld({ queue });
    rows.set(CHAR, memberRow(CHAR));
    rows.set(CHAR + 1, memberRow(CHAR + 1, { homeStationID: 60000009, homeSystemID: 30000009, movement: travelling }));
    state.hq = NEW.stationID;
    const result = service.onHeadquartersMoved({ corporationID: CORP });
    assert.equal(result.data.moving, queue ? 1 : 2, `queue=${queue}`);
    assert.equal(rows.get(CHAR + 1).movement.toStationID, NEW.stationID, `queue=${queue}: the traveller is retargeted`);
    if (queue) {
      assert.equal(rows.get(CHAR).movement ?? null, null, "the docked member waits for its order");
      assert.deepEqual(service.relocationOrders(CORP).map((order) => [order.orderID, order.reason]), [[`relocate:${CHAR}`, "its base moved to New Station"]]);
    } else {
      assert.equal(rows.get(CHAR).movement.toStationID, NEW.stationID);
    }
  }
});

test("with no base from placement the HQ is the base, as followHome has it: the order is still made", () => {
  const { ships, state } = setup({ members: [memberRow(CHAR, { homeStationID: THIRD.stationID, homeSystemID: THIRD.solarSystemID })] });
  state.base = null; // baseOf knows none: home.resolve (the HQ, OLD here) is the base
  assert.deepEqual(ships.relocationOrders(CORP).map((order) => [order.orderID, order.payload.stationID]), [[`relocate:${CHAR}`, OLD.stationID]]);
});

test("boot while the queue is still pending sets no docked member off; once decided, the queue or relocateCorp moves it", async () => {
  for (const decided of ["queue", "none"]) {
    let mode = "pending";
    // playerCorporations/wiring.js: queue () -> the queue, a pending marker until it is decided, or null.
    const world = serviceWorld({ queueFn: () => (mode === "pending" ? { pending: true } : mode === "queue" ? { publish: () => {} } : null) });
    world.rows.set(CHAR, memberRow(CHAR));
    world.state.hq = NEW.stationID; // the HQ moved while the server was down
    const started = await world.service.start();
    assert.equal(started.success, true);
    assert.equal(world.rows.get(CHAR).movement ?? null, null, `${decided}: nobody sets off while the queue is pending`);
    mode = decided;
    world.service.relocateCorp(CORP, { refresh: false });
    if (decided === "queue") {
      assert.equal(world.rows.get(CHAR).movement ?? null, null, "with a queue it waits for its order");
      assert.deepEqual(world.service.relocationOrders(CORP).map((order) => order.orderID), [`relocate:${CHAR}`]);
    } else {
      assert.equal(world.rows.get(CHAR).movement.toStationID, NEW.stationID, "without a queue it sets off as the boot pass did");
      assert.equal(world.rows.get(CHAR).movement.relocate, undefined);
    }
  }
});

test("the boot pass yields between members and reads the corp again after a yield", async () => {
  let world = null;
  let calls = 0;
  // Yields at every member; the HQ moves while the thread is out after the first.
  const pace = async () => {
    calls += 1;
    await new Promise((resolve) => setImmediate(resolve));
    if (calls === 2) world.state.hq = NEW.stationID;
    return true;
  };
  world = serviceWorld({ queue: false, pace });
  world.rows.set(CHAR, memberRow(CHAR));
  world.rows.set(CHAR + 1, memberRow(CHAR + 1));
  const started = await world.service.start();
  assert.equal(started.success, true);
  assert.equal(started.data.publishedCount, 2);
  assert.ok(calls >= 2, "it yielded between members");
  assert.equal(world.rows.get(CHAR).movement ?? null, null, "the first member was published before the move");
  assert.equal(world.rows.get(CHAR + 1).movement.toStationID, NEW.stationID, "the second follows the HQ as it is after the yield");
  // wiring.js follows an HQ move made during the boot pass once it is done.
  world.service.onHeadquartersMoved({ corporationID: CORP });
  assert.equal(world.rows.get(CHAR).movement.toStationID, NEW.stationID);
});

// wiring.js startMemberService: the kick hook and the HQ listener around the member boot pass.
const { startMemberService } = require("../src/_secondary/playerCorporations/wiring");
const hooks = () => {
  const registry = { remover: null, listener: null };
  return {
    registry,
    projection: {
      registerSyntheticEmployeeRemover: (sourceID, remover) => { registry.remover = remover; return { success: true }; },
      unregisterSyntheticEmployeeRemover: () => { registry.remover = null; },
    },
    headquarters: {
      registerHeadquartersListener: (id, listener) => { registry.listener = listener; },
      unregisterHeadquartersListener: () => { registry.listener = null; },
    },
  };
};

test("a member kicked while the boot pass gives the thread back leaves once it is over, and the moves its kick sets off stand", async () => {
  let world = null;
  let calls = 0;
  const { registry, projection, headquarters } = hooks();
  // The kick lands at the second member's yield, as the HQ moves: the first member was already read as it was.
  const pace = async () => {
    calls += 1;
    await new Promise((resolve) => setImmediate(resolve));
    if (calls === 2) {
      world.state.hq = NEW.stationID;
      assert.deepEqual(registry.remover(CORP, CHAR + 1), { success: false, pending: true, errorMsg: "PLAYER_CORP_DISMISSAL_PENDING_STARTUP" });
    }
    return true;
  };
  // Placement on: a kick places the corp again (relocateCorp), and with no base of its own a member's base is the HQ.
  world = serviceWorld({ queue: false, pace, placement: { baseOf: () => null, refresh() {}, refreshIfStale: () => false, detailOf: () => null } });
  world.rows.set(CHAR, memberRow(CHAR, { actorNumber: 1 }));
  world.rows.set(CHAR + 1, memberRow(CHAR + 1, { actorNumber: 2 }));
  const started = await startMemberService({ service: world.service, projection, headquarters, sourceID: "test", log: null });
  assert.equal(started.success, true);
  assert.equal(world.rows.get(CHAR + 1).state, "departed", "the kick was done once the pass was over");
  // The kick's relocateCorp set the remaining member off for the moved HQ, after the pass saved it: that stands.
  assert.equal(world.rows.get(CHAR).movement.toStationID, NEW.stationID);
  // After the pass the hook removes at once.
  world.rows.set(CHAR + 2, memberRow(CHAR + 2, { actorNumber: 3 }));
  assert.equal(registry.remover(CORP, CHAR + 2).success, true);
  assert.equal(world.rows.get(CHAR + 2).state, "departed");
});

test("the kick hook and the HQ listener are registered before the boot pass runs", async () => {
  const { registry, projection, headquarters } = hooks();
  const seen = [];
  const service = {
    start: async () => {
      seen.push([typeof registry.remover, typeof registry.listener]);
      await new Promise((resolve) => setImmediate(resolve));
      return { success: true, data: {} };
    },
    removeMember: () => ({ success: true }),
    onHeadquartersMoved: () => ({ success: true }),
  };
  await startMemberService({ service, projection, headquarters, sourceID: "test", log: null });
  assert.deepEqual(seen, [["function", "function"]]);
  // A refused registration stops the start, as before.
  await assert.rejects(startMemberService({
    service, headquarters, sourceID: "test", log: null,
    projection: { registerSyntheticEmployeeRemover: () => ({ success: false, errorMsg: "NOPE" }) },
  }), /member kick hook not registered: NOPE/);
});

test("a boot pass that fails takes the hooks away: kicks go to stock eve.js again, and nothing kept is done", async () => {
  for (const unregisters of [true, false]) {
    const { registry, projection, headquarters } = hooks();
    if (!unregisters) {
      delete projection.unregisterSyntheticEmployeeRemover;
      delete headquarters.unregisterHeadquartersListener;
    }
    const warned = [];
    const removed = [];
    const followed = [];
    let fail = null;
    const service = {
      start: () => new Promise((resolve, reject) => { fail = reject; }),
      removeMember: (corporationID, characterID) => { removed.push(characterID); return { success: true }; },
      onHeadquartersMoved: (event) => { followed.push(event); },
    };
    const starting = startMemberService({ service, projection, headquarters, sourceID: "test", log: { warn: (text) => warned.push(text) } });
    // Kept while the pass runs.
    const kept = registry.remover;
    assert.deepEqual(kept(CORP, CHAR), { success: false, pending: true, errorMsg: "PLAYER_CORP_DISMISSAL_PENDING_STARTUP" });
    registry.listener({ corporationID: CORP });
    fail(new Error("boot pass failed"));
    await assert.rejects(starting, /boot pass failed/);
    assert.deepEqual(removed, [], "the kept kick is dropped, not done");
    assert.deepEqual(followed, []);
    assert.equal(warned.length, 2);
    if (unregisters) {
      assert.equal(registry.remover, null, "unregistered: core finds no remover and stock eve.js handles the kick");
      assert.equal(registry.listener, null);
    }
    // A later kick through the hook (where it could not be unregistered) does not answer success and keeps nothing.
    const later = kept(CORP, CHAR + 1);
    assert.equal(later.success, false);
    assert.deepEqual(removed, []);
    assert.equal(warned.length, 2, "and nothing more was kept to warn about");
  }
});

// wiring.js start: the hooks stay held until the whole corp is built, not only the boot pass.
const { start: startCorp, holdMemberChanges } = require("../src/_secondary/playerCorporations/wiring");

test("kicks and HQ moves that arrive after the boot pass, while the corp is still being built, wait until it is", async () => {
  const { registry, projection, headquarters } = hooks();
  const done = [];
  const service = {
    start: async () => ({ success: true, data: {} }),
    removeMember: (corporationID, characterID) => { done.push(["kick", characterID]); return { success: true }; },
    onHeadquartersMoved: (event) => { done.push(["hq", event.corporationID]); },
  };
  const built = await startCorp({}, async (options, hold) => {
    hold.held = holdMemberChanges({ service, projection, headquarters, sourceID: "test", log: null });
    await service.start();
    // After the boot pass: the simulation, ops and kit taker are built in the yields from here on.
    await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual(registry.remover(CORP, CHAR), { success: false, pending: true, errorMsg: "PLAYER_CORP_DISMISSAL_PENDING_STARTUP" });
    registry.listener({ corporationID: CORP });
    assert.deepEqual(done, [], "nothing reaches a corp not built yet");
    return { built: true };
  });
  assert.deepEqual(built, { built: true });
  assert.deepEqual(done, [["hq", CORP], ["kick", CHAR]], "done once it is built");
  registry.remover(CORP, CHAR + 1);
  assert.deepEqual(done.at(-1), ["kick", CHAR + 1], "and passed straight on from then");
});

test("a corp whose build fails after the boot pass takes the hooks away and drops what it kept", async () => {
  const { registry, projection, headquarters } = hooks();
  const done = [];
  const warned = [];
  const service = {
    start: async () => ({ success: true, data: {} }),
    removeMember: (corporationID, characterID) => { done.push(characterID); return { success: true }; },
    onHeadquartersMoved: () => { done.push("hq"); },
  };
  let kept = null;
  await assert.rejects(startCorp({}, async (options, hold) => {
    hold.held = holdMemberChanges({ service, projection, headquarters, sourceID: "test", log: { warn: (text) => warned.push(text) } });
    await service.start();
    kept = registry.remover;
    kept(CORP, CHAR);
    throw new Error("ops did not build");
  }), /ops did not build/);
  assert.deepEqual(done, []);
  assert.equal(registry.remover, null, "the kick goes back to the server's own handling");
  assert.equal(registry.listener, null);
  assert.equal(kept(CORP, CHAR + 1).success, false);
  assert.equal(warned.length, 1);
});
