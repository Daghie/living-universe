"use strict";

require("./helpers/testEnv")();

// Operation centers step 6: a pilot based away from the hub flies there to
// pick up a ready ship (playerCorporations/playerCorpMemberShips pickupOf), and the base
// service says so.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createMemberShips, HULL_SOURCE_ISSUED, PICKUP_HUB_WAIT_LIMIT_MS, WINDOW_MS } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");

const CORP = 98000001;
const CHAR = 2129000110;
const BASE = { stationID: 60000002, solarSystemID: 30000002 };
const HUB = { stationID: 60000001, solarSystemID: 30000001, stationName: "Hub Station" };
const RUNGS = [
  { index: 0, rungID: "combat_1", label: "Combat 1", hullTypeID: 603, hullName: "Merlin", requirements: [], fit: { fittingID: 7, name: "[Auto Corp] Combat 1" }, closed: null, modules: [], charges: [] },
  { index: 1, rungID: "combat_2", label: "Combat 2", hullTypeID: 621, hullName: "Caracal", requirements: [[3330, 3]], fit: { fittingID: 8, name: "[Auto Corp] Combat 2" }, closed: null, modules: [], charges: [] },
];
const issued = (n, itemID, extra = {}) => ({ hullID: `${CHAR}-${n}`, typeID: 603, name: "Merlin", source: HULL_SOURCE_ISSUED, itemID, rungID: "combat_1", ...extra });

function setup({ hubFor = null, member = {}, ready = false, canTakeKits = true, statusHullTypeID = null, base = BASE, skillsMet = (requirements) => requirements.length === 0, busy = false, locations = {}, returnedAt = null } = {}) {
  const rows = new Map();
  rows.set(CHAR, {
    characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active", actorNumber: 0,
    homeStationID: base.stationID, homeSystemID: base.solarSystemID, hangar: [], ...member,
  });
  const where = new Map(Object.entries(locations).map(([id, station]) => [Number(id), station]));
  const state = { kit: null, ready, base, statusHullTypeID, moves: [], taken: [], returned: [], warnings: [], failSaves: 0, clock: 5_000 };
  const ledger = createMemberLedger({ now: () => state.clock });
  // busy: the member holds an op (any other hold stops a trip the same way).
  Object.defineProperty(state, "busy", {
    get: () => ledger.holder(CORP, CHAR) !== null,
    set: (value) => { if (value) ledger.claim(CORP, CHAR, { kind: "op", ref: `op:1:${CHAR}` }); else ledger.release(CORP, CHAR, `op:1:${CHAR}`); },
  });
  state.busy = busy;
  const ships = createMemberShips({
    store: {
      getMember: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
      saveMember: (row) => {
        if (state.failSaves > 0) { state.failSaves -= 1; return { success: false, errorMsg: "TEST_WRITE_FAILED" }; }
        rows.set(row.characterID, JSON.parse(JSON.stringify(row)));
        return { success: true };
      },
      listMembers: ({ corporationID }) => [...rows.values()].filter((row) => row.corporationID === corporationID).map((row) => JSON.parse(JSON.stringify(row))),
    },
    ladders: { getLadder: () => RUNGS, listCareers: () => ["combat"] },
    training: { requirementsMet: (skills, requirements) => skillsMet(requirements), itemRequirements: () => [] },
    wallets: { getBalance: () => 0, post: () => ({ success: true }) },
    home: {
      resolve: () => ({ corporationID: CORP, ...HUB }),
      destroyIssuedHull: () => ({ success: true }),
      locationOf: (itemID) => where.get(itemID) || 0,
      moveOwnedShip: (characterID, itemID, stationID) => { where.set(itemID, stationID); state.moves.push([itemID, stationID]); return { success: true }; },
    },
    baseOf: () => state.base,
    hubOf: (corporationID, row) => (hubFor ? hubFor(row) : HUB),
    ledger,
    canTakeKits: () => canTakeKits,
    kitAvailable: () => state.kit,
    projectSkills: (row) => row.skills || {},
    publish: () => {},
    DeadlineQueue,
    orderStatus: () => ({ ready: state.ready, status: state.ready ? "ready" : "short", reason: null, ...(state.statusHullTypeID ? { hullTypeID: state.statusHullTypeID } : {}) }),
    takeKit: async (row, order) => {
      state.taken.push([row.homeStationID, order.kind]);
      const itemID = 5000 + state.taken.length;
      where.set(itemID, row.homeStationID);
      return { success: true, data: { itemID, typeID: order.hullTypeID, name: order.hullName } };
    },
    returnShip: async (row, hull) => { state.returned.push([hull.itemID, where.get(hull.itemID)]); return { success: true }; },
    setTimer: () => null,
    clearTimer: () => {},
    now: () => state.clock,
    log: { info: () => {}, warn: (line) => state.warnings.push(line) },
  });
  return { ships, rows, where, state, ledger };
}

