"use strict";

// Living Universe pilots who are docked appear in that station's guest list
// (owner order, 28 Oct 2026). A simulated pilot holds no session, so the stock
// guest list, built from live sessions only, never listed one.
//
// What is held here: station.GetGuests's tuples include the docked pilots of
// that station; a pilot docking or undocking sends OnCharNowInStation /
// OnCharNoLongerInStation to the players docked in that same station and to no
// one else, never twice; and the player-only list is what it always was. The
// work-count case pins the cost: one pass over live sessions per batch of
// presence changes, not one per pilot.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const sessionRegistry = require("../src/services/chat/sessionRegistry");
const guestLists = require("../src/services/_shared/guestLists");

const SOURCE = "living_universe_test";
const STATION_A = 60003760;
const STATION_B = 60004588;
const SYSTEM_A = 30000142;

function player(characterID, stationID, corporationID = 98000001) {
  const notices = [];
  const session = {
    characterID,
    corporationID,
    stationid: stationID || null,
    socket: { destroyed: false },
    notices,
    sendNotification(name, idType, payload) {
      notices.push({ name, idType, payload });
    },
  };
  sessionRegistry.register(session);
  return session;
}

function pilot(characterID, stationID, extra = {}) {
  return {
    characterID,
    characterName: `LU Pilot ${characterID}`,
    corporationID: 1000035,
    allianceID: null,
    warFactionID: null,
    solarSystemID: SYSTEM_A,
    stationID: stationID || null,
    presenceState: stationID ? "docked_offline" : "in_space_virtual",
    localVisible: true,
    ...extra,
  };
}

function wire(payload) {
  return payload[0] && payload[0].type === "list" ? payload[0].items : payload;
}

// A docked observer pulls GetGuests the way stationService does: the tuples,
// then the ledger seeded from them.
function getGuests(session, stationID) {
  const tuples = guestLists.getStationGuestTuples(stationID);
  guestLists.seedObserverGuestLedger(session, stationID, tuples.map(([id]) => id));
  return tuples;
}

function cleanup(...sessions) {
  guestLists.syncSyntheticStationGuests([], { sourceID: SOURCE });
  for (const session of sessions) {
    guestLists.forgetObserverGuestLedger(session);
    sessionRegistry.unregister(session);
  }
}

test("GetGuests lists the station's docked Living Universe pilots beside its players", () => {
  const observer = player(90000001, STATION_A);
  try {
    guestLists.syncSyntheticStationGuests([
      pilot(2120000001, STATION_A),
      pilot(2120000002, STATION_B),
      pilot(2120000003, null),
      pilot(2120000004, STATION_A, { allianceID: 99000001, warFactionID: 500001 }),
    ], { sourceID: SOURCE });
    assert.deepEqual(getGuests(observer, STATION_A), [
      [90000001, 98000001, null, null],
      [2120000001, 1000035, null, null],
      [2120000004, 1000035, 99000001, 500001],
    ].sort((left, right) => left[0] - right[0]));
    assert.deepEqual(
      guestLists.getStationGuestTuples(STATION_B).map(([id]) => id),
      [2120000002],
    );
  } finally {
    cleanup(observer);
  }
});

test("a pilot docking and undocking is announced once to players in that station only", () => {
  const here = player(90000011, STATION_A);
  const elsewhere = player(90000012, STATION_B);
  const inSpace = player(90000013, null);
  try {
    getGuests(here, STATION_A);
    getGuests(elsewhere, STATION_B);

    guestLists.upsertSyntheticStationGuests([pilot(2120000011, STATION_A)], { sourceID: SOURCE });
    assert.deepEqual(here.notices.map((notice) => [notice.name, notice.idType, wire(notice.payload)]), [
      ["OnCharNowInStation", "stationid", [2120000011, 1000035, null, null]],
    ]);
    assert.equal(elsewhere.notices.length, 0);
    assert.equal(inSpace.notices.length, 0);

    // The same docked record again (a refresh of an unrelated field) is not a
    // second join: the client would draw a row it cannot remove.
    guestLists.upsertSyntheticStationGuests([
      pilot(2120000011, STATION_A, { characterName: "renamed" }),
    ], { sourceID: SOURCE });
    assert.equal(here.notices.length, 1);

    // Undock: in space in the same system.
    guestLists.upsertSyntheticStationGuests([pilot(2120000011, null)], { sourceID: SOURCE });
    assert.deepEqual(here.notices.slice(1).map((notice) => [notice.name, wire(notice.payload)[0]]), [
      ["OnCharNoLongerInStation", 2120000011],
    ]);
    assert.deepEqual(guestLists.getStationGuestTuples(STATION_A).map(([id]) => id), [90000011]);

    // Docks at the other station: the player there sees the arrival.
    guestLists.upsertSyntheticStationGuests([pilot(2120000011, STATION_B)], { sourceID: SOURCE });
    assert.deepEqual(elsewhere.notices.map((notice) => [notice.name, wire(notice.payload)[0]]), [
      ["OnCharNowInStation", 2120000011],
    ]);
    assert.equal(here.notices.length, 2);
    assert.equal(inSpace.notices.length, 0);
  } finally {
    cleanup(here, elsewhere, inSpace);
  }
});

