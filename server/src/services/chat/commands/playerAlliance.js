"use strict";

// /setalliance and /joinalliance for a player corporation's CEO: the same rules
// as the client's own Create Alliance and Apply to Join (corpRegistry
// CreateAlliance and ApplyToJoinAlliance). Staff keep the GM shortcuts in
// chatCommands.js.

const path = require("path");

const { getCharacterWallet } = require(path.join(__dirname, "../../account/walletState"));
const { findAllianceByName } = require(path.join(__dirname, "../../corporation/corporationState"));
const {
  checkAllianceFormationEligibility,
  normalizeAllianceFormationOptions,
} = require(path.join(__dirname, "../../corporation/allianceFormationEligibility"));
const {
  ALLIANCE_FOUNDING_COST,
  prepareAllianceFounding,
  settleAllianceFounding,
} = require(path.join(__dirname, "../../corporation/allianceFoundingState"));
const {
  checkAllianceApplicationEligibility,
} = require(path.join(__dirname, "../../corporation/allianceApplicationEligibility"));
const {
  createAllianceApplication,
  getAllianceApplication,
} = require(path.join(__dirname, "../../corporation/allianceApplicationState"));
const {
  buildAllianceApplicationSnapshot,
  notifyAllianceApplicationChanged,
} = require(path.join(__dirname, "../../corporation/corporationNotifications"));

// Only the CEO founds an alliance or applies to join one for the corporation.
function isCorporationCeo(session, corporationRecord) {
  return Boolean(
    session &&
    corporationRecord &&
    Number(corporationRecord.ceoID) > 0 &&
    Number(corporationRecord.ceoID) === Number(session.characterID),
  );
}

// "My Alliance [MYAL]": the founder picks the ticker, as in the client's window.
function parseAllianceNameAndTicker(argumentText) {
  const match = /^(.*?)\s*\[([^\]]*)\]\s*$/.exec(String(argumentText || "").trim());
  return match
    ? { name: match[1].trim(), shortName: match[2].trim() }
    : { name: String(argumentText || "").trim(), shortName: "" };
}

// Resolves to a chat message. The fee is charged by the same durable
// settlement the client's Create Alliance uses, which also announces the
// new alliance.
function foundAllianceAsCeo(session, corporationRecord, argumentText) {
  const { name, shortName } = parseAllianceNameAndTicker(argumentText);
  if (!name || !shortName) {
    return "Usage: /setalliance <alliance name> [TICKER]";
  }
  const characterID = Number(session.characterID);
  const corporationID = corporationRecord.corporationID;
  const allianceOptions = normalizeAllianceFormationOptions({ name, shortName });
  const eligibility = checkAllianceFormationEligibility({
    characterID,
    corporationID,
    allianceOptions,
  });
  if (!eligibility || eligibility.success !== true) {
    return `Alliance creation failed: ${eligibility && eligibility.errorMsg || "NOT_ELIGIBLE"}.`;
  }
  const wallet = getCharacterWallet(characterID);
  if (!wallet || wallet.balance < ALLIANCE_FOUNDING_COST) {
    return `Founding an alliance costs ${ALLIANCE_FOUNDING_COST.toLocaleString("en-US")} ISK.`;
  }
  const prepared = prepareAllianceFounding({ characterID, corporationID, allianceOptions });
  if (!prepared || prepared.success !== true) {
    return `Alliance creation failed: ${prepared && prepared.errorMsg || "PREPARE_FAILED"}.`;
  }
  return Promise.resolve(settleAllianceFounding(corporationID)).then((result) => {
    if (!result || result.success !== true || result.rejected || !result.data?.allianceID) {
      return `Alliance creation failed: ${result && result.errorMsg || "SETTLEMENT_DEFERRED"}.`;
    }
    return `Created alliance ${name} [${allianceOptions.shortName}] and set your corporation into it.`;
  });
}

// Files an application; the alliance's executor accepts or rejects it.
function applyToAllianceAsCeo(corporationRecord, allianceName) {
  const corporationID = corporationRecord.corporationID;
  const allianceRecord = findAllianceByName(allianceName);
  if (!allianceRecord) {
    return `Alliance not found: ${allianceName}.`;
  }
  const allianceID = allianceRecord.allianceID;
  const eligibility = checkAllianceApplicationEligibility(corporationID, allianceID);
  if (!eligibility || eligibility.success !== true) {
    return `Cannot apply to ${allianceRecord.allianceName}: ${eligibility && eligibility.errorMsg || "NOT_ELIGIBLE"}.`;
  }
  if (getAllianceApplication(allianceID, corporationID)) {
    return `Your corporation has already applied to ${allianceRecord.allianceName}.`;
  }
  const previousApplication = buildAllianceApplicationSnapshot(allianceID, corporationID);
  const result = createAllianceApplication({ allianceID, corporationID, applicationText: "" });
  if (!result || result.success !== true) {
    return `Cannot apply to ${allianceRecord.allianceName}: ${result && result.errorMsg || "FAILED"}.`;
  }
  notifyAllianceApplicationChanged(allianceID, corporationID, previousApplication);
  return `Applied to join ${allianceRecord.allianceName}. The alliance's executor corporation must accept the application.`;
}

module.exports = {
  applyToAllianceAsCeo,
  foundAllianceAsCeo,
  isCorporationCeo,
  parseAllianceNameAndTicker,
};
