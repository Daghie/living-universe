"use strict";

require("./helpers/testEnv")();

// playerCorpHome.dropToHangar: every way NPC members put goods into a corp
// office's hangar (created, moved in, wreck loot, can loot), each followed by
// a Stack All of the destination division. The fake store below keeps eve.js's
// rules that matter here: grants and keyed moves answer a retry from their
// receipt, a move without a receipt checks its source (ITEM_NOT_FOUND once the
// row merged away), and mergeItemStacks refuses blueprint copies, assembled
// items, a career-binding mismatch and a full stack.

const assert = require("node:assert/strict");
const test = require("node:test");

const { DROP_RECORD_UNREADABLE, createCorpHome } = require("../src/_secondary/playerCorporations/playerCorpHome");
const { HANGAR_DROPS_TABLE, claimedItemIDsOf, keyedDropInto } = require("../src/_secondary/playerCorporations/wiring");
const { memoryRepo } = require("./helpers/playerCorp/piFakes");

const TABLE = "playerCorpHangarDrops";
const CORP = 98000001;
const OTHER_CORP = 98000002;
const PLAYER_ONE = 90000001;
const PLAYER_TWO = 90000002;
const STATION = 60000001;
const NEW_STATION = 60000002;
const OFFICE = 1001;
const NEW_OFFICE = 1002;
const OTHER_OFFICE = 2001;
const DIV1 = 115;
const DIV2 = 116;
const TRITANIUM = 34;
const PYERITE = 35;
const DAY = 24 * 60 * 60 * 1000;

function fakeStore({ stackLimit = 2147483647 } = {}) {
  const items = new Map();
  const receipts = new Map();
  const calls = { grants: 0, transfers: 0, merges: [], lookups: [] };
  let next = 50000;
  const copy = (row) => (row ? { ...row } : null);
  const add = (row) => {
    const full = { singleton: 0, categoryID: 4, quantity: 1, ...row };
    full.stacksize = full.quantity;
    items.set(full.itemID, full);
    return full;
  };
  const moveTo = (row, ownerID, locationID, flagID, quantity) => {
    if (quantity && quantity < row.quantity) {
      row.quantity -= quantity;
      row.stacksize = row.quantity;
      const split = add({ ...row, itemID: next++, ownerID, locationID, flagID, quantity });
      return [{ item: copy(row) }, { item: copy(split) }];
    }
    const previousData = copy(row);
    Object.assign(row, { ownerID, locationID, flagID });
    return [{ previousData, item: copy(row) }];
  };
  const store = {
    items,
    receipts,
    calls,
    add,
    nextID: () => next,
    findItemById: (itemID) => copy(items.get(itemID)),
    listOwnedItems: () => [],
    listContainerItems: (ownerID, locationID, flagID) => [...items.values()]
      .filter((row) => (ownerID === null || row.ownerID === ownerID) && row.locationID === locationID && (flagID === null || row.flagID === flagID))
      .map(copy),
    isStackableInventoryItem: (row) => Boolean(row) && Number(row.singleton || 0) === 0,
    grantItemsToOwnerLocationIdempotent(ownerID, locationID, flagID, entries, { receiptKey }) {
      calls.grants += 1;
      if (receipts.has(receiptKey)) return { success: true, duplicate: true, data: { itemIDs: receipts.get(receiptKey).itemIDs, changes: [] } };
      const itemIDs = [];
      const changes = [];
      for (const entry of entries) {
        const row = add({ itemID: next++, typeID: entry.itemType, quantity: entry.quantity, ownerID, locationID, flagID });
        itemIDs.push(row.itemID);
        changes.push({ item: copy(row) });
      }
      receipts.set(receiptKey, { itemIDs });
      return { success: true, data: { itemIDs, changes } };
    },
    transferItemToOwnerLocation(itemID, ownerID, locationID, flagID, quantity) {
      calls.transfers += 1;
      calls.lookups.push(itemID);
      const row = items.get(itemID);
      if (!row) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      return { success: true, data: { changes: moveTo(row, ownerID, locationID, flagID, quantity) } };
    },
    transferItemToOwnerLocationIdempotent(itemID, ownerID, locationID, flagID, quantity, { receiptKey, fingerprint }) {
      const known = receipts.get(receiptKey);
      if (known) {
        if (JSON.stringify(known.fingerprint) !== JSON.stringify(fingerprint)) return { success: false, ambiguous: true, errorMsg: "IDEMPOTENCY_RECEIPT_MISMATCH" };
        return { success: true, duplicate: true, data: { committedChanges: known.changes, changes: [] } };
      }
      const moved = store.transferItemToOwnerLocation(itemID, ownerID, locationID, flagID, quantity);
      if (moved.success) receipts.set(receiptKey, { fingerprint, changes: moved.data.changes });
      return moved;
    },
    mergeItemStacks(sourceID, destinationID) {
      calls.merges.push([sourceID, destinationID]);
      const source = items.get(sourceID);
      const destination = items.get(destinationID);
      if (!source || !destination) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      if (Number(source.careerBoundCharacterID || 0) !== Number(destination.careerBoundCharacterID || 0)) return { success: false, errorMsg: "CAREER_BOUND_STACK_MISMATCH" };
      if (Number(source.singleton || 0) !== 0 || Number(destination.singleton || 0) !== 0) return { success: false, errorMsg: "STACK_REQUIRED" };
      if (source.typeID !== destination.typeID || source.ownerID !== destination.ownerID) return { success: false, errorMsg: "STACK_MISMATCH" };
      const room = stackLimit - destination.quantity;
      if (room <= 0) return { success: false, errorMsg: "STACK_LIMIT_REACHED" };
      const moved = Math.min(room, source.quantity);
      const destinationBefore = copy(destination);
      destination.quantity += moved;
      destination.stacksize = destination.quantity;
      const changes = [{ previousData: destinationBefore, item: copy(destination) }];
      if (moved === source.quantity) {
        items.delete(sourceID);
        changes.push({ removed: true, previousData: copy(source), item: { ...copy(source), locationID: 10 } });
      } else {
        const sourceBefore = copy(source);
        source.quantity -= moved;
        source.stacksize = source.quantity;
        changes.push({ previousData: sourceBefore, item: copy(source) });
      }
      return { success: true, data: { quantity: moved, changes } };
    },
    pruneIdempotentGrantReceipts(predicate, { receiptKeys }) {
      for (const key of receiptKeys) receipts.delete(key);
      return { success: true };
    },
  };
  return store;
}

