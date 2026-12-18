"use strict";

// Keep any default singleton reached through product imports inert.
require("./helpers/testEnv")({ isolate: false });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");

const repoRoot = path.join(__dirname, "..", "..");
const {
  CONTACT_NOTIFICATION,
  CREW_CONTACT_RELATIONSHIP_ID,
  createIndustrialHirelingContactBook,
} = require(path.join(
  repoRoot,
  "server/src/services/industrialHirelings/industrialHirelingContactBook",
));

const OWNER_CHARACTER_ID = 2_100_000_007;
const OTHER_CHARACTER_ID = 2_100_000_008;
const CREW_PILOT_IDS = [2_127_000_301, 2_127_000_302, 2_127_000_303];

function createHarness() {
  const notifications = [];
  const sessions = [];
  const contactBook = createIndustrialHirelingContactBook({
    sessionRegistry: {
      getSessions() {
        return sessions;
      },
    },
  });
  function login(characterID) {
    const session = {
      characterID,
      sendNotification(notifyType, idType, payloadTuple) {
        notifications.push({ characterID, notifyType, idType, payloadTuple });
      },
    };
    sessions.push(session);
    return session;
  }
  function logout(session) {
    sessions.splice(sessions.indexOf(session), 1);
  }
  return { contactBook, notifications, login, logout };
}

test("a deployed crew reaches the employer as excellent-standing contacts", () => {
  const { contactBook, notifications, login } = createHarness();
  login(OWNER_CHARACTER_ID);

  const published = contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);

  assert.equal(published.success, true);
  assert.equal(published.data.sessionCount, 1);
  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].notifyType, CONTACT_NOTIFICATION);
  assert.equal(notifications[0].idType, "clientID");
  assert.deepEqual(notifications[0].payloadTuple, [
    CREW_PILOT_IDS,
    CREW_CONTACT_RELATIONSHIP_ID,
    null,
  ]);
});

test("re-announcing a crew already told to the client is a no-op", () => {
  const { contactBook, notifications, login } = createHarness();
  login(OWNER_CHARACTER_ID);

  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);
  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);

  assert.equal(notifications.length, 1);
  assert.deepEqual(
    contactBook.listAnnouncedContacts(OWNER_CHARACTER_ID),
    CREW_PILOT_IDS,
  );
});

test("a crew that grows only pushes the pilots the client has not seen", () => {
  const { contactBook, notifications, login } = createHarness();
  login(OWNER_CHARACTER_ID);

  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS.slice(0, 2));
  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);

  assert.equal(notifications.length, 2);
  assert.deepEqual(notifications[1].payloadTuple[0], [CREW_PILOT_IDS[2]]);
});

test("dismissal withdraws the rows and a re-hire announces again", () => {
  const { contactBook, notifications, login } = createHarness();
  login(OWNER_CHARACTER_ID);

  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);
  const revoked = contactBook.revokeContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);

  assert.equal(revoked.success, true);
  assert.deepEqual(notifications[1].payloadTuple, [CREW_PILOT_IDS, null, null]);
  assert.deepEqual(contactBook.listAnnouncedContacts(OWNER_CHARACTER_ID), []);

  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);
  assert.equal(notifications.length, 3);
  assert.deepEqual(notifications[2].payloadTuple[1], CREW_CONTACT_RELATIONSHIP_ID);
});

test("an offline employer is announced to on the login that follows", () => {
  const { contactBook, notifications, login } = createHarness();

  // Nobody to tell: GetContactList carries the rows at the next login, so
  // nothing may be recorded as already announced here.
  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);
  assert.equal(notifications.length, 0);
  assert.deepEqual(contactBook.listAnnouncedContacts(OWNER_CHARACTER_ID), []);

  login(OWNER_CHARACTER_ID);
  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);
  assert.equal(notifications.length, 1);
});

test("another pilot's session is never told about someone else's crew", () => {
  const { contactBook, notifications, login } = createHarness();
  login(OTHER_CHARACTER_ID);
  login(OWNER_CHARACTER_ID);

  contactBook.publishContacts(OWNER_CHARACTER_ID, CREW_PILOT_IDS);

  assert.equal(notifications.length, 1);
  assert.equal(notifications[0].characterID, OWNER_CHARACTER_ID);
});
