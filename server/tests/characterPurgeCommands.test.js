"use strict";

// A deleted character's private rows are gone, and nobody else's.
//
// Port 261223.2: the purge a player's deletion runs is stock's own again
// (characterDeletionRuntime.js purgePrivateCharacterState). LU 1.0.2 had moved it
// into one purge command per domain; nothing calls those any more, so this file
// now asks the same of the purge that does run: one case per domain, each staging
// two characters' rows through the domain's own public API, purging one of them,
// and reading back through the same API.
//
// Fast lane: an isolated scratch store, no world data, no scene.
//
// Tracker item 2026-09-04-character-deletion-writes-eight-other-domains-tables.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const Module = require("node:module");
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

// deleteCharacter's purge step. Stock does not export it, and the steps around it
// want an account, a corporation and a world, so the real module is loaded once
// more with that one function added to its exports.
const purgePrivateCharacterState = (() => {
  const file = path.join(repoRoot, "server/src/services/character/characterDeletionRuntime.js");
  const loaded = new Module(file, module);
  loaded.filename = file;
  loaded.paths = Module._nodeModulePaths(path.dirname(file));
  loaded._compile(
    `${fs.readFileSync(file, "utf8")}\nmodule.exports.purgePrivateCharacterState = purgePrivateCharacterState;\n`,
    file,
  );
  return loaded.exports.purgePrivateCharacterState;
})();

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

test("deleting a character runs this purge", () => {
  const source = fs.readFileSync(
    path.join(repoRoot, "server/src/services/character/characterDeletionRuntime.js"), "utf8",
  );
  const body = source.slice(source.indexOf("\nfunction deleteCharacter("));
  assert.match(body.slice(0, body.indexOf("\n}")), /purgePrivateCharacterState\(numericCharacterID\)/);
});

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

  purgePrivateCharacterState(doomed);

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

  purgePrivateCharacterState(doomed);

  assert.deepEqual(notificationState.getAllNotifications(doomed), []);
  assert.equal(notificationState.getAllNotifications(bystander).length, 1);
});

test("purging a character's loyalty points empties their LP wallet only", () => {
  const { doomed, bystander } = stageCharacters();
  const issuerCorpID = 1000035;
  lpWalletState.setCharacterWalletLPBalance(doomed, issuerCorpID, 4200);
  lpWalletState.setCharacterWalletLPBalance(bystander, issuerCorpID, 1300);

  assert.equal(lpWalletState.getCharacterWalletLPBalance(doomed, issuerCorpID), 4200);

  purgePrivateCharacterState(doomed);

  assert.deepEqual(lpWalletState.getCharacterWalletLPBalances(doomed), []);
  assert.equal(lpWalletState.getCharacterWalletLPBalance(bystander, issuerCorpID), 1300);
});

test("purging a character's notes takes the notes they wrote", () => {
  const { doomed, bystander } = stageCharacters();
  const doomedNoteID = characterNoteState.addOwnerNote(doomed, "Wormhole", "C3 static, empty");
  const bystanderNoteID = characterNoteState.addOwnerNote(bystander, "Wormhole", "Still there");

  assert.ok(doomedNoteID > 0, "staging a note should return its id");
  assert.ok(characterNoteState.getOwnerNote(doomed, doomedNoteID));

  purgePrivateCharacterState(doomed);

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

  purgePrivateCharacterState(doomed);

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

  purgePrivateCharacterState(doomed);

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

  purgePrivateCharacterState(doomed);

  // The probe runtime keeps its own copy in memory; the saved row is what a
  // restart reads.
  assert.deepEqual(probeRuntimeState.getCharacterSystemProbes(doomed, systemID), []);
  assert.equal(gameStore.read("probeRuntimeState", `/charactersByID/${doomed}`).success, false);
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
  // wrapper. Stock's purge reads it as the latter, finds no fitting id to delete
  // and drops the owner's whole saved row instead, so that row is what is read
  // back here: the fitting store may keep its own copy until the next start.
  const savedRow = (ownerID) => gameStore.read("savedFittings", `/owners/${ownerID}`);
  const savedFittingsOf = (ownerID) =>
    Object.keys(fittingStore.getOwnerFittings(ownerID, { ownerScope: "character" }));

  assert.equal(savedFittingsOf(doomed).length, 1);
  assert.equal(savedRow(doomed).success, true);

  purgePrivateCharacterState(doomed);

  assert.equal(savedRow(doomed).success, false);
  assert.equal(savedRow(bystander).success, true);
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

  purgePrivateCharacterState(doomed);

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

  purgePrivateCharacterState(doomed);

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
