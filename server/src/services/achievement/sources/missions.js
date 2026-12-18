"use strict";

// Achievement sources for agent missions, epic arcs, loyalty points, corporation standings and NPC bounties
// (see ./index.js). Each adapter is called by the domain that owns the event, with facts that domain has
// already committed, and carries a receipt so a replay after a restart counts once.
//
// What the 24.02 client says each value looks like (parameter_types/controllers/matchertypes):
//   agent_division  parameter_agent.py ProtoAgentDivisions: 1 R&D, 2 Distribution, 3 Mining, 4 Security,
//                   5 Business career, 6 Exploration career, 7 Industry career, 8 Military career,
//                   9 Advanced Military career, 10 Heraldry. The game's own agent divisions (appConst:
//                   18, 22, 23, 24, 25-29, 37) are what the agent records carry, so they are translated
//                   with the client's PROTO_DIVISION_TO_FSD_DIVISION table, reversed.
//   agent_type      parameter_agent.py ProtoAgentTypes: the game's agent type minus one (1 Basic ...
//                   8 Factional Warfare, 9 Epic Arc, 11 Career, 12 Heraldry); appConst numbers them from 2
//                   because it has agentTypeNonAgent = 1.
//   agent_level     the agent's level, 1 to 5 (value type "level").
//   mission         the client mission id (evemissions missions.fsdbinary), the content id the missions
//                   carry here.
//   faction         an empire_faction. For a mission method it is the agent's faction; for the epic arc
//                   methods the arc's own faction (evemissions/common/epic_arcs_data.py
//                   get_epic_arc_faction_id).
//   corporation     the issuer corporation (lp_npc_corporation) or NPC corporation id.
// Increase Corporation Standings has value_scale 100: the client divides the progress by 100, so the counter
// holds hundredths of a standing point. Earn ISK from Bounties counts whole ISK.
const METHOD_IDS = {
  MISSION_COMPLETED: "a3740e29-4014-5a44-9bf0-30038093fdf9",
  MISSION_COMPLETED_SET: "fd56a3db-057f-5693-ab1a-efcc8ad7505f",
  EPIC_ARC_MISSION_COMPLETED: "061920cf-207d-5018-8bb3-2c5b29b18f07",
  EPIC_ARC_COMPLETED_SET: "d3dba5a0-dedf-58f0-ad7b-2d9286ff4c1d",
  EARN_LOYALTY_POINTS: "cb1234af-f1d4-5fe1-84c6-94912c6e85c6",
  SPEND_LOYALTY_POINTS: "4d5db69f-4065-5525-8edd-038cc67c3147",
  INCREASE_CORPORATION_STANDINGS: "441824d8-0050-59c0-89e1-8b10f40cd881",
  EARN_BOUNTY_ISK: "91302046-839b-5894-9d59-410d302320cf",
};

// The game's agent division -> the client's agent_division value.
const PROTO_DIVISION_BY_AGENT_DIVISION = Object.freeze({
  18: 1, 22: 2, 23: 3, 24: 4, 25: 5, 26: 6, 27: 7, 28: 8, 29: 9, 37: 10,
});

// The faction of each epic arc, from the client's epicArcs.fsdbinary (24.02). The tutorial arcs
// (64 and 67 to 77) have none.
const EPIC_ARC_FACTION = Object.freeze({
  29: 500016, 40: 500001, 48: 500003, 52: 500004, 53: 500002, 55: 500010, 56: 500011, 128: 500014, 132: 500028,
});

// NPC corporations are 1000000 to 1999999; the Evermark issuer is in that range but is no corporation's
// loyalty points.
const EVERMARK_ISSUER_CORPORATION_ID = 1000419;
const UNCHANGED = Object.freeze({ success: true, data: Object.freeze({ changed: false }) });
const NOT_RECEIPTED = Object.freeze({ success: false, errorMsg: "ACHIEVEMENT_OUTCOME_RECEIPT_REQUIRED" });

