"use strict";

// Stand-in sessions for synthetic pilots. A player corporation's NPC member
// uses the server's own player entry points (install and deliver an industry
// job, reprocess, sell, move items into a corp hangar, file a bookmark) by
// calling them with a short-lived docked session object. Those entry points
// then read the pilot's character records, which a synthetic pilot does not
// have. The owning feature registers a provider for its pilot source, and six
// stock readers ask this module before they answer:
//
//   corporationRuntimeState.getCorporationMember  a role-less member row for a
//       served pilot in that corporation (roles come from the session, as for
//       any real member)
//   walletState.getCharacterWallet / adjustCharacterBalanceAsync
//       the pilot's wallet, kept by its provider; it only moves under a key
//   skillState readers                             the pilot's skills, as the
//       server's own skill records, from the provider's skill points
//   careerEventLedger.record / stageCharacter      skipped: career progress
//       lives on the character record, which a synthetic pilot lacks
//   achievementState.recordContribution            skipped, for the same reason
//   bookmarkRuntimeStore.getCharacterRecord        the pilot's ID, name and
//       corporation, so it can make and file bookmarks in shared folders
//
// A pilot is served only when the identity seam (syntheticPilotAuthority) knows it, its pilotSourceID
// has a registered provider, and the provider says it is in that corporation.
// Everyone else gets the stock answer, untouched; with no provider registered
// nothing changes. Ported from the luFleetCore mod's stand-in layer, where
// the same answers were proved against these entry points.

const path = require("path");

const PLAYER_CHARACTER_ID_MAX = 2_000_000_000;

const providers = new Map(); // pilotSourceID -> provider
const stats = { hits: {} };

function hit(name) {
  stats.hits[name] = (stats.hits[name] || 0) + 1;
}

function toId(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : 0;
}

// provider: {
//   isMember(characterID, corporationID?) -> bool   active pilot (in that corp)
//   getWalletBalance(characterID) -> number | null
//   adjustWallet(characterID, amount, { key, description }) -> { success, balance, duplicate?, errorMsg? }
//   getSkillPoints(characterID) -> { [skillTypeID]: skillPoints } | null
// }
function registerProvider(sourceID, provider) {
  const key = String(sourceID || "").trim();
  if (!key) throw new Error("STANDIN_SOURCE_REQUIRED");
  if (!provider || typeof provider.isMember !== "function") throw new Error("STANDIN_PROVIDER_INVALID");
  if (providers.has(key) && providers.get(key) !== provider) throw new Error(`STANDIN_PROVIDER_TAKEN: ${key}`);
  providers.set(key, provider);
  return true;
}

function unregisterProvider(sourceID) {
  return providers.delete(String(sourceID || "").trim());
}

let pilotDirectory = null;
function getPilotDirectory() {
  if (!pilotDirectory) {
    // Through the identity seam, which the pilot directory registers with.
    pilotDirectory = require(path.join(__dirname, "syntheticPilotAuthority"));
  }
  return pilotDirectory;
}

// A synthetic pilot's record, read once and kept: these readers sit on hot
// paths (dogma reads skills every tick) and an LU pilot never changes source.
// A record that is not found is read again next time (a member joining).
// Only the fields read here are kept: the directory hands back a full clone,
// and every LU pilot whose wallet or skills are read lands in this cache.
const PILOT_CACHE_MAX = 50_000;
const pilotCache = new Map();
function pilotRecordOf(id) {
  const cached = pilotCache.get(id);
  if (cached) return cached;
  let pilot = null;
  try {
    pilot = getPilotDirectory().getPilotRecord(id);
  } catch (_) {
    return null;
  }
  if (!pilot) return null;
  const kept = Object.freeze({
    pilotSourceID: pilot.pilotSourceID,
    corporationID: pilot.corporationID,
    allianceID: pilot.allianceID,
    characterName: pilot.characterName || pilot.name || null,
  });
  if (pilotCache.size >= PILOT_CACHE_MAX) pilotCache.clear();
  pilotCache.set(id, kept);
  return kept;
}

