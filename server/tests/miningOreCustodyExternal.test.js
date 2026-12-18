"use strict";

// Item 23, custody half: ore a hauler takes from a member pilot's OWN can (never mined by the fleet)
// rides in its hold as EXTERNAL ore, is credited to him at delivery, and survives a crash exactly once.
// mined + external == delivered + written off + outstanding at every step. "Restart" = a second service
// over the same fake store rows (as miningOreCustody.test.js does).

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const { createOreCustodyService, ORE_ORIGIN } = require(path.join(__dirname, "..", "src", "services", "mining", "miningOreCustody"));

const VELDSPAR = 1_230;
const TYPES = { [VELDSPAR]: { typeID: VELDSPAR, name: "Veldspar", volume: 0.1, groupID: 462, categoryID: 25 } };
const OWNER = 140000501;
const CORP = 98000001;
const OP = `${CORP}-1`;

function fakeStore() {
  const state = { ledger: null, holdingsByEntityID: {}, deliveriesByManifestID: {}, externalReceiptsByKey: {}, nextManifestSerial: 1 };
  const copy = (value) => JSON.parse(JSON.stringify(value));
  return {
    state,
    saveLedger: (snapshot) => { state.ledger = copy(snapshot); },
    saveHolding: (id, holdings) => { state.holdingsByEntityID[String(id)] = copy(holdings); },
    removeHolding: (id) => { delete state.holdingsByEntityID[String(id)]; },
    saveDelivery: (delivery) => { state.deliveriesByManifestID[delivery.manifestID] = copy(delivery); state.nextManifestSerial = Number(delivery.serial || 0) + 1; },
    removeDelivery: (id) => { delete state.deliveriesByManifestID[id]; },
    saveExternalReceipt: (key, receipt) => { state.externalReceiptsByKey[key] = copy(receipt); },
    removeExternalReceipt: (key) => { delete state.externalReceiptsByKey[key]; },
    clear: () => {},
    load: () => ({
      ledger: state.ledger || {},
      holdingsByEntityID: copy(state.holdingsByEntityID),
      deliveries: Object.values(copy(state.deliveriesByManifestID)),
      externalReceipts: copy(state.externalReceiptsByKey),
      nextManifestSerial: state.nextManifestSerial,
    }),
  };
}

function service(store) {
  let nextCargoID = 5_000;
  return createOreCustodyService({
    store,
    itemTypeRegistry: { resolveItemByTypeID: (id) => TYPES[Number(id)] || null },
    nativeNpcStore: {
      allocateCargoID: () => ({ success: true, data: (nextCargoID += 1) }),
      upsertNativeCargo: () => ({ success: true }),
      removeNativeCargo: () => ({ success: true }),
    },
    logger: { info() {}, warn() {}, error() {} },
  });
}

const hauler = () => ({ itemID: 9_001, ownerID: 4_242, transient: true, nativeCargoItems: [] });
const receipt = (extra = {}) => ({
  key: "foreign-can:5151:7001:1:1", holdingID: 9_001, characterID: OWNER, corporationID: CORP, opID: OP,
  canID: 7_001, atMs: 1_000, lines: [{ typeID: VELDSPAR, units: 1_000 }], ...extra,
});
function balanced(svc) {
  const l = svc.getLedgerSnapshot();
  assert.equal(l.minedUnits + l.externalUnits, l.deliveredUnits + l.writtenOffUnits + l.outstandingUnits, JSON.stringify(l));
  return l;
}

