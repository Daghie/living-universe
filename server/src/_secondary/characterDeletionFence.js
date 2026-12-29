"use strict";

// LU saves each table on its own, so the tables one character deletion touches do not reach the disk
// together the way stock's group save writes them. This flushes all of them before the deletion
// answers: after a hard kill the character is either still there or gone everywhere.

const DELETION_TABLES = Object.freeze([
  "characters", "items", "mail", "notifications", "characterNotes", "lpWallets", "skillQueues",
  "skillPlans", "skillTradingState", "skills", "characterExpertSystems", "bookmarkRuntimeState",
  "bookmarks", "bookmarkFolders", "bookmarkSubfolders", "bookmarkKnownFolders", "bookmarkGroups",
  "savedFittings", "calendarEvents", "calendarResponses", "missionRuntimeState",
  "researchRuntimeState", "probeRuntimeState", "mapTelemetry",
]);

// True once the whole deletion is on disk.
function deletionSaved() {
  return require("../gameStore").flushTablesSync(DELETION_TABLES).success === true;
}

module.exports = { DELETION_TABLES, deletionSaved };