// The provider and pilot record behind a served synthetic pilot, or null.
// Cheap for a player: one comparison and no lookup.
function resolve(characterID, corporationID = 0) {
  const id = toId(characterID);
  if (id <= PLAYER_CHARACTER_ID_MAX || providers.size === 0) return null;
  const pilot = pilotRecordOf(id);
  if (!pilot) return null;
  const provider = providers.get(String(pilot.pilotSourceID || ""));
  if (!provider) return null;
  const corpID = toId(corporationID);
  if (corpID && toId(pilot.corporationID) !== corpID) return null;
  try {
    if (!provider.isMember(id, corpID || toId(pilot.corporationID))) return null;
  } catch (_) {
    return null;
  }
  return { id, pilot, provider };
}

function isServed(characterID, corporationID = 0) {
  return resolve(characterID, corporationID) !== null;
}

// ---- the answers the stock readers give for a served pilot ----

function corporationMemberRow(corporationID, characterID) {
  const found = resolve(characterID, corporationID);
  if (!found) return null;
  hit("getCorporationMember");
  return {
    characterID: found.id,
    corporationID: toId(corporationID),
    startDate: "0",
    title: "",
    divisionID: null,
    squadronID: null,
    roles: "0",
    grantableRoles: "0",
    rolesAtHQ: "0",
    grantableRolesAtHQ: "0",
    rolesAtBase: "0",
    grantableRolesAtBase: "0",
    rolesAtOther: "0",
    grantableRolesAtOther: "0",
    baseID: null,
    titleMask: 0,
    blockRoles: null,
    accountKey: null,
    isCEO: false,
    synthetic: true,
  };
}

function characterWallet(characterID) {
  const found = resolve(characterID);
  if (!found || typeof found.provider.getWalletBalance !== "function") return null;
  hit("getCharacterWallet");
  return {
    characterID: found.id,
    balance: Number(found.provider.getWalletBalance(found.id)) || 0,
    aurBalance: 0,
    plexBalance: 0,
    balanceChange: 0,
  };
}

// null: not a served pilot, the stock adjust runs. Otherwise the result the
// stock adjust would give. A synthetic wallet only moves under a key, so a
// replay never charges twice.
async function adjustCharacterBalance(characterID, amount, options = {}, metadata = {}) {
  const found = resolve(characterID);
  if (!found || typeof found.provider.adjustWallet !== "function") return null;
  hit("adjustCharacterBalanceAsync");
  const key = String((options && options.idempotencyKey) || (metadata && metadata.commandID) || "").trim();
  const delta = Number(amount);
  if (!key || !Number.isFinite(delta)) return { success: false, errorMsg: "INVALID_AMOUNT" };
  // The typed wallet result stores ISK in whole cents (stock cents kind), and the player-corp wallet posts roundIsk(amount):
  // report what was posted, not the caller's raw fraction (a 12.345 charge is a 12.35 posting).
  const posted = Math.round(delta * 100) / 100;
  const before = Number(found.provider.getWalletBalance ? found.provider.getWalletBalance(found.id) : 0) || 0;
  // Nothing to move (a free job): succeed without a journal entry.
  if (delta === 0) {
    const settled = Math.round(before * 100) / 100;
    return { success: true, delta: 0, data: { characterID: found.id, balance: settled, previousBalance: settled, delta: 0, synthetic: true } };
  }
  let result;
  try {
    result = await found.provider.adjustWallet(found.id, delta, {
      key,
      description: String((options && (options.reason || options.description)) || (metadata && metadata.source) || "server charge"),
    });
  } catch (_) {
    return { success: false, errorMsg: "INVALID_AMOUNT" };
  }
  if (!result || result.success !== true) {
    return {
      success: false,
      errorMsg: result && result.errorMsg === "INSUFFICIENT_FUNDS" ? "INSUFFICIENT_FUNDS" : "INVALID_AMOUNT",
      providerError: result && result.errorMsg,
    };
  }
  const balance = Math.round((Number(result.balance) || 0) * 100) / 100;
  return {
    success: true,
    delta: posted,
    data: { characterID: found.id, balance, previousBalance: Math.round(before * 100) / 100, delta: posted, synthetic: true, duplicate: Boolean(result.duplicate) },
  };
}

