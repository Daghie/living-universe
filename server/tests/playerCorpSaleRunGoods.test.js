"use strict";

require("./helpers/testEnv")();

// The eve.js calls of a sale run (wiring's buildSaleRunGoods): the take into
// the member's hangar, the pilot's sale and the hand-back into the office
// division, through a stand-in session docked at the station; and the drop
// back without one for a member that left the corp.

const test = require("node:test");
const assert = require("node:assert/strict");

const coreBridge = require("../src/_secondary/playerCorporations/coreBridge");
const { buildSaleRunGoods } = require("../src/_secondary/playerCorporations/wiring");

const CORP = 98000001;
const MEMBER = 9000001;
const STATION = 60000001;
const SALE_STATION = 60000013;
const OFFICE = 90000200;
const DIVISION = 116;
const TYPE = 90000011;
const HANGAR = 4;

function world() {
  const items = new Map([[90000101, { itemID: 90000101, typeID: TYPE, quantity: 1_000, ownerID: CORP, locationID: OFFICE, flagID: DIVISION, singleton: 0 }]]);
  const calls = [];
  let next = 90001000;
  const session = (characterID, stationID) => ({ characterID, stationid: stationID, currentBoundObjectID: null });
  const bound = new Map(); // oid -> locationID
  const invbroker = {
    callMethod: async (method, args, sess, kwargs) => {
      calls.push({ method, args, characterID: sess.characterID, stationID: sess.stationid, kwargs, boundTo: sess.currentBoundObjectID });
      if (method === "GetInventoryFromId") {
        const oid = `oid-${args[0]}`;
        bound.set(oid, args[0]);
        return { value: { value: [oid] } };
      }
      if (method === "Add") {
        const [itemID] = args;
        const stack = items.get(itemID);
        const into = bound.get(sess.currentBoundObjectID);
        const take = Number(kwargs.qty) || stack.quantity;
        let row = stack;
        if (take < stack.quantity) {
          stack.quantity -= take;
          row = { ...stack, itemID: next++, quantity: take };
          items.set(row.itemID, row);
        }
        // Into a station hangar: the session's pilot owns it; into an office: the corp does.
        if (into === OFFICE) Object.assign(row, { ownerID: CORP, locationID: OFFICE, flagID: kwargs.flag });
        else Object.assign(row, { ownerID: sess.characterID, locationID: into, flagID: kwargs.flag });
        return row.itemID;
      }
      throw new Error(`unexpected ${method}`);
    },
  };
  const sells = [];
  const marketProxy = {
    Handle_PlaceMultiSellOrder: async ([orders, useCorp], sess) => {
      sells.push({ orders, useCorp, characterID: sess.characterID, stationID: sess.stationid });
      return true;
    },
  };
  coreBridge.setServiceManager({ lookup: (name) => ({ invbroker, marketProxy }[name] || null) });
  const standIn = {
    rolesFor: ({ hangarFlags }) => BigInt(hangarFlags[0] || 0),
    sessionFor: (characterID, { stationID }) => (state.members.has(characterID)
      ? { success: true, data: { session: session(characterID, stationID) } }
      : { success: false, errorMsg: "STANDIN_NOT_A_MEMBER" }),
  };
  const drops = [];
  // answers: what dropToHangar says instead, one per call.
  const answers = [];
  const home = {
    dropToHangar: (request) => {
      drops.push(request);
      if (answers.length) return answers.shift();
      const [entry] = request.items;
      Object.assign(items.get(entry.itemID), { ownerID: request.corporationID, locationID: request.officeID, flagID: request.flagID });
      return { success: true, data: { itemIDs: [entry.itemID], officeID: request.officeID, flagID: request.flagID } };
    },
  };
  const engine = {
    itemStore: {
      findItemById: (itemID) => items.get(itemID) || null,
      listContainerItems: (ownerID, locationID, flagID) => [...items.values()].filter((row) => row.ownerID === ownerID && row.locationID === locationID && row.flagID === flagID),
      moveItemToLocationIdempotent: (itemID, locationID, flagID) => {
        Object.assign(items.get(itemID), { locationID, flagID });
        return { success: true };
      },
    },
    corporationRuntimeState: { getCorporationOffices: (id) => (id === CORP ? [{ officeID: OFFICE, stationID: STATION }] : []) },
  };
  const state = { members: new Set([MEMBER]) };
  const goods = buildSaleRunGoods({ engine, standIn, home });
  return { goods, items, calls, sells, drops, state, answers };
}

test.after(() => coreBridge.setServiceManager(null));

