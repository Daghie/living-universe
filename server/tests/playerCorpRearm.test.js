"use strict";

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createKitTaker } = require("../src/_secondary/playerCorporations/ships/kitTaker");
const { createMemberShips } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");
const { DeadlineQueue } = require("../src/space/liveEvents/deadlineQueue");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { registerKitWork } = require("../src/_secondary/playerCorporations/playerCorpMemberShips");

const CORP = 98000001, CHAR = 2129000009, STATION = 60003760, OFFICE = 22;
const clone = value => structuredClone(value);
const hull = { hullID: `${CHAR}-2`, itemID: 1001, typeID: 602, rungID: "combat_1", source: "issued" };
const member = { characterID: CHAR, corporationID: CORP, careerRole: "combat", state: "active",
  homeStationID: STATION, homeSystemID: 30000142, activeHullID: hull.hullID, hangar: [hull], shipOrder: null };
const rung = { index: 0, rungID: "combat_1", hullTypeID: 602, hullName: "Kestrel", requirements: [],
  fit: { fittingID: 2 }, modules: [{ typeID: 499, quantity: 3 }],
  charges: [{ typeID: 210, moduleTypeIDs: [499], quantityPerModule: 160 }], cargo: [{ typeID: 210, quantity: 480 }] };
const fitting = { fittingID: 2, shipTypeID: 602, fitData: [[499, 27, 1], [499, 28, 1], [499, 29, 1], [210, 5, 480]] };

// Pure inventory-owner boundary. Runtime/domain behavior is the actual kit taker
// and member queue; later tests use the real durable inventory owner as well.
function fixture() {
  const items = new Map([
    [1001, { itemID: 1001, typeID: 602, categoryID: 6, ownerID: CHAR, locationID: STATION, flagID: 4, singleton: 1 }],
    ...[27, 28, 29].map((flagID, i) => [1002 + i, { itemID: 1002 + i, typeID: 499, categoryID: 7,
      ownerID: CHAR, locationID: 1001, flagID, singleton: 1, moduleState: { online: true } }]),
    [1100, { itemID: 1100, typeID: 210, categoryID: 8, ownerID: CORP, locationID: OFFICE, flagID: 118,
      singleton: 0, stacksize: 480, volume: 0.015 }],
  ]);
  const receipts = new Map();
  const state = { commits: 0, nextID: 1200, durable: true, flush: true, refuse: false, race: false, pruneDurable: true, pruneRefuse: false, pruned: [],
    statusFault: null, fences: 0 };
  const store = {
    findItemById: id => clone(items.get(id) || null),
    listContainerItems: (owner, location, flag) => [...items.values()].filter(row =>
      (owner === null || owner === row.ownerID) && location === row.locationID && (flag === null || flag === row.flagID)).map(clone),
    updateInventoryItemsAtomic(ids, updater) { for (const id of ids) items.set(id, updater(clone(items.get(id)))); return { success: true }; },
    getIdempotentGrantReceipt(key, options = {}) {
      if (!options.persistedOnly && options.requireDurable !== false) state.fences++;
      if (state.statusFault === "cache-uncertain" && options.requireDurable === false) return { success: false, ambiguous: true };
      if (state.statusFault === "sql-read" && options.persistedOnly) return { success: false };
      const data = receipts.get(key);
      if (options.persistedOnly && !state.durable) return { success: true, found: false, durable: false };
      const detached = clone(data);
      if (state.statusFault === "sql-receipt" && options.persistedOnly && detached) detached.fingerprint = { bad: true };
      return { success: true, found: !!data, durable: state.durable, data: detached };
    },
    pruneIdempotentGrantReceipts(predicate, options) {
      if (state.pruneRefuse) return { success: false, durable: false };
      for (const key of options.receiptKeys) { const receipt = receipts.get(key); if (receipt && predicate(clone(receipt))) { receipts.delete(key); state.pruned.push(key); } }
      return { success: true, durable: state.pruneDurable };
    },
    exchangeInventoryItemStacksIdempotent(requests, outputs, options) {
      const prior = receipts.get(options.receiptKey);
      if (prior) return { success: true, durable: state.durable, duplicate: true, data: clone(prior) };
      if (state.race) { state.race = false; items.delete(1100); }
      if (state.refuse) return { success: false, durable: false, errorMsg: "TEST_WRITE_REFUSED" };
      for (const request of requests) {
        const item = items.get(request.itemID);
        if (!item || item.ownerID !== request.expectedOwnerID || item.locationID !== request.expectedLocationID ||
            item.flagID !== request.expectedFlagID || item.typeID !== request.expectedTypeID ||
            item.stacksize !== request.expectedQuantity || item.stacksize < request.quantity) return { success: false, errorMsg: "ITEM_CUSTODY_CHANGED" };
      }
      for (const request of requests) { const item = items.get(request.itemID); item.stacksize -= request.quantity; if (!item.stacksize) items.delete(item.itemID); }
      for (const output of outputs) { const itemID = state.nextID++; items.set(itemID, { ...output, itemID, categoryID: 8, singleton: 0, stacksize: output.quantity, volume: 0.015 }); }
      state.commits++;
      const receipt = { schemaVersion: 3, receiptKey: options.receiptKey, operation: "exchange-inventory-item-stacks", state: "completed", fingerprint: clone(options.fingerprint) };
      receipts.set(options.receiptKey, receipt);
      return { success: true, durable: state.durable, data: clone(receipt) };
    },
  };
  const makeTaker = (overrides = {}) => createKitTaker({
    standIn: {}, services: {}, itemStore: () => store, getOffice: () => ({ officeID: OFFICE, stationID: STATION }),
    getRung: () => rung, getFitting: () => fitting, assetsFlag: () => 117, consumablesFlag: () => 118,
    rearmLimits: () => ({ cargoCapacity: 400, chargeCompatibility: () => ({ accepted: true, maximumQuantity: 40, capacity: { status: "authoritative" } }) }),
    flushItems: () => ({ success: true, durable: state.flush }),
    readRearmPlan: () => ({ success: true, data: { issuedRearm: state.statusFault === "sql-plan" ? {} : clone(items.get(1001).issuedRearm) } }),
    ...overrides,
  });
  const onHull = () => [...items.values()].filter(row => row.locationID === 1001 && row.categoryID === 8);
  return { items, receipts, state, store, makeTaker, onHull };
}

