"use strict";

const {
  toFiniteNumber,
  toInt,
} = require("../../common/numbers");

const path = require("path");

const BaseService = require(path.join(__dirname, "../baseService"));
const log = require(path.join(__dirname, "../../utils/logger"));
const dungeonRuntime = require("./dungeonRuntime");
const { resolveSessionCharacterID } = require("../_shared/sessionIdentity");
const { toFileTimeFromMs } = require("../../space/runtime/runtimeClock");
const signatureRuntime = require(path.join(
  __dirname,
  "../exploration/signatures/signatureRuntime",
));
const {
  buildDict,
  buildKeyVal,
  buildList,
  buildRowset,
} = require(path.join(
  __dirname,
  "../_shared/serviceHelpers",
));
const {
  buildCachedMethodCallResult,
} = require(path.join(__dirname, "../cache/objectCacheRuntime"));

// In the order Tranquility's 24.02 answer has them (the login recording).
const ESCALATING_PATH_HEADER = Object.freeze([
  "instanceID",
  "dungeon",
  "srcDungeon",
  "destDungeon",
  "journalEntryTemplateID",
  "expiryTime",
]);

function buildExpeditionRow(instance) {
  const { instanceID, sourceDungeonID: destinationDungeonID, solarSystemID, metadata } = instance;
  return [
    instanceID,
    buildKeyVal([
      ["instanceID", instanceID],
      ["destDungeonID", destinationDungeonID],
      ["solarSystemID", solarSystemID],
    ]),
    buildKeyVal([
      ["dungeonID", metadata.sourceDungeonID],
      ["dungeonNameID", metadata.sourceDungeonNameID],
    ]),
    buildKeyVal([
      ["dungeonID", destinationDungeonID],
      ["dungeonNameID", instance.dungeonNameID],
      ["factionID", instance.factionID],
      ["difficulty", instance.difficulty],
    ]),
    metadata.journalEntryTemplateID,
    toFileTimeFromMs(instance.timers.expiresAtMs),
  ];
}

function buildDungeonInstanceEntry(site) {
  return buildKeyVal([
    ["instanceID", Math.max(0, toInt(site && site.instanceID, 0))],
    ["signatureID", Math.max(0, toInt(site && site.siteID, 0))],
    ["dungeonID", Math.max(0, toInt(site && site.dungeonID, 0))],
    ["dungeonNameID", Math.max(0, toInt(site && site.dungeonNameID, 0)) || null],
    ["archetypeID", Math.max(0, toInt(site && site.archetypeID, 0)) || null],
    ["factionID", Math.max(0, toInt(site && site.factionID, 0)) || null],
    ["entryObjectTypeID", Math.max(0, toInt(site && site.entryObjectTypeID, 0)) || null],
    ["scanStrengthAttribute", Math.max(0, toInt(site && site.scanStrengthAttribute, 0)) || null],
    ["scanStrengthValue", Math.max(1, toFiniteNumber(site && site.scanStrengthValue, 10))],
    ["signatureRadius", Math.max(1, toFiniteNumber(site && site.signatureRadius, 100))],
    ["isScannable", true],
    ["solarSystemID", Math.max(0, toInt(site && site.solarSystemID, 0))],
    ["siteKind", String(site && site.siteKind || "").trim().toLowerCase() || "unknown"],
    ["family", String(site && site.family || "").trim().toLowerCase() || "unknown"],
    ["siteKey", String(site && site.siteKey || "").trim() || null],
    ["templateID", String(site && site.templateID || "").trim() || null],
    ["allowedTypes", Array.isArray(site && site.allowedTypes) ? site.allowedTypes : []],
  ]);
}

function listRuntimeDungeonSitesForSystem(systemID) {
  const numericSystemID = Math.max(0, toInt(systemID, 0));
  if (numericSystemID <= 0) {
    return [];
  }

  return [
    ...signatureRuntime.listSystemAnomalySites(numericSystemID),
    ...signatureRuntime.listSystemSignatureSites(numericSystemID),
  ]
    .filter((site) => (
      Math.max(0, toInt(site && site.instanceID, 0)) > 0 &&
      Math.max(0, toInt(site && site.dungeonID, 0)) > 0 &&
      String(site && site.family || "").trim().toLowerCase() !== "wormhole"
    ))
    .sort((left, right) => (
      Math.max(0, toInt(left && left.instanceID, 0)) -
      Math.max(0, toInt(right && right.instanceID, 0))
    ));
}

class DungeonExplorationMgrService extends BaseService {
  constructor() {
    super("dungeonExplorationMgr");
  }

  buildEscalatingPathDetails(characterID) {
    const now = Date.now();
    const instances = characterID ? dungeonRuntime.listInstancesByLifecycle("active", {
      siteOrigin: "expedition_award",
      ownerCharacterID: characterID,
    }) : [];
    return buildRowset(
      [...ESCALATING_PATH_HEADER],
      instances.filter(instance => instance.timers.expiresAtMs > now).map(buildExpeditionRow),
      "eve.common.script.sys.rowset.Rowset",
    );
  }

  Handle_GetMyEscalatingPathDetails(args, session) {
    const characterID = resolveSessionCharacterID(session);
    return buildCachedMethodCallResult(this.buildEscalatingPathDetails(characterID), {
      serviceName: this.name,
      method: "GetMyEscalatingPathDetails",
      sessionInfo: "charid",
      sessionInfoValue: characterID,
      versionCheck: "always",
    });
  }

  GetMyEscalatingPathDetails(args, session) {
    return this.Handle_GetMyEscalatingPathDetails(args, session);
  }

  buildInstancesForSolarSystem(systemID) {
    const numericSystemID = Math.max(0, toInt(systemID, 0));
    log.debug("[DungeonExplorationMgr] GetInstancesForSolarsystem", {
      solarSystemID: numericSystemID,
    });
    return buildDict(
      listRuntimeDungeonSitesForSystem(numericSystemID).map((site) => [
        String(Math.max(0, toInt(site && site.instanceID, 0))),
        buildDungeonInstanceEntry(site),
      ]),
    );
  }

  Handle_GetInstancesForSolarsystem(args = []) {
    return this.buildInstancesForSolarSystem(Array.isArray(args) ? args[0] : 0);
  }

  GetInstancesForSolarsystem(systemID) {
    return this.buildInstancesForSolarSystem(systemID);
  }
}

DungeonExplorationMgrService._testing = {
  ESCALATING_PATH_HEADER,
};

module.exports = DungeonExplorationMgrService;