test("a pickup is a durable receipt BEFORE the can is touched, then the hold holds the ore as external", () => {
  const store = fakeStore();
  const svc = service(store);
  const ship = hauler();
  assert.equal(svc.beginExternalPickup(receipt()).success, true);
  assert.equal(store.state.externalReceiptsByKey["foreign-can:5151:7001:1:1"].state, "pickup", "durable before the can is read");
  const done = svc.commitExternalPickup(ship, "foreign-can:5151:7001:1:1", [{ typeID: VELDSPAR, units: 1_000 }]);
  assert.equal(done.success, true);
  assert.equal(svc.getOreSummary(ship).quantity, 1_000, "ore is in the hauler's hold");
  assert.deepEqual(svc.getEntityHoldings(9_001), { [VELDSPAR]: 1_000 });
  const l = balanced(svc);
  assert.equal(l.minedUnits, 0, "not mined by the fleet");
  assert.equal(l.externalUnits, 1_000);
  assert.equal(l.outstandingUnits, 1_000);
  assert.equal(store.state.externalReceiptsByKey["foreign-can:5151:7001:1:1"].state, "held");
});

test("delivery carries his share, closes the receipt with it, and the ledger settles once", () => {
  const store = fakeStore();
  const svc = service(store);
  const ship = hauler();
  svc.creditOre(ship, VELDSPAR, 300, { origin: ORE_ORIGIN.MINED }); // the op's own ore in the same hold
  svc.beginExternalPickup(receipt());
  svc.commitExternalPickup(ship, "foreign-can:5151:7001:1:1", [{ typeID: VELDSPAR, units: 1_000 }]);
  let seen = null;
  svc.setStockCredit((delivery) => { seen = JSON.parse(JSON.stringify(delivery)); return { success: true }; });
  const manifest = svc.sealHold(ship, { nowMs: 5_000, fleetID: 5151, sourceKind: "managed_recall" });
  assert.equal(manifest.totalUnits, 1_300);
  const result = svc.recordDelivery(manifest, { nowMs: 5_000, fleetID: 5151 });
  assert.equal(result.success, true);
  assert.deepEqual(seen.externalShares.map((s) => [s.characterID, s.opID, s.lines]), [[OWNER, OP, [{ typeID: VELDSPAR, units: 1_000 }]]]);
  assert.equal(svc.listExternalReceipts()[0].state, "delivered", "receipt stays open until the op's credit is durable (R4)");
  assert.equal(svc.closeExternalReceipt("foreign-can:5151:7001:1:1"), true);
  assert.deepEqual(svc.listExternalReceipts(), []);
  assert.deepEqual(store.state.externalReceiptsByKey, {});
  const l = balanced(svc);
  assert.equal(l.outstandingUnits, 0);
  assert.equal(l.deliveredUnits, 1_300);
  // The same delivery replayed is recognised: shares are not produced twice.
  const again = svc.recordDelivery(manifest, { nowMs: 5_000, fleetID: 5151 });
  assert.equal(again.idempotent, true);
});

test("crash after pickup, before delivery: the ore is recovered and credited to him exactly once", () => {
  const store = fakeStore();
  const first = service(store);
  first.beginExternalPickup(receipt());
  first.commitExternalPickup(hauler(), "foreign-can:5151:7001:1:1", [{ typeID: VELDSPAR, units: 1_000 }]);

  const second = service(store); // restart
  const restored = second.restoreFromStore({ nowMs: 9_000 });
  assert.equal(restored.writtenOffUnits, 0, "the dead hold's external ore is NOT written off");
  assert.equal(second.listExternalReceipts()[0].state, "recovered");
  const credits = [];
  const credit = (r) => { credits.push(r); return { success: true }; };
  const pass = second.recoverExternalReceipts({ credit, isOurs: (r) => r.opID === OP });
  assert.equal(pass.credited, 1);
  assert.deepEqual(credits[0].lines, [{ typeID: VELDSPAR, units: 1_000 }]);
  assert.equal(credits[0].characterID, OWNER);
  const l = balanced(second);
  assert.equal(l.outstandingUnits, 0);
  assert.deepEqual(second.listExternalReceipts(), []);
  // A third boot finds nothing to credit again.
  const third = service(store);
  third.restoreFromStore({ nowMs: 10_000 });
  assert.equal(third.recoverExternalReceipts({ credit, isOurs: () => true }).credited, 0);
  assert.equal(credits.length, 1);
});

