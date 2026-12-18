"use strict";

// Item 87, coord decision [87-d1-wiring]: the A-side half of lane D1's op
// cargo custody - the move functions ops builds createOpCargo with, the hauler
// trip reader, and the flight layer's docking hook. Fakes only.
//
// Rows (each bites):
//  - opHaulTripOf reads the member's live courier trip and center-haul trip
//    (the delivery's fromOfficeID rides the park as officeID);
//  - dropCourier moves the wrap into the MEMBER's hangar at the rally station
//    under the op key (never the corp office);
//  - dropHaul moves a carried line from its source office into the rally
//    office and records the RESULT itemID (a stack merge changes it);
//  - writeDelivery re-points fromOfficeID and the moved line ids in ONE save;
//  - the composition reports a rally arrival/dock of an op-claimed mover to the
//    ops hook (the drop happens at the rally, not at issue time).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const { createCorpOpCargoWiring } = require("../src/_secondary/playerCorporations/playerCorpOpCargoWiring");
const { createCorpFlightComposition } = require("../src/_secondary/playerCorporations/playerCorpFlightComposition");
const { createCorpRouteBook } = require("../src/_secondary/playerCorporations/playerCorpFlightRoutes");

const CORP = 98000001;
const MEMBER = 2129000114;
const HOME_SYSTEM = 30000142;
const VIA_SYSTEM = 30000144;
const HOME_STATION = 60003760;
const RALLY_STATION = 60000358;
const SOURCE_OFFICE = 501;
const RALLY_OFFICE = 777;
const T0 = 1_800_000_000_000;

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => (rows[path] !== undefined
      ? { success: true, data: JSON.parse(JSON.stringify(rows[path])) }
      : { success: true, data: {} }),
    write: (table, path, value) => { rows[path] = JSON.parse(JSON.stringify(value)); return { success: true }; },
    remove: (table, path) => { delete rows[path]; return { success: true }; },
  };
}

function wiringOver(repo, extra = {}) {
  const moves = { courier: [], haul: [] };
  const engine = {
    itemStore: {
      transferItemToOwnerLocationIdempotent(itemID, ownerID, locationID, flagID, quantity, options) {
        moves.courier.push({ itemID, ownerID, locationID, flagID, quantity, options });
        return { success: true };
      },
    },
  };
  const home = {
    dropToHangar(request) {
      moves.haul.push(request);
      return { success: true, data: { itemIDs: [extra.resultItemID || request.items[0].itemID] } };
    },
  };
  const wiring = createCorpOpCargoWiring({
    engine, home, table: "t", repo: () => repo,
    readContracts: () => ({ getContractRecord: (contractID) => ({ contractID, plasticWrapItemID: 4242 }) }),
    log: null,
  });
  return { wiring, moves };
}

test("opHaulTripOf: the member's live courier trip, then the center-haul trip with its source office", () => {
  const repo = memRepo();
  repo.rows[`/couriers/${CORP}`] = {
    980000777: { contractID: 980000777, memberID: MEMBER, stage: "travelling" },
    980000778: { contractID: 980000778, memberID: 999, stage: "travelling" },
  };
  repo.rows[`/deliveries/${CORP}`] = {
    "d-1": {
      deliveryID: "d-1", memberID: MEMBER, stage: "inbound", fromOfficeID: SOURCE_OFFICE,
      carried: [{ itemID: 9001, typeID: 34, quantity: 100, flagID: 115 }], lines: [],
    },
  };
  const { wiring } = wiringOver(repo);
  assert.deepEqual(wiring.opHaulTripOf(MEMBER, { corporationID: CORP, opID: "op-1" }),
    { tripKey: "courier:980000777", kind: "courier", contractID: 980000777, itemKeys: [] });
  delete repo.rows[`/couriers/${CORP}`];
  assert.deepEqual(wiring.opHaulTripOf(MEMBER, { corporationID: CORP, opID: "op-1" }), {
    tripKey: "haul:d-1", kind: "haul", deliveryID: "d-1", officeID: SOURCE_OFFICE,
    itemKeys: [{ itemID: 9001, quantity: 100 }],
  });
});

