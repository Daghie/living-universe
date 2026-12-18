// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { APPLICATION_ID, SCHEMA_VERSION, TYPED_TABLES } = require("./version");

const generatedSchemas = {
  marketEscrow: require("./marketEscrowSchema").marketEscrowSchema,
  walletAuthorityState: require("./walletSchema").walletSchema,
  accounts: require("./accountSchema").accountSchema,
  bookmarkRuntimeState: require("./bookmarkRuntimeSchema").bookmarkRuntimeSchema,
  shipDirt: require("./shipDirtSchema").shipDirtSchema,
  savedFittings: require("./fittingSchema").fittingSchema,
  ...require("./bookmarkSchemas").bookmarkSchemas,
  ...require("./calendarSchemas").calendarSchemas,
  notifications: require("./notificationSchema").notificationSchema,
  ...require("./sharedSettingSchemas").sharedSettingSchemas,
  mail: require("./mailSchema").mailSchema,
  ...require("./skillSchemas").skillSchemas,
  ...require("./chatSchemas").chatSchemas,
  accessGroups: require("./accessGroupSchema").accessGroupSchema,
  ...require("./shipSchemas").shipSchemas,
  ...require("./shipDeathSchemas").shipDeathSchemas,
  repairOperations: require("./repairSchema").repairOperationSchema,
  insuranceContracts: require("./insuranceSchema").insuranceSchema,
  ...require("./cloneSchemas").cloneSchemas,
  items: require("./inventorySchema").inventorySchema,
  abyssalFilamentCompensations: require("./abyssalFilamentSchema").abyssalFilamentSchema,
  ...require("./npcCargoSchemas").npcCargoSchemas,
  ...require("./miningSchemas").miningSchemas,
  ...require("./spaceStateSchemas").spaceStateSchemas,
  ...require("./loyaltySchemas").loyaltySchemas,
  ...require("./characterProgressSchemas").characterProgressSchemas,
  ...require("./customsSchemas").customsSchemas,
  ...require("./crimewatchSchemas").crimewatchSchemas,
  ...require("./bountySchemas").bountySchemas,
  corporationBills: require("./billSchema").billSchema,
  ...require("./corporationSettlementSchemas").corporationSettlementSchemas,
  ...require("./corporationGovernanceSchemas").corporationGovernanceSchemas,
  ...require("./corporationIdentitySchemas").corporationIdentitySchemas,
  allianceDepartures: require("./allianceDepartureSchema").allianceDepartureSchema,
  ...require("./structureOperationSchemas").structureOperationSchemas,
  ...require("./worldActivitySchemas").worldActivitySchemas,
  ...require("./industryStateSchemas").industryStateSchemas,
  industryJobs: require("./industryJobSchema").industryJobSchema,
  ...require("./industrySettlementSchemas").industrySettlementSchemas,
  planetOrbitalState: require("./planetOrbitalSchema").planetOrbitalSchema,
  planetRuntimeState: require("./planetRuntimeSchema").planetRuntimeSchema,
  tradeRuntime: require("./tradeRuntimeSchema").tradeRuntimeSchema,
  ...require("./contractSchemas").contractSchemas,
  ...require("./raffleSchemas").raffleSchemas,
  probeRuntimeState: require("./probeSchema").probeRuntimeSchema,
  structureProfiles: require("./structureProfileSchema").structureProfileSchema,
  ...require("./goalProgressSchemas").goalProgressSchemas,
  ...require("./eventProgressSchemas").eventProgressSchemas,
  freelanceProjects: require("./freelanceSchema").freelanceSchema,
  missionRewardSettlements: require("./missionSettlementSchema").missionSettlementSchema,
  missionRuntimeState: require("./missionRuntimeSchema").missionRuntimeSchema,
  killmails: require("./killmailSchema").killmailSchema,
  dynamicResourceRuntime: require("./dynamicResourceSchema").dynamicResourceSchema,
  ...require("./shipSkinCreatorSchemas").shipSkinCreatorSchemas,
  dungeonRuntimeState: require("./dungeonSchema").dungeonSchema,
  ...require("./moonMiningSchemas").moonMiningSchemas,
  structures: require("./structureSchema").structuresSchema,
  structureAssetSafety: require("./structureAssetSafetySchema").structureAssetSafetySchema,
  wormholeRuntimeState: require("./wormholeSchema").wormholeSchema,
  homefrontReplay: require("./homefrontSchema").homefrontSchema,
  observatoryFlashpointReplay: require("./flashpointSchema").flashpointSchema,
  incursionLifecycle: require("./incursionSchema").incursionLifecycleSchema,
  incursionReplay: require("./incursionSchema").incursionReplaySchema,
  newEdenStore: require("./newEdenStoreSchema").newEdenStoreSchema,
  newEdenStoreRuntime: require("./newEdenStoreSchema").newEdenStoreRuntimeSchema,
  newEdenStorePurchaseSettlements: require("./newEdenStoreSchema").newEdenStorePurchaseSchema,
  npcEntities: require("./npcRuntimeSchemas").npcEntitiesSchema,
  npcRuntimeControllers: require("./npcRuntimeSchemas").npcControllersSchema,
  npcRuntimeState: require("./npcRuntimeSchemas").npcRuntimeSchema,
  npcSpawnSites: require("./npcRuntimeSchemas").npcSpawnSitesSchema,
  characters: require("./characterSchema").charactersSchema,
  corporationRuntime: require("./corporationRuntimeSchema").corporationRuntimeSchema,
  sovereignty: require("./sovereigntySchema").sovereigntySchema,
};

function installRuntimeTable(db, table, schemaFile) {
  const generate = generatedSchemas[table];
  db.exec(generate ? generate() : fs.readFileSync(path.join(__dirname, schemaFile), "utf8"));
}

function markSharedSchema(db) {
  db.pragma(`application_id = ${APPLICATION_ID}`);
  db.pragma(`user_version = ${SCHEMA_VERSION}`);
}

function installSharedSchema(db) {
  db.transaction(() => {
    db.exec("CREATE TABLE _migrations (table_name TEXT PRIMARY KEY, migrated_at TEXT NOT NULL)");
    for (const [table, schemaFile] of TYPED_TABLES) installRuntimeTable(db, table, schemaFile);
    // Runtime owners seed their own JSON rows and record them at first load.
    markSharedSchema(db);
  }).immediate();
}

module.exports = { installRuntimeTable, installSharedSchema, markSharedSchema };
