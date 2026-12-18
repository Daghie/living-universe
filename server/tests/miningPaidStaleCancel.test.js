"use strict";

// go1q 77c (6 Dec 2026): a PAID corp extraction that 77 dropped as stale (its intent's fence
// timed out and another writer moved the rock row before it settled) is a cancelled tombstone.
// The slot stayed phase 'paid' with that cancelled receipt, so after a restart the squad rearm
// replayed the same extraction: commit() found its own tombstone and answered duplicate-cancelled,
// miningRuntime staged the cancelled row as a live custody proof (data.cargo is still on the
// record), and acknowledge could never verify it (not 'completed'). The result was
// entity.corpPendingExtraction for good: admitPaidCorpMining refused the hull with
// CORP_MINING_MIRROR_PENDING, the tick parked it in corpRepeatAwaitingCustody, and the op handoff
// stayed pending with no ore ever delivered.
//
// The rows below drive the real journal, the real runtime cycle and the real native store:
//   row 1: paid admission -> intent flush timeout -> rock rewritten -> restart (the slot carries
//          the dead process instance and the journal's memory is gone) -> boot reconcile drops
//          the intent as cancelled -> rearm replay -> the cycle must NOT stage the cancelled
//          proof, the slot must close as extracted with no ore, a fresh admission must be
//          accepted, and the next cycle grants and debits exactly ten, once;
//   row 2: a zero-ore slot closed from a cancelled receipt (what survives a second restart) must
//          be a terminal with nothing to deliver, not PAID_MINING_COMPLETION_UNCONFIRMED.
//
// Red on 4bf0944a7: row 1 leaves the slot 'paid' and sets corpPendingExtraction, and the fresh
// admission answers CORP_MINING_MIRROR_PENDING; row 2 answers PAID_MINING_COMPLETION_UNCONFIRMED.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const store = require("../src/gameStore");
const nativeStore = require("../src/space/npc/nativeNpcStore");
const commits = require("../src/services/mining/miningCargoCommits");
const miningRuntime = require("../src/services/mining/miningRuntime");
const npcCargo = require("../src/services/mining/npcMiningCargo");
const { createTableRepository } = require("../src/gameStore/tableRepository");

const TABLE = "miningCargoCommits";
const COMPANY = 98_000_001;
const OP = `${COMPANY}-7001`;
const CHARACTER = 9_000_101;
const SHIP = 9_400_101;
const ISSUED_HULL = 1_990_101;
const MODULE = 9_400_102;
const ISSUED_MODULE = 9_400_103;
const MODULE_TYPE = 17_912;
const MODULE_FLAG = 27;
const ROCK = 6_000_101;
const SYSTEM = 30000162;
const ORE = 1_230;
const BELT = 40_000_001;
const DURATION = 180_000;
const CHARGE = 15;
const CAPACITOR = 200;
const T0 = 1_800_000_000_000;
const T1 = T0 + DURATION;
const T2 = T0 + 400_000; // past the admitted interval, so a fresh extraction may start
const DEAD_INSTANCE = "00000000-0000-4000-8000-000000000000";

const repo = () => createTableRepository("service:mining");
const holdKey = () => npcCargo.corpMiningHoldKey(OP, CHARACTER, ISSUED_HULL);

function rockState(remaining) {
  return { entityID: ROCK, beltID: BELT, yieldTypeID: ORE, yieldKind: "ore",
    unitVolume: 0.1, originalQuantity: 1_000_000, remainingQuantity: remaining, lastCargoCommit: null };
}

function writeRockRow(remaining) {
  const repository = repo();
  repository.ensureTable("miningRuntimeState");
  assert.equal(repository.write("miningRuntimeState", `/systems/${SYSTEM}/entities/${ROCK}`,
    rockState(remaining)).success, true);
  assert.equal(repository.flushTableSync("miningRuntimeState", { caller: "go1q77c.rock" }).success, true);
}

function readRockRow() {
  const result = repo().read("miningRuntimeState", `/systems/${SYSTEM}/entities/${ROCK}`);
  return result.success ? result.data : null;
}

