"use strict";

// The one place where stock's agent mission code (services/agent, 261223.2) meets the LU missions.
// Port 261223.2 (owner orders 23 Dec): stock agents run and pay stock missions exactly as stock does; at regular
// agents LU missions and stock's are offered in one random mix without quick repeats. Each function here is called
// from one named place in agentMissionRuntime.js and answers "nothing" where stock's own code decides.
//
// Nothing is required at load except Node, the random source (it requires nothing of the server) and
// missionSaveFences.js / objectiveWreckItem.js: agentMissionRuntime requires this file while it is itself loading.

const path = require("path");
const missionSaveFences = require("./missionSaveFences");
const objectiveWreckItem = require("./objectiveWreckItem");

const runtime = () => require(path.join(__dirname, "../../services/agent/agentMissionRuntime"));
const authority = () => require(path.join(__dirname, "../../services/agent/missionAuthority"));
const log = () => require(path.join(__dirname, "../../utils/logger"));
const randomSource = require("../../common/random");

function toPositiveInt(value) {
  const numeric = Math.trunc(Number(value) || 0);
  return Number.isSafeInteger(numeric) && numeric > 0 ? numeric : 0;
}

const isLuMission = (missionID) => authority().isLuExternalMissionID(missionID);

// ---- Offers and lifecycle -------------------------------------------------------------------------
// One offer provider and one lifecycle listener (luMissions/framework.js), both null unless the LU
// missions switch is on. Neither may break a stock mission: faults are logged.
let offerProvider = null;
let missionListener = null;

function setExternalMissionHooks(hooks = {}) {
  const { offerProvider: provider = null, listener = null } = hooks || {};
  offerProvider = typeof provider === "function" ? provider : null;
  missionListener = typeof listener === "function" ? listener : null;
}

// The next mission number, read only: it salts the LU pickers (`past.sequence`). Stock's own
// allocateMissionSequence hands the number out when the offer's record is built.
function peekNextMissionSequence() {
  const result = require(path.join(__dirname, "../../gameStore")).read("missionRuntimeState", "/nextMissionSequence");
  return toPositiveInt(result && result.success ? result.data : 0) || 1;
}

// ---- One random mix (owner, 23 Dec 18:25) ----------------------------------------------------------
// An agent holds ONE mission per pilot (missionsByAgentID; the client asks by agent ID alone). At a regular agent
// each new offer is drawn at random: luMissionsOfferSharePercent (default 50) says how many are LU's, the rest is
// EveJS's own pick, which openStockMissions keeps from repeating itself. Everything read here comes from the save,
// so a restart changes nothing. A mission the pilot already has is never asked again (agentMissionRuntime).

// Basic, CONCORD and militia agents. All others give only EveJS's own missions in EveJS's order: career 12,
// epic arc 10, storyline 6 and 7, COSMOS 8, research 4, tutorial 3, Aura 11, heraldry 13, and every agent with a
// mission list of its own: a random draw, or an LU mission, could stand in for the first part of a story.
const REGULAR_AGENT_TYPE_IDS = new Set([2, 5, 9]);
const RECENT_OFFERS = 8;

function drawsAtRandomInStock(agentRecord) {
  return authority().isOrdinarySecurityAgent(agentRecord) || authority().isOrdinaryDistributionAgent(agentRecord);
}

function isRegularAgent(agentRecord) {
  if (!REGULAR_AGENT_TYPE_IDS.has(Number(agentRecord && agentRecord.agentTypeID))) return false;
  if (drawsAtRandomInStock(agentRecord)) return true; // stock's test: no own list, no storyline
  const { isAgentSpecificMissionIDForAgent, listMissionIDsForAgent } = authority();
  return !listMissionIDsForAgent(agentRecord).some((id) => isAgentSpecificMissionIDForAgent(agentRecord.agentID, id));
}

/**
 * The last missions this agent offered this pilot (declined, quit, expired and done ones), newest last.
 * `keyOf` says what to remember of a mission (default its ID), null = it does not count; each value once.
 */
function offeredLately(agentID, { history, lastMissionID }, keyOf = (id) => id) {
  const known = (id) => (toPositiveInt(id) ? keyOf(toPositiveInt(id)) : null);
  // A new memory each time: only the save counts (C25's reading of it).
  const { recent } = require("./picker").createOfferMemory({ keep: RECENT_OFFERS }).next(0, agentID, { history }, known);
  const last = known(lastMissionID); // still known when the history (128 rows, all agents) lost the row
  return (last ? [...recent.filter((id) => id !== last), last] : recent).slice(-RECENT_OFFERS);
}

