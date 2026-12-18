"use strict";

// Interim identity layer, used only until luFleetCore publishes its own
// (overlap map row 7). Same surface as LU's livingUniversePilotDirectory for
// the calls the member service makes, and the same record shape
// (buildPilotRecord), so the swap is drop-in:
//
//   pilotDirectory: prepareActorIdentities, syncActors, syncActorChanges,
//                   getPilotRecord, removePilots
//   chatRuntime:    syncSyntheticCorporationMembers, upsertSyntheticCorporationMembers,
//                   removeSyntheticPilotMembers  (no-ops here)
//   projection:     PLAYER_CORP_MEMBER_PILOT_SOURCE_ID, registerSyntheticEmployeeRemover
//
// What this does NOT do: show members in the native corp Members list, corp
// chat or Local. Raw eve.js has nowhere to put them yet; that is core's job.
// Members still exist, work, pay tax and answer /corpmember.

const PILOT_CHARACTER_ID_BASE = 2_120_000_000;
const OWNER_TYPE_ID = 1373; // Character type, as LU's directory uses.
const PLAYER_CORP_MEMBER_PILOT_SOURCE_ID = "player_corp_members";

const FIRST = ["Aira", "Bren", "Cato", "Dena", "Eskel", "Fara", "Galen", "Hesk", "Ilka", "Jorun", "Kael", "Lysa", "Maro", "Nira", "Orin", "Pell", "Quen", "Ryla", "Soren", "Tova", "Ulan", "Vesk", "Wren", "Yara"];
const LAST = ["Ardent", "Brakkar", "Corvane", "Dunmore", "Ekholt", "Farrow", "Grisk", "Halden", "Ivaro", "Jessar", "Kordo", "Lantis", "Morrow", "Nadeau", "Okkelen", "Prax", "Raskel", "Sundar", "Tarrin", "Velmont"];

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function actorNumberOf(actor) {
  const match = String(actor && actor.actorID || "").match(/(\d+)$/);
  return match ? Number(match[1]) : 0;
}

function buildName(actorNumber) {
  return `${FIRST[actorNumber % FIRST.length]} ${LAST[Math.floor(actorNumber / FIRST.length) % LAST.length]}`;
}