// eve.js's itemCustody for wreck loot: a keyed transfer replays its receipt;
// without one it needs the wreck row.
function fakeItemCustody(store) {
  const wreckRows = new Map(); // wreckItemID -> { wreckID, typeID, quantity }
  const receipts = new Map();
  return {
    wreckRows,
    receipts,
    CUSTODY_REASON: { NATIVE_WRECK_LOOT: "native-wreck-loot", INV_BROKER_OWNER_TRANSFER: "inv-broker-owner-transfer" },
    custodyRef: {
      nativeWreck: (wreckID) => ({ kind: "wreck", wreckID }),
      ownerLocation: (ownerID, locationID, flagID) => ({ ownerID, locationID, flagID }),
    },
    transfer(command) {
      if (receipts.has(command.idempotencyKey)) return { success: true, duplicate: true, data: { destinationChanges: [] } };
      const row = wreckRows.get(command.items.itemID);
      if (!row) return { success: false, errorMsg: "ITEM_NOT_FOUND" };
      wreckRows.delete(command.items.itemID);
      const created = store.add({ itemID: store.nextID() + 1000, typeID: row.typeID, quantity: row.quantity, singleton: row.singleton || 0, ownerID: command.to.ownerID, locationID: command.to.locationID, flagID: command.to.flagID });
      receipts.set(command.idempotencyKey, true);
      return { success: true, data: { destinationChanges: [{ item: { ...created } }] } };
    },
  };
}

// eve.js's deliveryItemCustody (owner transfer of a can's row), keyed the same way.
function fakeDeliveryCustody(store) {
  const receipts = new Map();
  const calls = [];
  return {
    receipts,
    calls,
    transferItem(command) {
      calls.push(command);
      if (receipts.has(command.idempotencyKey)) return { success: true, duplicate: true, data: { destinationChanges: [] } };
      const row = store.items.get(command.item.itemID);
      if (!row || row.locationID !== command.item.locationID) return { success: false, errorMsg: row ? "ITEM_CUSTODY_SOURCE_MISMATCH" : "ITEM_NOT_FOUND" };
      const changes = [];
      const previousData = { ...row };
      Object.assign(row, { ownerID: command.ownerID, locationID: command.locationID, flagID: command.flagID });
      changes.push({ previousData, item: { ...row } });
      receipts.set(command.idempotencyKey, true);
      return { success: true, data: { destinationChanges: changes } };
    },
  };
}

function world(options = {}) {
  const store = fakeStore(options);
  const custody = fakeItemCustody(store);
  const delivery = fakeDeliveryCustody(store);
  const repo = options.repo || memoryRepo();
  const state = {
    corporation: { corporationID: CORP, stationID: STATION },
    offices: { [CORP]: [{ officeID: OFFICE, stationID: STATION }], [OTHER_CORP]: [{ officeID: OTHER_OFFICE, stationID: STATION }] },
    claimed: new Set(),
    claimsFail: false,
    claimCalls: 0,
    fanned: [],
    warnings: [],
    nowMs: 1_000_000,
  };
  const home = createCorpHome({
    getCorporationRecord: (id) => (id === CORP ? state.corporation : id === OTHER_CORP ? { corporationID: OTHER_CORP, stationID: STATION } : null),
    getStationByID: (id) => ({ [STATION]: { stationID: STATION, solarSystemID: 30000001, stationName: "Home" }, [NEW_STATION]: { stationID: NEW_STATION, solarSystemID: 30000002, stationName: "New Home" } })[id] || null,
    getCorporationOffices: (id) => state.offices[id] || [],
    itemStore: store,
    itemCustody: custody,
    deliveryCustody: delivery,
    fanOfficeChanges: (changes, { corporationID }) => state.fanned.push({ corporationID, changes }),
    repo,
    table: TABLE,
    ...(options.mergeStacks ? { mergeStacks: options.mergeStacks(store) } : {}),
    ...(options.setTimer ? { setTimer: options.setTimer } : {}),
    ...(options.clearTimer ? { clearTimer: options.clearTimer } : {}),
    ...(options.deferRelease ? { deferRelease: options.deferRelease } : {}),
    claimedItemIDs: options.noClaims ? undefined : options.claimedItemIDs || ((corporationID) => {
      state.claimCalls += 1;
      if (state.claimsFail) throw new Error("planning unreadable");
      assert.equal(corporationID, CORP);
      return state.claimed;
    }),
    now: () => state.nowMs,
    log: { warn: (text) => state.warnings.push(text), info: () => {} },
  });
  const row = (itemID, fields = {}) => store.add({ itemID, typeID: TRITANIUM, quantity: 10, ownerID: CORP, locationID: OFFICE, flagID: DIV1, ...fields });
  const rowsIn = (locationID, flagID, ownerID = CORP) => store.listContainerItems(ownerID, locationID, flagID)
    .sort((a, b) => a.itemID - b.itemID)
    .map((item) => [item.itemID, item.typeID, item.quantity]);
  return { home, store, custody, delivery, repo, state, row, rowsIn };
}

test("a grant lands and the division is stacked into the lowest itemID", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.row(300, { quantity: 7 });
  const dropped = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "pco:op1:ore", items: [{ typeID: TRITANIUM, quantity: 20 }] });
  assert.equal(dropped.success, true);
  assert.equal(dropped.data.officeID, OFFICE);
  assert.equal(dropped.data.flagID, DIV1);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 32]]);
  assert.deepEqual(dropped.data.itemIDs, [100], "the dropped goods now sit in the surviving stack");
  assert.ok(w.store.receipts.has("pco:op1:ore"), "the grant's eve.js receipt key is the drop key");
  // The arrival and the merges are announced to the corp's open hangar views.
  const fannedRows = w.state.fanned.flatMap((entry) => entry.changes);
  assert.ok(fannedRows.some((change) => change.removed === true && change.previousData.itemID === 300));
  assert.ok(w.state.fanned.every((entry) => entry.corporationID === CORP));
});

test("a keyed move (center haul / research) keeps the old eve.js receipt key and fingerprint", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.store.add({ itemID: 700, typeID: TRITANIUM, quantity: 40, ownerID: CORP, locationID: 3001, flagID: DIV2 }); // another office
  const drop = keyedDropInto(w.home);
  const moved = drop(CORP, OFFICE, DIV1, `haul:${CORP}:d1:700`, { itemID: 700, quantity: 40 });
  assert.equal(moved.success, true);
  const receipt = w.store.receipts.get(`playerCorp:haul:${CORP}:d1:700`);
  assert.deepEqual(receipt.fingerprint, { itemID: 700, ownerID: CORP, locationID: OFFICE, flagID: DIV1, quantity: 40 });
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 45]]);
  assert.deepEqual(moved.data.itemIDs, [100]);
  assert.equal(keyedDropInto(null)(CORP, OFFICE, DIV1, "k", { itemID: 1 }).errorMsg, "PLAYER_CORP_HANGAR_UNAVAILABLE");
});

test("a receipt written before the upgrade replays through the drop", () => {
  const w = world();
  // A haul line that moved before dropToHangar existed, then the server restarted.
  w.store.receipts.set(`playerCorp:haul:${CORP}:d1:700`, { fingerprint: { itemID: 700, ownerID: CORP, locationID: OFFICE, flagID: DIV1, quantity: 40 }, changes: [] });
  const again = keyedDropInto(w.home)(CORP, OFFICE, DIV1, `haul:${CORP}:d1:700`, { itemID: 700, quantity: 40 });
  assert.equal(again.success, true);
  assert.equal(again.data.duplicate, true);
  assert.deepEqual(w.store.calls.lookups, [], "no item is looked up");
});

