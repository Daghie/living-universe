"use strict";

// Each domain purges its own rows for a deleted character.
//
// Character deletion used to reach into eight other domains' tables on the raw
// gameStore and delete rows out from under them -- so a domain could change its
// row layout and the purge that clears it would not change with it, because the
// purge did not live there. This file is the behavioural half of moving that
// work home: one case per domain, each staging a character's rows through the
// domain's own public API, purging, and reading back through the same API.
//
// The other half is static: rawStoreMutationGuard.test.js proves
// characterDeletionRuntime.js stopped mutating the raw store at all, which is
// what says these commands are the path deletion actually takes.
//
// Fast lane: an isolated scratch store, no world data, no scene.
//
// Tracker item 2026-09-04-character-deletion-writes-eight-other-domains-tables.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const mailState = require(path.join(repoRoot, "server/src/services/mail/mailState"));
const notificationState = require(
  path.join(repoRoot, "server/src/services/notifications/notificationState"),
);
const lpWalletState = require(
  path.join(repoRoot, "server/src/services/corporation/lpWalletState"),
);
const characterNoteState = require(
  path.join(repoRoot, "server/src/services/character/characterNoteState"),
);
const characterSettingsState = require(
  path.join(repoRoot, "server/src/services/character/characterSettingsState"),
);
const expertSystemState = require(
  path.join(repoRoot, "server/src/services/skills/expertSystems/expertSystemState"),
);
const probeRuntimeState = require(
  path.join(repoRoot, "server/src/services/exploration/probes/probeRuntimeState"),
);
const fittingStore = require(
  path.join(repoRoot, "server/src/_secondary/fitting/fittingStore"),
);
const bookmarkRuntimeState = require(
  path.join(repoRoot, "server/src/services/bookmark/bookmarkRuntimeState"),
);
const calendarStore = require(
  path.join(repoRoot, "server/src/services/calendar/calendarStore"),
);
const gameStore = require(path.join(repoRoot, "server/src/gameStore"));

// Saving a fitting validates the hull against the SDE, so that one case wants
// the static reference tables. They are in the fast lane -- it is the *world*
// the fast lane does without -- but a bare checkout has neither, and a case
// that silently passes on missing data is worse than one that says why it did
// not run.
const reference = require("./helpers/referenceData").linkReferenceData();
const skipWithoutReferenceData = reference.available ? false : reference.reason;

// Ids well clear of anything the SDE or a seeded world uses, so a case cannot
// collide with a real character if the store is ever pre-seeded.
//
// Every case gets its own pair, because the store is shared across the file and
// the domains are not as separate as they look: sending mail in the mail case
// also creates a NEW_MAIL_FROM notification, which showed up as a second row in
// the notifications case when both used one id.
let nextCharacterID = 98000001;
function stageCharacters() {
  const doomed = nextCharacterID;
  const bystander = nextCharacterID + 1;
  nextCharacterID += 2;
  return { doomed, bystander };
}

// CHAR_BILL, from notificationConstants.js. Any real type would do; a bill is
// the one that needs nothing else staged to be created.
const NOTIFICATION_TYPE_CHAR_BILL = 9;

test("purging a character's mail empties their mailbox", () => {
  const { doomed, bystander } = stageCharacters();
  mailState.sendMail({
    senderID: bystander,
    senderName: "Bystander",
    toCharacterIDs: [doomed],
    title: "About that contract",
    body: "It is still open.",
  });

  // One mail was sent to them, so one is what they have.
  assert.equal(mailState.getMailboxEntries(doomed).length, 1);

  // The sender keeps a copy of what they sent, so there is a second mailbox
  // holding the same message. It is what stops this case passing for an
  // implementation that simply empties the table.
  assert.equal(mailState.getMailboxEntries(bystander).length, 1);

  mailState.purgeCharacterMail(doomed);

  assert.deepEqual(mailState.getMailboxEntries(doomed), []);
  assert.equal(mailState.getMailboxEntries(bystander).length, 1);
});

test("purging a character's notifications empties their box and nobody else's", () => {
  const { doomed, bystander } = stageCharacters();
  const billNotification = { typeID: NOTIFICATION_TYPE_CHAR_BILL, groupID: 1 };
  notificationState.createNotification(doomed, billNotification);
  notificationState.createNotification(bystander, billNotification);

  assert.equal(notificationState.getAllNotifications(doomed).length, 1);
  assert.equal(notificationState.getAllNotifications(bystander).length, 1);

  notificationState.purgeCharacterNotifications(doomed);

  assert.deepEqual(notificationState.getAllNotifications(doomed), []);
  assert.equal(notificationState.getAllNotifications(bystander).length, 1);
});