test("crash after the delivery was saved but before the receipt state was written: the receipt is 'delivered' (credit owed), ledger not moved again", () => {
  const store = fakeStore();
  const svc = service(store);
  const ship = hauler();
  svc.beginExternalPickup(receipt());
  svc.commitExternalPickup(ship, "foreign-can:5151:7001:1:1", [{ typeID: VELDSPAR, units: 1_000 }]);
  svc.setStockCredit(() => ({ success: true }));
  const delivered = svc.recordDelivery(svc.sealHold(ship, { nowMs: 5_000, fleetID: 5151 }), { nowMs: 5_000, fleetID: 5151 });
  assert.equal(delivered.success, true);
  // The crash: the receipt row is still on disk although the delivery that carried it was saved.
  store.state.externalReceiptsByKey["foreign-can:5151:7001:1:1"] = { ...receipt(), state: "held" };
  const after = service(store);
  const ledgerBefore = JSON.stringify(after.restoreFromStore({ nowMs: 9_000 }));
  assert.equal(after.listExternalReceipts()[0].state, "delivered");
  const pass = after.recoverExternalReceipts({ credit: () => ({ success: true }), isOurs: () => true });
  assert.equal(pass.credited, 1);
  balanced(after);
  assert.equal(after.getLedgerSnapshot().deliveredUnits, 1_000, "delivered counted once");
  assert.deepEqual(store.state.externalReceiptsByKey, {});
  assert.ok(ledgerBefore);
});

test("crash between the durable receipt and the can read: nothing moved, the receipt is dropped", () => {
  const store = fakeStore();
  const first = service(store);
  first.beginExternalPickup(receipt());
  const second = service(store);
  second.restoreFromStore({ nowMs: 9_000 });
  const credits = [];
  const pass = second.recoverExternalReceipts({
    credit: (r) => { credits.push(r); return { success: true }; },
    canRemaining: () => ({ [VELDSPAR]: 1_000 }), // the can still has all of it
  });
  assert.equal(pass.dropped, 1);
  assert.equal(credits.length, 0);
  assert.equal(balanced(second).externalUnits, 0);
});

test("crash between the can read and the hold credit: the ore that left the can is credited to him once", () => {
  const store = fakeStore();
  const first = service(store);
  first.beginExternalPickup(receipt());
  const second = service(store);
  second.restoreFromStore({ nowMs: 9_000 });
  const credits = [];
  const pass = second.recoverExternalReceipts({
    credit: (r) => { credits.push(r); return { success: true }; },
    canRemaining: () => ({ [VELDSPAR]: 400 }), // 600 of 1,000 had left the can
  });
  assert.equal(pass.credited, 1);
  assert.deepEqual(credits[0].lines, [{ typeID: VELDSPAR, units: 600 }]);
  const l = balanced(second);
  assert.equal(l.externalUnits, 600);
  assert.equal(l.deliveredUnits, 600);
  assert.equal(l.outstandingUnits, 0);
});

test("an op that is gone writes the ore off, logged; a refused credit stays pending and is never lost", () => {
  const store = fakeStore();
  const first = service(store);
  first.beginExternalPickup(receipt());
  first.commitExternalPickup(hauler(), "foreign-can:5151:7001:1:1", [{ typeID: VELDSPAR, units: 1_000 }]);
  const second = service(store);
  second.restoreFromStore({ nowMs: 9_000 });
  assert.equal(second.recoverExternalReceipts({ credit: () => ({ success: false, pending: true }) }).pending, 1);
  assert.equal(second.listExternalReceipts().length, 1, "still waiting");
  const gone = second.recoverExternalReceipts({ credit: () => ({ success: false, terminal: true, errorMsg: "OP_GONE" }) });
  assert.equal(gone.writtenOff, 1);
  const l = balanced(second);
  assert.equal(l.writtenOffUnits, 1_000);
  assert.equal(l.outstandingUnits, 0);
});

