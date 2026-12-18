"use strict";

// Achievement sources for boarding ships, social actions and the Abyssal and signature values.
// The domain code that owns each action calls the adapters below once the action is committed
// (see ./index.js); every adapter is defensive and never throws into its caller.
//
// What each method counts (client 24.02: localization of the contribution methods and the
// achievements that use them, plus the parameter types in parameter_types/controllers/matchertypes):
//   Board Ship (cumulative / set)  boarding a ship: the pilot's active ship changes. The set variant collects
//                                  the distinct ship types boarded (target_parameter ship_type).
//   Enter Abyssal Deadspace        a pilot admitted to an Abyssal pocket; abyssal_level is the filament tier
//                                  (abyss.common TIER_0 .. TIER_6) and ship_type the hull entered with.
//   Send a Chat Message            a message accepted into a chat channel (never a slash command).
//   Fleet up                       joining a fleet through an accepted invitation.
//   Send an EVE Mail               an EVE Mail sent to at least one other capsuleer.
//   Add new Contacts               a capsuleer added to the personal contact list.
//   Join a Corporation             joining a capsuleer-run (player) corporation through its application.
//   Create a Corporation           founding a corporation.
const common = require("./common");

const METHOD_IDS = {
  BOARD_SHIP: "be8701df-38e1-56cb-b778-36361928ebc1",
  BOARD_SHIP_SET: "9e7af792-250f-566f-837b-8fb8e62627b1",
  ENTER_ABYSSAL: "18e75cba-208a-58a1-96a5-2fdae3252be8",
  SEND_CHAT_MESSAGE: "fd9d7e2b-d297-5be3-920e-868c84dce6ec",
  FLEET_UP: "4906cef2-5479-59ab-af43-3c25767514b4",
  SEND_EVE_MAIL: "0677c0f3-66c2-5e25-af00-f9b47418ed1d",
  ADD_CONTACT: "6e51212b-f095-5e57-b58a-0e2bfd080ae5",
  JOIN_CORPORATION: "fb4949b3-5314-5eaa-a58c-fd66e52a5213",
  CREATE_CORPORATION: "779e6628-a3d7-59b5-99a8-99234d28a13d",
};

const helpers = () => common.helpers;
const positive = (value) => helpers().positiveInteger(value);

// A receipt of an event that can repeat. It lives in the achievement's hidden unique values, so a replayed
// delivery counts once.
const RECEIPT_TYPE = "social_event";

// ---- skipping goals that can no longer progress ------------------------------------------------------------
// Chat is the hot path: every accepted message would otherwise rewrite the pilot's achievement row. Once every
// goal of a parameterless method is complete, the method is left alone for a while and looked at again after
// MEMO_MS (a goal released later starts counting then).
const MEMO_MS = 10 * 60 * 1000;
const saturatedUntilMs = new Map();

// Whether every goal of the method that can count now is complete, and until when that may be trusted (the
// earliest release of a goal not yet out, at most MEMO_MS).
function methodGoalsStatus(characterID, methodID, nowMs) {
  const authority = require("../achievementAuthority");
  const state = common.state;
  const ids = authority.getAchievementDefinitions().indexes.achievementIdsByMethodId[methodID] || [];
  let open = 0;
  let until = nowMs + MEMO_MS;
  for (const id of ids) {
    const achievement = authority.getAchievementById(id);
    if (!achievement || achievement.archived === true) continue;
    const release = Number(achievement.release_date_unix_ms) || 0;
    const expiry = Number(achievement.expiration_date_unix_ms) || 0;
    if (release && nowMs < release) {
      until = Math.min(until, release);
      continue;
    }
    if (expiry && nowMs > expiry) continue;
    const current = state.getAchievementState(characterID, id);
    if (!current || !current.completedAtMs) open += 1;
  }
  return { complete: open === 0, until };
}