// EVE's level thresholds: 250 * rank * 2^(2.5 (level - 1)).
function levelForPoints(rank, points) {
  for (let level = 5; level >= 1; level -= 1) {
    if (points >= Math.ceil(rank * 250 * 2 ** (2.5 * (level - 1)))) return level;
  }
  return 0;
}

// The pilot's skills as skillState's records (buildSkillRecord's shape),
// sorted by typeID, levels from the provider's skill points; null when the
// pilot is not served. skillTypeOf(typeID) and skillFlagID come from
// skillState itself.
const SKILL_RECORDS_TTL_MS = 1_000;
const skillRecordCache = new Map(); // characterID -> { atMs, records, map }
function cachedSkillEntry(characterID, skillTypeOf, skillFlagID) {
  const found = resolve(characterID);
  if (!found || typeof found.provider.getSkillPoints !== "function") return null;
  hit("skills");
  const nowMs = Date.now();
  const cached = skillRecordCache.get(found.id);
  if (cached && nowMs - cached.atMs < SKILL_RECORDS_TTL_MS) return cached;
  const records = buildSkillRecords(found, skillTypeOf, skillFlagID);
  const entry = { atMs: nowMs, records, map: null };
  if (skillRecordCache.size >= PILOT_CACHE_MAX) skillRecordCache.clear();
  skillRecordCache.set(found.id, entry);
  return entry;
}

function skillRecords(characterID, skillTypeOf, skillFlagID = 7) {
  const entry = cachedSkillEntry(characterID, skillTypeOf, skillFlagID);
  return entry ? entry.records.map((record) => ({ ...record })) : null;
}

// skillState.getCachedCharacterSkillMap's answer: like the stock cached map,
// one shared read-only Map (built once per cache entry, not per call: dogma
// asks every tick); null when the pilot is not served.
function skillMap(characterID, skillTypeOf, skillFlagID = 7) {
  const entry = cachedSkillEntry(characterID, skillTypeOf, skillFlagID);
  if (!entry) return null;
  if (!entry.map) entry.map = new Map(entry.records.map((record) => [record.typeID, { ...record }]));
  return entry.map;
}

function buildSkillRecords(found, skillTypeOf, skillFlagID) {
  const points = found.provider.getSkillPoints(found.id) || {};
  const records = [];
  for (const [typeKey, value] of Object.entries(points)) {
    const typeID = toId(typeKey);
    const skillPoints = Math.max(0, Number(value) || 0);
    if (!typeID) continue;
    const type = typeof skillTypeOf === "function" ? skillTypeOf(typeID) : null;
    const rank = type ? Number(type.skillRank) || 1 : 1;
    const level = levelForPoints(rank, skillPoints);
    if (level <= 0) continue;
    records.push({
      itemID: Number(`${found.id}${String(typeID).padStart(5, "0")}`),
      typeID,
      ownerID: found.id,
      locationID: found.id,
      flagID: Number(skillFlagID) || 7,
      categoryID: 16,
      groupID: type && type.groupID !== undefined ? type.groupID : null,
      groupName: type && type.groupName !== undefined ? type.groupName : null,
      itemName: type ? type.typeName || type.itemName || type.name || null : null,
      published: type && type.published !== undefined ? Boolean(type.published) : true,
      skillLevel: level,
      trainedSkillLevel: level,
      effectiveSkillLevel: level,
      virtualSkillLevel: null,
      skillRank: rank,
      skillPoints,
      trainedSkillPoints: skillPoints,
      inTraining: false,
      trainingStartSP: skillPoints,
      trainingDestinationSP: skillPoints,
      trainingStartTime: null,
      trainingEndTime: null,
    });
  }
  return records.sort((left, right) => left.typeID - right.typeID);
}

