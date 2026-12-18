"use strict";

const { buildKeyVal, buildFiletimeLong, buildMarshalReal, buildList, currentFileTime } = require("../_shared/serviceHelpers");

// appLogConst event IDs consumed by the Character Sheet's SecurityStatusPanel.
const SECURITY_STATUS_EVENT = Object.freeze({
  PIRATE_KILL: 378,
  ILLEGAL_AGGRESSION: 379,
  GM_MODIFICATION: 380,
  HAND_IN_TAGS: 385,
});

function appendSecurityStatusEvents(character, events, securityStatus) {
  if (!events?.length) return {};
  const eventDate = currentFileTime().toString();
  const transactions = events.map(event => ({
    ...event,
    eventDate,
    newValue: event.newValue ?? securityStatus,
  })).reverse();
  return {
    securityStatusTransactions: [...transactions,
      ...(Array.isArray(character.securityStatusTransactions) ? character.securityStatusTransactions : [])],
  };
}

function encodeSecurityStatusTransactions(character) {
  const rows = character?.securityStatusTransactions;
  return buildList(Array.isArray(rows) ? rows.map(row => buildKeyVal([
    ["eventTypeID", row.eventTypeID],
    ["eventDate", buildFiletimeLong(row.eventDate)],
    ["modification", row.modification == null ? null : buildMarshalReal(row.modification)],
    ["newValue", buildMarshalReal(row.newValue)],
    ["otherOwnerID", row.otherOwnerID ?? null],
    ["otherTypeID", row.otherTypeID ?? null],
    ["locationID", row.locationID ?? null],
  ])) : []);
}

module.exports = { SECURITY_STATUS_EVENT, appendSecurityStatusEvents, encodeSecurityStatusTransactions };