function buildScene(remaining) {
  const rock = { itemID: ROCK, kind: "asteroid", typeID: ORE, systemID: SYSTEM,
    position: { x: 0, y: 0, z: 0 }, radius: 0 };
  return {
    systemID: SYSTEM,
    staticEntities: [],
    getEntityByID: (id) => (Number(id) === ROCK ? rock : null),
    getTargetsForEntity: () => [ROCK],
    getEntitySurfaceDistance: () => 0,
    removeStaticEntity() {},
    _miningRuntimeState: { version: 1, persistedByEntityID: {}, byEntityID: new Map([[ROCK, rockState(remaining)]]) },
  };
}

function buildEntity() {
  const entity = { itemID: SHIP, kind: "ship", typeID: 17_478, systemID: SYSTEM,
    nativeNpc: true, ownerID: CHARACTER, characterID: CHARACTER,
    position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 },
    activeModuleEffects: new Map() };
  entity.corpIssuedMiningHull = { opID: OP, characterID: CHARACTER, itemID: ISSUED_HULL,
    moduleBindings: [{ itemID: ISSUED_MODULE, projectionID: MODULE, typeID: MODULE_TYPE, flagID: MODULE_FLAG }] };
  return entity;
}

function preparedCycle(cycleBoundaryMs) {
  return {
    moduleItem: { itemID: MODULE, typeID: MODULE_TYPE, flagID: MODULE_FLAG, online: true, moduleState: { online: true } },
    snapshot: { family: "ore", moduleID: MODULE, moduleTypeID: MODULE_TYPE, durationMs: DURATION,
      miningAmountM3: 1, wasteVolumeMultiplier: 0.35, wasteProbability: 0, critChance: 0, critQuantityMultiplier: 0 },
    cycleBoundaryMs,
  };
}

function runCycle(scene, entity, cycleBoundaryMs, paid) {
  const effectState = { moduleID: MODULE, targetID: ROCK, miningEffect: true, durationMs: DURATION, chargeTypeID: 0 };
  if (paid) effectState.corpPaidMining = paid;
  return miningRuntime.executeMiningCycle(scene, entity, effectState, cycleBoundaryMs,
    { preparedCycle: preparedCycle(cycleBoundaryMs) });
}

// Only the journal's own fence is injected: the intent write (caller "mining.cargoCommitNpc" for a paid/non-player commit,
// go1q 77b split it from the player "mining.cargoCommit") times out once, while admissions and the ride-along native cargo
// flushes run for real.
function injectCargoFlush(t) {
  const original = store.flushTableSync;
  const control = { failNextCommit: true };
  store.flushTableSync = (table, options) => {
    if (table === TABLE && options?.caller === "mining.cargoCommitNpc" && control.failNextCommit) {
      control.failNextCommit = false;
      return { success: false, errorMsg: "FLUSH_ERROR", flushed: false, busy: true, timedOut: true };
    }
    return original(table, options);
  };
  t.after(() => { store.flushTableSync = original; });
  return control;
}

function readScope(opID = OP) {
  const result = repo().read(TABLE, `/paid-corp:${opID}`);
  return result.success ? result.data : {};
}

function readSlot(moduleID = ISSUED_MODULE, opID = OP) {
  return readScope(opID)[String(moduleID)] || null;
}

function writeSlot(slot, moduleID = ISSUED_MODULE, opID = OP) {
  const repository = repo();
  assert.equal(repository.write(TABLE, `/paid-corp:${opID}/${moduleID}`, slot).success, true);
  assert.equal(repository.flushTableSync(TABLE, { caller: "go1q77c.slot" }).success, true);
}

function cargoRows() {
  return nativeStore.listNativeCargoForEntity(SHIP).filter(row => !row.moduleID);
}

