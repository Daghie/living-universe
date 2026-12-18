"use strict";

// A read must leave the store exactly as it found it.
//
// mailState.ensureMailbox and notificationState.ensureNotificationBox create a
// character's row on the live cache object when it is missing. Called from a
// write path that is fine -- the write that follows persists the new row. Called
// from a read path it is a lost write: the cache now holds a row the disk has
// never heard of, and the lost-write detector reported both readers on every
// fresh character. The two were the only reports across the whole fast lane,
// and the reason the detector could not be armed by default.
//
// The purge cases in characterPurgeCommands.test.js are where the reports came
// from, but they only see the fault with EVEJS_GAMESTORE_MUTATION_DETECTOR=1 set.
// This file arms the detector itself, so the regression is red without the flag.
//
// Fast lane: an isolated scratch store, no world data, no scene.
//
// Tracker item 2026-09-04-ensure-on-read-invents-rows-that-are-never-persisted.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const gameStore = require(path.join(repoRoot, "server/src/gameStore/index"));
const mailState = require(path.join(repoRoot, "server/src/services/mail/mailState"));
const notificationState = require(
  path.join(repoRoot, "server/src/services/notifications/notificationState"),
);

// Well clear of anything a seeded world or another file in this lane uses.
let nextCharacterID = 98100001;
const freshCharacter = () => nextCharacterID++;

test.beforeEach(() => {
  assert.equal(
    gameStore.setMutationDetectorEnabled(true),
    true,
    "the detector refused to arm -- it only arms inside a node:test process",
  );
});

test.afterEach(() => {
  gameStore.setMutationDetectorEnabled(false);
});

test.after(() => {
  gameStore._closeSqliteForTests();
});

test("reading a character's mail twice invents nothing", () => {
  const characterID = freshCharacter();

  // Two reads back to back: the second is where the detector compares the
  // cache against what the first read left behind.
  assert.deepEqual(mailState.getMailboxEntries(characterID), []);
  assert.deepEqual(mailState.getMailboxEntries(characterID), []);
  assert.equal(mailState.getUnreadMailCount(characterID), 0);
  assert.equal(mailState.getMessageByIDForCharacter(characterID, 1), null);
  assert.deepEqual(mailState.getCharacterLabels(characterID), {});

  const mailboxes = gameStore.read("mail", "/mailboxes").data || {};
  assert.equal(
    Object.prototype.hasOwnProperty.call(mailboxes, String(characterID)),
    false,
    "a read created a mailbox row",
  );
});

test("reading a character's notifications twice invents nothing", () => {
  const characterID = freshCharacter();

  assert.deepEqual(notificationState.getAllNotifications(characterID), []);
  assert.deepEqual(notificationState.getAllNotifications(characterID), []);
  assert.deepEqual(notificationState.getNotificationsByGroupID(characterID, 1), []);

  const boxes = gameStore.read("notifications", "/boxes").data || {};
  assert.equal(
    Object.prototype.hasOwnProperty.call(boxes, String(characterID)),
    false,
    "a read created a notification box",
  );
});

test("a write that finds nothing to change invents nothing either", () => {
  const characterID = freshCharacter();

  // Each of these used to create the row before discovering there was nothing
  // to do, then return without persisting it.
  assert.equal(mailState.editCharacterLabel(characterID, 64, { name: "x" }).errorMsg, "LABEL_NOT_FOUND");
  assert.equal(mailState.deleteCharacterLabel(characterID, 64).errorMsg, "LABEL_NOT_FOUND");
  assert.equal(mailState.emptyTrash(characterID).mutated, false);
  assert.equal(notificationState.markAllAsProcessed(characterID).changedNotificationIDs.length, 0);
  assert.equal(notificationState.deleteNotifications(characterID, [1]).changedNotificationIDs.length, 0);

  // The detector's own verdict: another read of each table after the above.
  assert.deepEqual(mailState.getMailboxEntries(characterID), []);
  assert.deepEqual(notificationState.getAllNotifications(characterID), []);
});

test("a write that does something still creates and persists the row", () => {
  const characterID = freshCharacter();

  const created = mailState.createCharacterLabel(characterID, "Ops");
  assert.equal(created.success, true);
  assert.ok(mailState.getCharacterLabels(characterID)[String(created.labelID)]);

  const notification = notificationState.createNotification(characterID, { typeID: 9, groupID: 1 });
  assert.equal(notification.success, true);
  assert.equal(notificationState.getAllNotifications(characterID).length, 1);
});