// A pilot that lost its ship and lives away from the hub: a replacement order.
const lost = { lossCount: 1, lastLoss: { typeID: 603 } };

test("a remote pilot gets its order placed at the base but no trip starts until the order is ready", async () => {
  const { ships, rows } = setup({ member: lost });
  await ships.reviewShip(CHAR);
  const row = rows.get(CHAR);
  assert.equal(row.shipOrder.kind, "replacement");
  assert.equal(row.movement ?? null, null);
  assert.equal(row.homeStationID, BASE.stationID);
  assert.equal(ships.pickupOf(row), null);
});

test("when the order is ready the pilot flies to the hub in its pod, takes the kit there and carries the ship back", async () => {
  const { ships, rows, where, state } = setup({
    member: { ...lost, hangar: [issued(1, 700, { branchID: "salvager", rungID: "salvager_1", typeID: 999 })], activeHullID: null },
    locations: { 700: BASE.stationID },
  });
  await ships.reviewShip(CHAR);
  state.ready = true;
  await ships.reviewShip(CHAR);
  let row = rows.get(CHAR);
  assert.equal(row.movement.kind, "relocating");
  assert.equal(row.movement.toStationID, HUB.stationID);
  assert.equal(row.movement.pod, true);
  assert.deepEqual(row.pickup, BASE);
  assert.deepEqual(state.taken, [], "no kit is taken at the base");
  const during = ships.describe(row);
  assert.equal(during.movement.toStationID, HUB.stationID);
  // The pod flies out: the other ship at the base stays.
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  row = rows.get(CHAR);
  assert.equal(row.movement ?? null, null);
  assert.equal(row.homeStationID, HUB.stationID);
  assert.equal(where.get(700), BASE.stationID, "no hull was carried out");
  assert.deepEqual(state.moves, []);
  // At the hub the review takes the kit; the order closes and the trip back starts.
  await ships.reviewShip(CHAR);
  assert.deepEqual(state.taken, [[HUB.stationID, "replacement"]]);
  row = rows.get(CHAR);
  assert.equal(row.shipOrder, null);
  assert.equal(row.movement.kind, "relocating");
  assert.equal(row.movement.toStationID, BASE.stationID);
  assert.equal(row.pickup, undefined);
  assert.equal(where.get(5001), HUB.stationID);
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  row = rows.get(CHAR);
  assert.equal(row.homeStationID, BASE.stationID);
  assert.equal(where.get(5001), BASE.stationID, "the new ship came back with the pilot");
});