test("a stale-dropped paid extraction closes as extracted with no ore and the hull admits again", { skip }, (t) => {
  assert.equal(nativeStore.upsertNativeEntity({ entityID: SHIP, systemID: SYSTEM, ownerID: CHARACTER,
    operatorKind: "industrial_hireling" }).success, true);
  writeRockRow(1_000_000);
  const scene = buildScene(1_000_000);
  const entity = buildEntity();
  injectCargoFlush(t);

  // 1. A paid extraction is admitted; the fence of its cargo intent times out.
  const admission = commits.admitPaidCorpMining({ entity, moduleID: MODULE, systemID: SYSTEM,
    targetID: ROCK, now: T0, durationMs: DURATION, capacitorBefore: CAPACITOR, chargeGJ: CHARGE });
  assert.equal(admission.success, true, JSON.stringify(admission));
  const extractionKey = admission.data.saved.extractionKey;
  const first = runCycle(scene, entity, T0 + DURATION, admission.data);
  assert.equal(first.success, false, "the cycle cannot claim its ore while the intent's fence is pending");
  assert.equal(first.stopReason, "cargo", JSON.stringify(first));
  assert.equal(commits.listRecords()[extractionKey]?.status, "pending", "the intent is kept, not reverted");
  assert.equal(cargoRows().length, 0, "nothing is granted while the intent is pending");
  assert.equal(readRockRow()?.remainingQuantity, 1_000_000, "nothing is debited while the intent is pending");

  // 2. Between cycles another writer moves the rock row the intent was written against.
  writeRockRow(999_990);
  scene._miningRuntimeState.byEntityID.set(ROCK, rockState(999_990));

  // 3. Restart. The slot was saved by the dead process instance, and the journal's in-memory
  //    pending index, unsure markers and boot flag are gone with that process.
  assert.equal(readSlot()?.ownerInstanceID, nativeStore.miningCargoOwnerInstanceID,
    "the live instance owns the admitted slot before the restart");
  writeSlot({ ...readSlot(), ownerInstanceID: DEAD_INSTANCE });
  delete require.cache[require.resolve("../src/services/mining/miningCargoCommits")];
  const journal = require("../src/services/mining/miningCargoCommits");

  // 4. Boot rearm reads the prior slot; that read reconciles the pending intent to a stale drop.
  const prior = journal.readPriorCorpMining(OP);
  assert.equal(prior.success, true, JSON.stringify(prior));
  assert.equal(prior.data.length, 1, "the paid slot survives the restart as prior work");
  assert.equal(journal.listRecords()[extractionKey]?.status, "cancelled", "the stale intent is dropped as cancelled");
  assert.equal(cargoRows().length, 0, "the dropped intent grants no ore");
  assert.equal(readRockRow()?.remainingQuantity, 999_990, "the dropped intent debits no rock");

  // 5. The squad rearm replays the same extraction under the new process instance.
  entity.corpPaidMiningReplay = new Map([[MODULE, prior.data[0]]]);
  const replayAdmission = journal.admitPaidCorpMining({ entity, moduleID: MODULE, systemID: SYSTEM,
    targetID: ROCK, now: T1, durationMs: DURATION, capacitorBefore: CAPACITOR - CHARGE, chargeGJ: CHARGE });
  delete entity.corpPaidMiningReplay;
  assert.equal(replayAdmission.success, true, JSON.stringify(replayAdmission));
  assert.equal(replayAdmission.data.replay, true);
  assert.equal(replayAdmission.data.saved.extractionKey, extractionKey, "the resumed cycle owns the same receipt");
  assert.equal(journal.commitPaidCorpRearm(OP, [{ saved: replayAdmission.data.saved, prior: replayAdmission.data.prior,
    pth: replayAdmission.data.pth, replay: true }]).success, true);

  // 6. The resumed cycle settles its own cancelled tombstone: duplicate, no grant, no debit.
  const replayCycle = runCycle(scene, entity, T1 + DURATION, replayAdmission.data);
  assert.equal(replayCycle.success, true, JSON.stringify(replayCycle));
  assert.equal(replayCycle.data?.duplicate, true, "the replay settles the same receipt, not a second extraction");
  assert.equal(entity.corpPendingExtraction, undefined, "a cancelled receipt is never staged as a live custody proof");
  const closed = readSlot();
  assert.equal(closed?.phase, "extracted", "the stale-dropped slot closes as extracted with no ore");
  assert.equal(closed?.remainingMs, 0);
  assert.equal(cargoRows().length, 0, "the cancelled extraction still grants no ore");
  assert.equal(readRockRow()?.remainingQuantity, 999_990, "and still debits no rock");
  assert.equal(journal.listRecords()[extractionKey]?.status, "cancelled", "the tombstone stays cancelled, not settled twice");

  // 7. The hull admits a fresh extraction: a cancelled receipt is a zero-ore terminal, not
  //    PAID_MINING_COMPLETION_PENDING (base answers CORP_MINING_MIRROR_PENDING from step 6).
  const fresh = journal.admitPaidCorpMining({ entity, moduleID: MODULE, systemID: SYSTEM, targetID: ROCK,
    now: T2, durationMs: DURATION, capacitorBefore: CAPACITOR, chargeGJ: CHARGE });
  assert.equal(fresh.success, true, JSON.stringify(fresh));
  assert.notEqual(fresh.data.saved.extractionKey, extractionKey, "the new admission is a new paid extraction");

  // 8. That cycle is the only one that pays: ten units and ten units of rock, once.
  const next = runCycle(scene, entity, T2 + DURATION, fresh.data);
  assert.equal(next.success, true, JSON.stringify(next));
  const rows = cargoRows();
  assert.equal(rows.length, 1, "exactly one cargo line for the hull");
  assert.equal(rows[0].quantity, 10, "the stale ten are not paid twice: only the new cycle's ten land");
  assert.equal(rows[0].corpMiningHold, holdKey(), "the ore sits in this op's mining hold");
  assert.equal(readRockRow()?.remainingQuantity, 999_980, "one debit of ten; the cancelled ten never land");
  const done = readSlot();
  assert.equal(done?.extractionKey, fresh.data.saved.extractionKey);
  assert.equal(done?.phase, "extracted");
});