test("a retry of a merged drop answers duplicate from the record, never ITEM_NOT_FOUND", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.store.add({ itemID: 700, typeID: TRITANIUM, quantity: 40, ownerID: PLAYER_ONE + 9000000, locationID: STATION, flagID: 4 });
  const request = { corporationID: CORP, officeID: OFFICE, flagID: DIV1, key: "dcrnd:9090:700:40", items: [{ itemID: 700, quantity: 40, receiptKey: "playerCorp:dcrnd:9090:700:40" }] };
  const first = w.home.dropToHangar(request);
  assert.equal(first.success, true);
  assert.equal(w.store.items.has(700), false, "the moved row merged away");
  // Even with eve.js's receipt gone, the drop's own record answers.
  w.store.receipts.clear();
  const lookups = w.store.calls.lookups.length;
  const again = w.home.dropToHangar(request);
  assert.equal(again.success, true);
  assert.equal(again.data.duplicate, true);
  assert.equal(again.data.officeID, OFFICE);
  assert.deepEqual(again.data.itemIDs, [100]);
  assert.equal(w.store.calls.lookups.length, lookups, "the retry never asks for the merged item");
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 45]], "nothing moved twice");
});

test("a retry of a merged drop while its record cannot be read is ambiguous, never a plain refusal; the next read answers duplicate", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.store.add({ itemID: 700, typeID: TRITANIUM, quantity: 40, ownerID: PLAYER_ONE + 9000000, locationID: STATION, flagID: 4 });
  const request = { corporationID: CORP, officeID: OFFICE, flagID: DIV1, key: "dcrnd:9091:700:40", items: [{ itemID: 700, quantity: 40, receiptKey: "playerCorp:dcrnd:9091:700:40" }] };
  assert.equal(w.home.dropToHangar(request).success, true);
  assert.equal(w.store.items.has(700), false, "the moved row merged away");
  w.store.receipts.clear();
  // One read of the drop records throws (a transient store error).
  const read = w.repo.read;
  let throws = 1;
  w.repo.read = (...args) => {
    if (throws > 0 && String(args[1]).startsWith("/hangarDrops")) {
      throws -= 1;
      throw new Error("store busy");
    }
    return read(...args);
  };
  const unsure = w.home.dropToHangar(request);
  assert.deepEqual([unsure.success, unsure.ambiguous, unsure.errorMsg, unsure.cause],
    [false, true, DROP_RECORD_UNREADABLE, "ITEM_NOT_FOUND"], "not known whether the drop landed: retry");
  const again = w.home.dropToHangar(request);
  assert.equal(again.success, true);
  assert.equal(again.data.duplicate, true);
  assert.deepEqual(again.data.itemIDs, [100]);
  // A fresh drop the store can do still lands while the record is unreadable (other callers unchanged).
  throws = 1;
  const fresh = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "pco:op9:ore", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(fresh.success, true);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 48]]);
  // A record read and absent: the refusal stands as it is.
  const gone = w.home.dropToHangar({ ...request, key: "dcrnd:9092:700:40", items: [{ itemID: 700, quantity: 40, receiptKey: "playerCorp:dcrnd:9092:700:40" }] });
  assert.deepEqual([gone.success, gone.ambiguous, gone.errorMsg], [false, false, "ITEM_NOT_FOUND"]);
});

test("a store that refuses the drop record's read (the strict table repo answers, it does not throw) is unreadable too; a missing row is not", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.store.add({ itemID: 700, typeID: TRITANIUM, quantity: 40, ownerID: PLAYER_ONE + 9000000, locationID: STATION, flagID: 4 });
  const request = { corporationID: CORP, officeID: OFFICE, flagID: DIV1, key: "dcrnd:9093:700:40", items: [{ itemID: 700, quantity: 40, receiptKey: "playerCorp:dcrnd:9093:700:40" }] };
  assert.equal(w.home.dropToHangar(request).success, true);
  w.store.receipts.clear();
  const read = w.repo.read;
  let answer = { success: false, errorMsg: "READ_ERROR", data: null };
  w.repo.read = (...args) => (answer && String(args[1]).startsWith("/hangarDrops") ? answer : read(...args));
  const unsure = w.home.dropToHangar(request);
  assert.deepEqual([unsure.success, unsure.ambiguous, unsure.errorMsg, unsure.cause], [false, true, DROP_RECORD_UNREADABLE, "ITEM_NOT_FOUND"]);
  assert.ok(w.state.warnings.some((text) => /unreadable: READ_ERROR/.test(text)));
  // A refusal that names no error is not known to be "missing" either.
  answer = { success: false };
  const bare = w.home.dropToHangar(request);
  assert.deepEqual([bare.success, bare.ambiguous, bare.errorMsg], [false, true, DROP_RECORD_UNREADABLE]);
  // The store says the row is not there: an ordinary refusal.
  answer = { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null };
  const gone = w.home.dropToHangar(request);
  assert.deepEqual([gone.success, gone.ambiguous, gone.errorMsg], [false, false, "ITEM_NOT_FOUND"]);
  answer = null;
  assert.equal(w.home.dropToHangar(request).data.duplicate, true, "the record reads: duplicate");
});

test("wreck loot: keyed custody transfer, then stacked; a retry after the merge is a duplicate", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.custody.wreckRows.set(8, { wreckID: 7, typeID: TRITANIUM, quantity: 15 });
  const request = { corporationID: CORP, division: 1, actorID: CORP, key: "dc-salvage:7:1000:8", items: [{ wreckID: 7, wreckItemID: 8, idempotencyKey: "dc-salvage:7:1000:8" }] };
  const first = w.home.dropToHangar(request);
  assert.equal(first.success, true);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 20]]);
  // eve.js prunes a transient wreck's receipt at the next boot; the record still answers.
  w.custody.receipts.clear();
  const again = w.home.dropToHangar(request);
  assert.equal(again.success, true);
  assert.equal(again.data.duplicate, true);
});

test("can loot (deliveryItemCustody): same key, actor the corp, the can row stacked into the division", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  const can = { ...w.store.add({ itemID: 800, typeID: TRITANIUM, quantity: 3, ownerID: 1, locationID: 444, flagID: 0 }) };
  const request = { corporationID: CORP, flagID: DIV1, actorID: CORP, key: "dc-explore:5:444:800", items: [{ item: { ...can }, idempotencyKey: "dc-explore:5:444:800" }] };
  const first = w.home.dropToHangar(request);
  assert.equal(first.success, true);
  assert.deepEqual(w.delivery.calls[0], { item: { ...can }, ownerID: CORP, locationID: OFFICE, flagID: DIV1, actor: CORP, reason: "inv-broker-owner-transfer", idempotencyKey: "dc-explore:5:444:800" });
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 8]]);
  // The site is gone and lootReceipts retired the key: a replay is answered by the record.
  w.delivery.receipts.clear();
  assert.equal(w.home.dropToHangar(request).data.duplicate, true);
  assert.equal(w.delivery.calls.length, 1);
});

test("an unkeyed move (on-grid bank) is not recorded and still stacks", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.store.add({ itemID: 900, typeID: TRITANIUM, quantity: 12, ownerID: PLAYER_ONE + 9000000, locationID: 777, flagID: 5 });
  const banked = w.home.dropToHangar({ corporationID: CORP, division: 1, items: [{ itemID: 900, quantity: 4 }] });
  assert.equal(banked.success, true);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 9]]);
  assert.equal(w.store.items.get(900).quantity, 8, "the rest stays in the ship");
  assert.deepEqual(Object.keys(w.repo.read(TABLE, "/hangarDrops").data || {}), []);
});

