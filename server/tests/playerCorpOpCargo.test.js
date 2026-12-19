"use strict";

require("./helpers/testEnv")();

// Item 87 lane D1, BC2 (REVIEW-87-r3 replaces design §5 custody): op cargo
// custody for the emergency draft. RED on an earlier dev build (the module does not
// exist there). The rows bite when their behaviour is reverted:
//   R1 courier parked + hauler killed -> wrap kept, contract still in progress,
//   R2 center haul parked + hauler lost -> delivery open, goods at the rally,
//   R3 resume -> goods reach the destination office (not "moved away"),
//   R4 rally office already holds the type -> result itemID resolves, one delivery,
//   R5 crash after drop, before the op-row save -> key replay finds the goods,
//   R6 courier contract expires while parked -> park row closed, no second move,
//   R7 a second op cannot park the same carried trip,
//   R8 rally without a corp office -> no move, the hauler holds its trip,
// plus: drop is on DOCKING (state held before), checkpoint before every move.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createOpCargo, createCargoParkGuard, installCargoParkGuard, registerCargoParkGuard, parkIdentity } = require("../src/_secondary/playerCorporations/playerCorpOpCargo");

const CORP_ID = 77;
const OP_ID = "77-1";
const MEMBER = 42;
const RALLY_STATION = 60001;
const HANGAR = 4;
const RALLY_OFFICE = { officeID: 9001, stationID: RALLY_STATION, flagID: 116 };
const SOURCE_OFFICE = 8001;
const DESTINATION_OFFICE = 10001;

function world(options = {}) {
  const items = new Map();          // itemID -> { itemID, quantity, typeID, locationID, ownerID, flagID }
  const calls = [];
  const receipts = new Set();
  const deliveries = new Map();     // tripKey -> { fromOfficeID, delivered, bookings }
  let parkSaves = 0;
  let failParkedSave = Boolean(options.failParkedSave);
  const store = {
    put(itemID, fields = {}) {
      items.set(itemID, { itemID, quantity: 1, typeID: 1, locationID: SOURCE_OFFICE, ownerID: CORP_ID, flagID: 116, ...fields });
      return store;
    },
    item(itemID) { return items.get(itemID) || null; },
    calls,
    get parkSaves() { return parkSaves; },
    deliveries,
    get deliveryBookings() { return [...deliveries.values()].reduce((sum, entry) => sum + entry.bookings, 0); },
  };
  const deps = {
    officeFor() {
      return options.noOffice ? null : RALLY_OFFICE;
    },
    dropCourier({ itemID, ownerID, locationID, flagID, key }) {
      calls.push({ type: "courier-drop", itemID, ownerID, locationID, flagID, key });
      if (receipts.has(key)) return { success: true, duplicate: true };
      const item = items.get(itemID);
      if (!item) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      item.ownerID = ownerID;
      item.locationID = locationID;
      item.flagID = flagID;
      receipts.add(key);
      return { success: true };
    },
    dropHaul({ itemID, quantity, ownerID, locationID, flagID, key, corporationID }) {
      calls.push({ type: "haul-drop", itemID, locationID, key });
      if (receipts.has(key)) return { success: true, duplicate: true };
      const item = items.get(itemID);
      if (!item) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      // R4: the destination already holds the same type: the stack merges into
      // the existing row and the itemID the caller must record CHANGES.
      if (options.mergeItemID) {
        const stack = items.get(options.mergeItemID);
        stack.quantity += Number(quantity) || item.quantity || 1;
        items.delete(itemID);
        receipts.add(key);
        return { success: true, resultItemID: options.mergeItemID };
      }
      item.ownerID = ownerID;
      item.locationID = locationID;
      item.flagID = flagID;
      receipts.add(key);
      return { success: true, resultItemID: itemID };
    },
    writeDelivery(park, update) {
      calls.push({ type: "delivery-save", fromOfficeID: update.fromOfficeID, items: update.items, cargoPark: update.cargoPark });
      const prior = deliveries.get(park.tripKey) || { bookings: 0 };
      deliveries.set(park.tripKey, { ...prior, fromOfficeID: update.fromOfficeID, items: update.items, open: true });
      return { success: true };
    },
    resumeTrip(park) {
      calls.push({ type: "resume", tripKey: park.tripKey, state: park.state });
      if (park.kind === "courier") {
        // couriers.js:218: the deliver move works from anywhere - the wrap goes
        // from the member's hangar to the contract destination, once.
        const entry = deliveries.get(park.tripKey) || { bookings: 0 };
        const item = items.get(park.itemKeys[0].itemID);
        if (item && item.locationID !== DESTINATION_OFFICE) {
          item.locationID = DESTINATION_OFFICE;
          deliveries.set(park.tripKey, { ...entry, bookings: entry.bookings + 1, open: false });
        }
        return { success: true };
      }
      // A center haul unloads from delivery.fromOfficeID, which BC2(ii) moved
      // to the rally office; goods reach the destination office exactly once.
      const entry = deliveries.get(park.tripKey) || { bookings: 0 };
      for (const line of park.itemKeys) {
        const item = items.get(line.itemID);
        if (item && Number(item.locationID) === Number(entry.fromOfficeID) && Number(item.locationID) !== DESTINATION_OFFICE) {
          item.locationID = DESTINATION_OFFICE;
        }
      }
      deliveries.set(park.tripKey, { ...entry, bookings: entry.bookings + 1, open: false });
      return { success: true };
    },
    sourceOfficeOf() { return SOURCE_OFFICE; },
    parkedElsewhere() { return Boolean(options.parkedElsewhere); },
    checkpoint(op, park) {
      calls.push({ type: "checkpoint", state: park.state, identity: park.identity });
      if (park.state === "parked") {
        if (failParkedSave) { failParkedSave = false; return { success: false, errorMsg: "FLUSH_ERROR" }; }
        parkSaves += 1;
      }
      return { success: true };
    },
  };
  return { deps, store };
}

