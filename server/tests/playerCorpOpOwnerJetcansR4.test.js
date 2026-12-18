"use strict";

require("./helpers/testEnv")();

// Item 23 round 4 (R5 rows: fence before credit, flush before close, prompt recovery, return at close, bounded return). Harness from the r3 probe.
// (r3 header:) Item 23 round 3 (R1-R4). Rows R1/R2 adopted from the Opus FINAL reviewer's repro (zzRvItem23Repro). Original header: the corp side. Squads (playerCorpOpSquads): a CALLED op's fleet is spawned with the
// foreign-can policy (never an idle squad's), and a delivery that carries his can's ore (externalShares)
// credits his share to him flagged as a contributor, the rest to the hauler, and the flush carries the flag. Ops (playerCorpOps): the
// flagged ore of a non-attendee is the op's ore and the report lists the pilot as a contributor with
// the exact quantity; an unflagged stranger's ore is still dropped.

require("./helpers/referenceData").linkReferenceData();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { createOpSquads } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOpSquads"));
const { createOps, UNDOCK_MS, JUMP_MS, WARP_MS } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpOps"));
const { DeadlineQueue } = require(path.join(__dirname, "..", "src", "space", "liveEvents", "deadlineQueue"));

const CORP = 98000001;
const CEO = 140000001;
const OWNER = 140000501; // a real pilot of the corp, not an attendee
const STRANGER = 140000502;
const SYSTEM = 30000144;
const HOME = 30000142;
const BELT = 40009001;
const VENTURE = 32880;
const BADGER = 648;
const VELDSPAR = 1230;

// ---- ops ----