test("a full stack is skipped and the next row takes the type's merges", () => {
  const w = world({ stackLimit: 100 });
  w.row(100, { quantity: 60 });
  w.row(200, { quantity: 70 });
  w.row(300, { quantity: 50 });
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k", items: [{ typeID: PYERITE, quantity: 1 }] });
  assert.deepEqual(w.rowsIn(OFFICE, DIV1).filter((r) => r[1] === TRITANIUM), [[100, TRITANIUM, 100], [200, TRITANIUM, 80]]);
});

test("blueprint copies, blueprints, assembled items and career-bound mismatches are never merged", () => {
  const w = world();
  w.row(100, { typeID: 1000, singleton: 2, quantity: 1, categoryID: 9 });
  w.row(101, { typeID: 1000, singleton: 2, quantity: 1, categoryID: 9 });
  w.row(102, { typeID: 1001, singleton: 0, quantity: 1, categoryID: 9 }); // packaged originals
  w.row(103, { typeID: 1001, singleton: 0, quantity: 1, categoryID: 9 });
  w.row(104, { typeID: 2000, singleton: 1, quantity: 1, categoryID: 7 }); // assembled modules
  w.row(105, { typeID: 2000, singleton: 1, quantity: 1, categoryID: 7 });
  w.row(106, { quantity: 4, careerBoundCharacterID: 9000001 });
  w.row(107, { quantity: 6 });
  w.row(108, { quantity: 1, careerBoundCharacterID: 9000001 });
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k", items: [{ typeID: PYERITE, quantity: 1 }] });
  for (const id of [100, 101, 102, 103, 104, 105, 107]) assert.ok(w.store.items.has(id), `row ${id} kept`);
  assert.deepEqual(w.store.calls.merges.filter((pair) => pair[0] <= 105), [], "no merge of a blueprint or assembled row was even tried");
  assert.equal(w.store.items.get(106).quantity, 5, "career-bound rows stack with each other only");
  assert.equal(w.store.items.has(108), false);
  assert.equal(w.store.items.get(107).quantity, 6);
});

test("claimed rows are neither merged away nor merged into; the drop's own row is not a claim", () => {
  const w = world();
  w.row(100, { quantity: 5 }); // a sale line is sending from it
  w.row(200, { quantity: 6 });
  w.row(300, { quantity: 7 }); // a haul line will carry it
  w.row(400, { quantity: 8 });
  w.state.claimed = new Set([100, 300]);
  // The drop's own stack (a whole haul line, its itemID kept) is still named by the open haul.
  w.store.add({ itemID: 500, typeID: TRITANIUM, quantity: 9, ownerID: CORP, locationID: 3001, flagID: DIV1 });
  w.state.claimed.add(500);
  const dropped = keyedDropInto(w.home)(CORP, OFFICE, DIV1, `haul:${CORP}:d2:500`, { itemID: 500, quantity: 9 });
  assert.equal(dropped.success, true);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 5], [200, TRITANIUM, 23], [300, TRITANIUM, 7]]);
  assert.ok(w.store.calls.merges.every(([source, destination]) => ![100, 300].includes(source) && ![100, 300].includes(destination)));
});

test("an unkeyed drop never unclaims its row", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.store.add({ itemID: 500, typeID: TRITANIUM, quantity: 9, ownerID: PLAYER_ONE + 9000000, locationID: 777, flagID: 5 });
  w.state.claimed = new Set([500]);
  w.home.dropToHangar({ corporationID: CORP, division: 1, items: [{ itemID: 500 }] });
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 5], [500, TRITANIUM, 9]]);
});

test("no claims provider, or one that fails: the drop succeeds and nothing is stacked", () => {
  for (const setup of [{ noClaims: true }, { fail: true }]) {
    const w = world(setup.noClaims ? { noClaims: true } : {});
    if (setup.fail) w.state.claimsFail = true;
    w.row(100, { quantity: 5 });
    const dropped = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k", items: [{ typeID: TRITANIUM, quantity: 3 }] });
    assert.equal(dropped.success, true);
    assert.equal(w.rowsIn(OFFICE, DIV1).length, 2);
    assert.equal(w.store.calls.merges.length, 0);
    assert.ok(w.repo.read(TABLE, `/hangarDrops/${CORP}:k`).data, "the drop is still recorded");
  }
});

test("the drop is recorded and handed off before any merge; an unrecorded keyed drop does not stack", () => {
  const base = memoryRepo();
  const order = [];
  const repo = {
    ...base,
    write(table, path, value) {
      order.push(`write ${path}`);
      return base.write(table, path, value);
    },
    handoffFence() {
      order.push("handoff");
      return { success: true, durable: true };
    },
  };
  const w = world({ repo });
  const mergeItemStacks = w.store.mergeItemStacks;
  w.store.mergeItemStacks = (...args) => {
    order.push("merge");
    return mergeItemStacks(...args);
  };
  w.row(100, { quantity: 5 });
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k1", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.deepEqual(order.slice(0, 3), [`write /hangarDrops/${CORP}:k1`, "handoff", "merge"]);

  // A record that cannot be written: the drop stands, the division is left alone.
  const broken = world({ repo: { ...memoryRepo(), write: () => ({ success: false }), handoffFence: () => ({ success: true, durable: true }) } });
  broken.row(100, { quantity: 5 });
  const dropped = broken.home.dropToHangar({ corporationID: CORP, division: 1, key: "k2", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(dropped.success, true);
  assert.equal(broken.rowsIn(OFFICE, DIV1).length, 2);
});

test("a merge that throws does not fail the drop", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.store.mergeItemStacks = () => {
    throw new Error("WRITE_ERROR");
  };
  const dropped = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(dropped.success, true);
  assert.equal(w.rowsIn(OFFICE, DIV1).length, 2);
  assert.ok(w.state.warnings.some((text) => text.includes("not merged")));
});

test("other divisions, other owners and other corps are untouched", () => {
  const w = world();
  w.row(100, { quantity: 5 });
  w.row(101, { quantity: 5, flagID: DIV2 });
  w.row(102, { quantity: 5, flagID: DIV2 });
  // Two real players of the corp: their own stacks in the station hangar, and
  // a row one of them owns that sits in the office division.
  w.store.add({ itemID: 103, typeID: TRITANIUM, quantity: 5, ownerID: PLAYER_ONE, locationID: STATION, flagID: 4 });
  w.store.add({ itemID: 104, typeID: TRITANIUM, quantity: 5, ownerID: PLAYER_TWO, locationID: STATION, flagID: 4 });
  w.store.add({ itemID: 105, typeID: TRITANIUM, quantity: 5, ownerID: PLAYER_TWO, locationID: OFFICE, flagID: DIV1 });
  // Another corp's office at the same station.
  w.store.add({ itemID: 106, typeID: TRITANIUM, quantity: 5, ownerID: OTHER_CORP, locationID: OTHER_OFFICE, flagID: DIV1 });
  w.store.add({ itemID: 107, typeID: TRITANIUM, quantity: 5, ownerID: OTHER_CORP, locationID: OTHER_OFFICE, flagID: DIV1 });
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 8]]);
  for (const id of [101, 102, 103, 104, 105, 106, 107]) assert.equal(w.store.items.get(id).quantity, 5, `row ${id} untouched`);
});