test("dropCourier: the wrap into the MEMBER's hangar at the rally, keyed (never the corp office)", () => {
  const { wiring, moves } = wiringOver(memRepo());
  const key = `opcargo:op-1:${CORP}:980000777:4242:drop`;
  const dropped = wiring.opCargo.dropCourier({
    itemID: 4242, ownerID: MEMBER, memberID: MEMBER, locationID: RALLY_STATION, flagID: 4, key,
  });
  assert.equal(dropped.success, true);
  assert.equal(moves.courier.length, 1);
  const move = moves.courier[0];
  assert.deepEqual([move.itemID, move.ownerID, move.locationID, move.flagID], [4242, MEMBER, RALLY_STATION, 4]);
  assert.equal(move.options.receiptKey, `playerCorp:${key}`, "the op key is the receipt");
});

test("dropHaul: the line from its source office into the rally office, the RESULT itemID recorded", () => {
  const { wiring, moves } = wiringOver(memRepo(), { resultItemID: 9002 });
  const key = `opcargo:op-1:${CORP}:d-1:9001:drop`;
  const dropped = wiring.opCargo.dropHaul({
    opID: "op-1", corporationID: CORP, characterID: MEMBER, deliveryID: "d-1",
    itemID: 9001, quantity: 100, ownerID: CORP, fromOfficeID: SOURCE_OFFICE,
    locationID: RALLY_OFFICE, flagID: 115, key,
  });
  assert.equal(dropped.success, true);
  assert.equal(dropped.resultItemID, 9002, "a stack merge at the rally answers its new id");
  assert.equal(moves.haul.length, 1);
  const drop = moves.haul[0];
  assert.equal(drop.corporationID, CORP);
  assert.equal(drop.officeID, RALLY_OFFICE);
  assert.equal(drop.key, `playerCorp:${key}`);
  assert.deepEqual(drop.items, [{ itemID: 9001, quantity: 100, receiptKey: `playerCorp:${key}` }]);
});

test("writeDelivery: fromOfficeID and the moved line ids in the SAME record save", () => {
  const repo = memRepo();
  repo.rows[`/deliveries/${CORP}/d-1`] = {
    deliveryID: "d-1", memberID: MEMBER, stage: "inbound", fromOfficeID: SOURCE_OFFICE,
    carried: [{ itemID: 9001, typeID: 34, quantity: 100, flagID: 115 }], lines: [],
  };
  const { wiring } = wiringOver(repo, { resultItemID: 9002 });
  const park = { deliveryID: "d-1", kind: "haul", officeID: SOURCE_OFFICE };
  // The drop runs first (it remembers the delivery's corp), then the record save.
  wiring.opCargo.dropHaul({ corporationID: CORP, deliveryID: "d-1", itemID: 9001, quantity: 100,
    ownerID: CORP, fromOfficeID: SOURCE_OFFICE, locationID: RALLY_OFFICE, key: `opcargo:op-1:${CORP}:d-1:9001:drop` });
  const written = wiring.opCargo.writeDelivery(park, {
    fromOfficeID: RALLY_OFFICE, stationID: RALLY_STATION, items: [{ itemID: 9002, quantity: 100 }],
    cargoPark: { opID: "op-1", stationID: RALLY_STATION, officeID: RALLY_OFFICE, parkedAtMs: T0 },
    key: `opcargo:op-1:${CORP}:d-1:9001:drop`,
  });
  assert.equal(written.success, true, written.errorMsg);
  const record = repo.rows[`/deliveries/${CORP}/d-1`];
  assert.equal(record.fromOfficeID, RALLY_OFFICE, "the unload reads the rally office from now on");
  assert.equal(record.carried[0].itemID, 9002, "the moved identity (a stack merge changed it)");
  assert.equal(record.carried[0].typeID, 34, "the line keeps its type");
  assert.equal(record.cargoPark.officeID, RALLY_OFFICE);
});