/**
 * offerMission, after stock's forced missions and career chains: an LU mission object, "unavailable", or null
 * (stock picks). The side whose turn it is has nothing, or LU only something it offered lately: the other one offers.
 * `past` (C25) is what the save says this pilot was offered, so a restart does not repeat it.
 */
function offer(agentRecord, characterID, characterState) {
  if (!offerProvider) return null;
  const agentID = toPositiveInt(agentRecord && agentRecord.agentID);
  try {
    const setting = Number(require("../../config").luMissionsOfferSharePercent ?? 50);
    const share = Number.isFinite(setting) ? setting : 50;
    if (share <= 0 || !isRegularAgent(agentRecord)) return null;
    const past = {
      history: characterState.history,
      lastMissionID: characterState.lastOfferedMissionIDByAgentID?.[agentID],
      sequence: peekNextMissionSequence(),
    };
    const stockHasOffers = () => authority().listSelectableMissionIDsForAgent(agentRecord).length > 0;
    const luTurn = share >= 100 || randomSource.random() * 100 < share;
    if (!luTurn && stockHasOffers()) return null;
    if (share < 100) {
      const lately = new Set(offeredLately(agentID, past));
      past.offeredLately = (missionID) => lately.has(Number(missionID)); // framework.js asks its other generators first
    }
    const mission = offerProvider(agentRecord, characterID, past) || null;
    return mission && past.offeredLately?.(mission.missionID) && stockHasOffers() ? null : mission;
  } catch (error) {
    log().warn(`[LuMissions] offer provider failed agent=${agentID}: ${error.message}`);
    return null;
  }
}

/**
 * offerMission's stock pick at a regular agent (C25b): stock's own list without the last 8 titles it gave this pilot,
 * at most half of its titles, so a choice always stays. By title, because EveJS holds one mission under several
 * numbers. Stock then draws as it always does; for an agent that would go through
 * its list in a fixed order (mining) one mission is drawn here, never a later part of a chain. Null = stock as it is.
 */
function openStockMissions(agentRecord, characterState) {
  try {
    if (!isRegularAgent(agentRecord)) return null;
  } catch (error) {
    log().warn(`[LuMissions] stock offer mix skipped agent=${agentRecord && agentRecord.agentID}: ${error.message}`);
    return null;
  }
  return (missionIDs) => {
    let pool = missionIDs;
    const fixedOrder = !drawsAtRandomInStock(agentRecord);
    if (fixedOrder) {
      const { getPart } = require("../../config/securityMissionChains");
      const firstParts = pool.filter((id) => !(getPart(authority().getMissionByID(id))?.part > 1));
      if (firstParts.length > 0) pool = firstParts;
    }
    const title = (id) => String(authority().getMissionByID(id)?.localizedName?.text || id);
    const own = new Set(pool.map(Number));
    const agentID = toPositiveInt(agentRecord.agentID);
    const given = offeredLately(agentID, { history: characterState.history,
      lastMissionID: characterState.lastOfferedMissionIDByAgentID?.[agentID] }, (id) => (own.has(id) ? title(id) : null));
    const most = Math.min(RECENT_OFFERS, Math.floor(new Set(pool.map(title)).size / 2));
    const left = new Set(most > 0 ? given.slice(-most) : []);
    const open = pool.filter((id) => !left.has(title(id)));
    return fixedOrder ? [open[Math.floor(randomSource.random() * open.length)]] : open;
  };
}

/** notifyMissionChange and the accepted-mission expiry: heard whether or not the pilot is online. */
function notifyListener(characterID, eventName, agentID) {
  if (!missionListener) return;
  try {
    missionListener(characterID, eventName, agentID);
  } catch (error) {
    log().warn(`[LuMissions] mission listener failed event=${eventName}: ${error.message}`);
  }
}

// ---- Pay, destination, words ----------------------------------------------------------------------
/**
 * buildMissionRewards: the global (+810) LU combat missions author no fixed LP. Their catalogue's level
 * base LP is paid like a computed LP: x system security x Division Connections (x importance). The
 * generator offers chain part 1 only; the settlement offers parts 2-3 with no generator call, so the
 * base LP is read here by content ID for every part. Every other mission keeps `stockLoyaltyPoints`.
 */
function loyaltyPoints(missionID, stockLoyaltyPoints, fixedLoyaltyPoints, multipliers) {
  if (fixedLoyaltyPoints || !isLuMission(missionID)) return stockLoyaltyPoints;
  let base = 0;
  try {
    base = Number(require("./globalMissionPay").baseLoyaltyPointsFor(missionID));
  } catch (_error) {
    return stockLoyaltyPoints; // a missing or broken LU catalogue keeps stock pay
  }
  if (!Number.isFinite(base) || base <= 0) return stockLoyaltyPoints;
  return Math.max(1, Math.round(multipliers.reduce((points, multiplier) => points * multiplier, base)));
}

