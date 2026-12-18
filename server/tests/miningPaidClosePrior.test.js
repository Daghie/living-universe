"use strict";

// Ops 15-16 release (18 Dec 2026): a mining op that is recalled/returning while a laser cycle was mid-way at a server stop
// holds a prior-boot 'paid' slot. The only finisher of that slot is the squad rearm, which never spawns a hull for a
// returning op, so recoverCorpHandoffs answered PLAYER_CORP_PAID_MINING_RECOVERY_PENDING for ever (a deadlock).
// closePriorPaidCorpMining closes such a slot with the journal's own cancelled tombstone (no ore was granted, no rock was
// debited mid-cycle) and completedMiningHolds({ includeDropped }) then hands the retained hull ore of an all-dropped hold
// to the existing cold handoff.
//
// Red on 09c04a9c1: closePriorPaidCorpMining does not exist (rows 1-4 throw) and the all-dropped hold is skipped (row 5).

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;

const nativeStore = require("../src/space/npc/nativeNpcStore");
const commits = require("../src/services/mining/miningCargoCommits");
const npcCargo = require("../src/services/mining/npcMiningCargo");
const { createTableRepository } = require("../src/gameStore/tableRepository");

const TABLE = "miningCargoCommits";
const COMPANY = 98_000_001;
const DEAD_INSTANCE = "00000000-0000-4000-8000-000000000001";
const SYSTEM = 30000162;
const T0 = 1_800_000_000_000;
const DURATION = 180_000;
const MODULE_TYPE = 17_912;

const repo = () => createTableRepository("service:mining");
let serial = 0;

function slotFor(opID, n, extra = {}) {
  const characterID = 9_100_000 + n;
  const issuedModuleID = 9_300_000 + n;
  const extractionKey = `corp-paid:${opID}:${issuedModuleID}:${DEAD_INSTANCE}:${T0}`;
  return { phase: "paid", opID, characterID, issuedHullID: 1_900_000 + n, issuedModuleID, moduleTypeID: MODULE_TYPE,
    moduleFlagID: 27, entityID: 9_400_000 + n, projectedModuleID: issuedModuleID, ownerInstanceID: DEAD_INSTANCE,
    systemID: SYSTEM, targetID: 6_000_000 + n, admittedAtMs: T0, durationMs: DURATION, extractionKey,
    elapsedMs: 60_000, remainingMs: 120_000, chargeGJ: 15, capacitorGJ: 185,
    pose: { position: { x: 0, y: 0, z: 0 }, direction: { x: 1, y: 0, z: 0 }, velocity: { x: 0, y: 0, z: 0 } }, ...extra };
}

function writeSlot(slot) {
  const repository = repo();
  repository.ensureTable(TABLE);
  assert.equal(repository.write(TABLE, `/paid-corp:${slot.opID}/${slot.issuedModuleID}`, slot).success, true);
  assert.equal(repository.flushTableSync(TABLE, { caller: "ops1516.slot" }).success, true);
}

function readSlot(slot) {
  const result = repo().read(TABLE, `/paid-corp:${slot.opID}/${slot.issuedModuleID}`);
  return result.success ? result.data : null;
}

function writeReceipt(key, receipt) {
  const repository = repo();
  repository.ensureTable(TABLE);
  assert.equal(repository.write(TABLE, `/${key}`, receipt).success, true);
  assert.equal(repository.flushTableSync(TABLE, { caller: "ops1516.receipt" }).success, true);
}