function opsHarness({ quote = false, squads = null, extra = {}, flushWallets = null } = {}) {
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
  const home = { dropToHangar: (request) => { deposits.push(request); return { success: true, data: { officeID: 284, flagID: 115 } }; }, releaseReceipt() {} };
  const idleMining = {
    plan: (request) => ({ success: true, data: { systemID: request.homeSystemID, beltID: request.preferBeltID, allocations: [{ entityID: 1 }], windowMs: request.windowMs } }),
    commit: (pending) => ({ success: true, data: { ore: [{ typeID: VELDSPAR, quantity: Math.round(pending.windowMs / 1000) }] } }),
  };
  const ops = createOps({
    store, members, ladders,
    getCorporationRecord: (id) => (id === CORP ? { corporationID: CORP, ceoID: CEO } : null),
    DeadlineQueue, simulation, home, idleMining,
    neighbours: (systemID) => (systemID === SYSTEM ? [30000143] : systemID === 30000143 ? [SYSTEM, HOME] : [30000143]),
    belts: (systemID) => (systemID === SYSTEM ? [{ itemID: BELT }] : []),
    typeVolume: () => 0.1,
    typeName: (typeID) => (typeID === VELDSPAR ? "Veldspar" : null),
    characterName: (characterID) => (characterID === OWNER ? "Ownerman" : null),
    oreValue: () => 20,
    ...(quote ? { quoteAcceptedMiningOre: async (op, lines) => lines.map((line) => ({ typeID: line.typeID, quantity: line.quantity, unitPrice: 15, source: "bid" })) } : {}),
    ...(squads ? { squads } : {}),
    ...extra,
    now: () => nowMs, setTimer: () => null, clearTimer: () => {},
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



const tick = () => new Promise((resolve) => setImmediate(resolve));
const asReport = (h, opID) => h.ops.describe({ corporationID: CORP, characterID: CEO }).data.reports.find((entry) => entry.opID === opID);


// ===== Reviewer probe (FINAL item23 r3, Opus): real custody service + real ops, joined the way squads.settleShare joins them.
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
function harness(quote, extra2 = {}, opts = {}) {
  const ref = { svc: null };
  const h = opsHarness({ quote, ...opts, extra: { ...extra2, recoverForeignCans: (c, o, at, credit) => { const res = ref.svc.recoverExternalReceipts({ isOurs: (r) => r.opID === o, credit: (r) => { const x = credit(r); return x; } }); return res; } } });
  return { h, ref };
}
function pickupAndDeliver(svc, opID, holder) {
  const ship = { itemID: 9001, ownerID: 4242, transient: true, nativeCargoItems: [] };
  svc.creditOre(ship, VELDSPAR, 300, { origin: ORE_ORIGIN.MINED });
  assert.equal(svc.beginExternalPickup({ key: "foreign-can:78:7001:1:1", holdingID: 9001, characterID: OWNER, corporationID: CORP, opID, canID: 7001, atMs: 1, lines: [{ typeID: VELDSPAR, units: 1000 }] }).success, true);
  assert.equal(svc.commitExternalPickup(ship, "foreign-can:78:7001:1:1", [{ typeID: VELDSPAR, units: 1000 }]).success, true);
  svc.setStockCredit(sinkInto(holder, svc));
  return svc.recordDelivery(svc.sealHold(ship, { nowMs: 5000, fleetID: 78 }), { nowMs: 5000, fleetID: 78 });
}
const bal = (svc) => { const l = svc.getLedgerSnapshot(); assert.equal(l.minedUnits + l.externalUnits, l.deliveredUnits + l.writtenOffUnits + l.outstandingUnits, JSON.stringify(l)); return l; };


const receipt = (opID) => ({ key: "foreign-can:78:7001:1:1", characterID: OWNER, corporationID: CORP, opID, lines: [{ typeID: VELDSPAR, units: 1000 }] });

test("R5-1 his pickup is fenced (custody + items) BEFORE the op credits it; a fence that is not durable credits nothing", () => {
  let seenAtFence = "unset";
  let fenceOk = false;
  const ref = {};
  const h = opsHarness({ extra: { fenceForeignOre: () => { seenAtFence = ref.h.ops.getOp(CORP, ref.opID).contributors?.[OWNER] || null; return fenceOk; } } });
  ref.h = h; ref.opID = runOp(h);
  const first = h.ops.creditContributorReceipt(receipt(ref.opID));
  assert.equal(first.success, false, "fence pending: not credited");
  assert.equal(first.pending, true);
  assert.equal(h.ops.getOp(CORP, ref.opID).contributors?.[OWNER] || null, null, "nothing credited while the fence is pending");
  fenceOk = true;
  assert.equal(h.ops.creditContributorReceipt(receipt(ref.opID)).success, true);
  assert.equal(seenAtFence, null, "the fence ran before the credit reached the op row");
  assert.equal(h.ops.getOp(CORP, ref.opID).contributors[OWNER].ore[VELDSPAR], 1000);
});

test("R5-2 the credit is flushed (flushPaymentRows) before the caller may close the receipt: a failed flush is pending, never success", () => {
  let flushes = 0;
  let ok = false;
  const h = opsHarness({ flushWallets: () => { flushes += 1; return { success: ok }; } });
  const opID = runOp(h);
  const before = flushes;
  const r = h.ops.creditContributorReceipt(receipt(opID));
  assert.equal(flushes > before, true, "the credit flushed the rows");
  assert.notEqual(r.success, true, "an unflushed credit is not success (the receipt would be closed too early)");
  assert.equal(r.pending, true);
  ok = true;
  assert.equal(h.ops.creditContributorReceipt(receipt(opID)).success, true);
});

test("R5-3 a receipt recovered after restart is credited and closed at resume, not on the op's next advance", () => {
  const { h, ref } = harness(false); const opID = runOp(h);
  const store = fakeStore(); ref.svc = custody(store);
  const ship = { itemID: 9001, ownerID: 4242, transient: true, nativeCargoItems: [] };
  ref.svc.creditOre(ship, VELDSPAR, 300, { origin: ORE_ORIGIN.MINED });
  ref.svc.beginExternalPickup({ key: "foreign-can:78:7001:1:1", holdingID: 9001, characterID: OWNER, corporationID: CORP, opID, canID: 7001, atMs: 1, lines: [{ typeID: VELDSPAR, units: 1000 }] });
  ref.svc.commitExternalPickup(ship, "foreign-can:78:7001:1:1", [{ typeID: VELDSPAR, units: 1000 }]);
  const disk = JSON.parse(JSON.stringify(store.state));
  const store2 = fakeStore(disk); ref.svc = custody(store2); ref.svc.restoreFromStore({ nowMs: 9000 });
  assert.equal(h.ops.getOp(CORP, opID).contributors?.[OWNER] || null, null);
  h.ops.resume();
  assert.equal(h.ops.getOp(CORP, opID).contributors[OWNER].ore[VELDSPAR], 1000, "credited at resume");
  assert.deepEqual(store2.state.externalReceiptsByKey, {}, "receipt closed at resume");
});

test("R5-4 paid op: his credit still waiting for the quote when everyone is home -> his ore goes to his hangar at op close, receipt closed", async () => {
  const returned = [];
  const ref = {};
  const { h } = (() => {
    const hh = opsHarness({ quote: true, extra: { recoverForeignCans: (c, o, at, credit) => ref.svc.recoverExternalReceipts({
      isOurs: (r) => r.opID === o, credit,
      returnToOwner: (r, lines) => { returned.push([r.characterID, r.key, JSON.stringify(lines)]); return { success: true }; } }) } });
    return { h: hh };
  })();
  const opID = runOp(h);
  const store = fakeStore(); ref.svc = custody(store);
  const ship = { itemID: 9001, ownerID: 4242, transient: true, nativeCargoItems: [] };
  ref.svc.creditOre(ship, VELDSPAR, 300, { origin: ORE_ORIGIN.MINED });
  ref.svc.beginExternalPickup({ key: "foreign-can:78:7001:1:1", holdingID: 9001, characterID: OWNER, corporationID: CORP, opID, canID: 7001, atMs: 1, lines: [{ typeID: VELDSPAR, units: 1000 }] });
  ref.svc.commitExternalPickup(ship, "foreign-can:78:7001:1:1", [{ typeID: VELDSPAR, units: 1000 }]);
  ref.svc.setStockCredit(sinkInto(h, ref.svc));
  ref.svc.recordDelivery(ref.svc.sealHold(ship, { nowMs: 5000, fleetID: 78 }), { nowMs: 5000, fleetID: 78 });
  assert.equal(ref.svc.listExternalReceipts()[0].state, "delivered", "the quote is out: receipt open");
  assert.equal(h.ops.recall({ ...request, opID }).success, true);
  // no tick() between advances: the quote never resolves before the op closes
  for (let i = 0; i < 8; i++) h.advance(UNDOCK_MS + 2 * JUMP_MS + WARP_MS);
  assert.deepEqual(returned.map((r) => [r[0], r[1]]), [[OWNER, "foreign-can:78:7001:1:1"]], "returned to him at close");
  assert.deepEqual(store.state.externalReceiptsByKey, {}, "receipt closed");
});

test("R5-5 returnForeignOre: a grant that keeps failing is bounded, logged as an alert, then given up (never pending forever)", () => {
  const itemStore = require(path.join(__dirname, "..", "src", "services", "inventory", "itemStore"));
  const characterState = require(path.join(__dirname, "..", "src", "services", "character", "characterState"));
  const logger = require(path.join(__dirname, "..", "src", "utils", "logger"));
  const { returnForeignOre } = require(path.join(__dirname, "..", "src", "services", "mining", "miningNpcOperations"));
  const saved = { idem: itemStore.grantItemsToOwnerLocationIdempotent, rec: characterState.getCharacterRecord, err: logger.error };
  const alerts = [];
  itemStore.grantItemsToOwnerLocationIdempotent = () => ({ success: false });
  characterState.getCharacterRecord = () => ({ stationID: 60003760 });
  logger.error = (m) => { alerts.push(String(m)); };
  try {
    const lines = [{ typeID: VELDSPAR, units: 1000 }];
    let last = null; let calls = 0;
    for (; calls < 100; calls++) { last = returnForeignOre(OWNER, lines, "foreign-can:bounded"); if (last.pending !== true) break; }
    assert.ok(calls > 1 && calls < 100, `retried, then gave up within a bounded number of tries (${calls})`);
    assert.equal(last.errorMsg, "OWNER_HANGAR_GRANT_FAILED");
    assert.equal(last.success, false);
    assert.equal(last.pending === true, false);
    assert.equal(alerts.some((m) => m.includes("ALERT")), true, "alert logged");
  } finally {
    itemStore.grantItemsToOwnerLocationIdempotent = saved.idem; characterState.getCharacterRecord = saved.rec; logger.error = saved.err;
  }
});
