"use strict";

// New history rows remain ordinary documents in npcRuntimeState. This keeps
// their transaction shared with jobs without changing the separate Monitor's
// mirrored list of NPC row groups. The split writer sees a virtual collection.
const { createPrefixedDocumentRows } = require("./prefixedDocumentRows");

const COLLECTION_PATH = "/livingEconomyIndustryDailyTotalsV1";
const ROW_PREFIX = "livingEconomyIndustryDailyV1:";

function createIndustryHistoryRows(database, tableName) {
  return createPrefixedDocumentRows(database, tableName, COLLECTION_PATH, ROW_PREFIX);
}

module.exports = { createIndustryHistoryRows, COLLECTION_PATH, ROW_PREFIX };