test("same approved issued hull is replenished to its saved finite load without replacing modules or paying an expense", () => {
  const f = fixture(), taker = f.makeTaker();
  const before = [1001, 1002, 1003, 1004].map(id => clone(f.items.get(id)));
  assert.equal(taker.rearmIssuedHull(member, hull).success, true);
  assert.equal(f.onHull().reduce((sum, row) => sum + row.stacksize, 0), 480);
  assert.deepEqual(f.onHull().filter(row => row.flagID !== 5).map(row => row.stacksize), [40, 40, 40]);
  assert.equal(f.items.has(1100), false);
  assert.deepEqual([1001, 1002, 1003, 1004].map(id => { const row = clone(f.items.get(id)); delete row.issuedRearm; return row; }), before);
  assert.equal(taker.rearmIssuedHull(member, hull).success, true);
  assert.equal(f.state.commits, 1);
});

function queueFixture(f, row = clone(member)) {
  const data = new Map();
  const repo = { read: (table, key) => ({ success: true, data: clone(data.get(key) || Object.fromEntries(
    [...data].filter(([path]) => path.startsWith(key + "/")).map(([path, value]) => [path.slice(key.length + 1), value]))) }),
    write: (table, key, value) => { data.set(key, clone(value)); return { success: true }; },
    remove: (table, key) => { data.delete(key); return { success: true }; } };
  const ledger = createMemberLedger({ repo, table: "test", now: () => 5000 });
  const queue = createWorkQueue({ repo, table: "test", ledger, now: () => 5000,
    members: () => [{ memberID: CHAR, career: "combat", docked: !row.movement, homeStationID: STATION, skills: {} }] });
  const taker = f.makeTaker();
  const ships = createMemberShips({
    store: { getMember: () => clone(row), listMembers: () => [clone(row)], saveMember: () => ({ success: true }) },
    ladders: { getLadder: () => [rung], listCareers: () => ["combat"] }, training: { requirementsMet: () => true },
    wallets: {}, home: { resolve: () => ({ stationID: STATION, solarSystemID: 30000142 }) }, projectSkills: () => ({}), publish: () => {},
    DeadlineQueue, setTimer: () => 0, clearTimer: () => {}, takeKit: () => {}, canTakeKits: () => true,
    rearmStatus: (row, ship, options) => taker.rearmStatus(row, ship, options), rearmIssuedHull: (row, ship) => taker.rearmIssuedHull(row, ship),
    ledger, queue: () => queue,
  });
  const producer = registerKitWork(queue, ships);
  return { ships, ledger, queue, row, pass: async () => { queue.settle(CORP); producer.tick(CORP); return queue.dispatch(CORP); } };
}