test("a refit flies only the refit ship to the hub and back", async () => {
  const merlin = issued(1, 700);
  const other = issued(2, 701, { rungID: "combat_1" });
  const { ships, rows, where, state } = setup({
    member: { hangar: [merlin, other], activeHullID: merlin.hullID, shipOrder: { kind: "refit", rungID: "combat_2", hullID: merlin.hullID, hullTypeID: 603, hullName: "Merlin", placedAtMs: 1 } },
    ready: true,
    locations: { 700: BASE.stationID, 701: BASE.stationID },
  });
  // Placement of the order is the review's job; keep the order the test set.
  const order = rows.get(CHAR).shipOrder;
  const pick = ships.pickupOf(rows.get(CHAR));
  assert.deepEqual([pick.pod, pick.hullID], [false, merlin.hullID]);
  const out = ships.followHome(rows.get(CHAR), CORP, state.clock);
  assert.equal(out.movement.pod, undefined);
  assert.equal(out.movement.onlyHullID, merlin.hullID);
  rows.set(CHAR, out);
  ships.track(out);
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  assert.deepEqual(state.moves, [[700, HUB.stationID]], "only the refit ship flew out");
  assert.equal(where.get(701), BASE.stationID);
  assert.equal(rows.get(CHAR).shipOrder.hullID, order.hullID);
  // The order closes at the hub (kit step is the kit taker's, here the row is closed by hand).
  rows.set(CHAR, { ...rows.get(CHAR), shipOrder: null });
  const back = ships.followHome(rows.get(CHAR), CORP, state.clock);
  assert.equal(back.movement.toStationID, BASE.stationID);
  rows.set(CHAR, back);
  ships.track(back);
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  assert.equal(where.get(700), BASE.stationID);
  assert.equal(where.get(701), BASE.stationID);
  assert.deepEqual(state.moves, [[700, HUB.stationID], [700, BASE.stationID]], "the other ship never moved");
});

test("a pilot based at the hub makes no trip and takes its kit as before", async () => {
  const { ships, rows, state } = setup({ member: lost, base: HUB, ready: true });
  rows.set(CHAR, { ...rows.get(CHAR), homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID });
  await ships.reviewShip(CHAR);
  assert.deepEqual(state.taken, [[HUB.stationID, "replacement"]]);
  const row = rows.get(CHAR);
  assert.equal(row.movement ?? null, null);
  assert.equal(row.pickup, undefined);
  assert.equal(ships.pickupOf({ ...row, shipOrder: { kind: "replacement" } }), null);
});

test("an upgrade's old ship is returned at the base office, not carried to the hub", async () => {
  const old = issued(1, 700);
  // The ship it flies stays as the backup (corp economy step 3b; on a tie the flown ship).
  const backup = issued(2, 701);
  const { ships, rows, where, state } = setup({
    member: { hangar: [old, backup], activeHullID: backup.hullID, nextHullSerial: 3 },
    ready: true,
    skillsMet: () => true,
    locations: { 700: BASE.stationID, 701: BASE.stationID },
  });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder.kind, "upgrade");
  assert.equal(rows.get(CHAR).movement.pod, true);
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  assert.equal(where.get(700), BASE.stationID, "the old ship waits at the base");
  await ships.reviewShip(CHAR);
  assert.deepEqual(state.returned, [[700, BASE.stationID]], "handed back where it stands");
  const row = rows.get(CHAR);
  assert.deepEqual(row.hangar.map((hull) => hull.itemID), [701, 5001]);
  assert.equal(where.get(701), BASE.stationID, "the backup stays at the base");
  assert.equal(row.movement.toStationID, BASE.stationID);
});

test("a pilot on an op or a delivery starts no trip until it is free", async () => {
  const { ships, rows, state } = setup({ member: lost, ready: true, busy: true });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).shipOrder.kind, "replacement");
  assert.equal(rows.get(CHAR).movement ?? null, null);
  state.busy = false;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).movement.toStationID, HUB.stationID);
});

test("a restart in the middle of the trip resumes it: the saved movement lands and the order is taken", async () => {
  const { ships, rows, where, state } = setup({ member: { ...lost, hangar: [issued(1, 700, { branchID: "salvager", rungID: "salvager_1", typeID: 999 })], activeHullID: null }, ready: true, locations: { 700: BASE.stationID } });
  await ships.reviewShip(CHAR);
  const saved = rows.get(CHAR);
  // A new service over the same rows: followHome keeps the trip, the arrival is scheduled again.
  const again = setup({ member: saved, ready: true, locations: { 700: BASE.stationID } });
  const kept = again.ships.followHome(again.rows.get(CHAR), CORP, 6_000);
  assert.deepEqual(kept.movement, saved.movement);
  again.ships.track(kept);
  again.state.clock = saved.movement.arrivesAtMs + 1;
  assert.deepEqual(again.ships.processDue(again.state.clock), [CHAR]);
  assert.equal(again.rows.get(CHAR).homeStationID, HUB.stationID);
  await again.ships.reviewShip(CHAR);
  assert.equal(again.rows.get(CHAR).movement.toStationID, BASE.stationID);
  assert.equal(again.where.get(5001), HUB.stationID);
  void where; void state;
});