test("the drop resolves the corporation's office now, after its HQ moved", () => {
  const w = world();
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "before", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(w.rowsIn(OFFICE, DIV1).length, 1);
  // The corp moved its HQ to a new station and lost the old office.
  w.state.corporation = { corporationID: CORP, stationID: NEW_STATION };
  w.state.offices[CORP] = [{ officeID: OFFICE, stationID: STATION, impounded: true }, { officeID: NEW_OFFICE, stationID: NEW_STATION }];
  w.store.add({ itemID: 10, typeID: TRITANIUM, quantity: 1, ownerID: CORP, locationID: NEW_OFFICE, flagID: DIV1 });
  const after = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "after", items: [{ typeID: TRITANIUM, quantity: 4 }] });
  assert.equal(after.data.officeID, NEW_OFFICE);
  assert.deepEqual(w.rowsIn(NEW_OFFICE, DIV1), [[10, TRITANIUM, 5]]);
  assert.equal(w.rowsIn(OFFICE, DIV1).length, 1, "the old office is left as it was");
});

test("a failed entry stops the drop, announces what moved and records nothing", () => {
  const w = world();
  w.store.add({ itemID: 900, typeID: TRITANIUM, quantity: 2, ownerID: 9000001, locationID: 777, flagID: 5 });
  const dropped = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k", items: [{ itemID: 900 }, { itemID: 901 }] });
  assert.equal(dropped.success, false);
  assert.equal(dropped.errorMsg, "ITEM_NOT_FOUND");
  assert.equal(w.store.items.get(900).locationID, OFFICE);
  assert.ok(w.state.fanned.length > 0);
  assert.equal(w.repo.read(TABLE, `/hangarDrops/${CORP}:k`).success, false);
  // An ambiguous grant is not recorded either: the caller retries the same key.
  w.store.grantItemsToOwnerLocationIdempotent = () => {
    throw new Error("write outcome unknown");
  };
  const ambiguous = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "g", items: [{ typeID: TRITANIUM, quantity: 1 }] });
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(w.repo.read(TABLE, `/hangarDrops/${CORP}:g`).success, false);
});

test("an entry's own flag sends it to that division; both divisions are stacked", () => {
  const w = world();
  w.row(100, { quantity: 1, flagID: DIV2, categoryID: 8, typeID: 209 });
  w.store.add({ itemID: 900, typeID: 209, quantity: 50, ownerID: 9000001, locationID: 50, flagID: 5, categoryID: 8 });
  w.store.add({ itemID: 901, typeID: 603, quantity: 1, singleton: 1, ownerID: 9000001, locationID: STATION, flagID: 4, categoryID: 6 });
  const dropped = w.home.dropToHangar({ corporationID: CORP, officeID: OFFICE, flagID: DIV1, items: [{ itemID: 900, flagID: DIV2, reownContents: true }, { itemID: 901, reownContents: true }] });
  assert.equal(dropped.success, true);
  assert.deepEqual(w.rowsIn(OFFICE, DIV2), [[100, 209, 51]]);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[901, 603, 1]]);
  assert.equal(w.home.dropToHangar({ corporationID: CORP, flagID: 4, items: [{ itemID: 901 }] }).errorMsg, "PLAYER_CORP_DIVISION_INVALID");
});

test("releaseReceipt(key, corp) forgets the drop record at once; the receipt retires with the batch; old records expire", () => {
  const deferred = [];
  const w = world({ deferRelease: (fn) => deferred.push(fn) });
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "win1:buyback", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.ok(w.repo.read(TABLE, `/hangarDrops/${CORP}:win1%3Abuyback`).success);
  w.home.releaseReceipt("win1:buyback", CORP);
  assert.equal(w.repo.read(TABLE, `/hangarDrops/${CORP}:win1%3Abuyback`).success, false, "the record goes at once");
  assert.equal(w.store.receipts.has("win1:buyback"), true, "eve.js's receipt waits for the release batch");
  assert.equal(deferred.length, 1, "one batch scheduled");
  deferred.shift()();
  assert.equal(w.store.receipts.has("win1:buyback"), false, "the batch retires eve.js's receipt");

  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "haul:old", items: [{ typeID: TRITANIUM, quantity: 1 }] });
  w.state.nowMs += 15 * DAY;
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "haul:new", items: [{ typeID: TRITANIUM, quantity: 1 }] });
  const kept = Object.keys(w.repo.read(TABLE, "/hangarDrops").data);
  assert.deepEqual(kept, [`${CORP}:haul%3Anew`], "one row per drop; the old one swept");
});

// ---- review fixes ----

test("a move to a named office that is gone refuses; created goods still fall back", () => {
  const w = world();
  w.state.offices[CORP] = [{ officeID: OFFICE, stationID: STATION }, { officeID: NEW_OFFICE, stationID: NEW_STATION, impounded: true }];
  w.store.add({ itemID: 700, typeID: TRITANIUM, quantity: 40, ownerID: CORP, locationID: 3001, flagID: DIV1 });
  // A haul to the lost office: not moved, and not to the HQ office either.
  const haul = keyedDropInto(w.home)(CORP, NEW_OFFICE, DIV1, `haul:${CORP}:d9:700`, { itemID: 700, quantity: 40 });
  assert.equal(haul.success, false);
  assert.equal(haul.ambiguous, false);
  assert.equal(haul.errorMsg, "PLAYER_CORP_OFFICE_REQUIRED");
  assert.equal(w.store.items.get(700).locationID, 3001);
  assert.equal(w.store.calls.transfers, 0);
  // Wreck loot, can loot and a departed ship named to that office refuse the same way.
  w.custody.wreckRows.set(8, { wreckID: 7, typeID: TRITANIUM, quantity: 1 });
  assert.equal(w.home.dropToHangar({ corporationID: CORP, officeID: NEW_OFFICE, items: [{ wreckID: 7, wreckItemID: 8, idempotencyKey: "w" }] }).errorMsg, "PLAYER_CORP_OFFICE_REQUIRED");
  assert.equal(w.home.dropToHangar({ corporationID: CORP, officeID: NEW_OFFICE, items: [{ item: { itemID: 700, ownerID: CORP, locationID: 3001, flagID: DIV1 }, idempotencyKey: "c" }] }).errorMsg, "PLAYER_CORP_OFFICE_REQUIRED");
  assert.equal(w.home.dropToHangar({ corporationID: CORP, officeID: NEW_OFFICE, flagID: DIV1, items: [{ itemID: 700, reownContents: true }] }).errorMsg, "PLAYER_CORP_OFFICE_REQUIRED");
  assert.ok(w.custody.wreckRows.has(8));
  assert.equal(w.delivery.calls.length, 0);
  // Created goods pinned to the lost office (an op's ore) land in the HQ office.
  const ore = w.home.dropToHangar({ corporationID: CORP, officeID: NEW_OFFICE, division: 1, key: "pco:op9:ore", items: [{ typeID: TRITANIUM, quantity: 5 }] });
  assert.equal(ore.success, true);
  assert.equal(ore.data.officeID, OFFICE);
  // The named office, while it is there, takes the move.
  w.state.offices[CORP][1] = { officeID: NEW_OFFICE, stationID: NEW_STATION };
  assert.equal(keyedDropInto(w.home)(CORP, NEW_OFFICE, DIV1, `haul:${CORP}:d9:700`, { itemID: 700, quantity: 40 }).data.officeID, NEW_OFFICE);
});