test("purging a character's loyalty points empties their LP wallet only", () => {
  const { doomed, bystander } = stageCharacters();
  const issuerCorpID = 1000035;
  lpWalletState.setCharacterWalletLPBalance(doomed, issuerCorpID, 4200);
  lpWalletState.setCharacterWalletLPBalance(bystander, issuerCorpID, 1300);

  assert.equal(lpWalletState.getCharacterWalletLPBalance(doomed, issuerCorpID), 4200);

  lpWalletState.purgeCharacterWallet(doomed);

  assert.deepEqual(lpWalletState.getCharacterWalletLPBalances(doomed), []);
  assert.equal(lpWalletState.getCharacterWalletLPBalance(bystander, issuerCorpID), 1300);
});

test("purging a character's notes takes the notes they wrote", () => {
  const { doomed, bystander } = stageCharacters();
  const doomedNoteID = characterNoteState.addOwnerNote(doomed, "Wormhole", "C3 static, empty");
  const bystanderNoteID = characterNoteState.addOwnerNote(bystander, "Wormhole", "Still there");

  assert.ok(doomedNoteID > 0, "staging a note should return its id");
  assert.ok(characterNoteState.getOwnerNote(doomed, doomedNoteID));

  characterNoteState.purgeCharacterNotes(doomed);

  // Asserted on the note that was written rather than on the list, because
  // listOwnerNotes seeds a default folders note for any character it is asked
  // about, deleted or not.
  assert.equal(characterNoteState.getOwnerNote(doomed, doomedNoteID), null);
  assert.ok(characterNoteState.getOwnerNote(bystander, bystanderNoteID));
});

test("purging a character's settings leaves other characters' settings standing", () => {
  const { doomed, bystander } = stageCharacters();
  characterSettingsState.setCharacterSetting(doomed, "overviewPreset", "brawl");
  characterSettingsState.setCharacterSetting(bystander, "overviewPreset", "snipe");

  assert.equal(characterSettingsState.getCharacterSetting(doomed, "overviewPreset"), "brawl");

  characterSettingsState.purgeCharacterSettings(doomed);

  assert.deepEqual(characterSettingsState.getCharacterSettings(doomed), {});
  assert.equal(characterSettingsState.getCharacterSetting(bystander, "overviewPreset"), "snipe");
});

test("purging a character's expert systems clears the ones they had installed", () => {
  const { doomed, bystander } = stageCharacters();
  const expertSystemTypeID = 87001;
  const installed = {
    typeID: expertSystemTypeID,
    installedAtMs: 1_000,
    expiresAtMs: Number.MAX_SAFE_INTEGER,
    grantReason: "test",
  };
  expertSystemState.upsertCharacterExpertSystem(doomed, installed);
  expertSystemState.upsertCharacterExpertSystem(bystander, installed);

  assert.equal(expertSystemState.getCharacterExpertSystemEntries(doomed).length, 1);

  expertSystemState.purgeCharacterExpertSystems(doomed);

  assert.deepEqual(expertSystemState.getCharacterExpertSystemState(doomed, { refresh: true }), {});
  assert.equal(expertSystemState.getCharacterExpertSystemEntries(bystander).length, 1);
});

test("purging a character's probe state takes every probe they had out", () => {
  const { doomed, bystander } = stageCharacters();
  const systemID = 30000142;
  const probe = (probeID) => new Map([[probeID, {
    probeID,
    typeID: 30013,
    pos: [0, 0, 0],
    expiry: "0",
  }]]);
  probeRuntimeState.upsertCharacterProbes(doomed, systemID, probe(70001));
  probeRuntimeState.upsertCharacterProbes(bystander, systemID, probe(70002));

  assert.equal(probeRuntimeState.getCharacterSystemProbes(doomed, systemID).length, 1);

  probeRuntimeState.purgeCharacterProbeState(doomed);

  assert.equal(probeRuntimeState.getCharacterStateSnapshot(doomed), null);
  assert.equal(probeRuntimeState.getCharacterSystemProbes(bystander, systemID).length, 1);
});

test("purging a character's saved fittings leaves the community's alone", { skip: skipWithoutReferenceData }, () => {
  const { doomed, bystander } = stageCharacters();
  // 670 is the Capsule -- a real hull, so the save passes validation without
  // this case needing to care which one it is.
  // fitData is a list of [typeID, flagID, quantity] tuples and may not be
  // empty; 578 is a Small Shield Extender I in the first mid slot (flag 19).
  const fitting = {
    shipTypeID: 670,
    name: "Pod, mostly",
    description: "",
    fitData: [[578, 19, 1]],
  };
  const doomedSave = fittingStore.saveFitting(doomed, fitting, "character");
  assert.equal(doomedSave.success, true, `staging a fitting failed: ${doomedSave.errorMsg}`);
  assert.equal(fittingStore.saveFitting(bystander, fitting, "character").success, true);

  // getOwnerFittings hands back a map keyed by fitting id, not a { fittings }
  // wrapper -- which is worth stating in a test, because the deletion runtime
  // read it as the latter and so never had a fitting id to delete.
  const savedFittingsOf = (ownerID) =>
    Object.keys(fittingStore.getOwnerFittings(ownerID, { ownerScope: "character" }));

  assert.equal(savedFittingsOf(doomed).length, 1);

  fittingStore.purgeOwnerFittings(doomed, "character");

  assert.deepEqual(savedFittingsOf(doomed), []);
  assert.equal(savedFittingsOf(bystander).length, 1);
});