test("followHome: a relocating member whose target is the station it left just stops relocating", () => {
  const { ships } = setup({ base: HUB });
  const member = {
    characterID: CHAR, corporationID: CORP, state: "active", homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID, hangar: [],
    movement: { kind: "relocating", fromStationID: HUB.stationID, fromSystemID: HUB.solarSystemID, toStationID: BASE.stationID, toSystemID: BASE.solarSystemID, startedAtMs: 1, arrivesAtMs: 99_000 },
  };
  const next = ships.followHome(member, CORP, 5_000);
  assert.equal(next.movement, null);
  assert.equal(next.homeStationID, HUB.stationID);
});

test("a refit ship that did not make the trip is gathered at the hub; other ships stay at the base", async () => {
  const merlin = issued(1, 700);
  const other = issued(2, 701);
  const { ships, rows, where } = setup({
    member: {
      hangar: [merlin, other], activeHullID: merlin.hullID, homeStationID: HUB.stationID, homeSystemID: HUB.solarSystemID,
      pickup: BASE, shipOrder: { kind: "refit", rungID: "combat_2", hullID: merlin.hullID, hullTypeID: 603, hullName: "Merlin", placedAtMs: 1 },
    },
    locations: { 700: BASE.stationID, 701: BASE.stationID },
  });
  await ships.reviewShip(CHAR);
  assert.equal(where.get(700), HUB.stationID, "the refit ship is brought to the hub");
  assert.equal(where.get(701), BASE.stationID, "the other ship stays at the base");
  assert.equal(rows.get(CHAR).homeStationID, HUB.stationID);
});

test("no pickup trip starts without a kit taker, or on a planner verdict for another hull", async () => {
  const off = setup({ member: lost, ready: true, canTakeKits: false });
  await off.ships.reviewShip(CHAR);
  assert.equal(off.rows.get(CHAR).shipOrder.kind, "replacement");
  assert.equal(off.rows.get(CHAR).movement ?? null, null, "it would wait at the hub for good");
  const stale = setup({ member: lost, ready: true, statusHullTypeID: 621 });
  await stale.ships.reviewShip(CHAR);
  assert.equal(stale.rows.get(CHAR).shipOrder.hullTypeID, 603);
  assert.equal(stale.rows.get(CHAR).movement ?? null, null, "the ready verdict is for another order");
  stale.state.statusHullTypeID = 603;
  await stale.ships.reviewShip(CHAR);
  assert.equal(stale.rows.get(CHAR).movement.toStationID, HUB.stationID);
});

// Step 11a: the pickup flies to the station where the order's kit is, not always the HQ.
const KIT_STATION = { stationID: 60000003, solarSystemID: 30000003, stationName: "Kit Station" };

test("the pickup trip flies to the office holding the kit, and the kit is taken there (step 11a)", async () => {
  const asked = [];
  const { ships, rows, state } = setup({
    member: lost,
    hubFor: (row) => {
      asked.push(row.shipOrder ? row.shipOrder.kind : null);
      return row.shipOrder ? KIT_STATION : HUB;
    },
  });
  await ships.reviewShip(CHAR);
  state.ready = true;
  await ships.reviewShip(CHAR);
  let row = rows.get(CHAR);
  assert.equal(row.movement.kind, "relocating");
  assert.equal(row.movement.toStationID, KIT_STATION.stationID, "not the HQ");
  assert.equal(row.movement.toSystemID, KIT_STATION.solarSystemID);
  assert.deepEqual(row.pickup, BASE);
  assert.ok(asked.includes("replacement"), "the member's order was passed to the hub lookup");
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  await ships.reviewShip(CHAR);
  assert.deepEqual(state.taken, [[KIT_STATION.stationID, "replacement"]], "the kit is taken at the kit's station");
  row = rows.get(CHAR);
  assert.equal(row.movement.toStationID, BASE.stationID, "then back to its base");
});