test("the record is handed off before the merges; the surviving itemIDs follow unhanded, and a retry answers them", () => {
  const base = memoryRepo();
  const order = [];
  const repo = {
    ...base,
    write(table, path, value) {
      order.push(`write ${JSON.stringify(value.itemIDs)}`);
      return base.write(table, path, value);
    },
    handoffFence(table) {
      order.push(`handoff ${table}`);
      return { success: true, durable: true };
    },
  };
  const w = world({ repo });
  const mergeItemStacks = w.store.mergeItemStacks;
  w.store.mergeItemStacks = (...args) => {
    order.push("merge");
    return mergeItemStacks(...args);
  };
  w.row(100, { quantity: 5 });
  const granted = w.store.nextID();
  const first = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "pco:op2:ore", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.deepEqual(order, [`write [${granted}]`, `handoff ${TABLE}`, "merge", "write [100]"]);
  assert.deepEqual(first.data.itemIDs, [100]);
  const again = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "pco:op2:ore", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(again.data.duplicate, true);
  assert.deepEqual(again.data.itemIDs, first.data.itemIDs, "the same itemIDs as the first call");
});

test("drop records live in their own table, so the handoff before a merge is a small one", () => {
  assert.equal(HANGAR_DROPS_TABLE, "playerCorpHangarDrops");
  assert.equal(HANGAR_DROPS_TABLE, TABLE);
  // Declared like LU Corp's other tables: owned by service:playerCorporations.
  const { getTableOwnership } = require("../src/gameStore/tableOwnership");
  assert.equal(getTableOwnership(HANGAR_DROPS_TABLE).domain, "service:playerCorporations");
});

test("with eve.js's custody merge, Stack All merges through it: full and partial merges, a full stack handing on", () => {
  const commands = [];
  // invBrokerItemCustody.mergeStacks over the store: custody's result shape
  // (changes as source and destination changes; the store's errorMsg on a refusal).
  const custodyMerge = (store) => ({ sourceItem, destinationItem, actor }) => {
    commands.push({ source: sourceItem.itemID, destination: destinationItem.itemID, actor, destinationQuantity: destinationItem.quantity });
    const merged = store.mergeItemStacks(sourceItem.itemID, destinationItem.itemID);
    if (!merged.success) return { success: false, ambiguous: false, errorMsg: merged.errorMsg, data: { lifecycle: {} } };
    return { success: true, ambiguous: false, data: { quantity: merged.data.quantity, changes: merged.data.changes, sourceChanges: merged.data.changes, destinationChanges: merged.data.changes } };
  };
  const w = world({ stackLimit: 100, mergeStacks: custodyMerge });
  const rawMerges = () => w.store.calls.merges.length;
  w.row(100, { quantity: 60 });
  w.row(200, { quantity: 70 });
  w.row(300, { quantity: 50 });
  w.row(400, { quantity: 100 });
  const dropped = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k", actorID: CORP, items: [{ typeID: PYERITE, quantity: 1 }] });
  assert.equal(dropped.success, true);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1).filter((r) => r[1] === TRITANIUM), [[100, TRITANIUM, 100], [200, TRITANIUM, 100], [400, TRITANIUM, 80]]);
  assert.deepEqual(commands.map((command) => [command.source, command.destination, command.actor]), [[200, 100, CORP], [300, 200, CORP], [400, 200, CORP]]);
  // The destination handed to custody is the row as it is now, not the listing's.
  assert.equal(commands[1].destinationQuantity, 30, "row 200 after its partial merge");
  assert.equal(rawMerges(), commands.length, "every merge went through custody");
});

test("the claims are read only when a touched division has a type to stack", () => {
  const w = world();
  w.row(100, { quantity: 5, typeID: PYERITE });
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "a", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(w.state.claimCalls, 0, "one row of each type: nothing to stack");
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "b", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(w.state.claimCalls, 1);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1).map((r) => r[2]), [5, 6]);
});

// ---- LU ----

test("a first grant that answers no itemIDs (as eve.js's does) names the rows its changes left the goods in", () => {
  const w = world();
  const grant = w.store.grantItemsToOwnerLocationIdempotent;
  // eve.js answers itemIDs only when it replays a receipt.
  w.store.grantItemsToOwnerLocationIdempotent = (...args) => {
    const granted = grant(...args);
    if (granted.duplicate) return granted;
    return { ...granted, data: { ...granted.data, itemIDs: undefined } };
  };
  w.row(100, { quantity: 5 });
  const dropped = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "g", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(dropped.success, true);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 8]]);
  assert.deepEqual(dropped.data.itemIDs, [100]);
});

test("/corpmember drop: a developer drop of created goods into the HQ office through dropToHangar", () => {
  const { executeDevCommand } = require("../src/_secondary/playerCorporations/devCommands");
  const { isDevCommand } = require("../src/_secondary/playerCorporations/corpSlash");
  const w = world();
  w.row(100, { quantity: 5 });
  w.row(200, { quantity: 6 });
  const calls = [];
  const deps = {
    resolveTypeID: (name) => (name === "Tritanium" ? TRITANIUM : 0),
    typeName: () => "Tritanium",
    devDrop: (corporationID, division, typeID, quantity) => {
      calls.push([corporationID, division, typeID, quantity]);
      return w.home.dropToHangar({ corporationID, division, key: `dev-drop:${corporationID}:1`, items: [{ typeID, quantity }] });
    },
  };
  assert.equal(isDevCommand("drop 1 50 Tritanium"), true, "developer-only");
  const done = executeDevCommand({ corporationID: CORP }, "drop 1 50 Tritanium", deps);
  assert.equal(done.success, true, done.message);
  assert.deepEqual(calls, [[CORP, 1, TRITANIUM, 50]]);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 61]]);
  assert.match(done.message, /item 100/);
  assert.ok(w.repo.read(TABLE, `/hangarDrops/${CORP}:dev-drop%3A${CORP}%3A1`).success, "recorded under its key");
  assert.match(executeDevCommand({ corporationID: CORP }, "drop 9 50 Tritanium", deps).message, /Usage/);
  assert.match(executeDevCommand({ corporationID: CORP }, "drop", deps).message, /Usage/);
  assert.match(executeDevCommand({ corporationID: CORP }, "drop 1 5 Nothing", deps).message, /No published item/);
  assert.match(executeDevCommand({}, "drop 1 5 Tritanium", deps).message, /player corporation/);
  assert.equal(executeDevCommand({ corporationID: CORP }, "drop 1 5 Tritanium", { ...deps, devDrop: null }).success, false);
});