test("a prior-boot paid slot blocks the op until it is closed; closing writes the cancelled tombstone once", { skip }, () => {
  const opID = `${COMPANY}-8101`;
  const slot = slotFor(opID, ++serial);
  writeSlot(slot);
  assert.equal(commits.hasUnfinishedPriorCorpMining(opID), true, "the deadlock: the slot waits for a hull a returning op never spawns");

  const closed = commits.closePriorPaidCorpMining(opID, { reason: "test" });
  assert.equal(closed.success, true, JSON.stringify(closed));
  assert.equal(closed.data.length, 1);
  assert.equal(closed.data[0].issuedHullID, slot.issuedHullID);
  const receipt = commits.listRecords()[slot.extractionKey];
  assert.equal(receipt.status, "cancelled", "the journal's own tombstone");
  assert.equal(receipt.commandID, slot.extractionKey);
  assert.equal(receipt.actorID, slot.entityID);
  assert.equal(receipt.resourceID, slot.targetID);
  assert.equal(receipt.systemID, SYSTEM);
  const after = readSlot(slot);
  assert.equal(after.phase, "extracted");
  assert.equal(after.remainingMs, 0);
  assert.equal(commits.hasUnfinishedPriorCorpMining(opID), false, "the op is no longer held back");

  const again = commits.closePriorPaidCorpMining(opID, { reason: "test" });
  assert.equal(again.success, true);
  assert.deepEqual(again.data, [], "a second close finds nothing to close");
});

test("a slot with a completed receipt is never closed or overwritten", { skip }, () => {
  const opID = `${COMPANY}-8102`;
  const slot = slotFor(opID, ++serial);
  writeSlot(slot);
  writeReceipt(slot.extractionKey, { status: "completed", commandID: slot.extractionKey, actorID: slot.entityID,
    resourceID: slot.targetID, systemID: SYSTEM, state: { lastCargoCommit: slot.extractionKey } });
  const closed = commits.closePriorPaidCorpMining(opID, { reason: "test" });
  assert.equal(closed.success, true, JSON.stringify(closed));
  assert.deepEqual(closed.data, [], "the normal completion path owns this slot");
  assert.equal(commits.listRecords()[slot.extractionKey].status, "completed", "the completed receipt is untouched");
  assert.equal(readSlot(slot).phase, "paid");
});

test("a pending or unexpected receipt stops the close and changes nothing", { skip }, () => {
  const opID = `${COMPANY}-8103`;
  const slot = slotFor(opID, ++serial);
  writeSlot(slot);
  writeReceipt(slot.extractionKey, { status: "completed", commandID: "someone-else", actorID: slot.entityID,
    resourceID: slot.targetID, systemID: SYSTEM });
  const closed = commits.closePriorPaidCorpMining(opID, { reason: "test" });
  assert.equal(closed.success, false);
  assert.equal(closed.errorMsg, "PAID_MINING_RECEIPT_UNEXPECTED");
  assert.equal(readSlot(slot).phase, "paid", "nothing was invented");
});

test("the close needs no ore: the tombstone's slot is a zero-ore terminal for the handoff scan", { skip }, () => {
  const opID = `${COMPANY}-8104`;
  const slot = slotFor(opID, ++serial);
  writeSlot(slot);
  assert.equal(commits.closePriorPaidCorpMining(opID, { reason: "test" }).success, true);
  const holds = commits.completedMiningHolds(COMPANY, opID);
  assert.equal(holds.success, true, JSON.stringify(holds));
  assert.deepEqual(holds.data, [], "a dropped slot delivers nothing by itself");
});