function recordSimple(characterID, methodID, receipt = "") {
  const id = positive(characterID);
  if (!id) return { success: true, data: { changed: false } };
  const memoKey = `${id}:${methodID}`;
  const nowMs = Date.now();
  if ((saturatedUntilMs.get(memoKey) || 0) > nowMs) return { success: true, data: { changed: false } };
  const contribution = receipt
    ? { delta: 1, uniqueValueType: RECEIPT_TYPE, valuesByType: { [RECEIPT_TYPE]: [receipt] } }
    : { delta: 1, valuesByType: {} };
  const result = common.state.recordContribution(id, methodID, contribution);
  // Look at the goals again only after the first record of a session and whenever one has just completed.
  const notices = result && result.data && result.data.notices;
  const firstLook = !saturatedUntilMs.has(memoKey);
  if (result && result.success && (firstLook || (Array.isArray(notices) && notices.some((n) => n.completed)))) {
    const status = methodGoalsStatus(id, methodID, nowMs);
    saturatedUntilMs.set(memoKey, status.complete ? status.until : 0);
  }
  return result;
}

function guarded(fn) {
  return (...args) => {
    try {
      return fn(...args);
    } catch (error) {
      return { success: false, errorMsg: error && error.message || "ACHIEVEMENT_SOCIAL_FAILED" };
    }
  };
}

// ---- boarding ----------------------------------------------------------------------------------------------
// Called after a pilot has boarded a ship (the active ship changed). Re-boarding the ship already flown is not
// reported by the caller.
function recordShipBoarded(characterID, shipTypeID, options = {}) {
  const typeID = positive(shipTypeID);
  if (!positive(characterID) || !typeID) return { success: true, data: { changed: false } };
  const valuesByType = { ship_type: [typeID] };
  const nowMs = positive(options && options.nowMs);
  const cumulative = common.state.recordContribution(characterID, METHOD_IDS.BOARD_SHIP,
    { delta: 1, valuesByType, ...(nowMs ? { nowMs } : {}) });
  const set = common.state.recordContribution(characterID, METHOD_IDS.BOARD_SHIP_SET,
    { delta: 1, valuesByType, ...(nowMs ? { nowMs } : {}) });
  return {
    success: Boolean(cumulative && cumulative.success && set && set.success),
    data: { changed: helpers().changed(cumulative) || helpers().changed(set) },
  };
}

// ---- Abyssal tier and entry ---------------------------------------------------------------------------------
// The tier of a run, 0..6, or -1 when it cannot be told. A run saved by the Abyssal owner holds a compact versioned
// reference without the tier; its own resolver supplies it (the same reading as the Career Program's).
function abyssalTierOf(run) {
  let value = run && (run.tier ?? (run.contentProfile && run.contentProfile.tier));
  const profile = run && run.contentProfile;
  if (profile && Object.hasOwn(profile, "abyssalContentProfileReferenceSchemaVersion")) {
    let resolved;
    try {
      resolved = require("../../../abyssal").transport.AbyssalContentManagerService
        .resolvePersistedFilamentDefinition(profile);
    } catch (_) { return -1; }
    if (!resolved || !resolved.success || (value !== undefined &&
        (typeof value !== "number" || value !== (resolved.definition && resolved.definition.tier)))) return -1;
    value = resolved.definition && resolved.definition.tier;
  }
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 6 ? value : -1;
}

// The values an Abyssal event reports for one pilot of a run: abyssal_level (the tier, value type "level") and
// ship_type (the hull the pilot went in with, from the run's roster). Empty where the run tells nothing.
function buildAbyssalRunValues(characterID, pocketState = {}) {
  const valuesByType = {};
  try {
    const tier = abyssalTierOf(pocketState);
    if (tier >= 0) valuesByType.level = [tier];
    const roster = Array.isArray(pocketState && pocketState.participantRoster) ? pocketState.participantRoster : [];
    const entry = roster.find((row) => positive(row && row.characterID) === positive(characterID));
    const shipTypeID = positive(entry && entry.shipTypeID);
    if (shipTypeID) valuesByType.ship_type = [shipTypeID];
  } catch (_) { /* the event is then reported without these values */ }
  return valuesByType;
}