test("a pilot based at the kit's station takes the kit without a trip", async () => {
  const kitBase = { stationID: KIT_STATION.stationID, solarSystemID: KIT_STATION.solarSystemID };
  const { ships, rows, state } = setup({ member: lost, base: kitBase, hubFor: () => KIT_STATION });
  await ships.reviewShip(CHAR);
  state.ready = true;
  await ships.reviewShip(CHAR);
  assert.deepEqual(state.taken, [[KIT_STATION.stationID, "replacement"]]);
  assert.equal(rows.get(CHAR).movement ?? null, null);
});

test("member ledger: the trip holds its member as kit until the order closes, and the ledger's source reports it", async () => {
  const { ships, rows, state, ledger } = setup({ member: lost });
  await ships.reviewShip(CHAR);
  assert.equal(ledger.isFree(CORP, CHAR), true, "no trip yet: nothing held");
  state.ready = true;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).movement.toStationID, HUB.stationID);
  assert.deepEqual([ledger.holder(CORP, CHAR).kind, ledger.holder(CORP, CHAR).ref], ["kit", `kit:${CHAR}`]);
  assert.deepEqual(ships.activeTrips(CORP).map((entry) => [entry.memberID, entry.kind, entry.ref]), [[CHAR, "kit", `kit:${CHAR}`]]);
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup, undefined);
  assert.equal(ledger.isFree(CORP, CHAR), true, "released when the order closes");
  assert.deepEqual(ships.activeTrips(CORP), []);
});

test("member ledger: a member holding any other work starts no pickup trip (an op, a courier, a haul, a PI pickup, an install)", async () => {
  for (const [kind, ref] of [["op", `op:${CORP}-1:${CHAR}`], ["courier", "courier:1"], ["haul", "haul:d-1"], ["pi", `pi:${CHAR}:4`], ["install", "install:g1/600#0"]]) {
    const { ships, rows, state, ledger } = setup({ member: lost, ready: true });
    assert.equal(ledger.claim(CORP, CHAR, { kind, ref }).success, true);
    await ships.reviewShip(CHAR);
    assert.equal(rows.get(CHAR).shipOrder.kind, "replacement", kind);
    assert.equal(rows.get(CHAR).movement ?? null, null, `${kind}: no trip while held`);
    assert.equal(ledger.holder(CORP, CHAR).ref, ref, `${kind}: its hold is left alone`);
    state.clock += 1;
    ledger.release(CORP, CHAR, ref);
    await ships.reviewShip(CHAR);
    assert.equal(rows.get(CHAR).movement.toStationID, HUB.stationID, `${kind}: free again, the trip starts`);
    assert.equal(ledger.holder(CORP, CHAR).kind, "kit");
  }
});

test("member ledger: a member on a pickup trip is not pulled in by another system, and reconcile claims a live trip back", async () => {
  const { ships, ledger, state } = setup({ member: lost, ready: true });
  await ships.reviewShip(CHAR);
  assert.equal(ledger.claim(CORP, CHAR, { kind: "courier", ref: "courier:1" }).success, false, "the trip holds the member");
  // A restart that lost the entry: the live trip record claims it back.
  ledger.release(CORP, CHAR, `kit:${CHAR}`);
  assert.equal(ledger.isFree(CORP, CHAR), true);
  const out = ledger.reconcile(CORP);
  assert.deepEqual(out.reclaimed.map((entry) => entry.ref), [`kit:${CHAR}`]);
  assert.equal(ledger.holder(CORP, CHAR).kind, "kit");
  void state;
});