function opRow(overrides = {}) {
  return { opID: OP_ID, corporationID: CORP_ID, status: "running", attendees: {}, cargoParks: {}, ...overrides };
}

function courierTrip(overrides = {}) {
  return { tripKey: "courier:900", kind: "courier", contractID: 900, stationID: RALLY_STATION,
    itemKeys: [{ itemID: 5001 }], ...overrides };
}

function haulTrip(overrides = {}) {
  return { tripKey: "haul:700", kind: "haul", deliveryID: "700", stationID: RALLY_STATION,
    itemKeys: [{ itemID: 6001 }, { itemID: 6002 }], ...overrides };
}

test("BC2(i): parking at issue records the row and moves nothing; the drop waits for docking", () => {
  const { deps, store } = world();
  store.put(5001, { locationID: RALLY_STATION, ownerID: MEMBER });
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, courierTrip());
  assert.equal(parked.success, true, parked.errorMsg);
  assert.equal(parked.park.state, "held");
  assert.equal(parked.park.identity, parkIdentity(OP_ID, MEMBER, "courier:900"));
  assert.equal(store.calls.filter((entry) => entry.type === "courier-drop").length, 0, "nothing drops at issue");
  assert.equal(cargo.isParked(parked.op, MEMBER), true);

  // Docking at another station is not the rally: no drop.
  const elsewhere = cargo.onDocked(parked.op, MEMBER, { stationID: 12345 });
  assert.equal(elsewhere.ignored, true);
  assert.equal(store.calls.filter((entry) => entry.type === "courier-drop").length, 0);
});

test("BC2(iii): on docking the courier wrap moves to the MEMBER's hangar at the rally, one keyed move", () => {
  const { deps, store } = world();
  store.put(5001, { locationID: 5000, ownerID: MEMBER });
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, courierTrip());
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  assert.equal(dropped.success, true, dropped.errorMsg);
  assert.equal(dropped.park.state, "parked");
  const move = store.calls.find((entry) => entry.type === "courier-drop");
  assert.equal(move.ownerID, MEMBER, "the member's hangar, never the corp office");
  assert.equal(move.locationID, RALLY_STATION);
  assert.equal(move.flagID, HANGAR);
  assert.equal(move.key, `opcargo:${OP_ID}:${CORP_ID}:900:5001:drop`);
  // Replay: nothing moves second.
  const again = cargo.onDocked(dropped.op, MEMBER, { stationID: RALLY_STATION });
  assert.equal(again.duplicate, true);
  assert.equal(store.calls.filter((entry) => entry.type === "courier-drop").length, 1);
});

test("BC2(ii): a center haul parks at the rally office, records result itemIDs and moves fromOfficeID in the same save", () => {
  const { deps, store } = world();
  store.put(6001).put(6002);
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, haulTrip());
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  assert.equal(dropped.success, true, dropped.errorMsg);
  assert.equal(dropped.park.state, "parked");
  const drops = store.calls.filter((entry) => entry.type === "haul-drop");
  assert.equal(drops.length, 2);
  assert.deepEqual(drops.map((entry) => entry.key).sort(), [
    `opcargo:${OP_ID}:${CORP_ID}:700:6001:drop`,
    `opcargo:${OP_ID}:${CORP_ID}:700:6002:drop`,
  ]);
  assert.equal(store.item(6001).locationID, RALLY_OFFICE.officeID);
  assert.equal(store.item(6002).locationID, RALLY_OFFICE.officeID);
  const save = store.calls.find((entry) => entry.type === "delivery-save");
  assert.equal(save.fromOfficeID, RALLY_OFFICE.officeID, "the delivery reads the rally office from now on");
  assert.deepEqual(save.items.map((line) => line.itemID).sort(), [6001, 6002]);
  // v4: the delivery record carries the park in the SAME record save.
  assert.equal(save.cargoPark.opID, OP_ID);
  assert.equal(save.cargoPark.stationID, RALLY_STATION);
  assert.equal(save.cargoPark.officeID, RALLY_OFFICE.officeID);
  assert.equal(typeof save.cargoPark.parkedAtMs, "number");
});

