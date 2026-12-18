"use strict";

const { contract } = require("./fracturedLegacyRuntime");
const ROLES = Object.freeze({
  17130: { encounterKey: "ore-mining-fleet", types: [90453, 90454, 90455, 90456], ownerID: 500014 },
  17131: { encounterKey: "soe-odysseus", types: [90423], ownerID: 1000130 },
  17132: { encounterKey: "becker-arrival", types: [90427], ownerID: 500014 },
});
const TYPES = new Set(Object.values(ROLES).flatMap(role => role.types));

function npcPresentationOverrides(record) {
  const instanceID = Number(record?.dungeonSiteInstanceID);
  if (!(instanceID > 0) || !TYPES.has(Number(record?.typeID)) || record.dungeonMaterializedSiteContent !== true) return undefined;
  const instance = require("./dungeonRuntime").getInstanceReadOnly(instanceID);
  const template = instance && require("./dungeonAuthority").getTemplateByIDReadOnly(instance.templateID);
  const policy = contract(template), role = ROLES[policy?.missionID];
  const ownerID = Number(instance?.ownership?.missionOwnerCharacterID);
  if (!role || !role.types.includes(Number(record.typeID)) || Number(record.ownerID) !== role.ownerID ||
      instance.templateID !== template.templateID || Number(instance.sourceDungeonID) !== Number(template.sourceDungeonID) ||
      Number(instance.metadata?.missionContentID) !== Number(policy.missionID) ||
      instance.runtimeFlags?.missionRuntime !== true || instance.instanceScope !== "private" ||
      instance.ownership?.visibilityScope !== "private" || !(ownerID > 0) || Number(instance.ownership.characterID) !== ownerID ||
      !["seeded", "active", "paused", "completed"].includes(instance.lifecycleState) ||
      Number(instance.solarSystemID) !== Number(record.systemID) || Number(instance.metadata.siteID) !== Number(record.dungeonSiteID) ||
      record.dungeonEncounterKey !== `instance:${instanceID}:${role.encounterKey}`) return undefined;
  const hints = instance.spawnState?.hackingContainerLayout?.populationHints || instance.spawnState?.populationHints || template.populationHints;
  const plans = hints?.encounters?.filter(plan => plan.key === role.encounterKey) || [];
  const entries = plans.length === 1 ? plans[0].spawnEntries?.filter(entry => entry.key === record.dungeonSiteContentKey &&
    Number(entry.typeID) === Number(record.typeID) && Number(entry.ownerID) === role.ownerID &&
    entry.entityKind === "npc" && entry.blocksEncounterProgress === false) || [] : [];
  if (entries.length !== 1) return undefined;
  // Retail slim thresholds and the native per-type authority agree: the ORE
  // fleet and Odysseus are friendly (-11/-11), Becker's Outrider neutral
  // (-11/11). A generic rat profile otherwise replaces these with 11/11.
  // These are entity presentation inputs, never earned faction standings.
  const thresholds = require("../_shared/clientEntityStandings").getEntityStandingsForType(record.typeID);
  return thresholds ? { hostileResponseThreshold: thresholds.hostileResponseThreshold,
    friendlyResponseThreshold: thresholds.friendlyResponseThreshold } : undefined;
}

module.exports = { npcPresentationOverrides };