test("a zero-ore slot closed from a cancelled receipt is a terminal, not an unconfirmed completion", () => {
  // The shape finishPaidCorpMining writes when a stale-dropped paid receipt closes its slot.
  // After the next restart the slot belongs to a dead instance, which is how completedMiningHolds
  // (and the op handoff behind it) meets it.
  const OP2 = `${COMPANY}-7002`;
  const MODULE2 = 9_400_202;
  const ROCK2 = 6_000_201;
  const SHIP2 = 9_400_201;
  const extractionKey = `corp-paid:${OP2}:${MODULE2}:${DEAD_INSTANCE}:${T0}`;
  writeSlot({ phase: "extracted", opID: OP2, characterID: 9_000_201, issuedHullID: 1_990_201,
    issuedModuleID: MODULE2, moduleTypeID: MODULE_TYPE, moduleFlagID: MODULE_FLAG,
    entityID: SHIP2, projectedModuleID: MODULE2, ownerInstanceID: DEAD_INSTANCE,
    systemID: SYSTEM, targetID: ROCK2, admittedAtMs: T0, durationMs: DURATION,
    extractionKey, elapsedMs: DURATION, remainingMs: 0, chargeGJ: CHARGE, capacitorGJ: CAPACITOR - CHARGE,
    pose: { position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 } } },
  MODULE2, OP2);
  const repository = repo();
  repository.ensureTable(TABLE);
  assert.equal(repository.write(TABLE, `/${extractionKey}`, { status: "cancelled", commandID: extractionKey,
    actorID: SHIP2, resourceID: ROCK2, systemID: SYSTEM, transferred: 10, mined: 10, wasted: 0, critical: 0,
    cargo: { commandID: extractionKey } }).success, true);
  assert.equal(repository.flushTableSync(TABLE, { caller: "go1q77c.tombstone" }).success, true);

  const holds = commits.completedMiningHolds(COMPANY, OP2);
  assert.equal(holds.success, true, JSON.stringify(holds));
  assert.deepEqual(holds.data, [], "a zero-ore slot delivers nothing; it is not a missing completion proof");
});