test("restart: the park row's own corporationID lets resume/write run before any trip read", () => {
  const repo = memRepo();
  repo.rows[`/deliveries/${CORP}/d-2`] = {
    deliveryID: "d-2", memberID: MEMBER, stage: "inbound", fromOfficeID: RALLY_OFFICE,
    carried: [{ itemID: 9002, typeID: 34, quantity: 100, flagID: 115 }], lines: [],
  };
  // A fresh wiring instance is the restart: the in-memory delivery->corp map is
  // empty, and D1's op-end resume hits resumeTrip/writeDelivery first.
  const { wiring } = wiringOver(repo);
  const park = { deliveryID: "d-2", kind: "haul", corporationID: CORP, stationID: RALLY_STATION, officeID: RALLY_OFFICE };
  const resumed = wiring.opCargo.resumeTrip(park, T0);
  assert.equal(resumed.success, true, resumed.errorMsg);
  const written = wiring.opCargo.writeDelivery(park, {
    fromOfficeID: RALLY_OFFICE, stationID: RALLY_STATION, items: [{ itemID: 9002, quantity: 100 }],
    cargoPark: { opID: "op-1", stationID: RALLY_STATION, officeID: RALLY_OFFICE, parkedAtMs: T0 }, key: "opcargo:op-1:d-2",
  });
  assert.equal(written.success, true, written.errorMsg);
  assert.equal(repo.rows[`/deliveries/${CORP}/d-2`].cargoPark.officeID, RALLY_OFFICE);
});

test("the composition reports a rally arrival/dock of an op-claimed mover, and stays quiet without a claim", () => {
  const registered = new Map();
  const movers = new Map([[MEMBER, {
    flightID: `corp:${MEMBER}`, characterID: MEMBER, leadCharacterID: MEMBER, phase: "mission_holding",
    members: [{ characterID: MEMBER, tripKey: "", killed: null }], opID: "op-1",
    currentSystemID: VIA_SYSTEM, homeSystemID: HOME_SYSTEM, homeStationID: HOME_STATION, stationID: RALLY_STATION,
    missionJourney: { ownerID: "corp_op:op-1", kind: "corp_work", status: "arrived", cursor: 2,
      systemIDs: [HOME_SYSTEM, VIA_SYSTEM], destination: { systemID: VIA_SYSTEM, anchorID: RALLY_STATION } },
  }]]);
  const flights = {
    get: (id) => movers.get(Number(id)) || null,
    ensure: () => null,
    assign: () => ({ success: true }),
    dockAt: () => ({ success: true }),
    registerRole: (role, handlers) => { registered.set(role, handlers); return handlers; },
  };
  const routes = createCorpRouteBook({
    getShortestPath: (from, to) => (Number(from) === HOME_SYSTEM && Number(to) === VIA_SYSTEM ? [HOME_SYSTEM, VIA_SYSTEM] : []),
    gateBetween: () => ({ sourceGateID: 1, destinationGateID: 2 }),
    now: () => T0,
  });
  const reported = [];
  const ops = { emergencyDocked: (request) => { reported.push(request); return { success: true }; } };
  const composition = createCorpFlightComposition({
    flights, routes, now: () => T0, log: null,
    store: { getMember: () => ({ memberID: MEMBER, corporationID: CORP }) },
    ops: () => ops,
  });
  const docked = [];
  composition.onDocked((mover, stationID) => docked.push({ characterID: mover.characterID, opID: mover.opID, stationID }));
  // The rally arrival the foundation reports as a role transition.
  const hauler = registered.get("industrialist");
  assert.ok(hauler && typeof hauler.onArrived === "function", "a hauler role handler is registered");
  hauler.onArrived(movers.get(MEMBER), T0);
  assert.deepEqual(docked, [{ characterID: MEMBER, opID: "op-1", stationID: RALLY_STATION }],
    "the flight layer names the rally for the drop");
  assert.deepEqual(reported, [{ corporationID: CORP, opID: "op-1", characterID: MEMBER, stationID: RALLY_STATION }],
    "ops is told to drop at the rally (the call the wiring used to make inline)");
  // A real berth through the flight view reports too; a mover with no claim does not.
  composition.flightsView().dockAt(MEMBER, RALLY_STATION, T0);
  assert.equal(docked.length, 2, "a successful dockAt reports");
  assert.equal(reported.length, 2, "and ops hears it too");
  const free = { ...movers.get(MEMBER), opID: null };
  movers.set(MEMBER, free);
  docked.length = 0;
  hauler.onArrived(free, T0);
  assert.deepEqual(docked, [], "an arrival with no op claim never bothers the listeners");
  assert.equal(reported.length, 2, "nor ops");
});
