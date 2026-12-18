"use strict";

// Which simulated pilots are docked in which NPC station, for the station guest
// list. A Living Universe pilot holds no session, so the stock guest list --
// built from live sessions -- never showed one (owner order, 28 Oct 2026: a
// pilot docked in a station appears in its guest list).
//
// The index is fed the same pilot records the presence sync already produces
// (livingUniversePilotDirectory's records: characterID, corporationID,
// allianceID, warFactionID, stationID, presenceState), per source, and answers
// with the transitions it caused. It sends nothing itself; guestLists turns the
// transitions into the stock OnCharNowInStation / OnCharNoLongerInStation
// notices. Every operation costs the records it is handed, never the whole
// population.

// NPC station IDs. An Upwell structure has its own guest list and notices, and
// Living Universe pilots berth at NPC stations, so anything else is not a guest.
const MIN_NPC_STATION_ID = 60_000_000;
const MAX_NPC_STATION_ID = 64_000_000;

function toPositiveInteger(value, fallback = 0) {
  const numericValue = Number(value);
  return Number.isInteger(numericValue) && numericValue > 0
    ? numericValue
    : fallback;
}

function normalizeSourceID(value) {
  return String(value || "default").trim() || "default";
}

function isNpcStationID(stationID) {
  return stationID >= MIN_NPC_STATION_ID && stationID < MAX_NPC_STATION_ID;
}

// The guest as the stock list carries it: [character, corporation, alliance,
// war faction], None (null) rather than 0 for no alliance or faction.
function buildGuestTuple(pilot) {
  return [
    toPositiveInteger(pilot && pilot.characterID, 0),
    toPositiveInteger(pilot && pilot.corporationID, 0),
    toPositiveInteger(pilot && pilot.allianceID, null),
    toPositiveInteger(pilot && pilot.warFactionID, null),
  ];
}

// A record is a guest only while it is docked: in a station, in a docked
// presence state, and in an NPC station. Sources spell the state their own
// way (LU pilots "docked_offline", player corp members "docked_online"), so
// any "docked*" state is docked; "offline"/"in_space" are not.
function resolveDockedStationID(pilot) {
  const stationID = toPositiveInteger(pilot && pilot.stationID, 0);
  if (!stationID || !isNpcStationID(stationID)) {
    return 0;
  }
  const presenceState = String(pilot && pilot.presenceState || "");
  if (presenceState && !presenceState.startsWith("docked")) {
    return 0;
  }
  return stationID;
}

function sameTuple(left, right) {
  return Boolean(left && right) &&
    left.length === right.length &&
    left.every((value, index) => value === right[index]);
}

function createSyntheticStationGuestIndex() {
  // characterID -> { stationID, tuple, sourceID }
  const guestsByCharacterID = new Map();
  // stationID -> Map(characterID -> tuple)
  const guestsByStationID = new Map();
  // sourceID -> Set(characterID)
  const characterIDsBySource = new Map();

  function detach(characterID) {
    const existing = guestsByCharacterID.get(characterID);
    if (!existing) return null;
    guestsByCharacterID.delete(characterID);
    const station = guestsByStationID.get(existing.stationID);
    if (station) {
      station.delete(characterID);
      if (station.size === 0) guestsByStationID.delete(existing.stationID);
    }
    const sourceMembers = characterIDsBySource.get(existing.sourceID);
    if (sourceMembers) {
      sourceMembers.delete(characterID);
      if (sourceMembers.size === 0) characterIDsBySource.delete(existing.sourceID);
    }
    return existing;
  }

  function attach(characterID, stationID, tuple, sourceID) {
    guestsByCharacterID.set(characterID, { stationID, tuple, sourceID });
    if (!guestsByStationID.has(stationID)) guestsByStationID.set(stationID, new Map());
    guestsByStationID.get(stationID).set(characterID, tuple);
    if (!characterIDsBySource.has(sourceID)) characterIDsBySource.set(sourceID, new Set());
    characterIDsBySource.get(sourceID).add(characterID);
  }

  // One record in, its transitions out: a leave from the station it was in, a
  // join to the station it is in now. A record already shown with the same
  // tuple at the same station changes nothing.
  function applyRecord(pilot, sourceID, transitions) {
    const characterID = toPositiveInteger(pilot && pilot.characterID, 0);
    if (!characterID) return;
    const existing = guestsByCharacterID.get(characterID) || null;
    // A character belongs to the source that listed it first; another source
    // naming it is ignored rather than allowed to move it.
    if (existing && existing.sourceID !== sourceID) return;
    const stationID = resolveDockedStationID(pilot);
    const tuple = stationID ? buildGuestTuple(pilot) : null;
    if (existing && existing.stationID === stationID && sameTuple(existing.tuple, tuple)) {
      return;
    }
    if (existing) {
      detach(characterID);
      transitions.push({ kind: "left", stationID: existing.stationID, tuple: existing.tuple });
    }
    if (stationID) {
      attach(characterID, stationID, tuple, sourceID);
      transitions.push({ kind: "joined", stationID, tuple });
    }
  }

  function upsert(pilots = [], options = {}) {
    const sourceID = normalizeSourceID(options.sourceID);
    const transitions = [];
    for (const pilot of Array.isArray(pilots) ? pilots : []) {
      applyRecord(pilot, sourceID, transitions);
    }
    return transitions;
  }

  // The source's whole list: what it no longer names leaves.
  function sync(pilots = [], options = {}) {
    const sourceID = normalizeSourceID(options.sourceID);
    const list = Array.isArray(pilots) ? pilots : [];
    const listed = new Set();
    for (const pilot of list) {
      const characterID = toPositiveInteger(pilot && pilot.characterID, 0);
      if (characterID) listed.add(characterID);
    }
    const transitions = [];
    for (const characterID of [...(characterIDsBySource.get(sourceID) || [])]) {
      if (listed.has(characterID)) continue;
      const existing = detach(characterID);
      transitions.push({ kind: "left", stationID: existing.stationID, tuple: existing.tuple });
    }
    for (const pilot of list) {
      applyRecord(pilot, sourceID, transitions);
    }
    return transitions;
  }

  function getGuestTuples(stationID) {
    const station = guestsByStationID.get(toPositiveInteger(stationID, 0));
    return station ? [...station.values()].map((tuple) => [...tuple]) : [];
  }

  function getStationID(characterID) {
    const existing = guestsByCharacterID.get(toPositiveInteger(characterID, 0));
    return existing ? existing.stationID : 0;
  }

  function size() {
    return guestsByCharacterID.size;
  }

  return { getGuestTuples, getStationID, size, sync, upsert };
}

module.exports = {
  buildGuestTuple,
  createSyntheticStationGuestIndex,
  isNpcStationID,
  resolveDockedStationID,
};