test("an already-issued docked replacement is offered through the existing kit queue without a career upgrade", async () => {
  const f = fixture(), { ships, pass, ledger } = queueFixture(f);
  const orders = ships.kitOrders(CORP);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].payload.kind, "rearm");
  assert.equal(orders[0].payload.hullID, hull.hullID);
  assert.equal(member.shipOrder, null);
  await pass(); await pass();
  assert.equal(f.onHull().reduce((sum, row) => sum + row.stacksize, 0), 480);
  assert.equal(ledger.holder(CORP, CHAR), null);
  assert.equal(ships.kitOrders(CORP).length, 0);
});

test("100 available rounds load now, release the kit hold, and later stock supplies only the remaining380", async () => {
  const f = fixture(); f.items.get(1100).stacksize = 100;
  const q = queueFixture(f);
  await q.pass(); await q.pass();
  assert.equal(f.onHull().reduce((sum, row) => sum + row.stacksize, 0), 100);
  assert.equal(q.ledger.holder(CORP, CHAR), null);
  assert.equal(q.ships.kitOrders(CORP).length, 1);
  assert.match(q.ships.kitFit(CORP, q.ships.kitOrders(CORP)[0], q.row).blocked, /380 ammunition rounds/);
  f.items.set(1101, { itemID: 1101, typeID: 210, categoryID: 8, ownerID: CORP, locationID: OFFICE,
    flagID: 118, singleton: 0, stacksize: 500, volume: 0.015 });
  await q.pass(); await q.pass();
  assert.equal(f.onHull().reduce((sum, row) => sum + row.stacksize, 0), 480);
  assert.equal(f.items.get(1101).stacksize, 120);
  assert.equal(f.state.commits, 2);
  assert.equal(q.ledger.holder(CORP, CHAR), null);
});

test("existing200 unspent rounds require only280 new rounds, and retain all three original launchers", () => {
  const f = fixture();
  for (const [index, flagID] of [27, 28, 29, 5].entries()) f.items.set(1300 + index, {
    itemID: 1300 + index, typeID: 210, categoryID: 8, ownerID: CHAR, locationID: 1001, flagID,
    singleton: 0, stacksize: flagID === 5 ? 80 : 40, volume: 0.015 });
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).success, true);
  assert.equal(f.onHull().reduce((sum, row) => sum + row.stacksize, 0), 480);
  assert.equal(f.items.get(1100).stacksize, 200);
  assert.deepEqual([1002, 1003, 1004].map(id => f.items.get(id).typeID), [499, 499, 499]);
});

test("zero stock waits without a transfer or a perpetual kit ledger hold", async () => {
  const f = fixture(); f.items.delete(1100);
  const q = queueFixture(f); await q.pass();
  assert.equal(f.state.commits, 0); assert.equal(f.items.get(1001).issuedRearm, undefined);
  assert.equal(q.ledger.holder(CORP, CHAR), null);
  assert.deepEqual(f.makeTaker().rearmStatus(member, hull).data, { needed: true, ready: false,
    missing: [{ typeID: 210, quantity: 480 }], reason: "PLAYER_CORP_REARM_STOCK_SHORT" });
  assert.equal(q.ships.kitOrders(CORP).length, 1, "existing Work Queue keeps the shortage visible");
});

