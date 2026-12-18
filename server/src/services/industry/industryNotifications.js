"use strict";

const path = require("path");

const sessionRegistry = require(path.join(__dirname, "../chat/sessionRegistry"));
const log = require(path.join(__dirname, "../../utils/logger"));

function getOwnerSessions(ownerID) {
  const numericOwnerID = Number(ownerID) || 0;
  return sessionRegistry.getSessions().filter((session) => (
    Number(session && session.characterID) === numericOwnerID ||
    Number(session && (session.corporationID || session.corpid)) === numericOwnerID
  ));
}

function notifyBlueprintsUpdated(ownerID) {
  for (const session of getOwnerSessions(ownerID)) {
    if (typeof session.sendNotification !== "function") {
      continue;
    }
    try {
      session.sendNotification("OnBlueprintsUpdated", "charid", [Number(ownerID) || 0]);
    } catch (error) {
      log.warn(
        `[Industry] Could not refresh blueprints for owner ${ownerID} on client ${session.clientID}: ${error && error.message}`,
      );
    }
  }
}

function notifyIndustryJob(job) {
  const payload = [
    Number(job && job.jobID) || 0,
    Number(job && job.ownerID) || 0,
    Number(job && job.blueprintID) || 0,
    Number(job && job.installerID) || 0,
    Number(job && job.status) || 0,
    Number(job && job.successfulRuns) || 0,
  ];
  for (const session of getOwnerSessions(job && job.ownerID)) {
    if (typeof session.sendNotification !== "function") {
      continue;
    }
    session.sendNotification("OnIndustryJob", "clientID", payload);
  }
}

function notifyFacilitiesUpdated(facilityIDs = []) {
  const payload = Array.isArray(facilityIDs)
    ? facilityIDs.map((facilityID) => Number(facilityID) || 0).filter((facilityID) => facilityID > 0)
    : [];
  if (payload.length === 0) {
    return;
  }
  for (const session of sessionRegistry.getSessions()) {
    if (typeof session.sendNotification !== "function") {
      continue;
    }
    session.sendNotification("OnFacilitiesUpdated", "clientID", [payload]);
  }
}

module.exports = {
  notifyBlueprintsUpdated,
  notifyFacilitiesUpdated,
  notifyIndustryJob,
};