test("R4: a destination stack merge changes the itemID; the parked line resolves and delivers once", () => {
  const { deps, store } = world({ mergeItemID: 7000 });
  store.put(6001).put(7000, { locationID: RALLY_OFFICE.officeID, quantity: 3 });
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, haulTrip({ itemKeys: [{ itemID: 6001 }] }));
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  assert.equal(dropped.success, true, dropped.errorMsg);
  assert.deepEqual(dropped.park.itemKeys.map((line) => line.itemID), [7000], "the RESULT itemID is recorded");
  assert.equal(store.deliveries.get("haul:700").items[0].itemID, 7000);
  const resumed = cargo.resume(dropped.op);
  assert.equal(resumed.success, true);
  assert.equal(store.item(7000).locationID, DESTINATION_OFFICE);
  assert.equal(store.deliveryBookings, 1);
});

test("R5: a crash after the drop move but before the op-row save replays by key and delivers once", () => {
  const { deps, store } = world({ failParkedSave: true });
  store.put(6001);
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, haulTrip({ itemKeys: [{ itemID: 6001 }] }));
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  assert.equal(dropped.success, false, "a failed checkpoint must not claim parked");
  assert.equal(dropped.park.state, "dropping");
  assert.equal(store.item(6001).locationID, RALLY_OFFICE.officeID, "the keyed move did land");
  // Restart from the saved (dropping) row: the same key answers duplicate.
  const replayed = cargo.onDocked({ ...dropped.op, cargoParks: { [String(MEMBER)]: dropped.park } }, MEMBER, { stationID: RALLY_STATION });
  assert.equal(replayed.success, true, replayed.errorMsg);
  assert.equal(replayed.park.state, "parked");
  const resumed = cargo.resume(replayed.op);
  assert.equal(resumed.success, true);
  assert.equal(store.item(6001).locationID, DESTINATION_OFFICE);
  assert.equal(store.deliveryBookings, 1);
});

test("R1: courier parked, hauler killed -> the wrap stays and the contract is not destroyed", () => {
  const { deps, store } = world();
  store.put(5001, { locationID: 5000, ownerID: MEMBER });
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, courierTrip());
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  const lost = cargo.lost(dropped.op, MEMBER, 3000);
  assert.equal(lost.success, true);
  assert.equal(lost.park.state, "parked");
  assert.equal(lost.park.lostAtMs, 3000);
  assert.equal(store.item(5001).locationID, RALLY_STATION, "the wrap is kept at the rally, not destroyed");
  assert.equal(store.item(5001).ownerID, MEMBER);
  assert.equal(store.deliveries.get("courier:900"), undefined, "the trip is not settled lost");
  // The same member after recovery (or a replacement) resumes the trip.
  const resumed = cargo.resume(lost.op);
  assert.equal(resumed.pending.length, 1);
  assert.equal(store.deliveryBookings, 1);
});

test("R2/R3: center haul parked, hauler lost -> goods at the rally, delivery open, ONE later delivery to the destination", () => {
  const { deps, store } = world();
  store.put(6001);
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, haulTrip({ itemKeys: [{ itemID: 6001 }] }));
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  const lost = cargo.lost(dropped.op, MEMBER, 3000);
  assert.equal(store.item(6001).locationID, RALLY_OFFICE.officeID);
  assert.equal(store.deliveries.get("haul:700").open, true);
  const resumed = cargo.resume(lost.op);
  assert.equal(resumed.done, false, "the op row is kept while the park is not delivered");
  assert.equal(store.item(6001).locationID, DESTINATION_OFFICE, "goods reach the destination office");
  assert.equal(store.deliveryBookings, 1);
  // The A-side delivery code closes the park once; a replay books nothing second.
  const closed = cargo.closed(resumed.op, MEMBER, { atMs: 4000 });
  assert.equal(closed.park.state, "delivered");
  const again = cargo.resume(closed.op);
  assert.equal(again.done, true);
  assert.equal(store.deliveryBookings, 1);
});