test("purging a character's bookmarks takes their personal folders with them", () => {
  const { doomed, bystander } = stageCharacters();

  // Upstream 97467e70d ("Close corporation and alliance permission bypasses")
  // made the bookmark runtime refuse a character with no record in the
  // characters table, so a bookmark API call needs the character to exist.
  // Staging one here is the fixture catching up; the purge itself never asks.
  for (const characterID of [doomed, bystander]) {
    assert.equal(gameStore.write("characters", `/${characterID}`, {
      characterID,
      characterName: `Bookmark tester ${characterID}`,
    }).success, true);
  }

  // Asking for a character's bookmarks seeds them a default personal folder,
  // which is the folder a bookmark then goes in.
  const stageBookmark = (characterID, memo) => {
    const { folders } = bookmarkRuntimeState.getMyActiveBookmarks(characterID);
    const personalFolder = folders.find((folder) => folder.folder.creatorID === characterID);
    assert.ok(personalFolder, `${characterID} has no personal folder to bookmark into`);
    return bookmarkRuntimeState.createBookmark(characterID, {
      folderID: personalFolder.folder.folderID,
      memo,
      itemID: 30000142,
      typeID: 5,
      locationID: 30000142,
      x: 1,
      y: 2,
      z: 3,
    });
  };

  stageBookmark(doomed, "Safe spot");
  stageBookmark(bystander, "Their safe spot");

  assert.equal(bookmarkRuntimeState.getMyActiveBookmarks(doomed).bookmarks.length, 1);
  assert.equal(bookmarkRuntimeState.getMyActiveBookmarks(bystander).bookmarks.length, 1);

  bookmarkRuntimeState.purgeCharacterBookmarkData(doomed);

  assert.deepEqual(bookmarkRuntimeState.getMyActiveBookmarks(doomed).bookmarks, []);
  assert.equal(bookmarkRuntimeState.getMyActiveBookmarks(bystander).bookmarks.length, 1);
});

test("purging a character's calendar takes their personal events and every response they gave", () => {
  const { doomed, bystander } = stageCharacters();

  // The calendar's own API is session-shaped, and a session is more staging
  // than this case needs. calendarStore's exported interface *is* its roots, so
  // that is the seam the purge is asserted at.
  const eventRoot = calendarStore.getMutableEventRoot();
  const responseRoot = calendarStore.getMutableResponseRoot();
  const eventDateTime = "133000000000000000";
  const doomedEventID = calendarStore.allocateEventID(eventRoot);
  const bystanderEventID = calendarStore.allocateEventID(eventRoot);
  eventRoot.events[String(doomedEventID)] = calendarStore.normalizeEventRecord({
    eventID: doomedEventID,
    ownerID: doomed,
    scope: "personal",
    title: "Their own op",
    eventDateTime,
  });
  eventRoot.events[String(bystanderEventID)] = calendarStore.normalizeEventRecord({
    eventID: bystanderEventID,
    ownerID: bystander,
    scope: "personal",
    title: "Somebody else's op",
    eventDateTime,
    inviteeCharacterIDs: [doomed],
  });
  responseRoot.responses[`${bystanderEventID}:${doomed}`] = calendarStore.normalizeResponseRecord({
    eventID: bystanderEventID,
    characterID: doomed,
    ownerID: bystander,
    status: 1,
  });
  calendarStore.persistEventRoot(eventRoot);
  calendarStore.persistResponseRoot(responseRoot);

  calendarStore.purgeCharacterCalendar(doomed);

  const eventsAfter = calendarStore.getMutableEventRoot().events;
  const responsesAfter = calendarStore.getMutableResponseRoot().responses;

  // Their own personal event goes.
  assert.equal(eventsAfter[String(doomedEventID)], undefined);
  // Somebody else's event stays, minus the invitation to a character who no
  // longer exists, and minus their reply to it.
  assert.ok(eventsAfter[String(bystanderEventID)]);
  assert.deepEqual(eventsAfter[String(bystanderEventID)].inviteeCharacterIDs, []);
  assert.equal(responsesAfter[`${bystanderEventID}:${doomed}`], undefined);
});
