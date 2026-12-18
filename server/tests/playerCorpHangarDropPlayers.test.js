"use strict";

require("./helpers/testEnv")();

// Corporations hold several real players. A drop by an NPC member into a corp
// office division (playerCorpHome.dropToHangar) stacks that corporation's own
// rows in that division and nothing else: never a real player's own items,
// never another division, never another corporation's office, and never a
// stack another corporation's work holds. A player who changes corporation
// takes nothing of the old corp's hangar along.

const assert = require("node:assert/strict");
const test = require("node:test");

const { createCorpHome } = require("../src/_secondary/playerCorporations/playerCorpHome");
const { createKitTaker } = require("../src/_secondary/playerCorporations/ships/kitTaker");
const { memoryRepo } = require("./helpers/playerCorp/piFakes");

const TABLE = "playerCorpHangarDrops";
const CORP_A = 98000001;
const CORP_B = 98000002;
const CEO = 90000001;
const MEMBER = 90000002;
// NPC corp members (the 9,000,000 block).
const NPC_A = 9000001;
const STATION = 60000001;
const OFFICE_A = 1001;
const OFFICE_B = 2001;
const DIV1 = 115;
const DIV2 = 116;
const DIV3 = 117;
const PLAYER_HANGAR = 4;
const TRITANIUM = 34;
const MODULE = 3001;

// A shared item store for both corporations and both players, with eve.js's
// rules that matter here: grants keyed by receipt, merges only between rows of
// one owner and type.
function fakeStore() {
  const items = new Map();
  const receipts = new Map();
  const merges = [];
  let next = 50000;
  const copy = (row) => (row ? { ...row } : null);
  const add = (row) => {
    const full = { singleton: 0, categoryID: 4, quantity: 1, ...row };
    full.stacksize = full.quantity;
    items.set(full.itemID, full);
    return full;
  };
  const store = {
    items,
    merges,
    add,
    findItemById: (itemID) => copy(items.get(itemID)),
    listOwnedItems: () => [],
    listContainerItems: (ownerID, locationID, flagID) => [...items.values()]
      .filter((row) => (ownerID === null || row.ownerID === ownerID) && row.locationID === locationID && (flagID === null || row.flagID === flagID))
      .map(copy),
    isStackableInventoryItem: (row) => Boolean(row) && Number(row.singleton || 0) === 0,
    grantItemsToOwnerLocationIdempotent(ownerID, locationID, flagID, entries, { receiptKey }) {
      if (receipts.has(receiptKey)) return { success: true, duplicate: true, data: { itemIDs: receipts.get(receiptKey), changes: [] } };
      const itemIDs = entries.map((entry) => add({ itemID: next++, typeID: entry.itemType, quantity: entry.quantity, ownerID, locationID, flagID }).itemID);
      receipts.set(receiptKey, itemIDs);
      return { success: true, data: { itemIDs, changes: itemIDs.map((itemID) => ({ item: copy(items.get(itemID)) })) } };
    },
    transferItemToOwnerLocation(itemID, ownerID, locationID, flagID) {
      const row = items.get(itemID);
      if (!row) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      const previousData = copy(row);
      Object.assign(row, { ownerID, locationID, flagID });
      return { success: true, data: { changes: [{ previousData, item: copy(row) }] } };
    },
    mergeItemStacks(sourceID, destinationID) {
      merges.push([sourceID, destinationID]);
      const source = items.get(sourceID);
      const destination = items.get(destinationID);
      if (!source || !destination) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      if (source.typeID !== destination.typeID || source.ownerID !== destination.ownerID) return { success: false, errorMsg: "STACK_MISMATCH" };
      destination.quantity += source.quantity;
      destination.stacksize = destination.quantity;
      items.delete(sourceID);
      return { success: true, data: { changes: [{ item: copy(destination) }, { removed: true, previousData: copy(source), item: copy(source) }] } };
    },
    pruneIdempotentGrantReceipts: () => ({ success: true }),
  };
  return store;
}