// A trip that reached the hub and then waits: the kit there is no longer ready.
// The kit taker is absent (state.kit null) unless a test sets state.kit.
async function waitingAtHub() {
  const env = setup({ member: lost, ready: true });
  await env.ships.reviewShip(CHAR);
  env.state.clock += 3 * WINDOW_MS;
  env.ships.processDue(env.state.clock);
  env.state.ready = false;
  await env.ships.reviewShip(CHAR);
  const row = env.rows.get(CHAR);
  assert.equal(row.homeStationID, HUB.stationID);
  assert.equal(row.movement ?? null, null, "waiting at the hub");
  assert.equal(env.ledger.holder(CORP, CHAR).kind, "kit");
  assert.equal(row.pickup.atHubSinceMs, env.state.clock, "stamped on arrival");
  return env;
}

test("pickup hub wait: the limit is 30 minutes", () => {
  assert.equal(PICKUP_HUB_WAIT_LIMIT_MS, 30 * 60 * 1000);
});

test("pickup hub wait: flight time is not counted, the stamp is the arrival", async () => {
  const { ships, rows, state, ledger } = setup({ member: lost, ready: true });
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup.atHubSinceMs, undefined, "no stamp while flying");
  // A review mid-flight, hours after the start: no give-up.
  state.clock += 10 * 60 * 60 * 1000;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup.atHubSinceMs, undefined);
  assert.equal(ledger.holder(CORP, CHAR).kind, "kit");
  assert.deepEqual(state.warnings, []);
  ships.processDue(state.clock);
  const arrived = state.clock;
  assert.equal(rows.get(CHAR).pickup.atHubSinceMs, arrived);
  state.ready = false;
  state.clock = arrived + PICKUP_HUB_WAIT_LIMIT_MS - 1;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup.atHubSinceMs, arrived);
  assert.deepEqual(state.warnings, []);
});

test("pickup hub wait: 29 minutes at the hub keeps waiting and the hold, 31 gives up, flies home and releases", async () => {
  const waiting = await waitingAtHub();
  waiting.state.clock += 29 * 60 * 1000;
  await waiting.ships.reviewShip(CHAR);
  assert.equal(waiting.rows.get(CHAR).pickup.stationID, BASE.stationID);
  assert.equal(waiting.rows.get(CHAR).homeStationID, HUB.stationID);
  assert.equal(waiting.ledger.holder(CORP, CHAR).ref, `kit:${CHAR}`);
  assert.deepEqual(waiting.state.warnings, []);

  const { ships, rows, state, ledger } = await waitingAtHub();
  state.clock += 31 * 60 * 1000;
  await ships.reviewShip(CHAR);
  let row = rows.get(CHAR);
  assert.equal(row.pickup, undefined, "cleared as an order close clears it");
  assert.equal(row.shipOrder.kind, "replacement", "the order itself stands");
  assert.equal(row.movement.kind, "relocating");
  assert.equal(row.movement.toStationID, BASE.stationID, "back to its base");
  assert.equal(ledger.isFree(CORP, CHAR), true, "the kit hold is released");
  assert.equal(ledger.claim(CORP, CHAR, { kind: "courier", ref: "courier:1" }).success, true, "free for other work");
  assert.deepEqual(ships.activeTrips(CORP), []);
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0], new RegExp(`pickup trip of ${CHAR} for its replacement order .*gave up`));
  assert.ok(state.warnings[0].includes("no kit taken after waiting 31 min at the hub (limit 30 min)"), state.warnings[0]);
  ledger.release(CORP, CHAR, "courier:1");
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  row = rows.get(CHAR);
  assert.equal(row.homeStationID, BASE.stationID);
});

test("pickup hub wait: the kit hold goes only after the row is saved", async () => {
  const { ships, rows, state, ledger } = await waitingAtHub();
  state.clock += PICKUP_HUB_WAIT_LIMIT_MS;
  const before = JSON.stringify(rows.get(CHAR));
  state.failSaves = 1;
  await ships.reviewShip(CHAR);
  assert.equal(JSON.stringify(rows.get(CHAR)), before);
  assert.equal(ledger.holder(CORP, CHAR).ref, `kit:${CHAR}`, "still held: the row still says pickup");
  assert.match(state.warnings[0], /not ended: TEST_WRITE_FAILED/);
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup, undefined);
  assert.equal(ledger.isFree(CORP, CHAR), true);
});