test("an all-dropped hold with retained hull ore is returned once includeDropped is asked, with its rows", { skip }, () => {
  const opID = `${COMPANY}-8105`;
  const slot = slotFor(opID, ++serial);
  // The op row that makes the hold 'retained' (a returning mining op whose attendee still holds the issued hull).
  const members = createTableRepository("service:playerCorporations");
  members.ensureTable("playerCorpMembers");
  assert.equal(members.write("playerCorpMembers", `/ops/${COMPANY}`, { corporationID: COMPANY, ops: { [opID]: {
    opID, type: "mining", corporationID: COMPANY, status: "returning",
    attendees: { [slot.characterID]: { characterID: slot.characterID, issuedHullItemID: slot.issuedHullID, state: "returning" } } } } }).success, true);
  writeSlot(slot);
  const hold = npcCargo.corpMiningHoldKey(opID, slot.characterID, slot.issuedHullID);
  const cargoID = 9_900_000 + serial;
  const placed = nativeStore.applyMiningCargoMutation({ cargoID, previous: null, expectedRevision: 0, commandID: "ops1516:seed:" + cargoID,
    next: { cargoID, entityID: slot.entityID, ownerID: slot.characterID, typeID: 1230, quantity: 400, corpMiningHold: hold,
      miningOwnerInstanceID: DEAD_INSTANCE } });
  assert.equal(placed.success, true, JSON.stringify(placed));

  // A fresh journal (a restart): the retained-hold index is built at its first reconcile, with this op open.
  delete require.cache[require.resolve("../src/services/mining/miningCargoCommits")];
  const journal = require("../src/services/mining/miningCargoCommits");
  assert.equal(journal.closePriorPaidCorpMining(opID, { reason: "test" }).success, true);
  const plain = journal.completedMiningHolds(COMPANY, opID);
  assert.deepEqual(plain.data, [], "without the flag the dropped slot is skipped: this is the stranded-ore case");
  const withDropped = journal.completedMiningHolds(COMPANY, opID, { includeDropped: true });
  assert.equal(withDropped.success, true, JSON.stringify(withDropped));
  assert.equal(withDropped.data.length, 1, "the hold is returned for the cold handoff");
  assert.equal(withDropped.data[0].holdingID, slot.issuedHullID);
  assert.equal(withDropped.data[0].allDropped, true, "every slot of the hold is a dropped extraction");
  assert.deepEqual(withDropped.data[0].rows.map(row => [row.typeID, row.quantity]), [[1230, 400]]);
});

test("F1: a module's 2nd cycle shares the receipt row with the 1st: the earlier completed receipt is overwritten by the tombstone", { skip }, () => {
  const opID = `${COMPANY}-8106`;
  const first = slotFor(opID, ++serial);
  const rowKey = first.extractionKey;
  // cycle 1 completed (its receipt sits on the shared row); cycle 2 is the slot a stop caught mid-way
  writeReceipt(rowKey, { status: "completed", commandID: rowKey, actorID: first.entityID, resourceID: first.targetID,
    systemID: SYSTEM, state: { lastCargoCommit: rowKey } });
  const second = { ...first, extractionKey: `corp-paid:${opID}:${first.issuedModuleID}:${DEAD_INSTANCE}:${T0 + DURATION}`, extractionRowKey: rowKey,
    admittedAtMs: T0 + DURATION };
  writeSlot(second);
  const closed = commits.closePriorPaidCorpMining(opID, { reason: "test" });
  assert.equal(closed.success, true, JSON.stringify(closed));
  assert.equal(closed.data.length, 1);
  const receipt = commits.listRecords()[rowKey];
  assert.equal(receipt.status, "cancelled");
  assert.equal(receipt.commandID, second.extractionKey, "the tombstone of THIS cycle replaces the earlier receipt");
  assert.equal(readSlot(second).phase, "extracted");
  assert.equal(commits.hasUnfinishedPriorCorpMining(opID), false);
  const holds = commits.completedMiningHolds(COMPANY, opID);
  assert.equal(holds.success, true, JSON.stringify(holds));
});

test("F1: a pending receipt on the shared row still refuses the close", { skip }, () => {
  const opID = `${COMPANY}-8107`;
  const first = slotFor(opID, ++serial);
  const rowKey = first.extractionKey;
  writeReceipt(rowKey, { status: "pending", commandID: "other", actorID: first.entityID, resourceID: first.targetID, systemID: SYSTEM });
  writeSlot({ ...first, extractionKey: first.extractionKey + "-2", extractionRowKey: rowKey });
  const closed = commits.closePriorPaidCorpMining(opID, { reason: "test" });
  assert.equal(closed.success, false);
});