// Two corporations with an office each at one station; each real player's
// corporation is read when asked (it changes when a player changes corp).
function world({ claims = null } = {}) {
  const store = fakeStore();
  const state = {
    corpOf: { [CEO]: CORP_A, [MEMBER]: CORP_A },
    claimCalls: [],
    fanned: [],
  };
  const corporations = {
    [CORP_A]: { corporationID: CORP_A, stationID: STATION, ceoID: CEO },
    [CORP_B]: { corporationID: CORP_B, stationID: STATION },
  };
  const offices = { [CORP_A]: [{ officeID: OFFICE_A, stationID: STATION }], [CORP_B]: [{ officeID: OFFICE_B, stationID: STATION }] };
  const home = createCorpHome({
    getCorporationRecord: (id) => corporations[id] || null,
    getStationByID: (id) => (id === STATION ? { stationID: STATION, solarSystemID: 30000001, stationName: "Home" } : null),
    getCorporationOffices: (id) => offices[id] || [],
    itemStore: store,
    fanOfficeChanges: (changes, { corporationID }) => state.fanned.push({ corporationID, changes }),
    repo: memoryRepo(),
    table: TABLE,
    claimedItemIDs: (corporationID) => {
      state.claimCalls.push(corporationID);
      return claims ? claims(corporationID) : new Set();
    },
  });
  // What a real player does in the client: drags a stack into its corp's
  // office division (the row becomes the corp's), or keeps it in its own hangar.
  const playerDrags = (characterID, itemID, quantity, flagID = DIV1, typeID = TRITANIUM) => {
    const corporationID = state.corpOf[characterID];
    const officeID = (offices[corporationID] || [])[0].officeID;
    return store.add({ itemID, typeID, quantity, ownerID: corporationID, locationID: officeID, flagID });
  };
  const playerKeeps = (characterID, itemID, quantity, where = { locationID: STATION, flagID: PLAYER_HANGAR }) =>
    store.add({ itemID, typeID: TRITANIUM, quantity, ownerID: characterID, ...where });
  const rowsOf = (ownerID, locationID, flagID) => store.listContainerItems(ownerID, locationID, flagID)
    .sort((a, b) => a.itemID - b.itemID)
    .map((row) => [row.itemID, row.quantity]);
  return { store, state, home, playerDrags, playerKeeps, rowsOf };
}

test("two real players in one corp: an NPC member's drop stacks only that corp's division", () => {
  const w = world();
  // The CEO and an ordinary member each drag ore into division 1; each keeps
  // ore of their own in their hangar and in the office's station.
  w.playerDrags(CEO, 101, 10);
  w.playerDrags(MEMBER, 102, 20);
  w.playerDrags(MEMBER, 103, 5, DIV2);
  w.playerDrags(MEMBER, 104, 6, DIV2);
  w.playerKeeps(CEO, 201, 7);
  w.playerKeeps(MEMBER, 202, 8);
  w.playerKeeps(MEMBER, 203, 9, { locationID: OFFICE_A, flagID: DIV1 });
  // Corp B has ore in its own office at the same station.
  w.store.add({ itemID: 301, typeID: TRITANIUM, quantity: 1, ownerID: CORP_B, locationID: OFFICE_B, flagID: DIV1 });
  w.store.add({ itemID: 302, typeID: TRITANIUM, quantity: 2, ownerID: CORP_B, locationID: OFFICE_B, flagID: DIV1 });

  const dropped = w.home.dropToHangar({ corporationID: CORP_A, division: 1, key: `pco:${NPC_A}:ore`, actorID: NPC_A, items: [{ typeID: TRITANIUM, quantity: 30 }] });
  assert.equal(dropped.success, true);
  assert.equal(dropped.data.officeID, OFFICE_A);
  assert.deepEqual(w.rowsOf(CORP_A, OFFICE_A, DIV1), [[101, 60]], "both players' corp rows and the drop fold into the lowest itemID");
  assert.deepEqual(dropped.data.itemIDs, [101]);
  assert.deepEqual(w.rowsOf(CORP_A, OFFICE_A, DIV2), [[103, 5], [104, 6]], "another division is not stacked");
  assert.deepEqual(w.rowsOf(CEO, STATION, PLAYER_HANGAR), [[201, 7]], "the CEO's own ore is untouched");
  assert.deepEqual(w.rowsOf(MEMBER, STATION, PLAYER_HANGAR), [[202, 8]], "the member's own ore is untouched");
  assert.deepEqual(w.rowsOf(MEMBER, OFFICE_A, DIV1), [[203, 9]], "a player's own row inside the office is not the corp's to stack");
  assert.deepEqual(w.rowsOf(CORP_B, OFFICE_B, DIV1), [[301, 1], [302, 2]], "the other corp's office is untouched");
  assert.deepEqual(w.state.claimCalls, [CORP_A], "only the dropping corp's claims are read");
  assert.ok(w.state.fanned.every((entry) => entry.corporationID === CORP_A), "only the dropping corp's hangar views hear of it");
  for (const [source, destination] of w.store.merges) {
    assert.equal(w.store.items.has(source), false);
    assert.equal(w.store.items.get(destination).ownerID, CORP_A);
  }
});

