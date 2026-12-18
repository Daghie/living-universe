"use strict";

require("./helpers/testEnv")();

// Item 23 follow-ups (round 5). FU-A: a receipt credit that is waiting on a durability fence when
// everyone is home RESCHEDULES the close; the op cannot close over an open receipt, because the
// only thing left that would resolve it is the next boot's orphan sweep, which hands his ore to his
// hangar under an op that meant to pay it into its gross. Harness from the r4 rows.

require("./helpers/referenceData").linkReferenceData();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOps, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));

const CORP = 98000001;
const CEO = 140000001;
const OWNER = 140000501; // a real pilot of the corp, not an attendee
const SYSTEM = 30000144;
const HOME = 30000142;
const BELT = 40009001;
const VENTURE = 32880;
const VELDSPAR = 1230;

// ---- ops harness (from the r4 rows) ----

function opsHarness({ quote = false, extra = {}, flushWallets = null } = {}) {
  let nowMs = 1_000_000;
  const rows = new Map();
  const memberRows = new Map();
  const addMember = (characterID, careerRole, typeID) => memberRows.set(characterID, {
    characterID, corporationID: CORP, careerRole, state: "active", homeSystemID: HOME, homeStationID: 60003760,
    activeHullID: `${characterID}-1`, hangar: [{ hullID: `${characterID}-1`, typeID, name: "Venture" }],
    pilot: { characterName: `Member ${characterID}` },
  });
  addMember(2129000001, "miner", VENTURE);
  addMember(2129000002, "miner", VENTURE);
  const store = {
    getOps: (id) => (rows.has(id) ? JSON.parse(JSON.stringify(rows.get(id))) : null),
    saveOps: (row) => { rows.set(row.corporationID, JSON.parse(JSON.stringify(row))); return { success: true }; },
    listOps: () => [...rows.values()].map((row) => JSON.parse(JSON.stringify(row))),
    getMember: (id) => memberRows.get(id) || null,
    ...(flushWallets ? { flushWallets } : {}),
  };
  const ladder = { miner: [{ index: 0, hullTypeID: VENTURE, modules: [{ typeID: 483, quantity: 2 }], charges: [] }] };
  const ladders = { getLadder: (role) => ladder[role] || [], listCareers: () => Object.keys(ladder) };
  const members = {
    listMembers: () => [...memberRows.values()],
    isMember: (corporationID, characterID) => memberRows.has(Number(characterID)),
    getMemberActor: () => ({ pilotSkills: [] }),
    publishMember: () => {},
  };
  const simulation = { beginOp: () => ({ success: true }), endOp: () => ({ success: true }) };
  const deposits = [];
  const home = { dropToHangar: (request) => { deposits.push(request); return { success: true, data: { officeID: 284, stationID: 60003760, flagID: 115 } }; }, releaseReceipt() {} };
  const idleMining = {
    plan: (request) => ({ success: true, data: { systemID: request.homeSystemID, beltID: request.preferBeltID, allocations: [{ entityID: 1 }], windowMs: request.windowMs } }),
    commit: (pending) => ({ success: true, data: { ore: [{ typeID: VELDSPAR, quantity: Math.round(pending.windowMs / 1000) }] } }),
  };
  const ops = createOps({
    store, members, ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    neighbours: (systemID) => (systemID === SYSTEM ? [30000143] : systemID === 30000143 ? [SYSTEM, HOME] : [30000143]),
    belts: (systemID) => (systemID === SYSTEM ? [{ itemID: BELT }] : []),
    typeVolume: () => 0.1,
    typeName: (typeID) => (typeID === VELDSPAR ? "Veldspar" : null),
    characterName: (characterID) => (characterID === OWNER ? "Ownerman" : null),
    oreValue: () => 20,
    ...(quote ? { quoteAcceptedMiningOre: async (op, lines) => lines.map((line) => ({ typeID: line.typeID, quantity: line.quantity, unitPrice: 15, source: "bid" })) } : {}),
    DeadlineQueue: require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue")).DeadlineQueue,
    simulation, home, idleMining,
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
    ...extra,
  });
  return { ops, store, deposits, advance: (ms) => { nowMs += ms; return ops.processDue(nowMs); }, rows };
}
const request = { corporationID: CORP, requestedByCharacterID: CEO };