/** buildMissionRecord: a generated LU courier names its drop-off (a real LU freight route's end). */
function courierDropoff(clientMissionRecord) {
  const stationID = toPositiveInt(clientMissionRecord && clientMissionRecord.luCourierDropoffStationID);
  if (!stationID) return null;
  const station = require(path.join(__dirname, "../../space/worldData")).getStationByID(stationID);
  return { stationID, solarSystemID: toPositiveInt(station && station.solarSystemID) };
}

/** buildAcceptedConversation: right after Accept an LU mission answers with its own accepted line. */
function acceptedAgentSaysKeys(missionRecord, actionResponse) {
  return actionResponse && isLuMission(missionRecord && missionRecord.contentID)
    ? ["messages.mission.accepted.agentsays"]
    : [];
}

// ---- Called by LU code only (exported on agentMissionRuntime, where LU callers look for them) -----
/**
 * MW-6: the time-bonus decision frozen in the turn-in that is being settled, so whoever funds an LU
 * mission books the bonus exactly when the pilot is paid it. Null when no settlement of it is pending.
 */
function getPendingMissionBonusDecision(characterID, agentID, missionSequence) {
  const pending = require(path.join(__dirname, "../../services/agent/missionRewardSettlementState"))
    .findPendingMissionRewardSettlement(characterID, agentID, missionSequence);
  return pending ? pending.bonusAvailable === true : null;
}

/**
 * b31 (R17 C1/K4): rebuild the site of an ACCEPTED mission whose dungeon instance was purged (the LU
 * boot re-seed of pre-b31 combat sites, combatReseed.js). Stock creates a mission site only at accept;
 * this runs that same ensureMissionSiteState for the accepted record and saves the new instance on it.
 * Pay, cargo and every other field stay as accepted.
 */
function rebuildAcceptedMissionSite(characterID, agentID) {
  const missionRuntime = runtime();
  const agentRecord = require(path.join(__dirname, "../../services/agent/agentAuthority")).getAgentByID(toPositiveInt(agentID));
  const missionRecord = missionRuntime.getMissionRecord(characterID, agentID);
  if (!agentRecord || !missionRecord || missionRecord.runtimeStatus !== "accepted") {
    return { success: false, errorMsg: "MISSION_NOT_ACCEPTED" };
  }
  const prepared = missionRuntime.ensureMissionSiteState(characterID, agentRecord, missionRecord,
    missionRuntime.getRuntimeMissionTemplateRecord(missionRecord));
  const saved = require(path.join(__dirname, "../../services/agent/missionRuntimeState"))
    .mutateCharacterState(characterID, (characterState) => {
      const record = characterState.missionsByAgentID[String(agentRecord.agentID)];
      if (!record || record.runtimeStatus !== "accepted") return null;
      for (const field of ["dungeonInstanceID", "missionSystemID", "missionPosition", "missionSiteID", "bookmarkIDsByRole"]) {
        if (prepared[field] !== undefined) record[field] = structuredClone(prepared[field]);
      }
      record.lastUpdatedAtMs = Date.now();
      return structuredClone(record);
    });
  if (!saved || !saved.success || !saved.data) return { success: false, errorMsg: "MISSION_SITE_REBUILD_SAVE_FAILED" };
  return missionSaveFences.fenced("missionRuntimeState", { success: true, data: saved.data },
    "MISSION_SITE_REBUILD_FLUSH_FAILED");
}

module.exports = {
  acceptedAgentSaysKeys,
  courierDropoff,
  isHiddenStockMission: (missionID) => require("../../config/hiddenStockMissions").isHiddenStockMission(missionID),
  loyaltyPoints,
  notifyListener,
  offer,
  openStockMissions,
  placeObjectiveItemInWreck: objectiveWreckItem.place,
  regrantLostWreckItem: objectiveWreckItem.regrantIfWreckGone,
  // Spread into agentMissionRuntime's exports: names that LU code and tests already use there.
  runtimeExports: {
    MISSION_ACCEPT_RETRY_TEXT: missionSaveFences.MISSION_ACCEPT_RETRY_TEXT,
    getPendingMissionBonusDecision,
    noteMissionObjectiveLootedFromWreck: objectiveWreckItem.noteLooted,
    rebuildAcceptedMissionSite,
    setExternalMissionHooks,
  },
};