// A pilot admitted to an Abyssal pocket. The receipt is the run and the pilot, so a pilot counts once per run.
function recordAbyssalEntry(characterID, pocketState = {}, options = {}) {
  const run = positive(pocketState && pocketState.instanceID);
  if (!positive(characterID) || !run) return { success: true, data: { changed: false } };
  const eventKey = options.eventKey || `abyssal-entry:${run}:${characterID}`;
  return helpers().recordCompletedOutcome(characterID, METHOD_IDS.ENTER_ABYSSAL, eventKey,
    buildAbyssalRunValues(characterID, pocketState));
}

// ---- signatures ---------------------------------------------------------------------------------------------
// A signature's type is the scan strength attribute of its site (the client's explorationSites: ore 211, gas 209,
// relic 210, data 208, wormhole 1908, combat 1136; signature_type values). The scan result already carries it.
function buildSignatureTypeValues(solarSystemID, signatureID, options = {}) {
  const valuesByType = {};
  try {
    const system = positive(solarSystemID);
    if (!system || !String(signatureID || "").trim()) return valuesByType;
    const runtime = require("../../exploration/signatures/signatureRuntime");
    const site = runtime.resolveSiteByTargetID(system, signatureID, options.scene ? { scene: options.scene } : {});
    const attributeID = positive(site && site.strengthAttributeID);
    if (attributeID) valuesByType.signature_type = [attributeID];
  } catch (_) { /* counted without the type */ }
  return valuesByType;
}

// ---- social ------------------------------------------------------------------------------------------------
function recordChatMessage(characterID) {
  return recordSimple(characterID, METHOD_IDS.SEND_CHAT_MESSAGE);
}

function recordFleetJoin(characterID, fleetID, joinedAt) {
  if (!positive(fleetID)) return { success: true, data: { changed: false } };
  return recordSimple(characterID, METHOD_IDS.FLEET_UP, `fleet-join:${fleetID}:${characterID}:${joinedAt}`);
}

function recordMailSent(characterID, messageID) {
  if (!positive(messageID)) return { success: true, data: { changed: false } };
  return recordSimple(characterID, METHOD_IDS.SEND_EVE_MAIL, `mail:${messageID}`);
}

function recordContactAdded(characterID, contactID) {
  if (!positive(contactID)) return { success: true, data: { changed: false } };
  return recordSimple(characterID, METHOD_IDS.ADD_CONTACT, `contact:${contactID}`);
}

// joinKey tells one join of a corporation from a later one: the membership's
// start filetime (its string form, or a number).
function recordCorporationJoined(characterID, corporationID, joinKey = 0) {
  if (!positive(corporationID)) return { success: true, data: { changed: false } };
  return recordSimple(characterID, METHOD_IDS.JOIN_CORPORATION,
    `corporation-join:${corporationID}:${typeof joinKey === "string" && joinKey ? joinKey : positive(joinKey)}`);
}

function recordCorporationCreated(characterID, corporationID) {
  if (!positive(corporationID)) return { success: true, data: { changed: false } };
  return recordSimple(characterID, METHOD_IDS.CREATE_CORPORATION, `corporation-create:${corporationID}`);
}

module.exports = {
  METHOD_IDS,
  // Not an adapter (the runtime takes only functions); for the test of this module.
  _testing: { resetMemo: () => saturatedUntilMs.clear() },
  // These two return value maps and keep their own try blocks.
  buildAbyssalRunValues,
  buildSignatureTypeValues,
  recordAbyssalEntry: guarded(recordAbyssalEntry),
  recordChatMessage: guarded(recordChatMessage),
  recordContactAdded: guarded(recordContactAdded),
  recordCorporationCreated: guarded(recordCorporationCreated),
  recordCorporationJoined: guarded(recordCorporationJoined),
  recordFleetJoin: guarded(recordFleetJoin),
  recordMailSent: guarded(recordMailSent),
  recordShipBoarded: guarded(recordShipBoarded),
};