function runOp(h) {
  const op = h.ops.create({ ...request, stagingSystemID: SYSTEM }).data.op;
  h.ops.callOp({ ...request, opID: op.opID });
  h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.equal(h.ops.getOp(CORP, op.opID).status, "running");
  return op.opID;
}

const asReport = (h, opID) => h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports.find((entry) => entry.opID === opID);

// ---- real custody service, joined the way squads.settleShare joins them (r4 rows) ----

const { createOreCustodyService, ORE_ORIGIN } = require(path.join(__dirname, "..", "src", "services", "mining", "miningOreCustody"));
const TYPES = { [VELDSPAR]: { typeID: VELDSPAR, name: "Veldspar", volume: 0.1, groupID: 462, categoryID: 25 } };
function fakeStore(seed) {
  const copy = (v) => JSON.parse(JSON.stringify(v));
  const state = seed ? copy(seed) : { ledger: null, holdingsByEntityID: {}, deliveriesByManifestID: {}, externalReceiptsByKey: {}, nextManifestSerial: 1 };
  return { state,
    saveLedger: (s) => { state.ledger = copy(s); }, saveHolding: (id, h) => { state.holdingsByEntityID[String(id)] = copy(h); },
    removeHolding: (id) => { delete state.holdingsByEntityID[String(id)]; },
    saveDelivery: (d) => { state.deliveriesByManifestID[d.manifestID] = copy(d); state.nextManifestSerial = Number(d.serial || 0) + 1; },
    removeDelivery: (id) => { delete state.deliveriesByManifestID[id]; },
    saveExternalReceipt: (k, r) => { state.externalReceiptsByKey[k] = copy(r); }, removeExternalReceipt: (k) => { delete state.externalReceiptsByKey[k]; },
    clear: () => {},
    load: () => ({ ledger: state.ledger || {}, holdingsByEntityID: copy(state.holdingsByEntityID), deliveries: Object.values(copy(state.deliveriesByManifestID)),
      externalReceipts: copy(state.externalReceiptsByKey), nextManifestSerial: state.nextManifestSerial }) };
}
function custody(store) {
  let n = 5000;
  return createOreCustodyService({ store, itemTypeRegistry: { resolveItemByTypeID: (id) => TYPES[Number(id)] || null },
    nativeNpcStore: { allocateCargoID: () => ({ success: true, data: (n += 1) }), upsertNativeCargo: () => ({ success: true }), removeNativeCargo: () => ({ success: true }) },
    logger: { info() {}, warn() {}, error() {} } });
}
// squads.settleShare, verbatim order: keyed credit, close only on success.
function sinkInto(holder, svc) {
  return (delivery) => { for (const s of delivery.externalShares || []) { const r = holder.ops.creditContributorReceipt({ ...s, lines: s.lines }); if (r && r.success === true) svc.closeExternalReceipt(s.key); } return { success: true }; };
}
const bal = (svc) => { const l = svc.getLedgerSnapshot(); assert.equal(l.minedUnits + l.externalUnits, l.deliveredUnits + l.writtenOffUnits + l.outstandingUnits, JSON.stringify(l)); return l; };

const RECEIPT_KEY = "foreign-can:78:7001:1:1";
const tick = () => new Promise((resolve) => setImmediate(resolve));

// His ore is aboard and delivered; the receipt is open at the fence.
function pickupAndDeliver(svc, opID, holder) {
  const ship = { itemID: 9001, ownerID: 4242, transient: true, nativeCargoItems: [] };
  svc.creditOre(ship, VELDSPAR, 300, { origin: ORE_ORIGIN.MINED });
  assert.equal(svc.beginExternalPickup({ key: RECEIPT_KEY, holdingID: 9001, characterID: OWNER, corporationID: CORP, opID, canID: 7001, atMs: 1, lines: [{ typeID: VELDSPAR, units: 1000 }] }).success, true);
  assert.equal(svc.commitExternalPickup(ship, RECEIPT_KEY, [{ typeID: VELDSPAR, units: 1000 }]).success, true);
  svc.setStockCredit(sinkInto(holder, svc));
  return svc.recordDelivery(svc.sealHold(ship, { nowMs: 5000, fleetID: 78 }), { nowMs: 5000, fleetID: 78 });
}

