"use strict";

const path = require("path");

// A crew's pilots are projected into the employer's personal contacts at
// "excellent" standing by charMgr's GetContactList (see
// mergeOwnedIndustrialCrewContacts). That call is a login-time fetch: the
// client's address book service caches the result for the whole session, and
// both the overview and the space brackets colour a hull from that cache via
// stateSvc.CheckStandingHigh. A crew hired mid-session is therefore absent from
// the cache and paints neutral until the next login, which is why restarting the
// server "fixed" it. This module pushes the same contact rows live so the colour
// lands the moment the crew does.
const CREW_CONTACT_RELATIONSHIP_ID = 10;
const CONTACT_NOTIFICATION = "OnPersonalContactsUpdated";
const CONTACT_NOTIFICATION_ID_TYPE = "clientID";

function getDefaultSessionRegistry() {
  return require(path.join(__dirname, "../chat/sessionRegistry"));
}

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function dedupePositiveInts(values) {
  return [...new Set(
    (Array.isArray(values) ? values : [values])
      .map((value) => toPositiveInt(value, 0))
      .filter(Boolean),
  )].sort((left, right) => left - right);
}

function createIndustrialHirelingContactBook(options = {}) {
  const sessionRegistry = options.sessionRegistry || getDefaultSessionRegistry();
  // ownerCharacterID -> Set of pilot character IDs this process has already
  // announced. Identity reconciliation runs on every order and presence change,
  // so without this the same rows would be re-sent several times a minute and
  // dirty the client's bracket flags for nothing.
  const announcedByOwnerID = new Map();

  function listOwnerSessions(ownerCharacterID) {
    const sessions = typeof sessionRegistry.getSessions === "function"
      ? sessionRegistry.getSessions()
      : [];
    const owned = [];
    for (const session of sessions || []) {
      if (
        typeof session.sendNotification !== "function" ||
        toPositiveInt(
          session && (session.characterID || session.charID || session.charid),
          0,
        ) !== ownerCharacterID
      ) {
        continue;
      }
      owned.push(session);
    }
    return owned;
  }

  // relationshipID null is the client's removal path: OnPersonalContactsUpdated
  // pops a contact when both the standing and the watchlist flag are None.
  // inWatchlist stays null either way, so the client never asks the online
  // status service about a synthetic pilot.
  function sendContactRows(ownerCharacterID, characterIDs, relationshipID) {
    const sessions = listOwnerSessions(ownerCharacterID);
    for (const session of sessions) {
      session.sendNotification(
        CONTACT_NOTIFICATION,
        CONTACT_NOTIFICATION_ID_TYPE,
        [characterIDs, relationshipID, null],
      );
    }
    return sessions.length;
  }

  function getAnnouncedSet(ownerCharacterID, create = false) {
    const existing = announcedByOwnerID.get(ownerCharacterID);
    if (existing) return existing;
    if (!create) return null;
    const created = new Set();
    announcedByOwnerID.set(ownerCharacterID, created);
    return created;
  }

  function publishContacts(ownerCharacterID, characterIDs) {
    const normalizedOwnerCharacterID = toPositiveInt(ownerCharacterID, 0);
    const normalizedCharacterIDs = dedupePositiveInts(characterIDs);
    if (!normalizedOwnerCharacterID || normalizedCharacterIDs.length <= 0) {
      return { success: true, data: { publishedCharacterIDs: [], sessionCount: 0 } };
    }
    const announced = getAnnouncedSet(normalizedOwnerCharacterID, true);
    const pending = normalizedCharacterIDs.filter(
      (characterID) => !announced.has(characterID),
    );
    if (pending.length <= 0) {
      return { success: true, data: { publishedCharacterIDs: [], sessionCount: 0 } };
    }
    const sessionCount = sendContactRows(
      normalizedOwnerCharacterID,
      pending,
      CREW_CONTACT_RELATIONSHIP_ID,
    );
    // Only remember what a logged-in client was actually told. An employer who
    // is offline when the crew deploys gets the rows from GetContactList on the
    // next login, and one who logs in later still needs the live push.
    if (sessionCount > 0) {
      for (const characterID of pending) announced.add(characterID);
    }
    return {
      success: true,
      data: {
        publishedCharacterIDs: sessionCount > 0 ? pending : [],
        sessionCount,
      },
    };
  }

  function revokeContacts(ownerCharacterID, characterIDs) {
    const normalizedOwnerCharacterID = toPositiveInt(ownerCharacterID, 0);
    const normalizedCharacterIDs = dedupePositiveInts(characterIDs);
    if (!normalizedOwnerCharacterID || normalizedCharacterIDs.length <= 0) {
      return { success: true, data: { revokedCharacterIDs: [], sessionCount: 0 } };
    }
    const announced = getAnnouncedSet(normalizedOwnerCharacterID);
    for (const characterID of normalizedCharacterIDs) {
      if (announced) announced.delete(characterID);
    }
    if (announced && announced.size <= 0) {
      announcedByOwnerID.delete(normalizedOwnerCharacterID);
    }
    const sessionCount = sendContactRows(
      normalizedOwnerCharacterID,
      normalizedCharacterIDs,
      null,
    );
    return {
      success: true,
      data: {
        revokedCharacterIDs: normalizedCharacterIDs,
        sessionCount,
      },
    };
  }

  function listAnnouncedContacts(ownerCharacterID) {
    const announced = getAnnouncedSet(toPositiveInt(ownerCharacterID, 0));
    return announced ? [...announced].sort((left, right) => left - right) : [];
  }

  function clear() {
    announcedByOwnerID.clear();
  }

  return Object.freeze({
    CREW_CONTACT_RELATIONSHIP_ID,
    clear,
    listAnnouncedContacts,
    publishContacts,
    revokeContacts,
  });
}

let defaultContactBook = null;
function getDefaultIndustrialHirelingContactBook() {
  if (!defaultContactBook) {
    defaultContactBook = createIndustrialHirelingContactBook();
  }
  return defaultContactBook;
}

module.exports = {
  CREW_CONTACT_RELATIONSHIP_ID,
  CONTACT_NOTIFICATION,
  createIndustrialHirelingContactBook,
  getDefaultIndustrialHirelingContactBook,
};
