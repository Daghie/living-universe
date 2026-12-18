"use strict";

// Members act like real players (step 2 spec, "Using raw eve.js without a
// player session"): for each action the mod opens a short stand-in session
// for the member, docked at the corp HQ, calls raw eve.js's own entry point
// (install or deliver an industry job, reprocess, move items into a corp
// hangar) and drops the session. Raw then handles timers, materials, blueprint
// state and fees.
//
// Raw reads character records members do not have. luFleetCore's stand-in
// layer (CONTRACT §12) answers those reads from the identity layer and from
// the provider this module registers: the member's corp, its Dynamic Corp
// wallet and its skills, trained up to now.
//
// createStandIn(deps) -> {
//   available: bool,                       core has standIn and the provider is registered
//   sessionFor(characterID, { roles, stationID }) -> { success, data: { session, member, corporation, station } }
//                                          (stationID: docked elsewhere than the HQ, e.g. a courier at its destination)
//   ROLE: { ... }                          raw's role bits (BigInt), from industryConstants
//   rolesFor({ industry, science, hangarFlags, walletKey }) -> BigInt mask
// }

const DEFAULT_ACCOUNT_KEY = 1000;
const WALLET_KEY_PREFIX = "raw:";

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

function createStandIn(deps = {}) {
  const { core, sourceID, store, wallets, settledSkills, getCorporationRecord, getStationByID, industryConstants } = deps;
  const log = deps.log || null;
  for (const [name, value] of Object.entries({ sourceID, store, wallets, settledSkills, getCorporationRecord, getStationByID })) {
    if (!value) throw new TypeError(`createStandIn requires ${name}`);
  }
  const standIn = core && core.standIn && typeof core.standIn.registerProvider === "function" ? core.standIn : null;

  function activeMember(characterID, corporationID = 0) {
    const member = store.getMember(toPositiveInt(characterID, 0));
    if (!member || member.state !== "active") return null;
    if (corporationID && toPositiveInt(member.corporationID, 0) !== toPositiveInt(corporationID, 0)) return null;
    return member;
  }

  const provider = Object.freeze({
    isMember: (characterID, corporationID) => Boolean(activeMember(characterID, corporationID)),
    getWalletBalance: (characterID) => wallets.getBalance(characterID),
    adjustWallet(characterID, amount, { key, description } = {}) {
      const posted = wallets.post({
        characterID,
        key: `${WALLET_KEY_PREFIX}${key}`,
        amount,
        reason: description || "server charge",
      });
      if (!posted || posted.success !== true) {
        const errorMsg = posted && posted.errorMsg === "PLAYER_CORP_WALLET_INSUFFICIENT" ? "INSUFFICIENT_FUNDS" : (posted && posted.errorMsg) || "WALLET_FAILED";
        return { success: false, errorMsg };
      }
      return { success: true, balance: Number(posted.data && posted.data.balance) || 0, duplicate: Boolean(posted.data && posted.data.duplicate) };
    },
    getSkillPoints(characterID) {
      const member = activeMember(characterID);
      return member ? settledSkills(member) || {} : {};
    },
  });

  let available = false;
  if (standIn) {
    try {
      standIn.registerProvider(sourceID, provider);
      available = true;
    } catch (error) {
      if (log) log.warn(`stand-in provider not registered: ${error.message}`);
    }
  }

  const C = industryConstants || null;
  const ROLE = C
    ? Object.freeze({
      factoryManager: BigInt(C.ROLE_FACTORY_MANAGER),
      factoryManufacturing: BigInt(C.ROLE_FACTORY_MANUFACTURING || 0),
      factoryScience: BigInt(C.ROLE_FACTORY_SCIENCE || 0),
    })
    : Object.freeze({});

  // The corp roles one action needs: industry roles, take and query on the
  // hangar divisions it reads or writes, and take on the wallet division
  // that pays (a corp-paid job).
  function rolesFor({ industry = false, science = false, hangarFlags = [], walletKey = 0 } = {}) {
    if (!C) return 0n;
    let mask = 0n;
    if (industry || science) mask |= ROLE.factoryManager;
    if (industry) mask |= ROLE.factoryManufacturing;
    if (science) mask |= ROLE.factoryScience;
    for (const flag of hangarFlags) {
      const take = C.CORP_HANGAR_TAKE_ROLE_BY_FLAG && C.CORP_HANGAR_TAKE_ROLE_BY_FLAG[flag];
      const query = C.CORP_HANGAR_QUERY_ROLE_BY_FLAG && C.CORP_HANGAR_QUERY_ROLE_BY_FLAG[flag];
      if (take !== undefined) mask |= BigInt(take);
      if (query !== undefined) mask |= BigInt(query);
    }
    if (walletKey) {
      const take = C.CORP_WALLET_TAKE_ROLE_BY_KEY && C.CORP_WALLET_TAKE_ROLE_BY_KEY[walletKey];
      if (take !== undefined) mask |= BigInt(take);
    }
    return mask;
  }

  // A session for one action: the member docked at its corp's HQ (or at
  // stationID, a station or a player structure) with the
  // given roles. Refused when the stand-in layer is off, the member is not
  // active, or the corp has no HQ station.
  function sessionFor(characterID, { roles = 0n, accountKey = DEFAULT_ACCOUNT_KEY, onNotification = null, stationID: dockedAt = 0 } = {}) {
    if (!available) return { success: false, errorMsg: "STANDIN_UNAVAILABLE" };
    const member = activeMember(characterID);
    if (!member) return { success: false, errorMsg: "STANDIN_NOT_A_MEMBER" };
    const corporationID = toPositiveInt(member.corporationID, 0);
    const corporation = getCorporationRecord(corporationID);
    const hqStationID = toPositiveInt(corporation && (corporation.stationID || corporation.hqID), 0);
    if (!hqStationID) return { success: false, errorMsg: "STANDIN_NO_HQ" };
    const stationID = toPositiveInt(dockedAt, 0) || hqStationID;
    const station = getStationByID(stationID) || {};
    // Docked in a player structure (S1). An older luFleetCore ignores
    // structureID and would build a station session with a wrong location:
    // refuse, and the caller treats it like no session.
    const structure = station.isStructure === true;
    if (structure && standIn.supportsStructures !== true) return { success: false, errorMsg: "STANDIN_STRUCTURE_UNSUPPORTED" };
    const session = standIn.createSession({
      characterID: member.characterID,
      characterName: (member.pilot && member.pilot.characterName) || null,
      corporationID,
      allianceID: (corporation && corporation.allianceID) || null,
      stationID,
      ...(structure ? { structureID: stationID, structureTypeID: station.typeID } : {}),
      solarSystemID: station.solarSystemID,
      constellationID: station.constellationID,
      regionID: station.regionID,
      roles,
      accountKey,
      hqStationID,
      onNotification,
    });
    return { success: true, data: { session, member, corporation, station } };
  }

  return Object.freeze({ available, provider, ROLE, rolesFor, sessionFor, WALLET_KEY_PREFIX });
}

module.exports = { createStandIn, WALLET_KEY_PREFIX };
