"use strict";

require("./helpers/testEnv")();

// Kit office counts: kitOffice and the other count-only readers read what an
// office holds as typeID -> quantity, cached only inside a withOfficeCounts pass, so a
// pass over many members lists each office once. Item moves the taker makes
// drop the cache; outside a pass nothing is cached.

const test = require("node:test");
const assert = require("node:assert/strict");

const { createKitTaker } = require("../src/_secondary/playerCorporations/ships/kitTaker");

const CORP = 98000001;
const CHAR = 90000001;
const OTHER = 90000002;
const STATION_A = 60000001;
const STATION_B = 60000002;
const OFFICE_A = { officeID: 264, stationID: STATION_A };
const OFFICE_B = { officeID: 364, stationID: STATION_B };
const RUNG = { index: 0, rungID: "combat_1", hullTypeID: 603, hullName: "Merlin", requirements: [], fit: { fittingID: 7 }, modules: [{ typeID: 3001, quantity: 4 }], charges: [] };
const FITTING = { fittingID: 7, fitData: [[3001, 27, 1], [3001, 28, 1], [3001, 29, 1], [3001, 30, 1]] };

function fakeWorld({ readOnly = false, deps = {} } = {}) {
  const items = new Map();
  const state = { listCalls: [], readOnlyCalls: [], serviceCalls: [] };
  const add = (item) => { items.set(item.itemID, { stacksize: 1, ...item }); };
  const itemStore = {
    listContainerItems: (ownerID, locationID, flagID) => {
      state.listCalls.push([ownerID, locationID, flagID]);
      return [...items.values()].filter((item) => item.locationID === locationID
        && (flagID === null || item.flagID === flagID) && (ownerID === null || item.ownerID === ownerID));
    },
    findItemById: (id) => items.get(id) || null,
    assembleInventoryItem: () => ({ success: true, data: {} }),
    transferItemToOwnerLocation: (id, ownerID, locationID, flagID) => {
      Object.assign(items.get(id), { ownerID, locationID, flagID });
      return { success: true };
    },
  };
  const invbroker = {
    async callMethod(method) {
      state.serviceCalls.push(method);
      if (state.onCall) await state.onCall(method);
      return null;
    },
  };
  const taker = createKitTaker({
    standIn: { rolesFor: () => 1n, sessionFor: (characterID) => (state.departed ? { success: false, errorMsg: "STANDIN_NOT_A_MEMBER" } : { success: true, data: { session: { characterID, currentBoundObjectID: null } } }) },
    services: () => ({ lookup: (name) => (name === "invbroker" ? invbroker : null) }),
    itemStore: () => itemStore,
    getHubOffice: () => OFFICE_A,
    getOffices: () => [OFFICE_A, OFFICE_B],
    getOfficeAt: (corporationID, stationID) => [OFFICE_A, OFFICE_B].find((office) => office.stationID === stationID) || null,
    getRung: () => RUNG,
    getFitting: () => FITTING,
    assetsFlag: () => 117,
    consumablesFlag: () => 118,
    ...deps,
    // eve.js's projection hands out frozen rows: a write to one would throw.
    ...(readOnly ? {
      listItemsReadOnly: (ownerID, locationID, flagID) => {
        state.readOnlyCalls.push([ownerID, locationID, flagID]);
        return [...items.values()].filter((item) => item.locationID === locationID
          && (flagID === null || item.flagID === flagID) && (ownerID === null || item.ownerID === ownerID))
          .map((item) => Object.freeze({ ...item }));
      },
    } : {}),
  });
  const listsOf = (locationID) => state.listCalls.filter((call) => call[1] === locationID).length;
  return { items, add, state, taker, listsOf };
}

const member = { characterID: CHAR, corporationID: CORP };
const order = { hullTypeID: 603 };