test("a keyed drop recorded unhanded is handed off before a later unkeyed drop merges its row; pending, it stacks later", () => {
  const base = memoryRepo();
  const order = [];
  let flushFails = false;
  const timers = [];
  const repo = {
    ...base,
    write(table, path, value) {
      order.push(`write ${path}`);
      return base.write(table, path, value);
    },
    handoffFence() {
      order.push("handoff");
      // Pending: the save worker still holds an earlier batch (gameStore durableHandoff).
      return flushFails ? { success: true, durable: false, pending: true } : { success: true, durable: true };
    },
  };
  const w = world({ repo, setTimer: (fn, ms) => timers.push({ fn, ms }) });
  const mergeItemStacks = w.store.mergeItemStacks;
  w.store.mergeItemStacks = (...args) => {
    order.push("merge");
    return mergeItemStacks(...args);
  };
  // The keyed drop has nothing to stack: its record is written, not handed off.
  const keyed = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "haul:1", items: [{ typeID: PYERITE, quantity: 3 }] });
  assert.equal(keyed.success, true);
  assert.deepEqual(order, [`write /hangarDrops/${CORP}:haul%3A1`]);
  const [keyedRow] = keyed.data.itemIDs;
  // An unkeyed bank of the same type would merge that row: the record goes out first.
  w.store.add({ itemID: 900, typeID: PYERITE, quantity: 4, ownerID: CORP, locationID: 777, flagID: 5 });
  order.length = 0;
  w.home.dropToHangar({ corporationID: CORP, division: 1, items: [{ itemID: 900 }] });
  assert.deepEqual(order, ["handoff", "merge"]);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[Math.min(keyedRow, 900), PYERITE, 7]]);
  // Nothing pending now: the next unkeyed merge needs no handoff.
  w.store.add({ itemID: 901, typeID: PYERITE, quantity: 1, ownerID: CORP, locationID: 777, flagID: 5 });
  order.length = 0;
  w.home.dropToHangar({ corporationID: CORP, division: 1, items: [{ itemID: 901 }] });
  assert.deepEqual(order, ["merge"]);
  // A record that cannot be made durable: the unkeyed drop lands but merges nothing.
  w.home.dropToHangar({ corporationID: CORP, division: 2, key: "haul:2", items: [{ typeID: PYERITE, quantity: 1 }] });
  w.store.add({ itemID: 902, typeID: PYERITE, quantity: 1, ownerID: CORP, locationID: 777, flagID: 5 });
  flushFails = true;
  order.length = 0;
  const banked = w.home.dropToHangar({ corporationID: CORP, division: 2, items: [{ itemID: 902 }] });
  assert.equal(banked.success, true);
  assert.deepEqual(order, ["handoff"]);
  assert.equal(w.rowsIn(OFFICE, DIV2).length, 2, "nothing merged while the record is not durable");
  // Nothing waited on the game thread: the division is queued and a timer stacks it later.
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 5000);
  // Still pending when the timer fires: it waits and tries again; nothing merged.
  order.length = 0;
  timers.shift().fn();
  assert.deepEqual(order, ["handoff"]);
  assert.equal(w.rowsIn(OFFICE, DIV2).length, 2);
  assert.equal(timers.length, 1, "retried later");
  // Durable now: the queued division is stacked with the same rules.
  flushFails = false;
  order.length = 0;
  timers.shift().fn();
  assert.deepEqual(order, ["handoff", "merge"]);
  assert.equal(w.rowsIn(OFFICE, DIV2).length, 1, "stacked once the record is durable");
  assert.equal(timers.length, 0, "nothing left queued");
});

test("wiring's claimedItemIDs gathers every source's stacks, only for the corporation asked", () => {
  const OTHER = 98000009;
  const byCorp = (map) => (corporationID) => new Set(map[corporationID] || []);
  let taker = null;
  const claimed = claimedItemIDsOf({
    corpWork: {
      centerHauls: {
        open: (corporationID) => (corporationID === CORP ? [
          // Carried lines once loaded (the line list is ignored then), less the ones moved.
          { carried: [{ itemID: 1 }, { itemID: 2 }], lines: [{ itemID: 99 }], moved: { 2: true } },
          // Not yet loaded: its lines.
          { lines: [{ itemID: 3 }] },
        ] : [{ lines: [{ itemID: 901 }] }]),
      },
      piPickups: { drawnItemIDs: byCorp({ [CORP]: [4], [OTHER]: [904] }) },
    },
    surplusSales: { claimedItemIDs: byCorp({ [CORP]: [5], [OTHER]: [905] }) },
    reprocessor: { pending: (corporationID) => (corporationID === CORP ? { itemIDs: [6, "7"] } : { itemIDs: [906] }) },
    ammoUse: { claimedItemIDs: byCorp({ [CORP]: [8], [OTHER]: [908] }) },
    projectProgress: { claimedItemIDs: byCorp({ [CORP]: [9], [OTHER]: [909] }) },
    // Read at claim time: the kit taker is built after the plans.
    kitTakerOf: () => taker,
  });
  assert.deepEqual([...claimed(CORP)].sort((a, b) => a - b), [1, 3, 4, 5, 6, 7, 8, 9]);
  taker = { heldItemIDs: byCorp({ [CORP]: [10], [OTHER]: [910] }) };
  assert.deepEqual([...claimed(CORP)].sort((a, b) => a - b), [1, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual([...claimed(OTHER)].sort((a, b) => a - b), [901, 904, 905, 906, 908, 909, 910]);
  // Sources that are off (no corp work, no sales, no projects) add nothing.
  assert.deepEqual([...claimedItemIDsOf({})(CORP)], []);
  // A source that cannot be read throws, so the drop stacks nothing.
  assert.throws(() => claimedItemIDsOf({ surplusSales: { claimedItemIDs: () => { throw new Error("unreadable"); } } })(CORP));
});

// The sale runs over a planning repo, as wiring builds them; `runs` saved first.
function saleRunsOver(planning, runs = {}) {
  const { createSaleRuns } = require("../src/_secondary/playerCorporations/market/saleRuns");
  for (const [corporationID, list] of Object.entries(runs)) {
    for (const run of list) planning.write("playerCorpPlanning", `/saleRuns/${corporationID}/${run.runID}`, { corporationID: Number(corporationID), ...run });
  }
  const noop = () => ({ success: true });
  return createSaleRuns({
    sales: { runLines: () => [], handOff: () => true },
    goods: { take: noop, memberStacks: () => [], quantityOf: () => 0, ownerOf: () => 0, move: noop, sell: noop, handBack: noop },
    wallets: { getBalance: () => 0, post: noop },
    corpWallet: { adjust: async () => ({ success: true }) },
    workTrips: { start: noop, has: () => false, handle: () => {} },
    repo: planning,
  });
}

test("claimedItemIDsOf names a sale run's office stacks until taken, and goods while they are handed back", () => {
  const OTHER = OTHER_CORP;
  const saleRuns = saleRunsOver(memoryRepo(), {
    [CORP]: [{
      runID: "r1",
      lines: [
        { stage: "planned", sourceItemID: 11, itemID: 0 },
        { stage: "taking", sourceItemID: 12, itemID: 0 },
        // Taken or carrying: the member's own stack in its hangar, not an office's.
        { stage: "taken", sourceItemID: 13, itemID: 113 },
        { stage: "carrying", sourceItemID: 16, itemID: 116 },
        { stage: "handing", sourceItemID: 14, itemID: 114 },
        { stage: "returned", sourceItemID: 15, itemID: 115 },
      ],
    }],
    [OTHER]: [{ runID: "r2", lines: [{ stage: "planned", sourceItemID: 911 }] }],
  });
  const claimed = claimedItemIDsOf({ saleRuns });
  assert.deepEqual([...claimed(CORP)].sort((a, b) => a - b), [11, 12, 114]);
  assert.deepEqual([...claimed(OTHER)], [911]);
});

test("a drop's Stack All leaves a sale run's stack be, and stacks nothing while the runs cannot be read", () => {
  const planning = memoryRepo();
  const saleRuns = saleRunsOver(planning, { [CORP]: [{ runID: "r1", lines: [{ stage: "planned", sourceItemID: 200, quantity: 10 }] }] });
  const w = world({ claimedItemIDs: claimedItemIDsOf({ saleRuns }) });
  w.row(100, { quantity: 5 });
  w.row(200, { quantity: 10 });
  const first = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "pco:salerun-test:1", items: [{ typeID: TRITANIUM, quantity: 20 }] });
  assert.equal(first.success, true);
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 25], [200, TRITANIUM, 10]], "the run's stack is neither merged away nor into");
  // The planning store fails: listRuns would answer [], the strict read throws, and nothing is stacked.
  w.row(300, { quantity: 7 });
  planning.read = () => { throw new Error("planning unreadable"); };
  const second = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "pco:salerun-test:2", items: [{ typeID: TRITANIUM, quantity: 1 }] });
  assert.equal(second.success, true, "the goods are in all the same");
  const rows = w.rowsIn(OFFICE, DIV1);
  assert.ok(rows.some(([itemID, , quantity]) => itemID === 200 && quantity === 10), "the run's stack is untouched");
  assert.ok(rows.some(([itemID]) => itemID === 300), "nothing was stacked");
  assert.deepEqual(saleRuns.listRuns(CORP), [], "the lenient read still answers []");
});