function common() {
  return require("./common");
}

function isNpcCorporationID(corporationID) {
  const id = common().helpers.positiveInteger(corporationID);
  return id >= 1000000 && id < 2000000;
}

function isLoyaltyPointCorporationID(corporationID) {
  return isNpcCorporationID(corporationID) && Number(corporationID) !== EVERMARK_ISSUER_CORPORATION_ID;
}

function receiptKey(value) {
  return String(value === undefined || value === null ? "" : value).trim();
}

// One contribution with a receipt. delta is what a cumulative method adds; a SET method takes the values.
function recordReceipted(characterID, methodID, key, delta, valuesByType, options = {}) {
  const { helpers, state } = common();
  return state.recordContribution(characterID, methodID, {
    delta,
    uniqueValueType: "completed_outcome",
    valuesByType: helpers.mergeValueMaps(valuesByType, { completed_outcome: [key] }),
    ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
}

function summarize(results) {
  const list = results.filter(Boolean);
  return {
    success: list.every((result) => result.success),
    ...(list.every((result) => result.success) ? {} : { errorMsg: (list.find((result) => !result.success) || {}).errorMsg }),
    data: { changed: list.some((result) => common().helpers.changed(result)) },
  };
}

// The agent's side of a mission as the matchers see it.
function buildAgentValues(agentRecord = {}) {
  const { positiveInteger } = common().helpers;
  const valuesByType = {};
  const division = PROTO_DIVISION_BY_AGENT_DIVISION[positiveInteger(agentRecord.divisionID)];
  if (division) valuesByType.division = [division];
  const agentType = positiveInteger(agentRecord.agentTypeID) - 1;
  if (agentType > 0) valuesByType.agent_type = [agentType];
  if (positiveInteger(agentRecord.level)) valuesByType.level = [positiveInteger(agentRecord.level)];
  if (positiveInteger(agentRecord.factionID)) valuesByType.faction = [positiveInteger(agentRecord.factionID)];
  return valuesByType;
}

// A mission the pilot has handed in and whose completion the mission runtime has committed. Reports to
// Complete Missions (cumulative and the specific-mission set) and, for a mission of an epic arc, to
// Complete Missions that are part of an Epic Arc; the mission that ends an arc also completes the arc
// (the set method that collects the arcs' factions).
//   options.epicArcID   the epic arc the mission belongs to (0 for an ordinary mission)
//   options.epicArcEnd  true when the mission is the last one of its arc
// The receipt is the mission's own sequence number, which never repeats for a character, so the handing in
// that is replayed by startup recovery counts once.
function recordMissionCompletion(characterID, agentRecord = {}, missionRecord = {}, options = {}) {
  const { positiveInteger, mergeValueMaps } = common().helpers;
  const missionSequence = positiveInteger(missionRecord && missionRecord.missionSequence);
  if (!positiveInteger(characterID) || !missionSequence) return NOT_RECEIPTED;
  const key = receiptKey(options.eventKey) || `mission:${missionSequence}`;
  const agentValues = buildAgentValues(agentRecord);
  const missionID = positiveInteger(missionRecord.contentID);
  const results = [
    recordReceipted(characterID, METHOD_IDS.MISSION_COMPLETED, key, 1, agentValues, options),
    // A SET method collects the values, so the mission id is what it keeps.
    common().state.recordContribution(characterID, METHOD_IDS.MISSION_COMPLETED_SET, {
      valuesByType: mergeValueMaps(agentValues, { mission: missionID ? [missionID] : [] }),
      ...(options.nowMs ? { nowMs: options.nowMs } : {}),
    }),
  ];
  const epicArcID = positiveInteger(options.epicArcID);
  if (epicArcID) {
    const arcFaction = EPIC_ARC_FACTION[epicArcID];
    const arcValues = arcFaction ? { faction: [arcFaction] } : {};
    results.push(recordReceipted(characterID, METHOD_IDS.EPIC_ARC_MISSION_COMPLETED, key, 1, arcValues, options));
    if (options.epicArcEnd === true && arcFaction) {
      results.push(common().state.recordContribution(characterID, METHOD_IDS.EPIC_ARC_COMPLETED_SET, {
        valuesByType: arcValues,
        ...(options.nowMs ? { nowMs: options.nowMs } : {}),
      }));
    }
  }
  return summarize(results);
}

// Loyalty points credited to a character by a task for an NPC corporation. amount is what the pilot
// earned; eventKey is the credit's own idempotency key.
function recordLoyaltyPointsEarned(characterID, issuerCorporationID, amount, eventKey, options = {}) {
  const { positiveInteger, nonNegativeInteger } = common().helpers;
  const key = receiptKey(eventKey);
  if (!positiveInteger(characterID) || !key) return NOT_RECEIPTED;
  const points = nonNegativeInteger(amount);
  if (points <= 0 || !isLoyaltyPointCorporationID(issuerCorporationID)) return UNCHANGED;
  return recordReceipted(characterID, METHOD_IDS.EARN_LOYALTY_POINTS, `lp-earned:${key}`, points,
    { corporation: [positiveInteger(issuerCorporationID)] }, options);
}

// Loyalty points a character paid in an LP store, once the purchase is complete.
function recordLoyaltyPointsSpent(characterID, issuerCorporationID, amount, eventKey, options = {}) {
  const { positiveInteger, nonNegativeInteger } = common().helpers;
  const key = receiptKey(eventKey);
  if (!positiveInteger(characterID) || !key) return NOT_RECEIPTED;
  const points = nonNegativeInteger(amount);
  if (points <= 0 || !isLoyaltyPointCorporationID(issuerCorporationID)) return UNCHANGED;
  return recordReceipted(characterID, METHOD_IDS.SPEND_LOYALTY_POINTS, `lp-spent:${key}`, points,
    { corporation: [positiveInteger(issuerCorporationID)] }, options);
}

// A character's standing with an NPC corporation went up by increase standing points (the difference of
// the stored standing, not the raw change fraction). The counter keeps hundredths of a point.
function recordCorporationStandingIncrease(characterID, corporationID, increase, eventKey, options = {}) {
  const { positiveInteger } = common().helpers;
  const key = receiptKey(eventKey);
  if (!positiveInteger(characterID) || !key) return NOT_RECEIPTED;
  const hundredths = Math.floor(Number(increase) * 100 + 1e-6);
  if (!(hundredths > 0) || !isNpcCorporationID(corporationID)) return UNCHANGED;
  return recordReceipted(characterID, METHOD_IDS.INCREASE_CORPORATION_STANDINGS,
    `standing:${key}:${positiveInteger(corporationID)}`, hundredths,
    { corporation: [positiveInteger(corporationID)] }, options);
}

// An NPC bounty payout that the wallet has credited. amount is the journal gross in ISK (before the
// pilot's corporation and security taxes, the figure the career program counts), solarSystemID is where the
// kills were made, and eventKey is the payout's own idempotency key.
function recordNpcBountyEarned(characterID, amount, solarSystemID, eventKey, options = {}) {
  const { positiveInteger, mergeValueMaps, buildLocationValues } = common().helpers;
  const key = receiptKey(eventKey);
  if (!positiveInteger(characterID) || !key) return NOT_RECEIPTED;
  const isk = Math.round(Number(amount));
  if (!(isk > 0)) return UNCHANGED;
  return recordReceipted(characterID, METHOD_IDS.EARN_BOUNTY_ISK, `bounty:${key}`, isk,
    mergeValueMaps(buildLocationValues(solarSystemID)), options);
}

module.exports = {
  METHOD_IDS,
  buildAgentValues,
  recordMissionCompletion,
  recordLoyaltyPointsEarned,
  recordLoyaltyPointsSpent,
  recordCorporationStandingIncrease,
  recordNpcBountyEarned,
};