test("office counts follow the corpItems walk: containers in, other owners and non-division flags out", () => {
  const world = fakeWorld();
  // Office A: the hull, one module loose, one in a can, one in a can in a can.
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  world.add({ itemID: 2, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1 });
  world.add({ itemID: 3, typeID: 23, ownerID: CORP, locationID: 264, flagID: 118, singleton: 1, categoryID: 2 });
  world.add({ itemID: 4, typeID: 3001, ownerID: CORP, locationID: 3, flagID: 0, stacksize: 1 });
  world.add({ itemID: 5, typeID: 23, ownerID: CORP, locationID: 3, flagID: 0, singleton: 1, categoryID: 2 });
  world.add({ itemID: 6, typeID: 3001, ownerID: CORP, locationID: 5, flagID: 0, stacksize: 1 });
  // Left out: another owner's module, a module outside the division flags.
  world.add({ itemID: 7, typeID: 3001, ownerID: OTHER, locationID: 264, flagID: 117, stacksize: 9 });
  world.add({ itemID: 8, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 4, stacksize: 9 });
  // Three modules counted of the four the kit asks: one short.
  assert.deepEqual(world.taker.kitShortAt(member, order, 264), [{ typeID: 3001, quantity: 1 }]);
  assert.equal(world.taker.kitAvailable(member, order), "not in the hub stock: type 3001 (1 short)");
  // The hull sits at A only: A is where the order is taken.
  assert.equal(world.taker.kitOfficeOf(member, order).officeID, 264);
  assert.equal(world.taker.kitDeliveryOffice(member, order).officeID, 264);
});

test("goods in the trade division are never a kit: not counted, not taken (V-3)", () => {
  const world = fakeWorld({ deps: { tradeFlag: () => 119 } });
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  world.add({ itemID: 2, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 3 });
  // Built for sale: a fourth module loose, a can of them, and a hull.
  world.add({ itemID: 3, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 119, stacksize: 5 });
  world.add({ itemID: 4, typeID: 23, ownerID: CORP, locationID: 264, flagID: 119, singleton: 1, categoryID: 2 });
  world.add({ itemID: 5, typeID: 3001, ownerID: CORP, locationID: 4, flagID: 0, stacksize: 5 });
  world.add({ itemID: 6, typeID: 603, ownerID: CORP, locationID: 364, flagID: 119, categoryID: 6 });
  assert.deepEqual(world.taker.kitShortAt(member, order, 264), [{ typeID: 3001, quantity: 1 }]);
  assert.equal(world.taker.kitOfficeOf(member, order).officeID, 264, "the hull for sale at B does not make B the kit's office");
});

test("a hull in a container two levels down still makes its office the one to take from", () => {
  const world = fakeWorld();
  world.add({ itemID: 3, typeID: 23, ownerID: CORP, locationID: 364, flagID: 117, singleton: 1, categoryID: 2 });
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 3, flagID: 0, categoryID: 6 });
  assert.equal(world.taker.kitOfficeOf(member, order).officeID, 364);
});

test("inside one pass, many readers list each office once", () => {
  const world = fakeWorld();
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  world.add({ itemID: 2, typeID: 603, ownerID: CORP, locationID: 364, flagID: 117, categoryID: 6 });
  world.taker.withOfficeCounts(() => {
    for (let n = 0; n < 25; n += 1) world.taker.kitOfficeOf(member, order);
    world.taker.kitShortAt(member, order, 264);
    world.taker.kitAvailable(member, order);
  });
  assert.equal(world.listsOf(264), 1);
  assert.equal(world.listsOf(364), 1);
});

test("outside a pass nothing is cached", () => {
  const world = fakeWorld();
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  assert.equal(world.taker.kitOfficeOf(member, order).officeID, 264);
  assert.equal(world.listsOf(264), 1);
  // The hull moves to B between two reads: the second read sees it at once.
  world.items.delete(1);
  world.add({ itemID: 2, typeID: 603, ownerID: CORP, locationID: 364, flagID: 117, categoryID: 6 });
  assert.equal(world.taker.kitOfficeOf(member, order).officeID, 364);
  assert.equal(world.listsOf(264), 2);
});