test("an op that is gone at restart RETURNS his ore to his hangar (ledger delivered, not written off); a hangar that cannot take it yet stays pending", () => {
  const store = fakeStore();
  const first = service(store);
  first.beginExternalPickup(receipt());
  first.commitExternalPickup(hauler(), "foreign-can:5151:7001:1:1", [{ typeID: VELDSPAR, units: 1_000 }]);
  const second = service(store);
  second.restoreFromStore({ nowMs: 9_000 });
  const gone = () => ({ success: false, terminal: true, errorMsg: "OP_GONE" });
  const back = [];
  assert.equal(second.recoverExternalReceipts({ credit: gone, returnToOwner: () => ({ success: false, pending: true }) }).pending, 1);
  assert.equal(second.listExternalReceipts().length, 1, "kept until the hangar takes it");
  const pass = second.recoverExternalReceipts({ credit: gone, returnToOwner: (r, lines) => { back.push([r.characterID, lines]); return { success: true }; } });
  assert.equal(pass.returned, 1);
  assert.equal(pass.writtenOff, 0);
  assert.deepEqual(back, [[OWNER, [{ typeID: VELDSPAR, units: 1_000 }]]]);
  const l = balanced(second);
  assert.equal(l.writtenOffUnits, 0, "not written off");
  assert.equal(l.deliveredUnits, 1_000);
  assert.equal(l.outstandingUnits, 0);
  assert.deepEqual(store.state.externalReceiptsByKey, {});
  // A later boot returns nothing a second time.
  const third = service(store);
  third.restoreFromStore({ nowMs: 10_000 });
  assert.equal(third.recoverExternalReceipts({ credit: gone, returnToOwner: () => { throw new Error("returned twice"); } }).returned, 0);
});

test("a hauler lost with its hold takes the receipt with it (written off once, never credited)", () => {
  const store = fakeStore();
  const svc = service(store);
  const ship = hauler();
  svc.beginExternalPickup(receipt());
  svc.commitExternalPickup(ship, "foreign-can:5151:7001:1:1", [{ typeID: VELDSPAR, units: 1_000 }]);
  svc.writeOffEntityHold(9_001, "entity_lost");
  assert.deepEqual(svc.listExternalReceipts(), []);
  const l = balanced(svc);
  assert.equal(l.writtenOffUnits, 1_000);
  assert.equal(l.outstandingUnits, 0);
});

test("a pickup that took nothing leaves no receipt and no ledger entry", () => {
  const store = fakeStore();
  const svc = service(store);
  svc.beginExternalPickup(receipt());
  const done = svc.commitExternalPickup(hauler(), "foreign-can:5151:7001:1:1", []);
  assert.equal(done.success, true);
  assert.deepEqual(svc.listExternalReceipts(), []);
  assert.equal(balanced(svc).externalUnits, 0);
});

// ---- R4 / R3 (round 3) ----
test("R4 the delivery leaves the receipt OPEN ('delivered', ledger settled); a crash before his credit re-credits it at restart exactly once; closing it ends it", () => {
  const store = fakeStore();
  const svc = service(store);
  const ship = hauler();
  svc.beginExternalPickup(receipt());
  svc.commitExternalPickup(ship, "foreign-can:5151:7001:1:1", [{ typeID: VELDSPAR, units: 1_000 }]);
  svc.setStockCredit(() => ({ success: true }));
  const delivered = svc.recordDelivery(svc.sealHold(ship, { nowMs: 5_000, fleetID: 5151 }), { nowMs: 5_000, fleetID: 5151 });
  assert.equal(delivered.success, true);
  assert.equal(svc.listExternalReceipts()[0].state, "delivered", "still owed to him");
  assert.equal(store.state.externalReceiptsByKey["foreign-can:5151:7001:1:1"].state, "delivered", "durable");
  const before = balanced(svc);
  // crash here: the op never credited it
  const after = service(store);
  after.restoreFromStore({ nowMs: 9_000 });
  assert.equal(after.listExternalReceipts()[0].state, "delivered");
  const credits = [];
  const pass = after.recoverExternalReceipts({ credit: (r) => { credits.push(r.key); return { success: true }; }, isOurs: (r) => r.opID === OP });
  assert.equal(pass.credited, 1);
  assert.deepEqual(credits, ["foreign-can:5151:7001:1:1"]);
  const l = balanced(after);
  assert.equal(l.deliveredUnits, before.deliveredUnits, "the ledger does not move twice");
  assert.deepEqual(store.state.externalReceiptsByKey, {});
  // closing after the credit
  const again = service(store);
  again.beginExternalPickup(receipt({ key: "k2", canID: 7_002 }));
  assert.equal(again.closeExternalReceipt("k2"), true);
  assert.equal(again.closeExternalReceipt("k2"), false);
});