function createInterimIdentity() {
  const pilots = new Map();
  const sourceOf = new Map();
  const removers = new Map();

  function ensureIdentity(actor) {
    const existing = actor.pilot && typeof actor.pilot === "object" ? actor.pilot : {};
    if (toPositiveInt(existing.characterID, 0) > 0 && existing.characterName) return false;
    const actorNumber = actorNumberOf(actor);
    actor.pilot = {
      ...existing,
      characterID: PILOT_CHARACTER_ID_BASE + actorNumber,
      characterName: buildName(actorNumber),
      gender: actorNumber % 2,
      typeID: OWNER_TYPE_ID,
      raceID: 1,
      bloodlineID: 1,
      ancestryID: 1,
      schoolID: 11,
      corporationID: toPositiveInt(actor.corporationID, toPositiveInt(existing.corporationID, 0)),
      securityStatus: 0,
      createDateTime: new Date(0).toISOString(),
      title: String(existing.title || "Corporation Member"),
    };
    return true;
  }

  function buildRecord(actor, sourceID, presence = {}) {
    const identity = actor.pilot;
    const stationID = toPositiveInt(presence.stationID, 0) || null;
    return {
      characterID: identity.characterID,
      characterName: identity.characterName,
      typeID: identity.typeID,
      gender: identity.gender,
      raceID: identity.raceID,
      bloodlineID: identity.bloodlineID,
      ancestryID: identity.ancestryID,
      schoolID: identity.schoolID,
      corporationID: toPositiveInt(actor.corporationID, identity.corporationID),
      allianceID: null,
      securityStatus: identity.securityStatus,
      createDateTime: identity.createDateTime,
      solarSystemID: toPositiveInt(presence.solarSystemID, toPositiveInt(actor.currentSystemID, 0)),
      stationID,
      homeStationID: toPositiveInt(actor.homeStationID, 0) || null,
      title: identity.title,
      syntheticNpcPilot: true,
      loginDisabled: true,
      accountID: 0,
      actorID: String(actor.actorID || ""),
      role: String(actor.role || ""),
      currentAssignment: String(presence.assignment || actor.currentAssignment || ""),
      presenceState: String(presence.state || (stationID ? "docked" : "in_space")),
      localVisible: presence.localVisible === true,
      corporationChatVisible: presence.corporationChatVisible === true,
      pilotSourceID: sourceID,
    };
  }

  function sync(actors, options = {}, replaceSource) {
    const sourceID = String(options.sourceID || "default");
    const list = (Array.isArray(actors) ? actors : []).filter((actor) => actor && typeof actor === "object");
    const next = new Map();
    let identitiesChanged = false;
    for (const actor of list) {
      identitiesChanged = ensureIdentity(actor) || identitiesChanged;
      const presence = typeof options.resolvePresence === "function" ? options.resolvePresence(actor) || {} : {};
      const record = buildRecord(actor, sourceID, presence);
      next.set(record.characterID, record);
    }
    const removedCharacterIDs = [];
    if (replaceSource) {
      for (const [characterID, source] of sourceOf) {
        if (source === sourceID && !next.has(characterID)) {
          pilots.delete(characterID);
          sourceOf.delete(characterID);
          removedCharacterIDs.push(characterID);
        }
      }
    }
    for (const [characterID, record] of next) {
      pilots.set(characterID, record);
      sourceOf.set(characterID, sourceID);
    }
    return { sourceID, identitiesChanged, pilots: [...next.values()].map(clone), removedCharacterIDs };
  }

  const pilotDirectory = Object.freeze({
    PILOT_CHARACTER_ID_BASE,
    prepareActorIdentities(actors = []) {
      const changedActorIDs = [];
      for (const actor of Array.isArray(actors) ? actors : []) {
        if (actor && ensureIdentity(actor)) changedActorIDs.push(actor.actorID);
      }
      return { changedActorIDs };
    },
    syncActors: (actors, options) => sync(actors, options, true),
    syncActorChanges: (actors, options) => sync(actors, options, false),
    getPilotRecord(characterID) {
      const record = pilots.get(toPositiveInt(characterID, 0));
      return record ? clone(record) : null;
    },
    removePilots(characterIDs = [], options = {}) {
      const sourceID = options.sourceID === undefined ? null : String(options.sourceID);
      const removed = [];
      for (const value of Array.isArray(characterIDs) ? characterIDs : [characterIDs]) {
        const characterID = toPositiveInt(value, 0);
        if (!pilots.has(characterID)) continue;
        if (sourceID && sourceOf.get(characterID) !== sourceID) continue;
        removed.push(clone(pilots.get(characterID)));
        pilots.delete(characterID);
        sourceOf.delete(characterID);
      }
      return { removed };
    },
    listPilots: () => [...pilots.values()].map(clone),
  });

  const chatRuntime = Object.freeze({
    syncSyntheticCorporationMembers: () => ({ success: true, interim: true }),
    upsertSyntheticCorporationMembers: () => ({ success: true, interim: true }),
    removeSyntheticPilotMembers: () => ({ success: true, interim: true }),
  });

  const projection = Object.freeze({
    PLAYER_CORP_MEMBER_PILOT_SOURCE_ID,
    registerSyntheticEmployeeRemover(sourceID, remover) {
      if (!sourceID || typeof remover !== "function") return { success: false, errorMsg: "REMOVER_INVALID" };
      removers.set(String(sourceID), remover);
      return { success: true };
    },
    removerFor: (sourceID) => removers.get(String(sourceID)) || null,
  });

  return Object.freeze({ pilotDirectory, chatRuntime, projection, interim: true });
}

module.exports = { PILOT_CHARACTER_ID_BASE, PLAYER_CORP_MEMBER_PILOT_SOURCE_ID, createInterimIdentity };