test("lost acknowledgment keeps the original plan and ledger hold; a fresh owner completes without a second draw", async () => {
  const f = fixture(); f.state.durable = false;
  const q = queueFixture(f); await q.pass();
  const key = f.items.get(1001).issuedRearm.key;
  assert.equal(f.state.commits, 1); assert.equal(q.ledger.holder(CORP, CHAR).kind, "kit");
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).pending, true);
  assert.equal(f.items.get(1001).issuedRearm.key, key); assert.equal(f.state.commits, 1);
  f.state.durable = true; await q.pass();
  assert.equal(q.ledger.holder(CORP, CHAR), null); assert.equal(f.state.commits, 1);
});

test("a refused inventory write retries only the saved plan, and a refused plan fence spends nothing", () => {
  const f = fixture(); f.state.flush = false;
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).pending, true);
  const key = f.items.get(1001).issuedRearm.key;
  assert.equal(f.state.commits, 0); assert.equal(f.items.get(1100).stacksize, 480);
  f.state.flush = true; f.state.refuse = true;
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).pending, true);
  assert.equal(f.state.commits, 0);
  f.state.refuse = false;
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).success, true);
  assert.equal(f.items.get(1001).issuedRearm.key, key); assert.equal(f.state.commits, 1);
});

test("a genuine competing stock consumer wins safely; new stock is used only by a new untouched plan", () => {
  const f = fixture(); f.state.race = true;
  const result = f.makeTaker().rearmIssuedHull(member, hull);
  assert.equal(result.errorMsg, "PLAYER_CORP_REARM_STOCK_CHANGED"); assert.equal(f.state.commits, 0);
  assert.equal(f.onHull().length, 0);
  f.items.set(1101, { itemID: 1101, typeID: 210, categoryID: 8, ownerID: CORP, locationID: OFFICE,
    flagID: 118, singleton: 0, stacksize: 480, volume: 0.015 });
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).success, true);
  assert.equal(f.state.commits, 1);
});

test("the existing nested Consumables office owner is supported", () => {
  const f = fixture();
  f.items.set(1099, { itemID: 1099, typeID: 9999, categoryID: 12, ownerID: CORP, locationID: OFFICE, flagID: 118, singleton: 1 });
  Object.assign(f.items.get(1100), { locationID: 1099, flagID: 5 });
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).success, true);
  assert.equal(f.onHull().reduce((sum, row) => sum + row.stacksize, 0), 480);
});

test("a malformed saved transfer cannot mint extra ammunition", () => {
  const f = fixture(); f.state.flush = false;
  f.makeTaker().rearmIssuedHull(member, hull);
  f.items.get(1001).issuedRearm.fingerprint.outputs[0].quantity++;
  f.state.flush = true;
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).errorMsg, "PLAYER_CORP_REARM_PLAN_INVALID");
  assert.equal(f.state.commits, 0);
});

test("busy, travelling and changed-hull queue payloads never refill a hull behind another owner", async () => {
  const f = fixture(), q = queueFixture(f);
  const order = q.ships.kitOrders(CORP)[0];
  q.row.movement = { kind: "podded", arrivesAtMs: 9000 };
  assert.equal(q.ships.kitOrders(CORP).length, 0);
  assert.ok(q.ships.kitFit(CORP, order, q.row).blocked);
  delete q.row.movement;
  q.ledger.claim(CORP, CHAR, { kind: "op", ref: "op:other" });
  assert.equal(q.ships.kitOrders(CORP).length, 0);
  assert.equal(f.state.commits, 0);
});

test("malformed pending marker stays quarantined across repeated real ledger reconciliation", async () => {
  const f = fixture(); f.state.flush = false;
  const q = queueFixture(f); await q.pass();
  assert.equal(q.ledger.holder(CORP, CHAR).kind, "kit");
  f.items.get(1001).issuedRearm = { version: 999, original: "unknown persisted intent" };
  q.ledger.reconcile(CORP); q.ledger.reconcile(CORP); await q.pass();
  assert.equal(q.ledger.holder(CORP, CHAR).kind, "kit");
  assert.equal(f.state.commits, 0);
});