test("R6: a courier contract that expires while parked closes the park row (contents to the acceptor once, A-side)", () => {
  const { deps, store } = world();
  store.put(5001, { locationID: 5000, ownerID: MEMBER });
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, courierTrip());
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  const expired = cargo.closed(dropped.op, MEMBER, { atMs: 5000, reason: "expired" });
  assert.equal(expired.park.state, "delivered");
  assert.equal(expired.park.reason, "expired");
  assert.equal(store.calls.filter((entry) => entry.type === "courier-drop").length, 1, "no second custody move");
});

test("R7: a second op cannot park the same carried trip", () => {
  const { deps, store } = world({ parkedElsewhere: true });
  store.put(5001);
  const cargo = createOpCargo(deps);
  const refused = cargo.park(opRow(), MEMBER, courierTrip());
  assert.equal(refused.success, false);
  assert.equal(refused.errorMsg, "OP_CARGO_PARK_TAKEN");
});

test("R8: a rally station with no corp office -> no move, the hauler holds its trip", () => {
  const { deps, store } = world({ noOffice: true });
  store.put(6001);
  const cargo = createOpCargo(deps);
  const parked = cargo.park(opRow(), MEMBER, haulTrip({ itemKeys: [{ itemID: 6001 }] }));
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  assert.equal(dropped.success, false);
  assert.equal(dropped.errorMsg, "OP_CARGO_OFFICE_REQUIRED");
  assert.equal(dropped.park.state, "held");
  assert.equal(store.calls.filter((entry) => entry.type === "haul-drop").length, 0);
  assert.equal(store.item(6001).locationID, SOURCE_OFFICE, "the goods stay on the source office");
});

test("v4 guard: an active park pauses the delivery; a terminal park answers null", () => {
  const resumed = [];
  let found = { opID: OP_ID, stationID: RALLY_STATION, officeID: RALLY_OFFICE.officeID, park: { state: "parked" } };
  const guard = createCargoParkGuard({
    lookupPark: () => found,
    onResumePark: (entry, at) => resumed.push({ entry, at }),
    now: () => 7000,
  });
  assert.deepEqual(guard.isParked(MEMBER, "700"),
    { opID: OP_ID, stationID: RALLY_STATION, officeID: RALLY_OFFICE.officeID });
  found = { ...found, park: { state: "delivered" } };
  assert.equal(guard.isParked(MEMBER, "700"), null);
  found = null;
  assert.equal(guard.isParked(MEMBER, "700"), null);
  guard.onResume(MEMBER, "700", { stationID: RALLY_STATION, parkedAtMs: 1000 });
  assert.equal(resumed.length, 1);
  assert.equal(resumed[0].entry.characterID, MEMBER);
  assert.equal(resumed[0].at, 7000);
});

test("installCargoParkGuard registers on lane A v4 jobs/cargoParkGuard (D1 owns the call)", () => {
  const registered = [];
  const guardModule = { registerCargoParkGuard(guard) { registered.push(guard); return guard; } };
  assert.equal(installCargoParkGuard({ guardModule }), false, "no lookup/onResume = no registration");
  assert.equal(installCargoParkGuard({
    guardModule,
    lookupPark: () => null,
    onResumePark: () => {},
  }), true);
  assert.equal(registered.length, 1);
  assert.equal(typeof registered[0].isParked, "function");
  assert.equal(typeof registered[0].onResume, "function");
  assert.equal(registered[0].isParked(1, "x"), null);
});

test("registerCargoParkGuard registers on the A-side modules that expose it", () => {
  const seen = [];
  const couriers = { registerCargoParkGuard(guard) { seen.push(guard); } };
  const centerHauls = { registerCargoParkGuard(guard) { seen.push(guard); } };
  const guard = { isParked: () => null, onResume: () => {} };
  assert.equal(registerCargoParkGuard({ couriers, centerHauls }, guard), 2);
  assert.equal(registerCargoParkGuard({ couriers: null, centerHauls }, guard), 1);
  assert.equal(registerCargoParkGuard({}, guard), 0);
  assert.equal(seen.length, 3);
});

test("BC2(vi): a failed checkpoint before the move means no move (retry later)", () => {
  const failing = world();
  failing.deps.checkpoint = () => ({ success: false, errorMsg: "FLUSH_ERROR" });
  failing.store.put(6001);
  const cargo = createOpCargo(failing.deps);
  const parked = cargo.park(opRow(), MEMBER, haulTrip({ itemKeys: [{ itemID: 6001 }] }));
  const dropped = cargo.onDocked(parked.op, MEMBER, { stationID: RALLY_STATION });
  assert.equal(dropped.success, false);
  assert.equal(dropped.errorMsg, "OP_CARGO_CHECKPOINT_FAILED");
  assert.equal(failing.store.calls.filter((entry) => entry.type === "haul-drop").length, 0, "no move without the durable row");
});