test("the cache is dropped when the pass ends, also when it throws", () => {
  const world = fakeWorld();
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  world.taker.withOfficeCounts(() => world.taker.kitOfficeOf(member, order));
  assert.equal(world.listsOf(264), 1);
  world.taker.kitOfficeOf(member, order);
  assert.equal(world.listsOf(264), 2, "listed again after the pass");
  assert.throws(() => world.taker.withOfficeCounts(() => {
    world.taker.kitOfficeOf(member, order);
    throw new Error("boom");
  }), /boom/);
  const afterThrow = world.listsOf(264);
  world.taker.kitOfficeOf(member, order);
  assert.equal(world.listsOf(264), afterThrow + 1, "the throwing pass left nothing cached");
  // The pass depth is not stuck: a new pass caches again.
  world.taker.withOfficeCounts(() => {
    world.taker.kitOfficeOf(member, order);
    world.taker.kitOfficeOf(member, order);
  });
  assert.equal(world.listsOf(264), afterThrow + 2);
});

test("a nested pass keeps the cache until the outer one ends", () => {
  const world = fakeWorld();
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  world.taker.withOfficeCounts(() => {
    world.taker.kitOfficeOf(member, order);
    world.taker.withOfficeCounts(() => world.taker.kitOfficeOf(member, order));
    world.taker.kitOfficeOf(member, order);
    assert.equal(world.listsOf(264), 1, "the inner pass ending did not drop the cache");
  });
  world.taker.kitOfficeOf(member, order);
  assert.equal(world.listsOf(264), 2, "the outer pass ending did");
});

test("an item move by the taker clears the cache", async () => {
  const world = fakeWorld();
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  // A pass is synchronous, so the move is started inside it and awaited after.
  // A departed member's ship moves by owner transfer, not a service call.
  world.state.departed = true;
  world.add({ itemID: 50, typeID: 603, ownerID: CHAR, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  let moving;
  world.taker.withOfficeCounts(() => {
    world.taker.kitOfficeOf(member, order);
    world.taker.kitOfficeOf(member, order);
    assert.equal(world.listsOf(264), 1, "cached inside the pass");
    moving = world.taker.returnShip(member, { itemID: 50 });
    world.taker.kitOfficeOf(member, order);
    assert.equal(world.listsOf(264), 2, "listed again after the transfer");
  });
  await moving;
});

test("with a read-only lister, office counts read it and never itemStore", () => {
  const world = fakeWorld({ readOnly: true });
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 364, flagID: 117, categoryID: 6 });
  world.add({ itemID: 3, typeID: 23, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 2 });
  world.add({ itemID: 4, typeID: 3001, ownerID: CORP, locationID: 3, flagID: 0, stacksize: 3 });
  world.add({ itemID: 5, typeID: 3001, ownerID: CORP, locationID: 364, flagID: 117, stacksize: 4 });
  assert.equal(world.taker.kitOfficeOf(member, order).officeID, 364);
  assert.deepEqual(world.taker.kitShortAt(member, order, 264), [{ typeID: 3001, quantity: 1 }]);
  assert.deepEqual(world.taker.kitShortAt(member, order, 364), []);
  // itemStore is still read for the member's own hangar, never for an office.
  assert.deepEqual(world.state.listCalls.filter((call) => call[0] === null), []);
  // The can inside office A was walked through the read-only lister too.
  assert.ok(world.state.readOnlyCalls.some((call) => call[1] === 3));
});

test("with a read-only lister, outside a pass every read is live", () => {
  const world = fakeWorld({ readOnly: true });
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  assert.equal(world.taker.kitOfficeOf(member, order).officeID, 264);
  world.items.delete(1);
  world.add({ itemID: 2, typeID: 603, ownerID: CORP, locationID: 364, flagID: 117, categoryID: 6 });
  assert.equal(world.taker.kitOfficeOf(member, order).officeID, 364);
});

