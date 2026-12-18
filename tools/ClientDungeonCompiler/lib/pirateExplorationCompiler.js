"use strict";

// Family adapters: the pirate relic and data cosmic signatures.
//
//   pirate_relic  Crumbling (high-sec), Decayed (low-sec) and Ruined
//                 (null-sec and classes 1-3 of wormhole space) sites
//   pirate_data   Local (high-sec), Regional (low-sec) and Central
//                 (null-sec and classes 1-3 of wormhole space) sites
//
// These sites hold nothing but their hackable containers: Odyssey removed
// every NPC spawn from relic and data sites in 2013, and the client records
// agree, carrying no entity anchors at all. The compiler therefore keeps the
// exact containers, geometry and structures and produces no encounter plan.
// The shared compiler lives in anomalyPackCompiler.js.

const {
  DEFAULT_SPREAD_METERS,
  MANIFEST_SCHEMA,
  OVERLAY_SCHEMA,
  createAnomalyPackCompiler,
} = require("./anomalyPackCompiler");
const { positionObject, toInt } = require("./compiler");
const composition = require("../spec/pirateExplorationComposition");

const PACK_ID = "evejs.pirate-exploration";
// Client groups of the hackable containers: "Spawn Container" and
// "Scatter Container".
const CONTAINER_GROUP_IDS = Object.freeze([306, 1207]);

const FAMILIES = Object.freeze({
  pirate_relic: Object.freeze({
    FAMILY: "pirate_relic",
    SITE_FAMILY: "relic",
    SITE_KIND: "signature",
    KIND: "relic",
    LABEL: "pirate-relic",
    ANALYZER: "relic",
    LOOT_PROFILE: "pirate_relic_loot",
    LOOT_TAGS: Object.freeze(["salvage", "relic_component"]),
  }),
  pirate_data: Object.freeze({
    FAMILY: "pirate_data",
    SITE_FAMILY: "data",
    SITE_KIND: "signature",
    KIND: "data",
    LABEL: "pirate-data",
    ANALYZER: "data",
    LOOT_PROFILE: "pirate_data_loot",
    LOOT_TAGS: Object.freeze(["datacore", "decryptor", "data_material"]),
  }),
});

function sortedContainers(ir) {
  return ir.objects
    .filter((object) => object.role === "container")
    .sort((left, right) => (
      (toInt(left.order, Number.MAX_SAFE_INTEGER) - toInt(right.order, Number.MAX_SAFE_INTEGER)) ||
      (left.objectID - right.objectID)
    ));
}

function buildContainerEntries(ir, target, familySpec) {
  const tier = String(target.siteTier || "");
  return sortedContainers(ir).map((object) => ({
    key: `client-container:${object.objectID}`,
    source: ir.source,
    exact: true,
    role: composition.resolveContainerRole(object.typeName, familySpec.KIND),
    count: 1,
    analyzer: familySpec.ANALYZER,
    typeID: object.typeID,
    typeName: object.typeName,
    typeNameCandidates: [object.typeName].filter(Boolean),
    label: object.typeName || `${familySpec.ANALYZER} container ${object.typeID}`,
    bonus: false,
    // Nothing arrives to clear the site, so a container stays until it is
    // hacked or destroyed.
    persistsAfterResponse: true,
    failureExplodes: false,
    trigger: null,
    lootProfile: familySpec.LOOT_PROFILE,
    lootTags: [...familySpec.LOOT_TAGS],
    hackingDifficulty: null,
    siteTier: tier,
    objectID: object.objectID,
    dunObjectID: object.objectID,
    roomID: object.roomID,
    roomKey: object.roomKey,
    order: object.order,
    objectNameID: object.objectNameID,
    objectName: object.objectName,
    sourcePosition: object.sourcePosition,
    positionOffset: positionObject(object.position),
    dunRotation: object.rotation,
    provenance: {
      type: "exact",
      position: "exact",
      role: "reconstructed_from_type_name",
      analyzer: "exact_site_family",
      loot: "engine_contract",
    },
  }));
}