test("one player's items never change through another player's corp: each player's rows stay their own", () => {
  const w = world();
  // Both players keep ore of one type side by side in the same hangar
  // location; a drop into their corp merges neither row into the other.
  w.playerKeeps(CEO, 201, 7);
  w.playerKeeps(MEMBER, 202, 8);
  w.playerDrags(CEO, 101, 3);
  w.playerDrags(MEMBER, 102, 4);
  w.home.dropToHangar({ corporationID: CORP_A, division: 1, key: "drop-1", items: [{ typeID: TRITANIUM, quantity: 1 }] });
  w.home.dropToHangar({ corporationID: CORP_A, division: 1, key: "drop-2", items: [{ typeID: TRITANIUM, quantity: 1 }] });
  assert.deepEqual(w.rowsOf(CEO, STATION, PLAYER_HANGAR), [[201, 7]]);
  assert.deepEqual(w.rowsOf(MEMBER, STATION, PLAYER_HANGAR), [[202, 8]]);
  assert.deepEqual(w.rowsOf(CORP_A, OFFICE_A, DIV1), [[101, 9]]);
  assert.ok(w.store.merges.every(([source, destination]) => ![201, 202].includes(source) && ![201, 202].includes(destination)));
});

test("a player who changes corp A -> B: drops into B stack B's rows only, A's hangar and the player's own items stay", () => {
  const w = world();
  w.playerDrags(MEMBER, 101, 10); // into corp A, while in corp A
  w.playerDrags(CEO, 102, 20);
  w.playerKeeps(MEMBER, 202, 8);
  // The member leaves corp A and joins corp B; its corporation is read now.
  w.state.corpOf[MEMBER] = CORP_B;
  w.playerDrags(MEMBER, 301, 1); // into corp B now
  w.store.add({ itemID: 302, typeID: TRITANIUM, quantity: 2, ownerID: CORP_B, locationID: OFFICE_B, flagID: DIV1 });

  const dropped = w.home.dropToHangar({ corporationID: w.state.corpOf[MEMBER], division: 1, key: "b-drop", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(dropped.success, true);
  assert.equal(dropped.data.officeID, OFFICE_B, "the drop goes to the player's corporation now, not the one it left");
  assert.deepEqual(w.rowsOf(CORP_B, OFFICE_B, DIV1), [[301, 6]]);
  assert.deepEqual(w.rowsOf(CORP_A, OFFICE_A, DIV1), [[101, 10], [102, 20]], "the old corp's hangar is left alone");
  assert.deepEqual(w.rowsOf(MEMBER, STATION, PLAYER_HANGAR), [[202, 8]], "the player's own ore stays the player's");
  assert.deepEqual(w.state.claimCalls, [CORP_B]);
});

test("a corp A kit pass holds its office stacks; corp B's drops still stack, corp A's leave the held rows", async () => {
  const store = fakeStore();
  // Corp A's hub office holds a hull and modules the NPC member's kit draws.
  store.add({ itemID: 1, typeID: 603, quantity: 1, singleton: 1, categoryID: 6, ownerID: CORP_A, locationID: OFFICE_A, flagID: DIV3 });
  store.add({ itemID: 2, typeID: MODULE, quantity: 4, ownerID: CORP_A, locationID: OFFICE_A, flagID: DIV3 });
  // Corp B holds the same module type in its own office.
  store.add({ itemID: 11, typeID: MODULE, quantity: 1, ownerID: CORP_B, locationID: OFFICE_B, flagID: DIV3 });
  store.add({ itemID: 12, typeID: MODULE, quantity: 2, ownerID: CORP_B, locationID: OFFICE_B, flagID: DIV3 });
  let release;
  const paused = new Promise((resolve) => { release = resolve; });
  let calls = 0;
  const invbroker = {
    async callMethod() {
      calls += 1;
      if (calls === 1) await paused;
      return null;
    },
  };
  const officeOf = { [CORP_A]: { officeID: OFFICE_A, stationID: STATION }, [CORP_B]: { officeID: OFFICE_B, stationID: STATION } };
  const taker = createKitTaker({
    standIn: { rolesFor: () => 1n, sessionFor: (characterID) => ({ success: true, data: { session: { characterID, currentBoundObjectID: null } } }) },
    services: () => ({ lookup: (name) => (name === "invbroker" ? invbroker : null) }),
    itemStore: () => store,
    getHubOffice: (corporationID) => officeOf[corporationID] || null,
    getOfficeAt: (corporationID, stationID) => (officeOf[corporationID] && officeOf[corporationID].stationID === stationID ? officeOf[corporationID] : null),
    getRung: () => ({ index: 0, rungID: "combat_1", hullTypeID: 603, hullName: "Merlin", requirements: [], fit: { fittingID: 7 }, modules: [{ typeID: MODULE, quantity: 4 }], charges: [] }),
    getFitting: () => ({ fittingID: 7, fitData: [[MODULE, 27, 1], [MODULE, 28, 1], [MODULE, 29, 1], [MODULE, 30, 1]] }),
    assetsFlag: () => DIV3,
    consumablesFlag: () => DIV3 + 1,
  });
  const claimCalls = [];
  const home = createCorpHome({
    getCorporationRecord: (id) => ({ [CORP_A]: { corporationID: CORP_A, stationID: STATION }, [CORP_B]: { corporationID: CORP_B, stationID: STATION } })[id] || null,
    getStationByID: (id) => (id === STATION ? { stationID: STATION, solarSystemID: 30000001, stationName: "Home" } : null),
    getCorporationOffices: (id) => (officeOf[id] ? [officeOf[id]] : []),
    itemStore: store,
    repo: memoryRepo(),
    table: TABLE,
    // As wiring's claimedItemIDs reads the kit taker's holds.
    claimedItemIDs: (corporationID) => {
      claimCalls.push(corporationID);
      return taker.heldItemIDs(corporationID);
    },
  });

  const taking = taker.takeKit({ characterID: NPC_A, corporationID: CORP_A }, { hullTypeID: 603, hullName: "Merlin" });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual([...taker.heldItemIDs(CORP_A)].sort((a, b) => a - b), [1, 2], "corp A's kit pass holds the stacks it read");
  assert.deepEqual([...taker.heldItemIDs(CORP_B)], [], "corp B holds nothing");

  const intoB = home.dropToHangar({ corporationID: CORP_B, division: 3, key: "b-modules", items: [{ typeID: MODULE, quantity: 3 }] });
  assert.equal(intoB.success, true);
  const bRows = store.listContainerItems(CORP_B, OFFICE_B, DIV3).map((row) => [row.itemID, row.quantity]);
  assert.deepEqual(bRows, [[11, 6]], "corp A's hold does not block corp B's Stack All");

  const intoA = home.dropToHangar({ corporationID: CORP_A, division: 3, key: "a-modules", items: [{ typeID: MODULE, quantity: 3 }] });
  assert.equal(intoA.success, true);
  const aModules = store.listContainerItems(CORP_A, OFFICE_A, DIV3).filter((row) => row.typeID === MODULE).map((row) => row.itemID).sort((a, b) => a - b);
  assert.equal(aModules.length, 2, "the held module stack is neither merged away nor merged into");
  assert.equal(store.items.get(2).quantity, 4);
  assert.deepEqual(claimCalls, [CORP_B, CORP_A]);

  release();
  await taking;
  assert.deepEqual([...taker.heldItemIDs(CORP_A)], [], "the hold ends with the pass");
});