test("take, sell and hand back: the member's hangar, sold as the pilot, back into the division the corp owns", async () => {
  const w = world();
  const taken = await w.goods.take({ memberID: MEMBER, itemID: 90000101, quantity: 600, stationID: STATION, flagID: DIVISION });
  assert.equal(taken.success, true);
  const mine = w.items.get(taken.itemID);
  assert.deepEqual([mine.ownerID, mine.locationID, mine.flagID, mine.quantity], [MEMBER, STATION, HANGAR, 600], "the member's own, in its hangar");
  assert.deepEqual([w.items.get(90000101).ownerID, w.items.get(90000101).quantity], [CORP, 400], "the rest stays the corp's");
  const add = w.calls.find((call) => call.method === "Add");
  assert.deepEqual([add.characterID, add.stationID, add.kwargs.flag, add.kwargs.qty], [MEMBER, STATION, HANGAR, 600], "through the member's own session, docked there");
  assert.deepEqual(w.goods.memberStacks(MEMBER, STATION), [{ itemID: taken.itemID, typeID: TYPE, quantity: 600 }]);
  // The keyed move to the sale station (trips carry nothing), then the pilot's sale.
  w.goods.move({ itemID: taken.itemID, stationID: SALE_STATION, key: "playerCorp:salerun:test:0:out" });
  const sold = await w.goods.sell({ memberID: MEMBER, itemID: taken.itemID, typeID: TYPE, quantity: 600, price: 90, stationID: SALE_STATION });
  assert.deepEqual(sold, { success: true, data: { answered: true } });
  assert.deepEqual([w.sells[0].useCorp, w.sells[0].characterID, w.sells[0].stationID], [false, MEMBER, SALE_STATION], "the pilot's own sale, not the corp's");
  assert.deepEqual(w.sells[0].orders[0], { typeID: TYPE, itemID: taken.itemID, stationID: SALE_STATION, price: 90, quantity: 600 });
  // Home again: handed back into the division it came from.
  w.goods.move({ itemID: taken.itemID, stationID: STATION, key: "playerCorp:salerun:test:0:back" });
  const back = await w.goods.handBack({ corporationID: CORP, memberID: MEMBER, itemID: taken.itemID, quantity: 600, stationID: STATION, flagID: DIVISION });
  assert.equal(back.success, true);
  const home = w.items.get(back.itemID);
  assert.deepEqual([home.ownerID, home.locationID, home.flagID], [CORP, OFFICE, DIVISION]);
  assert.deepEqual(w.drops, [], "no drop while the member has a session");
});

test("a member that left the corp: no session, so the hand-back fails and the drop back puts the goods in the division", async () => {
  const w = world();
  const taken = await w.goods.take({ memberID: MEMBER, itemID: 90000101, quantity: 1_000, stationID: STATION, flagID: DIVISION });
  w.state.members.delete(MEMBER);
  const refused = await w.goods.handBack({ corporationID: CORP, memberID: MEMBER, itemID: taken.itemID, quantity: 1_000, stationID: STATION, flagID: DIVISION });
  assert.equal(refused.success, false);
  assert.match(refused.errorMsg, /STANDIN_NOT_A_MEMBER/);
  const back = w.goods.dropBack({ corporationID: CORP, itemID: taken.itemID, quantity: 1_000, stationID: STATION, flagID: DIVISION, key: "playerCorp:salerun:test:0:drop" });
  assert.deepEqual(back, { success: true, itemID: taken.itemID });
  assert.deepEqual([w.drops[0].officeID, w.drops[0].flagID, w.drops[0].key, w.drops[0].items[0].receiptKey],
    [OFFICE, DIVISION, "playerCorp:salerun:test:0:drop", "playerCorp:playerCorp:salerun:test:0:drop"]);
  const row = w.items.get(taken.itemID);
  assert.deepEqual([row.ownerID, row.locationID, row.flagID], [CORP, OFFICE, DIVISION]);
  // No office at that station: refused, nothing moved.
  assert.equal(w.goods.dropBack({ corporationID: CORP, itemID: taken.itemID, quantity: 1, stationID: SALE_STATION, flagID: DIVISION, key: "k" }).errorMsg, "NO_OFFICE_AT_STATION");
});

test("LU: the drop back says ambiguous when the drop's outcome is unknown, and definite for a receipt mismatch or a plain refusal", async () => {
  const w = world();
  const taken = await w.goods.take({ memberID: MEMBER, itemID: 90000101, quantity: 1_000, stationID: STATION, flagID: DIVISION });
  const request = { corporationID: CORP, itemID: taken.itemID, quantity: 1_000, stationID: STATION, flagID: DIVISION, key: "playerCorp:salerun:test:0:drop" };
  w.answers.push({ success: false, ambiguous: true, errorMsg: "PLAYER_CORP_DROP_RECORD_UNREADABLE", cause: "ITEM_NOT_FOUND" });
  assert.deepEqual(w.goods.dropBack(request), { success: false, errorMsg: "PLAYER_CORP_DROP_RECORD_UNREADABLE", ambiguous: true });
  // The same key used for another move answers so on every retry: definite.
  w.answers.push({ success: false, ambiguous: true, errorMsg: "IDEMPOTENCY_RECEIPT_MISMATCH" });
  assert.deepEqual(w.goods.dropBack(request), { success: false, errorMsg: "IDEMPOTENCY_RECEIPT_MISMATCH", ambiguous: false });
  w.answers.push({ success: false, ambiguous: false, errorMsg: "ITEM_NOT_FOUND" });
  assert.deepEqual(w.goods.dropBack(request), { success: false, errorMsg: "ITEM_NOT_FOUND", ambiguous: false });
});