test("the hourly sweep of old drop records is bounded: 2,000 a run, the rest a minute later", () => {
  const w = world();
  const DAY = 24 * 60 * 60 * 1000;
  for (let i = 0; i < 2005; i += 1) w.repo.write(TABLE, `/hangarDrops/${CORP}:old${i}`, { itemIDs: [], atMs: 1 });
  w.repo.write(TABLE, `/hangarDrops/${CORP}:fresh`, { itemIDs: [], atMs: 14 * DAY });
  const count = () => Object.keys(w.repo.read(TABLE, "/hangarDrops").data || {}).length;
  w.state.nowMs = 15 * DAY;
  w.home.dropToHangar({ corporationID: CORP, division: 3, key: "s1", items: [{ typeID: PYERITE, quantity: 1 }] });
  assert.equal(count(), 2007 - 2000, "2,000 old records removed; 5 old, the fresh one and s1 kept");
  w.state.nowMs += 30 * 1000;
  w.home.dropToHangar({ corporationID: CORP, division: 3, key: "s2", items: [{ typeID: PYERITE, quantity: 1 }] });
  assert.equal(count(), 8, "not due again within the minute");
  w.state.nowMs += 31 * 1000;
  w.home.dropToHangar({ corporationID: CORP, division: 3, key: "s3", items: [{ typeID: PYERITE, quantity: 1 }] });
  assert.equal(count(), 4, "the rest a minute later: fresh, s1, s2, s3");
  w.state.nowMs += 2 * 60 * 1000;
  w.home.dropToHangar({ corporationID: CORP, division: 3, key: "s4", items: [{ typeID: PYERITE, quantity: 1 }] });
  assert.equal(count(), 5, "then hourly again");
});

// OPR2 (21 Nov): the deferred Stack All reads the claims when it runs and honours them all,
// the drop's own stacks included: work may have claimed a just-dropped row in between.
test("a stack claimed after the drop is not stacked by the deferred pass", () => {
  let pending = true;
  const timers = [];
  const repo = { ...memoryRepo(), handoffFence: () => (pending ? { success: true, durable: false, pending: true } : { success: true, durable: true }) };
  const w = world({ repo, setTimer: (fn, ms) => { timers.push({ fn, ms }); return timers.length; } });
  w.row(100, { quantity: 5 });
  w.store.add({ itemID: 900, typeID: TRITANIUM, quantity: 4, ownerID: CORP, locationID: 777, flagID: 5 });
  const dropped = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "haul:9", items: [{ itemID: 900 }] });
  assert.equal(dropped.success, true);
  assert.equal(w.rowsIn(OFFICE, DIV1).length, 2, "queued, not stacked");
  assert.equal(timers.length, 1);
  // A sale line (or any open work) claims the dropped row before the deferred pass.
  w.state.claimed.add(900);
  pending = false;
  timers.shift().fn();
  assert.deepEqual(w.rowsIn(OFFICE, DIV1), [[100, TRITANIUM, 5], [900, TRITANIUM, 4]], "the claimed row is neither merged away nor into");
  assert.equal(w.store.calls.merges.length, 0);
  // Unclaimed again: the division's next drop stacks it as usual.
  w.state.claimed.delete(900);
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "haul:10", items: [{ typeID: TRITANIUM, quantity: 1 }] });
  assert.equal(w.rowsIn(OFFICE, DIV1).length, 1);
});

test("stop() clears the deferred Stack All: no timer left, nothing merged later, nothing queued after", () => {
  const timers = [];
  const cleared = [];
  const repo = { ...memoryRepo(), handoffFence: () => ({ success: true, durable: false, pending: true }) };
  const w = world({ repo, setTimer: (fn, ms) => { timers.push({ fn, ms }); return `timer${timers.length}`; },
    clearTimer: (timer) => cleared.push(timer) });
  w.row(100, { quantity: 5 });
  w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k1", items: [{ typeID: TRITANIUM, quantity: 3 }] });
  assert.equal(timers.length, 1);
  w.home.stop();
  assert.deepEqual(cleared, ["timer1"], "the pending timer is cleared");
  // A timer callback that still fires (already queued by the runtime) does nothing.
  timers[0].fn();
  assert.equal(w.home.restackQueued(), 0);
  assert.equal(w.store.calls.merges.length, 0);
  // A drop after stop still lands; nothing is queued or timed for it.
  const later = w.home.dropToHangar({ corporationID: CORP, division: 1, key: "k2", items: [{ typeID: TRITANIUM, quantity: 1 }] });
  assert.equal(later.success, true);
  assert.equal(timers.length, 1);
  // wiring.start stops the previous instance's home before it builds a new one.
  const wiring = require("fs").readFileSync(require("path").join(__dirname, "../src/_secondary/playerCorporations/wiring.js"), "utf8");
  assert.ok(wiring.includes("if (activeCorpHome && typeof activeCorpHome.stop === \"function\") activeCorpHome.stop();"));
});