test("a departed member's ship goes back as one drop: contents first, charges to Consumables, then the ship", async () => {
  const drops = [];
  const world = fakeWorld({
    deps: {
      dropToHangar: (request) => {
        drops.push(request);
        return { success: true, data: { officeID: request.officeID, flagID: request.flagID, itemIDs: [] } };
      },
    },
  });
  world.state.departed = true;
  world.add({ itemID: 50, typeID: 603, ownerID: CHAR, locationID: STATION_B, flagID: 4, singleton: 1, categoryID: 6 });
  world.add({ itemID: 51, typeID: 3001, ownerID: CHAR, locationID: 50, flagID: 27, singleton: 1, categoryID: 7 });
  world.add({ itemID: 52, typeID: 209, ownerID: CHAR, locationID: 50, flagID: 5, stacksize: 100, categoryID: 8 });
  const result = await world.taker.returnShip(member, { itemID: 50 });
  assert.equal(result.success, true);
  assert.deepEqual(result.data.itemIDs, [51, 52, 50]);
  assert.equal(drops.length, 1);
  assert.equal(drops[0].corporationID, CORP);
  assert.equal(drops[0].officeID, 364, "the office at the station the ship stands at");
  assert.deepEqual(drops[0].items, [
    { itemID: 51, flagID: 117, reownContents: true },
    { itemID: 52, flagID: 118, reownContents: true },
    { itemID: 50, flagID: 117, reownContents: true },
  ]);
  assert.equal(world.state.serviceCalls.length, 0, "no service call for a departed member");
});

test("a kit pass holds the office stacks it read until it ends, so a drop's Stack All leaves them", async () => {
  const world = fakeWorld();
  world.add({ itemID: 1, typeID: 603, ownerID: CORP, locationID: 264, flagID: 117, categoryID: 6 });
  world.add({ itemID: 2, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 4 });
  world.add({ itemID: 3, typeID: 209, ownerID: CORP, locationID: 264, flagID: 118, stacksize: 500, categoryID: 8 });
  let release;
  const pending = new Promise((resolve) => { release = resolve; });
  let heldDuring = null;
  world.state.onCall = async () => {
    heldDuring = [...world.taker.heldItemIDs(CORP)].sort((a, b) => a - b);
    await pending;
  };
  const taking = world.taker.takeKit(member, order);
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(heldDuring, [1, 2, 3], "held across the pass's awaits");
  assert.deepEqual([...world.taker.heldItemIDs(98000002)], [], "another corp holds nothing");
  release();
  await taking;
  assert.deepEqual([...world.taker.heldItemIDs(CORP)], [], "released when the pass ends, however it ended");
});

// b32 (order 57, R19 W4): Assets and Consumables may sit on one division. The walk takes the flag twice
// (a Set) and lists each item once (seen), so a stack is never counted twice.
test("Assets and Consumables on one division: every stack is counted once", () => {
  const world = fakeWorld({ deps: { assetsFlag: () => 117, consumablesFlag: () => 117 } });
  world.add({ itemID: 2, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 3 });
  world.add({ itemID: 3, typeID: 23, ownerID: CORP, locationID: 264, flagID: 117, singleton: 1, categoryID: 2 });
  world.add({ itemID: 4, typeID: 3001, ownerID: CORP, locationID: 3, flagID: 0, stacksize: 1 });
  // 3 loose + 1 in the can = 4 of the 4 asked: not short. Counted twice it would also read 4, so ask for one more.
  assert.deepEqual(world.taker.kitShortAt(member, order, 264), []);
  world.add({ itemID: 9, typeID: 3001, ownerID: CORP, locationID: 264, flagID: 117, stacksize: 1 });
  assert.deepEqual(world.taker.kitShortAt(member, order, 264), [], "5 held, 4 asked");
  world.items.get(9).stacksize = 0;
  world.items.delete(9);
  world.items.delete(4);
  assert.deepEqual(world.taker.kitShortAt(member, order, 264), [{ typeID: 3001, quantity: 1 }], "3 held, not 6: a double count would hide the shortage");
});