test("unknown fallback capacity, changed output custody and over-target conserved plans are refused", () => {
  const f = fixture();
  const unknown = f.makeTaker({ rearmLimits: () => ({ cargoCapacity: 400,
    chargeCompatibility: () => ({ accepted: true, maximumQuantity: 1, capacity: { status: "single-unit-fallback" } }) }) });
  assert.equal(unknown.rearmIssuedHull(member, hull).success, false); assert.equal(f.state.commits, 0);
  f.items.get(1100).stacksize = 1000; f.state.flush = false;
  f.makeTaker().rearmIssuedHull(member, hull);
  const plan = f.items.get(1001).issuedRearm;
  plan.fingerprint.requests[0].quantity++;
  plan.fingerprint.outputs.at(-1).quantity++;
  f.state.flush = true;
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).errorMsg, "PLAYER_CORP_REARM_PLAN_INVALID");
  assert.equal(f.state.commits, 0);
  plan.fingerprint.outputs[0].locationID++;
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).errorMsg, "PLAYER_CORP_REARM_PLAN_INVALID");
});

test("ready hulls and the pending-only ledger lookup never walk office stock", () => {
  const f = fixture(); f.makeTaker().rearmIssuedHull(member, hull);
  const list = f.store.listContainerItems;
  let officeReads = 0;
  f.store.listContainerItems = (owner, location, flag) => { if (location === OFFICE || location === STATION) officeReads++; return list(owner, location, flag); };
  for (let index = 0; index < 100; index++) assert.equal(f.makeTaker().rearmStatus(member, hull).data.needed, false);
  delete f.items.get(1001).issuedRearm;
  for (let index = 0; index < 100; index++) assert.equal(f.makeTaker().rearmStatus(member, hull, { pendingOnly: true }).data.pending, false);
  assert.equal(officeReads, 0);
});

test("a completed transfer permits ordinary later refit or relocation, while an unresolved original fit remains fenced", () => {
  const f = fixture(); f.makeTaker().rearmIssuedHull(member, hull);
  const oldKey = f.items.get(1001).issuedRearm.key;
  f.items.set(1101, { itemID: 1101, typeID: 210, categoryID: 8, ownerID: CORP, locationID: OFFICE,
    flagID: 118, singleton: 0, stacksize: 120, volume: 0.015 });
  const nextFit = { ...fitting, fittingID: 3, fitData: [...fitting.fitData.slice(0, 3), [210, 5, 600]] };
  const next = f.makeTaker({ getRung: () => ({ ...rung, fit: { fittingID: 3 }, cargo: [{ typeID: 210, quantity: 600 }] }), getFitting: () => nextFit });
  assert.equal(next.rearmIssuedHull(member, hull).success, true);
  assert.equal(f.onHull().reduce((sum, row) => sum + row.stacksize, 0), 600);
  assert.notEqual(f.items.get(1001).issuedRearm.key, oldKey);
  const moved = { ...member, homeStationID: STATION + 1 };
  f.items.get(1001).locationID = moved.homeStationID;
  const relocated = f.makeTaker({ getOffice: () => ({ officeID: OFFICE, stationID: moved.homeStationID }) });
  assert.equal(relocated.rearmStatus(moved, hull, { pendingOnly: true }).data.pending, false);
  assert.equal(relocated.rearmStatus(moved, hull).success, true);
  const held = fixture(); held.state.flush = false; held.makeTaker().rearmIssuedHull(member, hull);
  const changed = held.makeTaker({ getRung: () => ({ ...rung, fit: { fittingID: 3 } }), getFitting: () => nextFit });
  assert.equal(changed.rearmIssuedHull(member, hull).pending, true);
  assert.equal(held.state.commits, 0);
});