test("FU-A a credit still waiting on the fence when everyone is home reschedules the close: his ore is paid into the op gross, never the next boot's sweep", () => {
  let fenceOk = false;
  const ref = {};
  const h = opsHarness({
    extra: {
      fenceForeignOre: () => fenceOk,
      recoverForeignCans: (c, o, at, credit) => ref.svc.recoverExternalReceipts({ isOurs: (r) => String(r.opID) === String(o), credit }),
    },
  });
  const opID = runOp(h);
  const store = fakeStore(); ref.svc = custody(store);
  pickupAndDeliver(ref.svc, opID, h);
  assert.equal(ref.svc.listExternalReceipts()[0].state, "delivered", "the fence is not durable yet: his credit is owed, receipt open");
  // everyone goes home; the close pass tries his credit and the fence is still pending
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  for (let i = 0; i < 8; i++) h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.notEqual(h.ops.getOp(CORP, opID), null,
    "the close waits for the fence: an open receipt under a closed op is resolved only by the next boot's sweep");
  fenceOk = true;
  for (let i = 0; i < 4 && h.ops.getOp(CORP, opID) !== null; i++) h.advance(60 * 1000 + 1000);
  assert.equal(h.ops.getOp(CORP, opID), null, "the op closed once the fence passed");
  assert.equal(store.state.externalReceiptsByKey[RECEIPT_KEY], undefined, "his receipt closed with the credit");
  const report = asReport(h, opID);
  assert.equal(report.contributors?.length, 1, "his ore is the op's gross (a contributor row)");
  assert.equal(report.contributors[0].characterID, OWNER);
  assert.equal(report.contributors[0].ore[0].quantity, 1000, "the whole can, once");
  bal(ref.svc);
});

test("FU-B his ore returned to his hangar at close is marked returned BEFORE the grant: a crash between the grant and the receipt's removal can never also credit it to the op", async () => {
  const credited = [];
  const deposits = [];
  const grantedKeys = new Set();
  let diskAtCrash = null;
  const ref = {};
  const h = opsHarness({
    quote: true,
    extra: {
      recoverForeignCans: (c, o, at, credit) => ref.svc.recoverExternalReceipts({
        isOurs: (r) => String(r.opID) === String(o),
        credit: (r) => { const out = credit(r); if (out && out.success === true) credited.push(r.key); return out; },
        // models grantItemsToOwnerLocationIdempotent: keyed by the receipt, a replay grants nothing.
        // The durable state right here is what a crash between the grant and the receipt's
        // removal leaves on disk.
        returnToOwner: (receipt) => {
          if (!grantedKeys.has(receipt.key)) { deposits.push([receipt.characterID, receipt.key]); grantedKeys.add(receipt.key); }
          diskAtCrash = JSON.parse(JSON.stringify(store.state));
          return { success: true };
        },
      }),
    },
  });
  const opID = runOp(h);
  const store = fakeStore(); ref.svc = custody(store);
  pickupAndDeliver(ref.svc, opID, h);
  assert.equal(ref.svc.listExternalReceipts()[0].state, "delivered", "the quote is out: his credit is owed, the receipt is open");
  // everyone goes home; the close cannot quote his ore, so it goes to his hangar, once
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  let opRowBeforeClose = null;
  for (let i = 0; i < 8; i++) {
    const before = h.rows.get(CORP);
    if (before && before.ops && before.ops[opID]) opRowBeforeClose = JSON.parse(JSON.stringify(before));
    h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  }
  assert.equal(deposits.length, 1, "his ore went to his hangar at the close, once");
  assert.equal(h.ops.getOp(CORP, opID), null, "the op closed");
  // THE CRASH: the grant is durable, the receipt's removal is not, and the op row never went
  assert.ok(diskAtCrash && diskAtCrash.externalReceiptsByKey[RECEIPT_KEY], "the crash left his receipt open on disk");
  assert.ok(opRowBeforeClose && opRowBeforeClose.ops[opID], "the op row is the pre-close one");
  const store2 = fakeStore(diskAtCrash); ref.svc = custody(store2);
  ref.svc.restoreFromStore({ nowMs: 9000 });
  h.rows.set(CORP, opRowBeforeClose);
  // the quote resolves late; a credit now would pass its fence and count his ore in the op gross too
  await tick();
  h.ops.resume();
  assert.deepEqual(credited, [], "his ore is in his hangar: a late credit must never also count it in the op gross");
  assert.equal(deposits.length, 1, "the idempotent re-grant delivered nothing new");
  assert.equal(store2.state.externalReceiptsByKey[RECEIPT_KEY], undefined, "the receipt closed with the re-grant");
  bal(ref.svc);
});