// Whether a write to the pilot's own character record (career events,
// achievements) is skipped: true for a served synthetic pilot.
function skipsCharacterRecordWrite(characterID, name) {
  if (!resolve(characterID)) return false;
  hit(name);
  return true;
}

function bookmarkCharacterRecord(characterID) {
  const found = resolve(characterID);
  if (!found) return null;
  hit("bookmarkRuntimeStore.getCharacterRecord");
  return {
    characterID: found.id,
    characterName: String(found.pilot.characterName || `Pilot ${found.id}`),
    corporationID: toId(found.pilot.corporationID),
    allianceID: toId(found.pilot.allianceID) || null,
    synthetic: true,
  };
}

// ---- the session ----

// A docked session for a synthetic pilot, enough for the industry,
// reprocessing, market and inventory entry points. stationID, or structureID
// (+ structureTypeID; solarSystemID required) for a pilot docked in a player
// structure. roles: BigInt corp role mask the pilot acts with (the caller
// decides; a real member would hold them too).
function createSession({
  characterID,
  characterName,
  corporationID,
  allianceID = null,
  stationID,
  structureID = null,
  structureTypeID = null,
  solarSystemID,
  constellationID = null,
  regionID = null,
  roles = 0n,
  accountKey = 1000,
  hqStationID = null,
  onNotification = null,
} = {}) {
  const charID = toId(characterID);
  const corpID = toId(corporationID);
  const structure = toId(structureID);
  const station = structure || toId(stationID);
  const systemID = toId(solarSystemID);
  if (!charID || !corpID || !station) throw new Error("STANDIN_SESSION_FIELDS_REQUIRED");
  // A structure has no station record: its system comes only from the caller.
  if (structure && !systemID) throw new Error("STANDIN_SESSION_FIELDS_REQUIRED");
  // Docked in a structure the session carries what applyCharacterToSession
  // sets there: stationid* null, structureid* the structure, locationid the
  // system.
  const dock = structure
    ? {
        stationid: null,
        stationID: null,
        stationid2: null,
        structureid: structure,
        structureID: structure,
        structureTypeID: toId(structureTypeID) || null,
        locationid: systemID,
      }
    : { stationid: station, stationID: station, locationid: station };
  const mask = typeof roles === "bigint" ? roles : BigInt(roles || 0);
  const notifications = [];
  return {
    standIn: true,
    characterID: charID,
    charid: charID,
    characterName: characterName || `pilot ${charID}`,
    corporationID: corpID,
    corpid: corpID,
    allianceid: allianceID || null,
    ...dock,
    solarsystemid: systemID || null,
    solarsystemid2: systemID || null,
    constellationid: toId(constellationID) || null,
    regionid: toId(regionID) || null,
    corprole: mask,
    rolesAtAll: mask,
    rolesAtHQ: mask,
    rolesAtBase: mask,
    rolesAtOther: 0n,
    hqID: toId(hqStationID) || station,
    baseID: toId(hqStationID) || station,
    corpAccountKey: accountKey,
    userid: 0,
    clientID: 0,
    notifications,
    sendNotification(name, idType, payload) {
      notifications.push({ name, idType });
      if (typeof onNotification === "function") {
        try {
          onNotification(name, idType, payload);
        } catch (_) {
          // A listener never breaks the call it listens to.
        }
      }
    },
  };
}

module.exports = {
  PLAYER_CHARACTER_ID_MAX,
  SUPPORTS_STRUCTURES: true,
  adjustCharacterBalance,
  bookmarkCharacterRecord,
  characterWallet,
  corporationMemberRow,
  createSession,
  isServed,
  levelForPoints,
  registerProvider,
  skillMap,
  skillRecords,
  skipsCharacterRecordWrite,
  stats,
  unregisterProvider,
  _testing: {
    setPilotDirectory: (directory) => { pilotDirectory = directory; },
    clearProviders: () => {
      providers.clear();
      pilotCache.clear();
      skillRecordCache.clear();
    },
  },
};