test("moving straight from one station to another leaves the first list and joins the second", () => {
  const atA = player(90000021, STATION_A);
  const atB = player(90000022, STATION_B);
  try {
    guestLists.syncSyntheticStationGuests([pilot(2120000021, STATION_A)], { sourceID: SOURCE });
    // The players dock after the pilot: what they saw before docking is
    // replaced by the list they pull.
    getGuests(atA, STATION_A);
    getGuests(atB, STATION_B);
    atA.notices.length = 0;
    guestLists.upsertSyntheticStationGuests([pilot(2120000021, STATION_B)], { sourceID: SOURCE });
    assert.deepEqual(atA.notices.map((notice) => notice.name), ["OnCharNoLongerInStation"]);
    assert.deepEqual(atB.notices.map((notice) => notice.name), ["OnCharNowInStation"]);
  } finally {
    cleanup(atA, atB);
  }
});

test("a full sync drops pilots the source no longer lists, and only that source's", () => {
  const observer = player(90000031, STATION_A);
  try {
    guestLists.syncSyntheticStationGuests([
      pilot(2120000031, STATION_A),
      pilot(2120000032, STATION_A),
    ], { sourceID: SOURCE });
    guestLists.syncSyntheticStationGuests([
      pilot(2120000039, STATION_A),
    ], { sourceID: "other_test_source" });
    getGuests(observer, STATION_A);
    observer.notices.length = 0;
    guestLists.syncSyntheticStationGuests([pilot(2120000032, STATION_A)], { sourceID: SOURCE });
    assert.deepEqual(observer.notices.map((notice) => [notice.name, wire(notice.payload)[0]]), [
      ["OnCharNoLongerInStation", 2120000031],
    ]);
    assert.deepEqual(
      guestLists.getStationGuestTuples(STATION_A).map(([id]) => id),
      [90000031, 2120000032, 2120000039],
    );
  } finally {
    guestLists.syncSyntheticStationGuests([], { sourceID: "other_test_source" });
    cleanup(observer);
  }
});

test("pilots that are not docked, or berth outside an NPC station, are not guests", () => {
  try {
    guestLists.syncSyntheticStationGuests([
      pilot(2120000041, null),
      // An Upwell structure ID: structures keep their own guest list.
      pilot(2120000042, 1035466617946),
      pilot(2120000043, STATION_A, { presenceState: "in_space_virtual" }),
      { characterID: 0, stationID: STATION_A },
    ], { sourceID: SOURCE });
    assert.deepEqual(guestLists.getStationGuestTuples(STATION_A), []);
  } finally {
    cleanup();
  }
});

test("players' own guest list is unchanged, and a live session wins over a synthetic record", () => {
  const first = player(90000051, STATION_A, 98000051);
  const second = player(90000052, STATION_A, 98000052);
  try {
    assert.deepEqual(guestLists.getStationGuestTuples(STATION_A), [
      [90000051, 98000051, null, null],
      [90000052, 98000052, null, null],
    ]);
    guestLists.syncSyntheticStationGuests([
      pilot(90000052, STATION_A, { corporationID: 1000035 }),
    ], { sourceID: SOURCE });
    assert.deepEqual(guestLists.getStationGuestTuples(STATION_A), [
      [90000051, 98000051, null, null],
      [90000052, 98000052, null, null],
    ]);
    // Stock player arrival still reaches the docked player exactly once.
    getGuests(first, STATION_A);
    const third = player(90000053, STATION_A, 98000053);
    try {
      guestLists.broadcastStationGuestJoined(third, STATION_A);
      guestLists.broadcastStationGuestJoined(third, STATION_A);
      assert.deepEqual(first.notices.map((notice) => wire(notice.payload)), [
        [90000053, 98000053, null, null],
      ]);
    } finally {
      cleanup(third);
    }
  } finally {
    cleanup(first, second);
  }
});

test("a batch of presence changes walks the live sessions once, not once per pilot", (t) => {
  const observer = player(90000061, STATION_A);
  try {
    getGuests(observer, STATION_A);
    let sessionReads = 0;
    const original = sessionRegistry.getSessions;
    t.mock.method(sessionRegistry, "getSessions", (...args) => {
      sessionReads += 1;
      return original.apply(sessionRegistry, args);
    });
    const batch = [];
    for (let index = 0; index < 500; index += 1) {
      batch.push(pilot(2120001000 + index, index % 2 ? STATION_A : STATION_B));
    }
    guestLists.upsertSyntheticStationGuests(batch, { sourceID: SOURCE });
    assert.equal(sessionReads, 1);
    assert.equal(observer.notices.length, 250);

    // A batch with no station change reads no sessions at all.
    sessionReads = 0;
    guestLists.upsertSyntheticStationGuests(batch.slice(0, 50), { sourceID: SOURCE });
    assert.equal(sessionReads, 0);
    t.mock.restoreAll();
  } finally {
    cleanup(observer);
  }
});