test("pickup hub wait: a trip at the hub with no stamp gets one at its next review", async () => {
  const { ships, rows, state, ledger } = await waitingAtHub();
  const { atHubSinceMs: _stamp, ...unstamped } = rows.get(CHAR).pickup;
  rows.set(CHAR, { ...rows.get(CHAR), pickup: { ...unstamped, sinceMs: 1 } });
  state.clock += PICKUP_HUB_WAIT_LIMIT_MS * 2;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup.atHubSinceMs, state.clock, "its clock starts now; the old trip start does not count");
  assert.equal(ledger.holder(CORP, CHAR).kind, "kit");
  assert.deepEqual(state.warnings, []);
});

test("pickup hub wait: a kit missing on arrival gives up at once", async () => {
  const { ships, rows, state, ledger } = setup({ member: lost, ready: true });
  await ships.reviewShip(CHAR);
  state.kit = "not in the hub stock: hull Merlin (1 short); Light Neutron Blaster (2 short)"; // the kit taker says what is gone
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  const row = rows.get(CHAR);
  assert.equal(row.pickup, undefined);
  assert.equal(row.movement.toStationID, BASE.stationID);
  assert.equal(ledger.isFree(CORP, CHAR), true);
  assert.equal(state.warnings.length, 1);
  assert.ok(state.warnings[0].includes("gave up: its kit cannot be taken at the hub: not in the hub stock: hull Merlin (1 short); Light Neutron Blaster (2 short)"), state.warnings[0]);
});

test("pickup hub wait: with a kit taker, an order no longer ready gives up at the next review", async () => {
  const { ships, rows, state } = setup({ member: lost, ready: true });
  await ships.reviewShip(CHAR);
  state.kit = true;
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  assert.equal(rows.get(CHAR).pickup.stationID, BASE.stationID, "kit there: it waits");
  state.ready = false;
  state.clock += 60 * 1000;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup, undefined);
  assert.equal(state.warnings.length, 1);
  assert.match(state.warnings[0], /gave up: its kit cannot be taken at the hub: the order is no longer ready/);
});

test("pickup hub wait: with no kit taker yet a missing kit does not give the trip up; only the limit does", async () => {
  const { ships, rows, state, ledger } = setup({ member: lost, ready: true });
  await ships.reviewShip(CHAR);
  state.ready = false;
  state.clock += 3 * WINDOW_MS;
  ships.processDue(state.clock);
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup.stationID, BASE.stationID, "no kit taker: it waits");
  assert.equal(ledger.holder(CORP, CHAR).ref, `kit:${CHAR}`);
  assert.deepEqual(state.warnings, []);
  state.clock += PICKUP_HUB_WAIT_LIMIT_MS;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup, undefined);
  assert.equal(state.warnings.length, 1);
});

test("pickup hub wait: a member that gave up does not restart the same order's trip for 30 minutes", async () => {
  const { ships, rows, state, ledger } = await waitingAtHub();
  state.clock += PICKUP_HUB_WAIT_LIMIT_MS;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).pickup, undefined);
  const gaveUpAt = state.clock;
  // Home again (one window) and the order is ready: no new trip yet.
  state.clock += WINDOW_MS;
  ships.processDue(state.clock);
  assert.equal(rows.get(CHAR).homeStationID, BASE.stationID);
  state.ready = true;
  state.clock = gaveUpAt + PICKUP_HUB_WAIT_LIMIT_MS - 1;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).movement ?? null, null, "cool-down: no trip");
  assert.equal(rows.get(CHAR).pickup, undefined);
  assert.equal(ledger.isFree(CORP, CHAR), true);
  state.clock = gaveUpAt + PICKUP_HUB_WAIT_LIMIT_MS;
  await ships.reviewShip(CHAR);
  assert.equal(rows.get(CHAR).movement.toStationID, HUB.stationID, "after the cool-down a fresh trip starts");
  assert.equal(rows.get(CHAR).pickup.atHubSinceMs, undefined, "with a fresh clock");
  assert.equal(ledger.holder(CORP, CHAR).kind, "kit");
});