// ---- FU-b fix (item 23 follow-up (b)): the 'returned' mark freezes WHAT is being granted ----
test("FU-b a 'pickup' receipt returned on a retry grants only what left the can (never the receipt's full lines)", () => {
  const store = fakeStore();
  const svc = service(store);
  assert.equal(svc.beginExternalPickup(receipt()).success, true);
  const grants = [];
  const opts = {
    canRemaining: () => ({ [VELDSPAR]: 600 }), // 600 never left his can
    credit: () => ({ success: false, terminal: true, errorMsg: "OP_GONE" }),
    returnToOwner: (r, lines) => { grants.push(lines.reduce((sum, line) => sum + line.units, 0)); return grants.length === 1 ? { success: false, pending: true } : { success: true }; },
  };
  assert.equal(svc.recoverExternalReceipts(opts).pending, 1, "the hangar write is not ready: the receipt is marked returned and kept");
  const marked = store.state.externalReceiptsByKey["foreign-can:5151:7001:1:1"];
  assert.equal(marked.state, "returned");
  assert.deepEqual(marked.returned.lines, [{ typeID: VELDSPAR, units: 400 }], "the mark froze what is being granted, not the can's 1000");
  const pass = svc.recoverExternalReceipts(opts); // retry
  assert.equal(pass.returned, 1);
  assert.deepEqual(grants, [400, 400], "both tries grant the 400 that left the can; the 600 is still in his can");
  const l = balanced(svc);
  assert.equal(l.deliveredUnits, 400, "the ledger closes the granted 400, never the receipt's full 1000");
  assert.equal(l.writtenOffUnits, 0);
  assert.deepEqual(store.state.externalReceiptsByKey, {});
});

test("FU-b crash after the 'returned' mark: a later boot re-grants exactly the returned amount, once, and closes the receipt", () => {
  const store = fakeStore();
  const first = service(store);
  assert.equal(first.beginExternalPickup(receipt()).success, true);
  const grants = [];
  const opts = {
    canRemaining: () => ({ [VELDSPAR]: 600 }), // 600 never left his can
    credit: () => ({ success: false, terminal: true, errorMsg: "OP_GONE" }),
    returnToOwner: (r, lines) => { grants.push(lines.reduce((sum, line) => sum + line.units, 0)); return grants.length === 1 ? { success: false, pending: true } : { success: true }; },
  };
  assert.equal(first.recoverExternalReceipts(opts).pending, 1, "the grant failed once: the mark is on disk, the receipt open");
  // crash: the receipt's removal never happened; a later boot retries the idempotent grant
  const second = service(store);
  second.restoreFromStore({ nowMs: 9_000 });
  const pass = second.recoverExternalReceipts(opts);
  assert.equal(pass.returned, 1);
  assert.deepEqual(grants, [400, 400], "the boot's retry grants the 400 that left the can, never the can's full 1000");
  const l = balanced(second);
  assert.equal(l.deliveredUnits, 400, "delivered is the returned amount, once");
  assert.equal(l.writtenOffUnits, 0);
  assert.deepEqual(store.state.externalReceiptsByKey, {});
});