function createFamilyCompiler(familySpec) {
  return createAnomalyPackCompiler({
    FAMILY: familySpec.FAMILY,
    SITE_FAMILY: familySpec.SITE_FAMILY,
    SITE_KIND: familySpec.SITE_KIND,
    LABEL: familySpec.LABEL,
    composition,
    shipRole: "pirate_ship",
    exactContainers: true,
    // Odyssey removed every NPC from relic and data sites.
    allowNoEncounters: true,
    classifyObject(context) {
      const groupID = toInt(context.group ? (context.group.groupID ?? context.group._key) : 0, 0);
      if (CONTAINER_GROUP_IDS.includes(groupID)) {
        return "container";
      }
      return context.defaultRole;
    },
    resolveSpawnQuery() {
      // No NPC ever spawns here; the engine still wants a pool name on a plan,
      // and no plan is produced, so this is only a boundary value.
      return "npc_hostiles";
    },
    compositionInput(target) {
      return { siteTier: target.siteTier, siteKind: familySpec.KIND };
    },
    buildObjectiveMarkers(target) {
      return composition.buildObjectiveMarkers(familySpec.KIND, target.siteTier);
    },
    buildLootProfiles() {
      return [
        {
          key: familySpec.LOOT_PROFILE,
          label: familySpec.KIND === "relic" ? "Pirate relic loot" : "Pirate data loot",
          tags: [...familySpec.LOOT_TAGS],
          notes: [
            familySpec.KIND === "relic"
              ? "Analyzed pirate relic containers: salvage and relic components."
              : "Hacked pirate data containers: datacores, decryptors and data materials.",
          ],
        },
      ];
    },
    buildTemplateExtras(target) {
      return composition.buildTemplateExtras(target, familySpec.KIND);
    },
    buildExtraPopulationHints(ir, target) {
      const containers = buildContainerEntries(ir, target, familySpec);
      return {
        containers,
        pirateExplorationSite: {
          tier: String(target.siteTier || ""),
          kind: familySpec.KIND,
          factionKey: String(target.factionKey || ""),
          containerCount: containers.length,
          containerTypeIDs: [...new Set(containers.map((container) => container.typeID))].sort((a, b) => a - b),
        },
      };
    },
    buildCompletion() {
      return {
        objectiveMode: "hack_containers",
        completeObjectiveOnEncounterClear: false,
        completeOnContainersResolved: true,
      };
    },
    buildStructureProfiles(ir) {
      return ir.objects
        .filter((object) => object.role === "environment" || object.role === "structure")
        .map((object) => ({
          role: "ambient",
          roomKey: object.roomKey,
          source: "client_object",
          objectID: object.objectID,
          typeID: object.typeID,
          typeNameCandidates: [object.typeName].filter(Boolean),
          label: object.typeName || `Structure ${object.typeID}`,
        }));
    },
    buildProvenanceExtras() {
      return {
        npcComposition: "none_by_design",
        waveOrder: "none_by_design",
        waveTrigger: "none_by_design",
        containers: "exact_type_and_position",
        containerRoles: "reconstructed_from_type_name",
        securityBands: "documented_site_tier",
      };
    },
  });
}

const compilers = Object.freeze(Object.fromEntries(
  Object.values(FAMILIES).map((familySpec) => [familySpec.FAMILY, createFamilyCompiler(familySpec)]),
));

module.exports = {
  CONTAINER_GROUP_IDS,
  DEFAULT_SPREAD_METERS,
  FAMILIES,
  MANIFEST_SCHEMA,
  OVERLAY_SCHEMA,
  PACK_ID,
  buildContainerEntries,
  compilers,
  auditPirateRelicPack: compilers.pirate_relic.auditPack,
  auditPirateDataPack: compilers.pirate_data.auditPack,
  compilePirateRelicPack: compilers.pirate_relic.compilePack,
  compilePirateDataPack: compilers.pirate_data.compilePack,
  writePirateRelicFixture: compilers.pirate_relic.writeFixture,
  writePirateDataFixture: compilers.pirate_data.writeFixture,
};
