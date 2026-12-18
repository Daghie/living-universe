"use strict";

const path = require("path");

const worldData = require(path.join(__dirname, "./worldData"));

const POCHVEN_REGION_ID = 10000070;
const TRIGLAVIAN_FACTION_ID = 500026;
const POCHVEN_HOME_CONDUIT_STANDING = 6;
const POCHVEN_SYSTEM_FAMILY = Object.freeze({
  BORDER: "border",
  INTERNAL: "internal",
  HOME: "home",
});
const HOME_SYSTEM_NAMES = new Set(["archee", "kino", "niarja"]);
const BORDER_SYSTEM_NAMES = new Set([
  "ahtila", "arvasaras", "otanuomi", "sakenta", "senda", "urhinichi",
]);

function toPositiveInteger(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) {
    return 0;
  }
  const integer = Math.trunc(numeric);
  return integer > 0 ? integer : 0;
}

function isPochvenSystem(solarSystemID, systemRecord = null) {
  const systemID = toPositiveInteger(solarSystemID);
  const system = systemRecord && typeof systemRecord === "object"
    ? systemRecord
    : systemID
      ? worldData.getSolarSystemByID(systemID)
      : null;
  return toPositiveInteger(system && system.regionID) === POCHVEN_REGION_ID;
}

function getPochvenSystemFamily(systemName) {
  const name = String(systemName || "").trim().toLowerCase();
  if (HOME_SYSTEM_NAMES.has(name)) return POCHVEN_SYSTEM_FAMILY.HOME;
  if (BORDER_SYSTEM_NAMES.has(name)) return POCHVEN_SYSTEM_FAMILY.BORDER;
  return POCHVEN_SYSTEM_FAMILY.INTERNAL;
}

function getTriglavianStandingRefusal(characterID, requiredStanding) {
  const { getCharacterRawStanding } = require("../services/character/standingRuntime");
  const standing = getCharacterRawStanding(characterID, TRIGLAVIAN_FACTION_ID);
  return standing >= requiredStanding ? null : {
    ownerID: TRIGLAVIAN_FACTION_ID,
    standingsAccessValue: requiredStanding,
    standingsValue: standing,
  };
}

module.exports = {
  POCHVEN_REGION_ID,
  TRIGLAVIAN_FACTION_ID,
  POCHVEN_HOME_CONDUIT_STANDING,
  POCHVEN_SYSTEM_FAMILY,
  getPochvenSystemFamily,
  getTriglavianStandingRefusal,
  isPochvenSystem,
};