test("changing the active hull cannot orphan an unresolved original inventory acknowledgment", async () => {
  const f = fixture(); f.state.durable = false;
  const q = queueFixture(f); await q.pass();
  q.row.activeHullID = "another-ship";
  q.ledger.reconcile(CORP); q.ledger.reconcile(CORP);
  assert.equal(q.ledger.holder(CORP, CHAR).kind, "kit");
  f.state.durable = true; await q.pass();
  assert.equal(q.ledger.holder(CORP, CHAR), null);
  assert.equal(f.state.commits, 1);
});

test("an unknown retirement acknowledgment keeps one previous key and forbids a third UUID until its durable retry", () => {
  const f = fixture(); f.items.get(1100).stacksize = 100;
  f.makeTaker().rearmIssuedHull(member, hull);
  const original = f.items.get(1001).issuedRearm.key;
  f.items.set(1101, { itemID: 1101, typeID: 210, categoryID: 8, ownerID: CORP, locationID: OFFICE,
    flagID: 118, singleton: 0, stacksize: 380, volume: 0.015 });
  f.receipts.set("unrelated-legacy", { schemaVersion: 2, receiptKey: "unrelated-legacy", state: "completed" });
  f.state.pruneDurable = false;
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).pending, true);
  const current = f.items.get(1001).issuedRearm.key;
  assert.notEqual(current, original); assert.equal(f.items.get(1001).issuedRearm.previousKey, original);
  for (let i = 0; i < 3; i++) {
    assert.equal(f.makeTaker().rearmIssuedHull(member, hull).pending, true);
    assert.equal(f.items.get(1001).issuedRearm.key, current);
  }
  assert.equal(f.state.commits, 1); assert.equal(f.items.get(1101).stacksize, 380);
  f.state.pruneDurable = true;
  assert.equal(f.makeTaker().rearmIssuedHull(member, hull).success, true);
  assert.equal(f.items.get(1001).issuedRearm.previousKey, undefined);
  assert.equal(f.receipts.has(original), false); assert.equal(f.receipts.has(current), true);
  assert.equal(f.receipts.has("unrelated-legacy"), true); assert.equal(f.state.commits, 2);
  assert.deepEqual(f.state.pruned, [original]);
});

test("retirement never prunes the current key, an unknown family, a legacy receipt or a malformed reference", () => {
  for (const change of ["current-key", "legacy-reference", "old-schema", "old-family"]) {
    const f = fixture(); f.items.get(1100).stacksize = 100;
    f.makeTaker().rearmIssuedHull(member, hull);
    const oldKey = f.items.get(1001).issuedRearm.key;
    f.items.set(1101, { itemID: 1101, typeID: 210, categoryID: 8, ownerID: CORP, locationID: OFFICE,
      flagID: 118, singleton: 0, stacksize: 380, volume: 0.015 });
    f.state.flush = false;
    f.makeTaker().rearmIssuedHull(member, hull);
    const plan = f.items.get(1001).issuedRearm;
    if (change === "current-key") plan.previousKey = plan.key;
    if (change === "legacy-reference") plan.previousKey = "unrelated-legacy";
    if (change === "old-schema") f.receipts.get(oldKey).schemaVersion = 2;
    if (change === "old-family") f.receipts.get(oldKey).fingerprint.kind = "different-domain";
    f.state.flush = true;
    assert.equal(f.makeTaker().rearmIssuedHull(member, hull).pending, true, change);
    assert.equal(f.receipts.has(oldKey), true, change);
    assert.equal(f.state.commits, 1, change); assert.deepEqual(f.state.pruned, [], change);
  }
});

test("queue status uses no durability fence and holds on selected-SQL, plan or cache uncertainty", () => {
  const f = fixture(); f.makeTaker().rearmIssuedHull(member, hull);
  f.state.fences = 0;
  for (const statusFault of [null, "cache-uncertain", "sql-read", "sql-receipt", "sql-plan"]) {
    f.state.statusFault = statusFault;
    const status = f.makeTaker().rearmStatus(member, hull, { pendingOnly: true });
    assert.equal(status.data?.pending ?? status.pending, statusFault !== null, String(statusFault));
  }
  assert.equal(f.state.fences, 0);
  assert.equal(f.state.commits, 1);
});
