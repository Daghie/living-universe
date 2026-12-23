"use strict";

const {
  cloneValue,
} = require("../../common/clone");
const {
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");
const log = require(path.join(__dirname, "../../utils/logger"));

const config = require(path.join(__dirname, "../../config"));
// Phase 0 / 0.C: mining runtime state via an ownership-scoped repository.
const {
  createTableRepository,
} = require(path.join(__dirname, "../../gameStore/tableRepository"));
// Hotfix 261205.3: every write to miningRuntimeState is coerced to the typed rock columns first (miningSaveGuard.js),
// so one writer's mistyped rock field can no longer refuse the system row and hold all later saves behind it.
const repo = require("./miningSaveGuard").guardRepositoryWrites(
  createTableRepository("service:mining", { strict: true }), "miningRuntimeState", log);
const worldData = require(path.join(__dirname, "../../space/worldData"));
const securityBands = require(path.join(__dirname, "../../space/securityBands"));
const {
  resolveItemByName,
  resolveItemByTypeID,
} = require(path.join(__dirname, "../inventory/itemTypeRegistry"));
const {
  classifyMiningMaterialType,
} = require("./miningInventory");
const {
  computeAsteroidRadiusFromQuantity,
} = require("./miningMath");
const {
  resolveMiningVisualPresentation,
} = require("./miningVisuals");
const {
  flushMiningStartupSummary,
  mergeMiningPresentationSummary,
} = require("./miningStartupSummary");
const {
  applyMiningYieldRadiusCommand,
} = require(path.join(__dirname, "../../space/destiny/commands/mining.js"));
const {
  createVirtualMiningTransactionService,
} = require("./virtualMiningTransactions");
const coveredAsteroidBaseline = require("../../_secondary/asteroidBaselineCoverage")
  .createBaselineCoverage({
    canPersist: entity => isMineableStaticEntity(entity) && shouldPersistMineableState(entity),
    entityID: entity => toInt(entity && entity.itemID, 0),
  });

const MINING_RUNTIME_TABLE = "miningRuntimeState";
const MINING_RUNTIME_VERSION = 1;
const ASTEROID_DEPLETION_DESTRUCTION_EFFECT_ID = 2;
const WORMHOLE_SYSTEM_MIN = 31_000_000;
const WORMHOLE_SYSTEM_MAX = 31_999_999;
const ORE_GRADE_VARIANTS = Object.freeze([
  Object.freeze({
    suffix: "",
    weightMultiplier: 1,
    quantityMultiplier: 1,
  }),
  Object.freeze({
    suffix: " II-Grade",
    weightMultiplier: 0.45,
    quantityMultiplier: 1,
  }),
  Object.freeze({
    suffix: " III-Grade",
    weightMultiplier: 0.3,
    quantityMultiplier: 1,
  }),
  Object.freeze({
    suffix: " IV-Grade",
    weightMultiplier: 0.2,
    quantityMultiplier: 1,
  }),
]);
const DEFAULT_TEMPLATE_BY_FIELD_STYLE = Object.freeze({
  empire_highsec_standard: Object.freeze([
    { oreName: "Veldspar", weight: 5, quantityMultiplier: 1.2 },
    { oreName: "Scordite", weight: 4, quantityMultiplier: 1.15 },
    { oreName: "Pyroxeres", weight: 3, quantityMultiplier: 0.95 },
    { oreName: "Plagioclase", weight: 3, quantityMultiplier: 0.95 },
    { oreName: "Omber", weight: 2, quantityMultiplier: 0.75 },
    { oreName: "Kernite", weight: 1, quantityMultiplier: 0.65 },
  ]),
  empire_lowsec_standard: Object.freeze([
    { oreName: "Kernite", weight: 4, quantityMultiplier: 1.1 },
    { oreName: "Omber", weight: 3, quantityMultiplier: 1.0 },
    { oreName: "Jaspet", weight: 3, quantityMultiplier: 0.9 },
    { oreName: "Hemorphite", weight: 2, quantityMultiplier: 0.8 },
    { oreName: "Hedbergite", weight: 2, quantityMultiplier: 0.8 },
  ]),
  nullsec_standard: Object.freeze([
    { oreName: "Spodumain", weight: 4, quantityMultiplier: 1.0 },
    { oreName: "Gneiss", weight: 3, quantityMultiplier: 0.9 },
    { oreName: "Dark Ochre", weight: 3, quantityMultiplier: 0.85 },
    { oreName: "Crokite", weight: 3, quantityMultiplier: 0.8 },
    { oreName: "Bistot", weight: 2, quantityMultiplier: 0.75 },
    { oreName: "Arkonor", weight: 2, quantityMultiplier: 0.7 },
    { oreName: "Mercoxit", weight: 1, quantityMultiplier: 0.5 },
  ]),
  wormhole_standard: Object.freeze([
    { oreName: "Gneiss", weight: 4, quantityMultiplier: 1.0 },
    { oreName: "Spodumain", weight: 3, quantityMultiplier: 0.95 },
    { oreName: "Dark Ochre", weight: 3, quantityMultiplier: 0.9 },
    { oreName: "Crokite", weight: 2, quantityMultiplier: 0.8 },
    { oreName: "Bistot", weight: 2, quantityMultiplier: 0.75 },
    { oreName: "Arkonor", weight: 2, quantityMultiplier: 0.7 },
  ]),
});

let cachedTemplateEntries = null;

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function normalizeText(value, fallback = "") {
  const normalized = String(value == null ? "" : value).trim();
  return normalized || fallback;
}

function normalizeLowerText(value, fallback = "") {
  return normalizeText(value, fallback).toLowerCase();
}

function buildMarshalDict(entries = []) {
  return {
    type: "dict",
    entries,
  };
}

function clamp(value, minimum, maximum) {
  return Math.min(
    Math.max(toFiniteNumber(value, minimum), minimum),
    maximum,
  );
}

// Kept for callers outside this file's band question; the band itself comes from
// space/securityBands, which carries the same wormhole range.
function isWormholeSystemID(systemID) {
  const normalizedSystemID = toInt(systemID, 0);
  return (
    normalizedSystemID >= WORMHOLE_SYSTEM_MIN &&
    normalizedSystemID <= WORMHOLE_SYSTEM_MAX
  );
}

function normalizeStateRecord(record = {}) {
  return {
    ...(record.lastCargoCommit ? { lastCargoCommit: String(record.lastCargoCommit) } : {}),
    version: MINING_RUNTIME_VERSION,
    revision: Math.max(0, toInt(record.revision, 0)),
    entityID: toInt(record.entityID, 0),
    visualTypeID: toInt(record.visualTypeID, 0),
    beltID: toInt(record.beltID, 0),
    fieldStyleID: String(record.fieldStyleID || "").trim() || null,
    siteInstanceID: Math.max(0, toInt(record.siteInstanceID, 0)),
    resourceSource: String(record.resourceSource || "") || null,
    resourceGeneration: Math.max(0, toInt(record.resourceGeneration, 0)),
    resourcePolicyRevision: Math.max(0, toInt(record.resourcePolicyRevision, 0)),
    yieldTypeID: toInt(record.yieldTypeID, 0),
    yieldKind: String(record.yieldKind || "").trim().toLowerCase() || null,
    unitVolume: Math.max(0.000001, toFiniteNumber(record.unitVolume, 1)),
    originalQuantity: Math.max(0, toInt(record.originalQuantity, 0)),
    remainingQuantity: Math.max(0, toInt(record.remainingQuantity, 0)),
    originalRadius: Math.max(1, toFiniteNumber(record.originalRadius, 1)),
    updatedAtMs: Math.max(0, toInt(record.updatedAtMs, Date.now())),
  };
}

function isPersistedStateStillValid(scene, entity, persistedState, estimatedOriginalQuantity) {
  if (!persistedState || !entity) {
    return false;
  }

  if (toInt(persistedState.entityID, 0) !== toInt(entity.itemID, 0)) {
    return false;
  }
  if (
    toInt(entity.beltID, 0) > 0 &&
    toInt(persistedState.beltID, 0) > 0 &&
    toInt(persistedState.beltID, 0) !== toInt(entity.beltID, 0)
  ) {
    return false;
  }

  const persistedFieldStyleID = String(persistedState.fieldStyleID || "").trim();
  const entityFieldStyleID = String(entity.fieldStyleID || "").trim();
  if (persistedFieldStyleID && entityFieldStyleID && persistedFieldStyleID !== entityFieldStyleID) {
    return false;
  }
  if (toInt(persistedState.visualTypeID, 0) <= 0) {
    return false;
  }

  const entityRadius = Math.max(0, toFiniteNumber(entity.radius, 0));
  if (entityRadius > 50 && toFiniteNumber(persistedState.originalRadius, 0) <= 1) {
    return false;
  }
  if (
    estimatedOriginalQuantity >= 100 &&
    Math.max(0, toInt(persistedState.originalQuantity, 0)) <= 1
  ) {
    return false;
  }

  return true;
}

function buildTemplateEntries() {
  const entriesByFieldStyle = new Map();
  for (const [fieldStyleID, definitions] of Object.entries(DEFAULT_TEMPLATE_BY_FIELD_STYLE)) {
    const entries = definitions
      .flatMap((definition) => buildTemplateEntriesForOreDefinition(definition))
      .filter(Boolean);
    entriesByFieldStyle.set(fieldStyleID, entries);
  }
  return entriesByFieldStyle;
}

function buildTemplateEntriesForOreDefinition(definition) {
  const baseOreName = String(definition && definition.oreName || "").trim();
  if (!baseOreName) {
    return [];
  }

  const baseWeight = Math.max(0.000001, toFiniteNumber(definition && definition.weight, 1));
  const baseQuantityMultiplier = Math.max(
    0.1,
    toFiniteNumber(definition && definition.quantityMultiplier, 1),
  );
  const entries = [];
  const seenTypeIDs = new Set();
  for (const gradeVariant of ORE_GRADE_VARIANTS) {
    const oreName = `${baseOreName}${gradeVariant.suffix}`;
    // Not every ore has every grade (there is no Mercoxit IV-Grade). A miss
    // without exactOnly scans the whole item catalogue for fuzzy suggestions
    // that are thrown away here, which cost the first scene about 0.6 s.
    const lookup = resolveItemByName(oreName, { exactOnly: true });
    if (!lookup.success || !lookup.match) {
      continue;
    }

    const classification = classifyMiningMaterialType(lookup.match);
    if (!classification || classification.kind !== "ore") {
      continue;
    }

    const typeID = toInt(lookup.match.typeID, 0);
    if (typeID <= 0 || seenTypeIDs.has(typeID)) {
      continue;
    }
    seenTypeIDs.add(typeID);

    entries.push({
      typeID,
      typeRecord: lookup.match,
      baseOreName,
      oreName,
      gradeSuffix: gradeVariant.suffix || null,
      weight: Math.max(0.000001, baseWeight * gradeVariant.weightMultiplier),
      quantityMultiplier: Math.max(
        0.1,
        baseQuantityMultiplier * gradeVariant.quantityMultiplier,
      ),
    });
  }

  return entries;
}

function getTemplateEntries() {
  if (!cachedTemplateEntries) {
    cachedTemplateEntries = buildTemplateEntries();
  }
  return cachedTemplateEntries;
}

function getTemplateEntriesForFieldStyle(fieldStyleID) {
  return getTemplateEntries().get(String(fieldStyleID || "").trim()) || [];
}

function hashInteger(value) {
  let hash = toInt(value, 0) >>> 0;
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  hash = Math.imul(hash ^ (hash >>> 16), 0x45d9f3b);
  hash ^= hash >>> 16;
  return hash >>> 0;
}

function pickWeightedTemplateEntry(entity, entries) {
  const normalizedEntries = Array.isArray(entries) ? entries.filter(Boolean) : [];
  if (normalizedEntries.length <= 0) {
    return null;
  }

  const totalWeight = normalizedEntries.reduce(
    (sum, entry) => sum + Math.max(0, toFiniteNumber(entry.weight, 0)),
    0,
  );
  if (totalWeight <= 0) {
    return normalizedEntries[0] || null;
  }

  // XOR yields a signed 32-bit integer; `>>> 0` keeps the seed unsigned so the
  // cursor spans the whole weight. A signed seed only reached [-0.5, 0.5) of
  // it: every negative seed picked the first entry and the rest of the list
  // past half the weight was never picked.
  const seed = (
    hashInteger(toInt(entity && entity.itemID, 0)) ^
    hashInteger(toInt(entity && entity.beltID, 0)) ^
    hashInteger(String(entity && entity.fieldStyleID || "").length * 8191)
  ) >>> 0;
  let cursor = (seed / 0xffffffff) * totalWeight;
  for (const entry of normalizedEntries) {
    cursor -= Math.max(0, toFiniteNumber(entry.weight, 0));
    if (cursor <= 0) {
      return entry;
    }
  }
  return normalizedEntries[normalizedEntries.length - 1] || null;
}

function findTemplateEntryForType(entries, typeID) {
  const normalizedTypeID = toInt(typeID, 0);
  if (normalizedTypeID <= 0 || !Array.isArray(entries)) {
    return null;
  }
  return entries.find((entry) => entry && toInt(entry.typeID, 0) === normalizedTypeID) || null;
}

function isDecorativeAsteroidType(typeRecord) {
  const groupName = String(typeRecord && typeRecord.groupName || "").toLowerCase();
  const typeName = String(typeRecord && typeRecord.name || "").toLowerCase();
  return (
    groupName.includes("decorative asteroid") ||
    groupName.includes("phased asteroid") ||
    typeName.startsWith("cosmetic asteroid") ||
    typeName.startsWith("phased ")
  );
}

function resolveDirectYieldType(entity) {
  const candidateTypeIDs = [
    toInt(entity && entity.miningYieldTypeID, 0),
    toInt(entity && entity.slimTypeID, 0),
    toInt(entity && entity.typeID, 0),
  ].filter((value, index, array) => value > 0 && array.indexOf(value) === index);

  for (const candidateTypeID of candidateTypeIDs) {
    const typeRecord = resolveItemByTypeID(candidateTypeID) || null;
    if (!typeRecord) {
      continue;
    }
    if (!isDecorativeAsteroidType(typeRecord)) {
      const classification = classifyMiningMaterialType(typeRecord);
      if (classification) {
        return classification.typeRecord;
      }
    }

    const phasedMatch = /^phased\s+(.+)$/i.exec(String(typeRecord.name || "").trim());
    if (phasedMatch) {
      const lookup = resolveItemByName(phasedMatch[1]);
      if (lookup.success && lookup.match) {
        const classification = classifyMiningMaterialType(lookup.match);
        if (classification) {
          return classification.typeRecord;
        }
      }
    }
  }

  return null;
}

function resolveTemplateSetForEntity(scene, entity) {
  const fieldStyleID = String(entity && entity.fieldStyleID || "").trim();
  if (fieldStyleID) {
    const entries = getTemplateEntriesForFieldStyle(fieldStyleID);
    if (entries.length > 0) {
      return entries;
    }
  }

  // One derivation for the band -- space/securityBands, at 0.45. An unresolvable system keeps
  // the long-standing lowsec default rather than seeding an empty belt.
  const fieldStyleBySecurityBand = {
    wormhole: "wormhole_standard",
    highsec: "empire_highsec_standard",
    lowsec: "empire_lowsec_standard",
    nullsec: "nullsec_standard",
  };
  const band = securityBands.getSecurityBand(scene && scene.systemID) || "lowsec";
  return getTemplateEntriesForFieldStyle(fieldStyleBySecurityBand[band]);
}

function resolveYieldTypeForEntity(scene, entity) {
  const directType = resolveDirectYieldType(entity);
  if (directType) {
    return directType;
  }

  const templateEntry = pickWeightedTemplateEntry(
    entity,
    resolveTemplateSetForEntity(scene, entity),
  );
  return templateEntry ? templateEntry.typeRecord : null;
}

function estimateOriginalQuantity(scene, entity, yieldType, templateEntry = null) {
  const explicitQuantity = Math.max(
    0,
    toInt(
      entity &&
        (
          entity.resourceQuantity ??
          entity.mineableQuantity ??
          entity.originalQuantity
        ),
      0,
    ),
  );
  if (explicitQuantity > 0) {
    return explicitQuantity;
  }

  const unitVolume = Math.max(0.000001, toFiniteNumber(yieldType && yieldType.volume, 1));
  const quantityScale = Math.max(
    0.000001,
    toFiniteNumber(config.miningBeltQuantityScale, 0.08),
  );
  // No entry means no multiplier: `templateEntry && ...` gave null, which
  // read as 0 and was floored to 0.1.
  const quantityMultiplier = Math.max(
    0.1,
    toFiniteNumber(templateEntry ? templateEntry.quantityMultiplier : undefined, 1),
  );
  const minimumVolume = Math.max(
    1,
    toFiniteNumber(config.miningBeltMinimumAsteroidVolumeM3, 15_000),
  );
  const maximumVolume = Math.max(
    minimumVolume,
    toFiniteNumber(config.miningBeltMaximumAsteroidVolumeM3, 3_000_000),
  );
  const estimatedVolume = clamp(
    (toFiniteNumber(entity && entity.radius, 0) ** 2) * quantityScale * quantityMultiplier,
    minimumVolume,
    maximumVolume,
  );
  return Math.max(1, Math.round(estimatedVolume / unitVolume));
}

function createMiningPresentationSummary(systemID) {
  return {
    systemID: toInt(systemID, 0),
    updatedCount: 0,
    oreCount: 0,
    iceCount: 0,
    gasCount: 0,
    otherCount: 0,
    oreRemainingQuantity: 0,
    iceRemainingQuantity: 0,
    gasRemainingQuantity: 0,
    otherRemainingQuantity: 0,
    withGraphicCount: 0,
  };
}

function recordMiningPresentationSummary(summary, entity, state) {
  if (!summary || !state) {
    return;
  }

  summary.updatedCount += 1;
  const remainingQuantity = Math.max(0, toInt(state.remainingQuantity, 0));
  const yieldKind = String(state.yieldKind || "").trim().toLowerCase();

  if (yieldKind === "ice") {
    summary.iceCount += 1;
    summary.iceRemainingQuantity += remainingQuantity;
  } else if (yieldKind === "gas") {
    summary.gasCount += 1;
    summary.gasRemainingQuantity += remainingQuantity;
  } else if (yieldKind === "ore") {
    summary.oreCount += 1;
    summary.oreRemainingQuantity += remainingQuantity;
  } else {
    summary.otherCount += 1;
    summary.otherRemainingQuantity += remainingQuantity;
  }

  if (
    toInt(entity && entity.graphicID, 0) > 0 ||
    toInt(entity && entity.slimGraphicID, 0) > 0
  ) {
    summary.withGraphicCount += 1;
  }
}

function logMiningPresentationSummary(scene, summary) {
  if (!scene || !summary) {
    return;
  }

  mergeMiningPresentationSummary(scene, summary);
  flushMiningStartupSummary(scene);
}

function applyYieldPresentationToEntity(entity, state, summary = null) {
  if (!entity || !state) {
    return;
  }

  const yieldTypeRecord = resolveItemByTypeID(toInt(state.yieldTypeID, 0)) || null;
  const resolvedPresentation =
    typeof resolveMiningVisualPresentation === "function" && yieldTypeRecord
      ? (() => {
          try {
            return resolveMiningVisualPresentation(yieldTypeRecord, {
              entityID: toInt(entity && entity.itemID, 0),
              radius: state.originalRadius || entity.radius,
            });
          } catch (_error) {
            // ignored: no visual presentation for this ore; the rock keeps its default look (null)
            return null;
          }
        })()
      : null;

  const preferredVisualTypeID = toInt(
    state.visualTypeID ||
      (resolvedPresentation && resolvedPresentation.visualTypeID) ||
      entity.visualTypeID ||
      entity.typeID,
    0,
  );
  const spaceTypeRecord = resolveItemByTypeID(preferredVisualTypeID) || null;
  if (preferredVisualTypeID > 0) {
    entity.visualTypeID = preferredVisualTypeID;
  }
  if (spaceTypeRecord) {
    entity.typeID = spaceTypeRecord.typeID;
    entity.groupID = spaceTypeRecord.groupID;
    entity.categoryID = spaceTypeRecord.categoryID;
  }

  if (yieldTypeRecord) {
    entity.miningYieldTypeID = yieldTypeRecord.typeID;
    entity.miningYieldKind = state.yieldKind || null;
    entity.slimTypeID = yieldTypeRecord.typeID;
    entity.slimGroupID = yieldTypeRecord.groupID;
    entity.slimCategoryID = yieldTypeRecord.categoryID;
    if (entity.suppressSlimName !== true) {
      entity.itemName = yieldTypeRecord.name;
      entity.slimName = yieldTypeRecord.name;
    }
  } else if (spaceTypeRecord) {
    entity.slimTypeID = spaceTypeRecord.typeID;
    entity.slimGroupID = spaceTypeRecord.groupID;
    entity.slimCategoryID = spaceTypeRecord.categoryID;
    if (entity.suppressSlimName !== true) {
      entity.itemName = spaceTypeRecord.name;
      entity.slimName = spaceTypeRecord.name;
    }
  }

  const resolvedGraphicID = toInt(
    (resolvedPresentation && resolvedPresentation.graphicID) ||
      entity.graphicID ||
      entity.slimGraphicID,
    0,
  );
  if (resolvedGraphicID > 0) {
    entity.graphicID = resolvedGraphicID;
    entity.slimGraphicID = resolvedGraphicID;
  }

  // An authored rock keeps the radius Tranquility gives it until it is mined out (the AIR
  // mining site's Nephrite stays at 6 km).
  if (state.remainingQuantity > 0 && entity.miningFixedRadius !== true) {
    let runtimeRadius;
    if (state.yieldKind === "gas" && toInt(yieldTypeRecord && yieldTypeRecord.groupID, 0) === 711) {
      // Native ballparkCommon.ballRadius.ComputeRadiusFromQuantity uses a
      // linear cloud scale, rather than the asteroid quantity/radius curve.
      entity.dunRadius = state.remainingQuantity;
      runtimeRadius = Math.max(1, state.remainingQuantity * toFiniteNumber(yieldTypeRecord.radius, 1) / 10);
    } else {
      const minimumRadiusRatio = Math.max(
        0.01,
        toFiniteNumber(config.miningDepletedAsteroidRadiusRatio, 0.25),
      );
      const minimumRuntimeRadius = Math.max(1, state.originalRadius * minimumRadiusRatio);
      const computedRadius = computeAsteroidRadiusFromQuantity(
        state.yieldTypeID,
        state.remainingQuantity,
        {
          unitVolume: state.unitVolume,
          fallbackScale: Math.max(
            0.000001,
            toFiniteNumber(config.miningBeltQuantityScale, 0.08),
          ),
          fallbackMinRadius: Math.max(250, state.originalRadius * 0.2),
          fallbackMaxRadius: Math.max(state.originalRadius, entity.radius),
        },
      );
      runtimeRadius = clamp(
        computedRadius,
        minimumRuntimeRadius,
        Math.max(minimumRuntimeRadius, state.originalRadius),
      );
    }
    applyMiningYieldRadiusCommand(entity, runtimeRadius);
  }
  recordMiningPresentationSummary(summary, entity, state);
}

function resolveDepletionDestructionEffectID(entity, state) {
  const kind = String(entity && entity.kind || "").trim().toLowerCase();
  const yieldKind = String(state && state.yieldKind || "").trim().toLowerCase();
  if (kind === "asteroid" || yieldKind === "ore") {
    return ASTEROID_DEPLETION_DESTRUCTION_EFFECT_ID;
  }
  return 0;
}

function shouldPersistMineableState(entity) {
  if (entity?.lowsecPersistentMiningRock === true) return true;
  if (!entity) {
    return false;
  }
  return !(
    entity.dungeonMaterializedSiteContent === true ||
    entity.dungeonSiteContentMissionObjectiveTarget === true ||
    toInt(entity.dungeonSiteInstanceID, 0) > 0
  );
}

// A rock a dungeon placed keeps no mining row. Its quantities travel on the rock
// itself: set from the site's record when the site materializes, and kept
// current as it is mined. A rebuilt cache reads them back from there.
function readDungeonRockQuantities(entity) {
  if (!entity || shouldPersistMineableState(entity)) {
    return null;
  }
  const originalQuantity = toInt(entity.miningOriginalQuantity, 0);
  if (originalQuantity <= 0) {
    return null;
  }
  const remainingQuantity = entity.miningRemainingQuantity === null
    ? originalQuantity
    : toInt(entity.miningRemainingQuantity, originalQuantity);
  return { originalQuantity, remainingQuantity };
}

function isGeneratedIceMineableEntity(entity) {
  return Boolean(
    entity &&
      entity.generatedMiningSite === true &&
      entity.generatedMiningSiteAnchor !== true &&
      normalizeLowerText(entity.generatedMiningSiteKind, "") === "ice" &&
      toInt(entity.itemID, 0) > 0
  );
}

function buildSceneCache(scene, persistedByEntityID = {}) {
  return {
    version: MINING_RUNTIME_VERSION,
    persistedByEntityID,
    byEntityID: new Map(),
  };
}

function readPersistedSystemState(systemID) {
  const result = repo.read(
    MINING_RUNTIME_TABLE,
    `/systems/${String(toInt(systemID, 0))}/entities`,
  );
  if (!result.success || !result.data || typeof result.data !== "object") {
    return {};
  }
  return result.data;
}

// A belt's accepted generation freezes composition and generated geometry.
// Catalog changes only affect belts which have not yet been generated (or an
// explicit admin/downtime reset); ordinary scene reload never rewrites it.
function readPersistedBeltGeneration(systemID, beltID) {
  const result = repo.read(MINING_RUNTIME_TABLE,
    `/systems/${String(toInt(systemID, 0))}/belts/${String(toInt(beltID, 0))}`);
  return result.success && result.data ? cloneValue(result.data) : null;
}

// LU #608: generations now outlive restarts, so a row a later build rejects (bad shape, an ore
// type that no longer exists) must not break its belt for good. asteroidService drops it here,
// warns once, and the belt is generated again from the current catalog.
function removeBeltGeneration(systemID, beltID) {
  const removed = repo.remove(MINING_RUNTIME_TABLE,
    `/systems/${String(toInt(systemID, 0))}/belts/${String(toInt(beltID, 0))}`);
  if (!removed.success && removed.errorMsg !== "ENTRY_NOT_FOUND") {
    throw new Error(removed.errorMsg || "BELT_GENERATION_REMOVE_FAILED");
  }
  return removed.success;
}

function persistBeltGeneration(systemID, beltID, generation) {
  if (toInt(systemID, 0) <= 0 || toInt(beltID, 0) <= 0 || !generation) {
    throw new Error("BELT_GENERATION_INVALID");
  }
  const key = `/systems/${toInt(systemID, 0)}/belts/${toInt(beltID, 0)}`;
  const existing = readPersistedBeltGeneration(systemID, beltID);
  if (existing) return existing;
  const written = repo.write(MINING_RUNTIME_TABLE, key, cloneValue(generation));
  if (!written.success) throw new Error(written.errorMsg || "BELT_GENERATION_WRITE_FAILED");
  scheduleBeltGenerationHandoff();
  return cloneValue(generation);
}

// LU port 261108.1 (Perf binding): stock flushed the mining table synchronously per new
// belt, on the game thread, while a scene loads. A generation is reconstructible -- the
// same deterministic generator rebuilds it if a crash loses it before the worker
// acknowledges -- and every cargo debit fences this table synchronously (FIFO, after the
// generation rows written before it), so no debit can outlive its belt's generation.
// All belts written in one tick (one scene load) share ONE queued handoff.
const beltGenerationHandoffStats = { written: 0, handoffs: 0, failures: 0, pending: false };
function scheduleBeltGenerationHandoff() {
  beltGenerationHandoffStats.written += 1;
  if (beltGenerationHandoffStats.pending) return;
  beltGenerationHandoffStats.pending = true;
  setImmediate(() => {
    beltGenerationHandoffStats.pending = false;
    beltGenerationHandoffStats.handoffs += 1;
    let result;
    try { result = handOffBaselineFlush(); } catch (error) { result = { success: false, errorMsg: error.message }; }
    if (!result || result.success === false) {
      beltGenerationHandoffStats.failures += 1;
      // The rows stay dirty in memory; the next flush of this table carries them.
      log.warn(`[MiningRuntime] belt generation handoff failed: ${result?.errorMsg || "unknown"}`);
    }
  });
}

// Upgrade only the derived RNG checkpoint and origin. Composition, profile and
// all resource rows remain the already accepted generation's property.
function upgradeBeltGenerationGeometry(systemID, beltID, { geometryRngSkip, fieldOrigin }) {
  const previous = readPersistedBeltGeneration(systemID, beltID);
  if (!previous || previous.version !== 1 || !Number.isSafeInteger(geometryRngSkip) ||
      geometryRngSkip < 0 || geometryRngSkip > 1000000 ||
      !["x", "y", "z"].every(axis => Number.isFinite(fieldOrigin?.[axis]))) throw new Error("BELT_GEOMETRY_MIGRATION_INVALID");
  const next = { ...previous, version: 2, geometryRngSkip, fieldOrigin: cloneValue(fieldOrigin) };
  const key = `/systems/${toInt(systemID, 0)}/belts/${toInt(beltID, 0)}`;
  const written = repo.write(MINING_RUNTIME_TABLE, key, cloneValue(next));
  if (!written.success) throw new Error(written.errorMsg || "BELT_GEOMETRY_MIGRATION_WRITE_FAILED");
  // LU port 261108.1 (Perf): same coalesced handoff as a new generation, no sync flush per belt.
  // Adopted v1 rows keep their frozen composition. A crash before this ack only
  // re-runs the deterministic v1 -> v2 geometry migration on the next load.
  scheduleBeltGenerationHandoff();
  return cloneValue(next);
}

function areMiningStatesEquivalent(left, right) {
  if (!left || !right) {
    return false;
  }
  return (
    left.lastCargoCommit === right.lastCargoCommit &&
    toInt(left.entityID, 0) === toInt(right.entityID, 0) &&
    toInt(left.visualTypeID, 0) === toInt(right.visualTypeID, 0) &&
    toInt(left.beltID, 0) === toInt(right.beltID, 0) &&
    toInt(left.siteInstanceID, 0) === toInt(right.siteInstanceID, 0) &&
    String(left.fieldStyleID || "").trim() === String(right.fieldStyleID || "").trim() &&
    toInt(left.yieldTypeID, 0) === toInt(right.yieldTypeID, 0) &&
    String(left.yieldKind || "").trim().toLowerCase() === String(right.yieldKind || "").trim().toLowerCase() &&
    Math.abs(toFiniteNumber(left.unitVolume, 0) - toFiniteNumber(right.unitVolume, 0)) < 0.000001 &&
    toInt(left.originalQuantity, 0) === toInt(right.originalQuantity, 0) &&
    toInt(left.remainingQuantity, 0) === toInt(right.remainingQuantity, 0) &&
    toInt(left.revision, 0) === toInt(right.revision, 0) &&
    Math.abs(toFiniteNumber(left.originalRadius, 0) - toFiniteNumber(right.originalRadius, 0)) < 0.000001
  );
}

function writePersistedState(scene, state, options = {}) {
  const existingPersistedState = options && options.existingPersistedState
    ? normalizeStateRecord(options.existingPersistedState)
    : null;
  const shouldPersistBaseline = options && options.persistBaseline === true;
  if (
    !shouldPersistBaseline &&
    !existingPersistedState &&
    toInt(state && state.remainingQuantity, 0) === toInt(state && state.originalQuantity, 0)
  ) {
    return false;
  }
  if (existingPersistedState && areMiningStatesEquivalent(existingPersistedState, state)) {
    return false;
  }

  const written = repo.write(
    MINING_RUNTIME_TABLE,
    `/systems/${String(toInt(scene && scene.systemID, 0))}/entities/${String(toInt(state && state.entityID, 0))}`,
    cloneValue(state),
  );
  if (!written.success) throw new Error(written.errorMsg || "MINING_STATE_WRITE_FAILED");
  const persistedByEntityID =
    (options && options.persistedByEntityID && typeof options.persistedByEntityID === "object")
      ? options.persistedByEntityID
      : (
          scene &&
          scene._miningRuntimeState &&
          scene._miningRuntimeState.persistedByEntityID &&
          typeof scene._miningRuntimeState.persistedByEntityID === "object"
            ? scene._miningRuntimeState.persistedByEntityID
            : null
        );
  if (persistedByEntityID) {
    persistedByEntityID[String(toInt(state && state.entityID, 0))] = cloneValue(state);
  }
  return true;
}

function removePersistedState(scene, entityID) {
  const systemID = toInt(scene && scene.systemID, 0);
  const normalizedEntityID = toInt(entityID, 0);
  if (systemID <= 0 || normalizedEntityID <= 0) {
    return false;
  }

  const removeResult = repo.remove(
    MINING_RUNTIME_TABLE,
    `/systems/${String(systemID)}/entities/${String(normalizedEntityID)}`,
  );
  const persistedByEntityID =
    scene &&
    scene._miningRuntimeState &&
    scene._miningRuntimeState.persistedByEntityID &&
    typeof scene._miningRuntimeState.persistedByEntityID === "object"
      ? scene._miningRuntimeState.persistedByEntityID
      : null;
  if (persistedByEntityID) {
    delete persistedByEntityID[String(normalizedEntityID)];
  }
  return Boolean(removeResult && (
    removeResult.success === true ||
    removeResult.errorMsg === "ENTRY_NOT_FOUND"
  ));
}

// ── Generated-system-entity owner API (Phase 0 / 0.C) ────────────────
// Lets another domain (e.g. dungeon-universe site seeding) reconcile the
// generated mining entities it spawns WITHOUT writing miningRuntimeState
// directly. The table I/O stays inside its owning module; callers pass plain
// systemID/entityID and receive plain data/booleans.
function readPersistedSystemEntities(systemID) {
  const normalizedSystemID = toInt(systemID, 0);
  if (normalizedSystemID <= 0) {
    return {};
  }
  const readResult = repo.read(
    MINING_RUNTIME_TABLE,
    `/systems/${String(normalizedSystemID)}/entities`,
  );
  return (
    readResult &&
    readResult.success &&
    readResult.data &&
    typeof readResult.data === "object"
  )
    ? readResult.data
    : {};
}

function writePersistedSystemEntity(systemID, entityID, state) {
  const normalizedSystemID = toInt(systemID, 0);
  const normalizedEntityID = toInt(entityID, 0);
  if (normalizedSystemID <= 0 || normalizedEntityID <= 0) {
    return false;
  }
  const writeResult = repo.write(
    MINING_RUNTIME_TABLE,
    `/systems/${String(normalizedSystemID)}/entities/${String(normalizedEntityID)}`,
    cloneValue(state),
  );
  return Boolean(writeResult && writeResult.success === true);
}

function removePersistedSystemEntity(systemID, entityID) {
  const normalizedSystemID = toInt(systemID, 0);
  const normalizedEntityID = toInt(entityID, 0);
  if (normalizedSystemID <= 0 || normalizedEntityID <= 0) {
    return false;
  }
  const removeResult = repo.remove(
    MINING_RUNTIME_TABLE,
    `/systems/${String(normalizedSystemID)}/entities/${String(normalizedEntityID)}`,
  );
  return Boolean(removeResult && removeResult.success === true);
}

function buildMineableState(scene, entity, persistedState = null) {
  // Moon slots reuse rock IDs when a genuinely new instance replaces the old
  // field. A restart of the same instance must keep its depleted quantities.
  if (entity.lowsecPersistentMiningRock && Number(persistedState?.siteInstanceID) > 0 &&
      Number(persistedState.siteInstanceID) !== Number(entity.dungeonSiteInstanceID)) persistedState = null;
  const rawPersistedState = persistedState
    ? normalizeStateRecord(persistedState)
    : null;
  const yieldType =
    resolveItemByTypeID(
      toInt(rawPersistedState && rawPersistedState.yieldTypeID, 0),
    ) ||
    resolveYieldTypeForEntity(scene, entity);
  const classification = classifyMiningMaterialType(yieldType);
  if (!yieldType || !classification) {
    return null;
  }
  // The rock is sized with its own ore's table entry. The weighted pick only
  // chooses the ore for a rock without a type of its own, and then names the
  // same entry; an ore missing from the field style's table gets multiplier 1.
  const templateEntry = findTemplateEntryForType(
    resolveTemplateSetForEntity(scene, entity),
    yieldType.typeID,
  );
  const estimatedOriginalQuantity = estimateOriginalQuantity(
    scene,
    entity,
    yieldType,
    templateEntry,
  );
  const normalizedPersistedState = isPersistedStateStillValid(
    scene,
    entity,
    rawPersistedState,
    estimatedOriginalQuantity,
  )
    ? rawPersistedState
    : null;
  // Without the rock's own quantities a rebuilt cache sized a dungeon rock from
  // its model radius and set it full, so any player entering an ice system
  // refilled every half-mined chunk.
  const quantitySource = normalizedPersistedState || readDungeonRockQuantities(entity);

  const originalRadius = Math.max(
    1,
    toFiniteNumber(
      normalizedPersistedState
        ? normalizedPersistedState.originalRadius
        : undefined,
      entity && entity.radius,
    ),
  );
  const originalQuantity = Math.max(
    1,
    toInt(
      quantitySource
        ? quantitySource.originalQuantity
        : undefined,
      estimatedOriginalQuantity,
    ),
  );
  const remainingQuantity = clamp(
    toInt(
      quantitySource
        ? quantitySource.remainingQuantity
        : undefined,
      originalQuantity,
    ),
    0,
    originalQuantity,
  );

  return normalizeStateRecord({
    ...(normalizedPersistedState?.lastCargoCommit ? { lastCargoCommit: normalizedPersistedState.lastCargoCommit } : {}),
    entityID: entity.itemID,
    visualTypeID: toInt(
      normalizedPersistedState
        ? normalizedPersistedState.visualTypeID
        : undefined,
      entity.visualTypeID || entity.typeID,
    ),
    beltID: entity.beltID,
    fieldStyleID: entity.fieldStyleID || null,
    siteInstanceID: entity.lowsecPersistentMiningRock ? entity.dungeonSiteInstanceID : 0,
    resourceSource: entity.resourceSource,
    resourceGeneration: entity.resourceGeneration,
    resourcePolicyRevision: entity.resourcePolicyRevision,
    revision: entity.resourceSource === "moon-belt" ? normalizedPersistedState?.revision || 0 : 0,
    yieldTypeID: yieldType.typeID,
    yieldKind: classification.kind,
    unitVolume: Math.max(0.000001, toFiniteNumber(yieldType.volume, 1)),
    originalQuantity,
    remainingQuantity,
    originalRadius,
    updatedAtMs: normalizedPersistedState
      ? toInt(normalizedPersistedState.updatedAtMs, Date.now())
      : Date.now(),
  });
}

function isMineableStaticEntity(entity) {
  if (!entity || toInt(entity.itemID, 0) <= 0) {
    return false;
  }
  if (entity.generatedMiningSiteAnchor === true) {
    return false;
  }
  if (String(entity.kind || "").toLowerCase() === "asteroid") {
    return true;
  }

  const typeRecord = resolveItemByTypeID(toInt(entity.typeID, 0)) || null;
  return Boolean(typeRecord && (classifyMiningMaterialType(typeRecord) || isDecorativeAsteroidType(typeRecord)));
}

function ensureSceneMiningState(scene) {
  if (!scene) {
    return null;
  }
  if (scene._miningRuntimeState) {
    return scene._miningRuntimeState;
  }

  const recovered = require("./miningCargoCommits").reconcile();
  if (!recovered.success) throw new Error(`Mining cargo recovery refused: ${recovered.errorMsg}`);

  const persistedByEntityID = readPersistedSystemState(scene.systemID);
  const cache = buildSceneCache(scene, persistedByEntityID);
  const presentationSummary = createMiningPresentationSummary(scene.systemID);

  for (const entity of [...(scene.staticEntities || [])]) {
    if (!isMineableStaticEntity(entity)) {
      continue;
    }

    entity.systemID = toInt(scene && scene.systemID, 0);
    const persistState = shouldPersistMineableState(entity);
    const persistedState = persistState
      ? persistedByEntityID[String(toInt(entity.itemID, 0))] || null
      : null;
    const state = buildMineableState(scene, entity, persistedState);
    if (!state) {
      continue;
    }

    if (state.remainingQuantity <= 0) {
      scene.removeStaticEntity(entity.itemID, {
        broadcast: false,
      });
      cache.byEntityID.set(state.entityID, state);
      if (persistState) {
        writePersistedState(scene, state, {
          existingPersistedState: persistedState,
          persistedByEntityID,
          persistBaseline: true,
        });
      }
      continue;
    }

    applyYieldPresentationToEntity(entity, state, presentationSummary);
    cache.byEntityID.set(state.entityID, state);
    if (persistState) {
      writePersistedState(scene, state, {
        existingPersistedState: persistedState,
        persistedByEntityID,
        persistBaseline: false,
      });
    }
  }

  scene._miningRuntimeState = cache;
  logMiningPresentationSummary(scene, presentationSummary);
  return cache;
}

// LU: a moon-belt rock reads as absent while its belt generation is not ready.
function resolveMoonBeltAvailability(scene, state) {
  return state?.resourceSource === "moon-belt" && !getMoonBeltRuntime().available(scene.systemID, state) ? null : state;
}

function getMineableState(scene, entityID) {
  const recovery = require("./miningCargoCommits").reconcileResource(scene?.systemID, entityID);
  if (!recovery.success) return null;
  const cache = ensureSceneMiningState(scene);
  if (!cache) {
    return null;
  }
  const state = cache.byEntityID.get(toInt(entityID, 0)) || null;
  // A recovered receipt can have advanced disk state before this scene observed it.
  const authoritative = readPersistedSystemState(scene.systemID)[String(entityID)];
  if (authoritative?.lastCargoCommit && authoritative.lastCargoCommit !== state?.lastCargoCommit) {
    cache.persistedByEntityID[String(entityID)] = cloneValue(authoritative);
    const entity = scene.getEntityByID?.(Number(entityID));
    if (entity) updateMineableState(scene, entity, authoritative, { broadcast: false });
    else cache.byEntityID.set(Number(entityID), normalizeStateRecord(authoritative));
    return resolveMoonBeltAvailability(scene, cache.byEntityID.get(Number(entityID)));
  }
  return resolveMoonBeltAvailability(scene, state);
}

// The former training cloud was scenery. A live cache or an NPC extraction
// receipt can still prove how much was already removed from its estimated
// stock. Preserve that removal when replacing the estimate with captured stock;
// an absent receipt establishes no earlier extraction history.
function prepareCareerGasStock(scene, entity) {
  if (entity?.careerGasStockVersion !== 1 || entity.dungeonSourceObjectID !== 962121 ||
      entity.miningOriginalQuantity !== 100) throw new Error("CAREER_GAS_STOCK_INVALID");
  const recovered = require("./miningCargoCommits").reconcileResource(scene.systemID, entity.itemID);
  if (!recovered.success) throw new Error(recovered.errorMsg || "CAREER_GAS_RECOVERY_PENDING");
  const cache = ensureSceneMiningState(scene);
  const existing = cache.byEntityID.get(Number(entity.itemID));
  const persisted = readPersistedSystemState(scene.systemID)[String(entity.itemID)];
  const dungeon = getDungeonRuntimeModule();
  const instance = dungeon.getInstance(entity.dungeonSiteInstanceID);
  if (instance?.templateID !== "client-dungeon:4093") throw new Error("CAREER_GAS_SITE_INVALID");
  const remainingByID = instance.spawnState?.miningRockRemainingByID || {};
  let remaining = Math.min(100, Math.max(0, toInt(entity.miningRemainingQuantity, 100)));
  if (Object.hasOwn(remainingByID, String(entity.itemID))) remaining = Math.min(remaining,
    Math.max(0, toInt(remainingByID[String(entity.itemID)], 0)));
  if (toInt(instance.spawnState?.careerGasStockVersion, 0) < 1) {
    for (const old of [existing, persisted].filter(Boolean)) {
      if (old.yieldKind !== "gas" || ![28629, 28695].includes(toInt(old.yieldTypeID, 0)) ||
          !Number.isSafeInteger(old.originalQuantity) || !Number.isSafeInteger(old.remainingQuantity) ||
          old.remainingQuantity < 0 || old.originalQuantity < old.remainingQuantity) {
        throw new Error("CAREER_GAS_LEGACY_STATE_INVALID");
      }
      remaining = Math.min(remaining, Math.max(0, 100 - (old.originalQuantity - old.remainingQuantity)));
    }
    dungeon.mergeSpawnState(instance.instanceID, { careerGasStockVersion: 1,
      miningRockRemainingByID: { ...remainingByID, [entity.itemID]: remaining } }, { durable: true });
  }
  const state = normalizeStateRecord({
    ...(persisted?.lastCargoCommit ? { lastCargoCommit: persisted.lastCargoCommit } : {}),
    entityID: entity.itemID, visualTypeID: entity.visualTypeID || entity.typeID,
    yieldTypeID: entity.miningYieldTypeID, yieldKind: "gas", unitVolume: entity.miningUnitVolume,
    originalQuantity: 100, remainingQuantity: remaining, originalRadius: entity.radius,
  });
  // A prior NPC receipt owns a resource row even for dungeon content. Rebase it
  // before publishing the new cache state, retaining its receipt identity.
  if (persisted && !areMiningStatesEquivalent(persisted, state)) {
    const key = `/systems/${scene.systemID}/entities/${entity.itemID}`;
    const scope = repo.beginWriteScope?.(MINING_RUNTIME_TABLE);   // drift guard: the fence below flushes the whole table if these writes touched a row it did not name
    const written = repo.write(MINING_RUNTIME_TABLE, key, cloneValue(state));
    if (!written.success) { scope?.end(); throw new Error(written.errorMsg || "CAREER_GAS_REBASE_FAILED"); }
    let flushed;
    try { flushed = repo.flushTableSync(MINING_RUNTIME_TABLE, { caller: "mining.careerGasRebase", onlyPaths: [pathOfKey(key)], writeScope: scope }); }
    catch (error) { repo.write(MINING_RUNTIME_TABLE, key, persisted); throw error; }
    if (!flushed?.success) {
      repo.write(MINING_RUNTIME_TABLE, key, persisted);
      throw new Error(flushed?.errorMsg || "CAREER_GAS_REBASE_FLUSH_FAILED");
    }
    cache.persistedByEntityID[String(entity.itemID)] = cloneValue(state);
  }
  entity.miningRemainingQuantity = remaining;
  return state;
}

function prepareRetailMiningStock(scene, entity) {
  const recovered = require("./miningCargoCommits").reconcileResource(scene.systemID, entity.itemID);
  if (!recovered.success) throw new Error(recovered.errorMsg || "RETAIL_MINING_RECOVERY_PENDING");
  const cache = ensureSceneMiningState(scene);
  const persisted = readPersistedSystemState(scene.systemID)[String(entity.itemID)];
  const state = normalizeStateRecord({
    ...(persisted?.lastCargoCommit ? { lastCargoCommit: persisted.lastCargoCommit } : {}),
    entityID: entity.itemID, visualTypeID: entity.visualTypeID || entity.typeID,
    yieldTypeID: entity.miningYieldTypeID, yieldKind: entity.miningYieldKind,
    unitVolume: entity.miningUnitVolume, originalQuantity: entity.miningOriginalQuantity,
    remainingQuantity: entity.miningRemainingQuantity, originalRadius: entity.radius,
  });
  if (persisted && !areMiningStatesEquivalent(persisted, state)) {
    if (persisted.yieldTypeID !== state.yieldTypeID || persisted.yieldKind !== state.yieldKind) {
      throw new Error("RETAIL_MINING_LEGACY_TYPE_MISMATCH");
    }
    const key = `/systems/${scene.systemID}/entities/${entity.itemID}`;
    const scope = repo.beginWriteScope?.(MINING_RUNTIME_TABLE);   // drift guard: the fence below flushes the whole table if these writes touched a row it did not name
    const written = repo.write(MINING_RUNTIME_TABLE, key, cloneValue(state));
    if (!written.success) { scope?.end(); throw new Error(written.errorMsg || "RETAIL_MINING_REBASE_FAILED"); }
    let flushed;
    try { flushed = repo.flushTableSync(MINING_RUNTIME_TABLE, { caller: "mining.retailStockRebase", onlyPaths: [pathOfKey(key)], writeScope: scope }); }
    catch (error) { repo.write(MINING_RUNTIME_TABLE, key, persisted); throw error; }
    if (!flushed?.success) {
      repo.write(MINING_RUNTIME_TABLE, key, persisted);
      throw new Error(flushed?.errorMsg || "RETAIL_MINING_REBASE_FLUSH_FAILED");
    }
    cache.persistedByEntityID[String(entity.itemID)] = cloneValue(state);
  }
  return state;
}

// The path segments of the row a site just wrote, for a row-scoped sync flush (gameStore flushTableSync options.onlyPaths): a player-triggered
// fence waits for the row it wrote, not for every dirty row of the table. Derived from the SAME key string the site passes to repo.write, so the
// flushed key set cannot drift from the written one (R27 C2). Each of the 3 sites writes exactly one path (the rock row; the system row carries it).
function pathOfKey(key) {
  return String(key).split("/").filter(Boolean);
}

function commitCargoDepletion(operation, options = {}) {
  const key = `/systems/${operation.systemID}/entities/${operation.resourceID}`;
  const read = repo.read(MINING_RUNTIME_TABLE, key);
  const current = read.success && read.data ? cloneValue(read.data) : null;
  if (current?.lastCargoCommit === operation.commandID) return { success: true, duplicate: true };
  const before = operation.previousState;
  if ((current && (current.remainingQuantity !== before.remainingQuantity || current.yieldTypeID !== before.yieldTypeID ||
      current.originalQuantity !== before.originalQuantity || current.lastCargoCommit !== before.lastCargoCommit)) ||
      (!current && before.remainingQuantity !== before.originalQuantity)) {
    return { success: false, errorMsg: "MINING_RESOURCE_COMMIT_STALE" };
  }
  if (options.validateOnly) return { success: true };
  const scope = repo.beginWriteScope?.(MINING_RUNTIME_TABLE);
  const written = repo.write(MINING_RUNTIME_TABLE, key, operation.state);
  if (!written.success) { scope?.end(); return written; }
  try {
    const flushed = repo.flushTableSync(MINING_RUNTIME_TABLE, { caller: "mining.cargoDepletion", onlyPaths: [pathOfKey(key)], writeScope: scope });
    if (flushed?.success) return { success: true };
    if (current) repo.write(MINING_RUNTIME_TABLE, key, current); else repo.remove(MINING_RUNTIME_TABLE, key);
    return flushed || { success: false, errorMsg: "MINING_RESOURCE_FLUSH_FAILED" };
  } catch (error) {
    if (current) repo.write(MINING_RUNTIME_TABLE, key, current); else repo.remove(MINING_RUNTIME_TABLE, key);
    throw error;
  }
}

function updateMineableState(scene, entity, nextState, options = {}) {
  const cache = ensureSceneMiningState(scene);
  if (!cache || !entity || !nextState) {
    return {
      success: false,
      errorMsg: "MINEABLE_NOT_FOUND",
    };
  }

  const normalizedState = normalizeStateRecord(nextState);
  if (entity.lowsecPersistentMiningRock === true) {
    normalizedState.beltID = Number(entity.beltID);
    normalizedState.fieldStyleID = "lowsec-anomaly";
    normalizedState.siteInstanceID = Number(entity.dungeonSiteInstanceID) || 0;
    const prior = cache.persistedByEntityID[String(normalizedState.entityID)];
    if (prior && (!prior.siteInstanceID || prior.siteInstanceID === normalizedState.siteInstanceID)) {
      normalizedState.remainingQuantity = Math.min(normalizedState.remainingQuantity, prior.remainingQuantity);
    }
  }
  if (normalizedState.resourceSource === "moon-belt") {
    try { getMoonBeltRuntime().commitRemainder(scene.systemID, normalizedState); }
    catch (error) { return { success: false, pending: error.pending === true, errorMsg: error.message }; }
    cache.persistedByEntityID[String(normalizedState.entityID)] = cloneValue(normalizedState);
  } else if (shouldPersistMineableState(entity)) {
    try {
      writePersistedState(scene, normalizedState, {
        existingPersistedState: cache.persistedByEntityID[String(normalizedState.entityID)] || null,
        persistBaseline: true,
      });
    } catch (error) {
      return { success: false, errorMsg: error.message };
    }
  } else if (readDungeonRockQuantities(entity)) {
    entity.miningRemainingQuantity = normalizedState.remainingQuantity;
  }
  cache.byEntityID.set(normalizedState.entityID, normalizedState);

  if (normalizedState.remainingQuantity <= 0) {
    if (typeof scene.clearAllTargetingForEntity === "function") {
      scene.clearAllTargetingForEntity(entity, {
        reason: "Exploding",
        nowMs: options.nowMs,
        miningDepletionSourceEntityID: toInt(
          options.sourceEntity && options.sourceEntity.itemID,
          0,
        ),
        miningDepletionModuleID: toInt(
          options.moduleItem && options.moduleItem.itemID,
          0,
        ),
      });
    }
    try {
      const droneRuntime = require(path.join(__dirname, "../drone/droneRuntime"));
      if (droneRuntime && typeof droneRuntime.idleMiningDronesTargeting === "function") {
        droneRuntime.idleMiningDronesTargeting(scene, normalizedState.entityID, {
          excludeDroneID: options.sourceDroneID,
        });
      }
    } catch (error) {
      // Drone runtime may be unavailable during isolated mining-state tests.
      log.debug(`[Mining] idling the drones that target mineable ${normalizedState.entityID} failed: ${error && error.message}`);
    }
    if (
      typeof scene.removeStaticEntity === "function" &&
      scene.getEntityByID &&
      scene.getEntityByID(normalizedState.entityID)
    ) {
      scene.removeStaticEntity(normalizedState.entityID, {
        broadcast: options.broadcast !== false,
        nowMs: options.nowMs,
        terminalDestructionEffectID: resolveDepletionDestructionEffectID(
          entity,
          normalizedState,
        ),
      });
    }
  } else {
    applyYieldPresentationToEntity(entity, normalizedState);
  }

  return {
    success: true,
    data: {
      state: normalizedState,
    },
  };
}

function resolveOreMinedSession(options = {}) {
  const candidate =
    options.session ||
    (options.sourceEntity && options.sourceEntity.session) ||
    null;
  return candidate && typeof candidate.sendNotification === "function"
    ? candidate
    : null;
}

function resolveOreMinedCharacterID(sourceEntity, session) {
  return toInt(
    sourceEntity && (
      sourceEntity.characterID ||
      sourceEntity.pilotCharacterID
    ),
    toInt(
      session && (
        session.characterID ||
        session.charID ||
        session.charid ||
        session.characterId
      ),
      toInt(sourceEntity && sourceEntity.ownerID, 0),
    ),
  );
}

function resolveOreMinedSystemID(scene, sourceEntity, session) {
  return toInt(
    scene && (scene.systemID || scene.solarSystemID),
    toInt(
      sourceEntity && sourceEntity.systemID,
      toInt(
        session && (
          session.solarsystemid2 ||
          session.solarsystemid ||
          (session._space && session._space.systemID)
        ),
        0,
      ),
    ),
  );
}

function notifyOreMined(scene, entity, previousState, deltaData, options = {}) {
  if (options.notifyOreMined === false) {
    return false;
  }
  if (!options.sourceEntity && !options.moduleItem) {
    return false;
  }

  const session = resolveOreMinedSession(options);
  if (!session) {
    return false;
  }

  const sourceEntity = options.sourceEntity || {};
  const moduleItem = options.moduleItem || {};
  const yieldTypeID = toInt(previousState && previousState.yieldTypeID, 0);
  const yieldTypeRecord = resolveItemByTypeID(yieldTypeID) || {};
  const moduleTypeID = toInt(
    options.moduleTypeID,
    toInt(moduleItem && moduleItem.typeID, 0),
  );
  const moduleTypeRecord = resolveItemByTypeID(moduleTypeID) || {};
  const shipTypeID = toInt(
    options.shipTypeID,
    toInt(sourceEntity && sourceEntity.typeID, 0),
  );
  const shipTypeRecord = resolveItemByTypeID(shipTypeID) || {};
  const quantityAdded = Math.max(0, toInt(options.quantityAdded, 0));
  const amountWasted = Math.max(
    0,
    toInt(options.amountWasted, toInt(options.wastedQuantity, 0)),
  );
  // `quantity_removed` is the yield alone, not everything the cycle took off the
  // rock: the client subtracts `quantity_removed + amountWasted` from the
  // quantity its survey scan seeded (asteroid_scanning_service.on_ore_mined),
  // and logs the two as separate lines. Sending the depleted total here counts
  // the residue twice, so the bracket empties ahead of the rock and then runs
  // negative — by exactly the residue mined so far — until the next scan
  // reseeds it. depletedQuantity is normal + wasted by construction in
  // applyMiningDelta, so subtracting the residue back out leaves the yield.
  const quantityRemoved = Math.max(
    0,
    toInt(
      options.quantityRemoved,
      toInt(deltaData && deltaData.depletedQuantity, 0) - amountWasted,
    ),
  );
  if (quantityAdded <= 0 && quantityRemoved <= 0 && amountWasted <= 0) {
    return false;
  }

  const systemID = resolveOreMinedSystemID(scene, sourceEntity, session);
  const systemRecord = worldData.getSolarSystemByID(systemID) || {};
  const payload = buildMarshalDict([
    [
      "itemID",
      toInt(entity && entity.itemID, toInt(previousState && previousState.entityID, 0)),
    ],
    ["quantity_added", quantityAdded],
    [
      "shipGroupID",
      toInt(
        options.shipGroupID,
        toInt(sourceEntity && sourceEntity.groupID, toInt(shipTypeRecord.groupID, 0)),
      ),
    ],
    ["amountCritBonus", Math.max(0, toInt(options.amountCritBonus, 0))],
    ["hasRewards", options.hasRewards === true],
    ["oreType", yieldTypeID],
    ["oreGroupID", toInt(options.oreGroupID, toInt(yieldTypeRecord.groupID, 0))],
    ["quantity_removed", quantityRemoved],
    [
      "moduleItemID",
      toInt(options.moduleItemID, toInt(moduleItem && moduleItem.itemID, 0)),
    ],
    [
      "solarSystemFactionID",
      toInt(options.solarSystemFactionID, toInt(systemRecord.factionID, 0)),
    ],
    ["amountWasted", amountWasted],
    ["shipTypeID", shipTypeID],
    ["moduleTypeID", moduleTypeID],
    ["solarsystemID", systemID],
    ["shipID", toInt(options.shipID, toInt(sourceEntity && sourceEntity.itemID, 0))],
    ["charID", resolveOreMinedCharacterID(sourceEntity, session)],
    [
      "moduleGroupID",
      toInt(
        options.moduleGroupID,
        toInt(moduleItem && moduleItem.groupID, toInt(moduleTypeRecord.groupID, 0)),
      ),
    ],
  ]);

  session.sendNotification("OnOreMined", "charid", [payload]);
  return true;
}

// `OnOreMined` is addressed to the pilot who ran the cycle, so every other client
// watching the rock keeps the quantity its own survey scan seeded and never sees
// it fall. `asteroid_scanning_service.on_ore_mined_by_other` decrements the same
// table from `OnOreMinedByOther(asteroid_id, quantity)` — two positional
// arguments, not a dict, and `quantity` is the whole amount taken off the rock
// rather than the yield/residue split `OnOreMined` carries. The client dispatches
// it by name through `OreMinedNotificationAdapter.__notifyevents__`, so this is a
// broadcast send and not a service call.
//
// Bubble is the exact visibility bound: an asteroid registers with
// `staticVisibilityScope: "bubble"`, and a bubble-scoped static entity is shown
// only to sessions whose ego shares its `bubbleID`. A rock with no bubble is
// visible to nobody, so there is nothing to fan out to.
function notifyOreMinedByOther(scene, entity, deltaData, options = {}) {
  if (options.notifyOreMined === false) {
    return 0;
  }
  if (!scene || typeof scene.getSessionsInBubble !== "function") {
    return 0;
  }

  const quantity = Math.max(0, toInt(deltaData && deltaData.depletedQuantity, 0));
  if (quantity <= 0) {
    return 0;
  }

  const asteroidID = toInt(entity && entity.itemID, 0);
  const bubbleID = toInt(entity && entity.bubbleID, 0);
  if (asteroidID <= 0 || bubbleID <= 0) {
    return 0;
  }

  // Skip the miner's own session: it already subtracted this cycle from
  // `OnOreMined`, and a second decrement here would double-count it.
  const minerSession = resolveOreMinedSession(options);
  let delivered = 0;
  for (const session of scene.getSessionsInBubble(bubbleID)) {
    if (!session || session === minerSession) {
      continue;
    }
    if (typeof session.sendNotification !== "function") {
      continue;
    }
    session.sendNotification("OnOreMinedByOther", "shipid", [
      asteroidID,
      quantity,
    ]);
    delivered += 1;
  }
  return delivered;
}

function getDungeonRuntimeModule() {
  return require(path.join(__dirname, "../dungeon/dungeonRuntime"));
}

function getIceSystemAuthorityModule() {
  return require(path.join(__dirname, "./iceSystemAuthority"));
}

function getScanMgrServiceModule() {
  return require(path.join(__dirname, "../exploration/scanMgrService"));
}

function resolveGeneratedMiningInstance(scene, entity) {
  if (!isGeneratedIceMineableEntity(entity)) {
    return null;
  }
  const systemID = toInt(scene && scene.systemID, 0);
  if (systemID <= 0) {
    return null;
  }

  const dungeonRuntime = getDungeonRuntimeModule();
  const instanceID = toInt(entity.generatedMiningSiteInstanceID, 0);
  if (instanceID > 0 && dungeonRuntime && typeof dungeonRuntime.getInstance === "function") {
    const instance = dungeonRuntime.getInstance(instanceID);
    if (
      instance &&
      toInt(instance.solarSystemID, 0) === systemID &&
      normalizeLowerText(instance.siteOrigin, "") === "generatedmining" &&
      normalizeLowerText(instance.siteFamily, "ice") === "ice"
    ) {
      return instance;
    }
  }

  if (!dungeonRuntime || typeof dungeonRuntime.listActiveInstancesBySystem !== "function") {
    return null;
  }

  const siteID = toInt(entity.generatedMiningSiteID, 0);
  const rawSiteIndex = toInt(entity.generatedMiningSiteIndex, -1);
  return dungeonRuntime.listActiveInstancesBySystem(systemID, { full: true })
    .find((instance) => {
      const metadata = instance && instance.metadata && typeof instance.metadata === "object"
        ? instance.metadata
        : {};
      const spawnState = instance && instance.spawnState && typeof instance.spawnState === "object"
        ? instance.spawnState
        : {};
      const instanceSiteID = toInt(metadata.siteID, toInt(spawnState.siteID, 0));
      const instanceRawSiteIndex = toInt(
        metadata.rawSiteIndex,
        toInt(spawnState.rawSiteIndex, -2),
      );
      return (
        instance &&
        normalizeLowerText(instance.siteOrigin, "") === "generatedmining" &&
        normalizeLowerText(instance.siteFamily, "ice") === "ice" &&
        instance.runtimeFlags &&
        instance.runtimeFlags.universeSeeded === true &&
        (
          (siteID > 0 && instanceSiteID === siteID) ||
          (rawSiteIndex >= 0 && instanceRawSiteIndex === rawSiteIndex)
        )
      );
    }) || null;
}

function getGeneratedIceSiteEntities(scene, entity) {
  if (!scene || !isGeneratedIceMineableEntity(entity)) {
    return [];
  }
  const rawSiteIndex = toInt(entity.generatedMiningSiteIndex, -1);
  const siteID = toInt(entity.generatedMiningSiteID, 0);
  const instanceID = toInt(entity.generatedMiningSiteInstanceID, 0);
  return (Array.isArray(scene.staticEntities) ? scene.staticEntities : [])
    .filter((candidate) => {
      if (
        !candidate ||
        candidate.generatedMiningSite !== true ||
        normalizeLowerText(candidate.generatedMiningSiteKind, "") !== "ice"
      ) {
        return false;
      }
      if (rawSiteIndex >= 0 && toInt(candidate.generatedMiningSiteIndex, -2) === rawSiteIndex) {
        return true;
      }
      if (siteID > 0 && toInt(candidate.generatedMiningSiteID, 0) === siteID) {
        return true;
      }
      return instanceID > 0 && toInt(candidate.generatedMiningSiteInstanceID, 0) === instanceID;
    });
}

function idleDronesTargetingMineable(scene, entityID, options = {}) {
  try {
    const droneRuntime = require(path.join(__dirname, "../drone/droneRuntime"));
    if (droneRuntime && typeof droneRuntime.idleMiningDronesTargeting === "function") {
      droneRuntime.idleMiningDronesTargeting(scene, entityID, {
        excludeDroneID: options.sourceDroneID,
      });
    }
  } catch (error) {
    // Drone runtime may be unavailable during isolated mining-state tests.
    log.debug(`[Mining] idling the drones that target mineable ${entityID} failed: ${error && error.message}`);
  }
}

function removeGeneratedIceSiteEntities(scene, entity, options = {}) {
  const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
  const removedEntityIDs = [];
  for (const siteEntity of getGeneratedIceSiteEntities(scene, entity)) {
    const entityID = toInt(siteEntity && siteEntity.itemID, 0);
    if (entityID <= 0) {
      continue;
    }
    if (typeof scene.clearAllTargetingForEntity === "function") {
      scene.clearAllTargetingForEntity(siteEntity, {
        reason: "Exploding",
        nowMs,
      });
    }
    idleDronesTargetingMineable(scene, entityID, options);
    if (
      typeof scene.removeStaticEntity === "function" &&
      scene.getEntityByID &&
      scene.getEntityByID(entityID)
    ) {
      const removeResult = scene.removeStaticEntity(entityID, {
        broadcast: options.broadcast !== false,
        nowMs,
        terminalDestructionEffectID:
          siteEntity.generatedMiningSiteAnchor === true
            ? 0
            : resolveDepletionDestructionEffectID(siteEntity, getMineableState(scene, entityID)),
      });
      if (removeResult && removeResult.success === true) {
        removedEntityIDs.push(entityID);
      }
    }
  }
  return removedEntityIDs;
}

function notifyGeneratedMiningAnomalyDelta(scene) {
  const systemID = toInt(scene && scene.systemID, 0);
  if (systemID <= 0) {
    return false;
  }
  try {
    const scanMgrService = getScanMgrServiceModule();
    if (scanMgrService && typeof scanMgrService.notifyAnomalyDeltaForSystem === "function") {
      scanMgrService.notifyAnomalyDeltaForSystem(systemID, {
        scene,
      });
      return true;
    }
  } catch (error) {
    // Scan manager is not required in isolated mining-state tests.
    log.debug(`[Mining] anomaly update for system ${systemID} failed: ${error && error.message}`);
  }
  return false;
}

function completeGeneratedIceSite(scene, entity, instance, members, options = {}) {
  const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
  const systemID = toInt(scene && scene.systemID, toInt(instance && instance.solarSystemID, 0));
  const dungeonRuntime = getDungeonRuntimeModule();
  const iceSystemAuthority = getIceSystemAuthorityModule();
  const respawnDelayMs = Math.max(
    1,
    toInt(
      iceSystemAuthority && typeof iceSystemAuthority.getRespawnDelayMsForSystem === "function"
        ? iceSystemAuthority.getRespawnDelayMsForSystem(systemID)
        : 0,
      6 * 60 * 60 * 1000,
    ),
  );
  const respawnAtMs = nowMs + respawnDelayMs;
  const removedEntityIDs = removeGeneratedIceSiteEntities(scene, entity, options);
  const cache = ensureSceneMiningState(scene);
  for (const member of Array.isArray(members) ? members : []) {
    const entityID = toInt(member && member.entityID, 0);
    if (entityID <= 0) {
      continue;
    }
    removePersistedState(scene, entityID);
    if (cache && cache.byEntityID) {
      cache.byEntityID.delete(entityID);
    }
  }

  const updatedInstance = dungeonRuntime.setLifecycleState(instance.instanceID, "completed", {
    nowMs,
    completedAtMs: nowMs,
    lifecycleReason: "depleted",
    expiresAtMs: respawnAtMs,
  });
  notifyGeneratedMiningAnomalyDelta(scene);

  return {
    instanceID: toInt(instance && instance.instanceID, 0),
    completed: true,
    lifecycleState: updatedInstance && updatedInstance.lifecycleState || "completed",
    lifecycleReason: updatedInstance && updatedInstance.lifecycleReason || "depleted",
    activeMemberCount: 0,
    totalRemainingQuantity: 0,
    respawnAtMs,
    removedEntityIDs,
  };
}

function syncGeneratedMiningInstanceAfterDelta(scene, entity, nextState, options = {}) {
  if (!isGeneratedIceMineableEntity(entity)) {
    return null;
  }
  const instance = resolveGeneratedMiningInstance(scene, entity);
  if (!instance) {
    return null;
  }

  const nowMs = Math.max(0, toInt(options.nowMs, Date.now()));
  const cache = ensureSceneMiningState(scene);
  const sourceMembers = Array.isArray(instance.spawnState && instance.spawnState.members)
    ? instance.spawnState.members
    : [];
  const members = sourceMembers.map((member) => {
    const entityID = toInt(member && member.entityID, 0);
    const cachedState = cache && cache.byEntityID
      ? cache.byEntityID.get(entityID)
      : null;
    const remainingQuantity =
      entityID === toInt(nextState && nextState.entityID, 0)
        ? toInt(nextState && nextState.remainingQuantity, 0)
        : toInt(cachedState && cachedState.remainingQuantity, toInt(member && member.remainingQuantity, 0));
    return {
      ...cloneValue(member),
      remainingQuantity: Math.max(0, remainingQuantity),
      updatedAtMs: nowMs,
    };
  });
  const activeMemberCount = members.filter((member) => toInt(member && member.remainingQuantity, 0) > 0).length;
  const totalRemainingQuantity = members.reduce(
    (sum, member) => sum + Math.max(0, toInt(member && member.remainingQuantity, 0)),
    0,
  );

  const dungeonRuntime = getDungeonRuntimeModule();
  dungeonRuntime.mergeSpawnState(instance.instanceID, {
    members,
    activeMemberCount,
    totalRemainingQuantity,
    lastMinedEntityID: toInt(entity && entity.itemID, 0),
    lastUpdatedAtMs: nowMs,
  }, { nowMs });

  if (activeMemberCount > 0) {
    return {
      instanceID: toInt(instance && instance.instanceID, 0),
      completed: false,
      activeMemberCount,
      totalRemainingQuantity,
      respawnAtMs: 0,
      removedEntityIDs: [],
    };
  }

  return completeGeneratedIceSite(scene, entity, instance, members, options);
}

// A rock a dungeon placed keeps no mining row, so what is left in it has to live on its site.
// Without that record, loading the site again (a warp back, a disposed scene, a restart) rebuilt a
// mined rock at full ore from the template. Every mining cycle that changes a rock is saved. A save
// rewrites the dungeon table's cache and, for a universe site, makes the site scheduler rescan every
// site: about 0.8 ms with 100 site records, 1.2 ms with 200 and 11.5 ms with 563.
// Generated ice keeps its own record, above.
function recordDungeonRockRemainder(entity, nextState, options = {}) {
  if (
    !entity ||
    entity.dungeonMaterializedMiningRock !== true ||
    isGeneratedIceMineableEntity(entity)
  ) {
    return false;
  }
  const instanceID = toInt(entity.dungeonSiteInstanceID, 0);
  const entityID = toInt(entity.itemID, 0);
  if (instanceID <= 0 || entityID <= 0) {
    return false;
  }
  const dungeonRuntime = getDungeonRuntimeModule();
  const instance = dungeonRuntime.getInstance(instanceID);
  if (!instance) {
    return false;
  }
  const remainingQuantity = Math.max(0, toInt(nextState && nextState.remainingQuantity, 0));
  const recorded =
    instance.spawnState &&
    instance.spawnState.miningRockRemainingByID &&
    typeof instance.spawnState.miningRockRemainingByID === "object"
      ? instance.spawnState.miningRockRemainingByID
      : {};
  if (toInt(recorded[String(entityID)], -1) === remainingQuantity) {
    return false;
  }
  try {
    dungeonRuntime.mergeSpawnState(instanceID, {
      miningRockRemainingByID: {
        ...recorded,
        [String(entityID)]: remainingQuantity,
      },
    }, { nowMs: options.nowMs, ...(entity.careerGasStockVersion === 1 ? { durable: true } : {}) });
  } catch (error) {
    if (entity.careerGasStockVersion === 1) throw error;
    // Recording is best-effort; a failed write must not stop the mining cycle that caused it.
    log.debug(`[Mining] saving the ore left in rock ${entityID} of site ${instanceID} failed: ${error && error.message}`);
    return false;
  }
  return true;
}

function applyMiningDelta(scene, entity, minedQuantity, wastedQuantity, options = {}) {
  const currentState = options.committedCargoDelta?.previousState || getMineableState(scene, entity && entity.itemID);
  if (!currentState) {
    return {
      success: false,
      errorMsg: "MINEABLE_NOT_FOUND",
    };
  }

  const depletedQuantity = Math.max(
    0,
    toInt(minedQuantity, 0) + toInt(wastedQuantity, 0),
  );
  const nextState = normalizeStateRecord(options.committedCargoDelta?.state || {
    ...currentState,
    remainingQuantity: Math.max(0, currentState.remainingQuantity - depletedQuantity),
    revision: Math.max(0, toInt(currentState.revision, 0)) + 1,
    updatedAtMs: options.nowMs ?? Date.now(),
  });

  if (entity.careerGasStockVersion === 1) recordDungeonRockRemainder(entity, nextState, options);

  const updateResult = updateMineableState(scene, entity, nextState, options);
  if (!updateResult.success) {
    return updateResult;
  }

  if (nextState.resourceSource === "moon-belt" && nextState.remainingQuantity === 0) {
    try { getMoonBeltRuntime().noteDepletion(scene.systemID, nextState.beltID); }
    catch (error) { require("../../_secondary/moonBeltWarn").warn(nextState.beltID, error); }
  }

  const deltaData = {
    previousState: currentState,
    state: nextState,
    depleted: nextState.remainingQuantity <= 0,
    depletedQuantity,
  };
  const generatedMiningSite = syncGeneratedMiningInstanceAfterDelta(
    scene,
    entity,
    nextState,
    options,
  );
  if (generatedMiningSite) {
    deltaData.generatedMiningSite = generatedMiningSite;
  }
  recordDungeonRockRemainder(entity, nextState, options);
  if (entity.homefrontRole === "rock") {
    require("../homefront/homefrontHooks").runtime.noteMining(
      scene,
      entity,
      options.sourceEntity,
      depletedQuantity,
      nextState.remainingQuantity,
      options.nowMs ?? Date.now(),
    );
  }
  notifyOreMined(scene, entity, currentState, deltaData, {
    ...options,
    wastedQuantity,
  });
  // Deliberately not gated on the send above. `notifyOreMined` bails when no
  // player session resolves, which is the case for a native NPC mining
  // operation — but the rock still depletes and every pilot who scanned it
  // still needs to be told.
  notifyOreMinedByOther(scene, entity, deltaData, {
    ...options,
    wastedQuantity,
  });

  return {
    success: true,
    data: deltaData,
  };
}

function buildPersistedAsteroidBaselines(
  systemID,
  entities,
  existingEntities = {},
  nowMs = Date.now(),
) {
  const normalizedSystemID = toInt(systemID, 0);
  // b23 D1.1: only the seeded rocks are new; the saved ledger is read, never copied.
  const existing =
    existingEntities && typeof existingEntities === "object"
      ? existingEntities
      : {};
  const seeded = {};
  const logicalScene = {
    systemID: normalizedSystemID,
  };
  let generatedCount = 0;
  let seededCount = 0;

  for (const entity of Array.isArray(entities) ? entities : []) {
    if (!isMineableStaticEntity(entity) || !shouldPersistMineableState(entity)) {
      continue;
    }
    generatedCount += 1;
    const entityID = toInt(entity && entity.itemID, 0);
    if (entityID <= 0 || existing[String(entityID)] || seeded[String(entityID)]) {
      continue;
    }
    const baseline = buildMineableState(logicalScene, entity, null);
    if (!baseline) {
      continue;
    }
    baseline.updatedAtMs = Math.max(0, toInt(nowMs, Date.now()));
    seeded[String(entityID)] = baseline;
    seededCount += 1;
  }

  return {
    entities: seededCount > 0 ? { ...existing, ...seeded } : existing,
    seeded,
    generatedCount,
    seededCount,
  };
}

// b23 D1.1: write each seeded rock at its own path. A write at
// /systems/<id>/entities marks every 32-rock row of the system dirty
// (gameStore/rowSubsplit.js), so the next flush re-serialised the whole system on
// the game thread: about 2 MB and 250 ms for 5,700 rocks. One path per rock
// dirties only the rows those rocks fall in.
function writeSeededEntities(systemID, seeded, errorMsg, stats = null) {
  for (const [entityID, state] of Object.entries(seeded || {})) {
    const writeResult = repo.write(
      MINING_RUNTIME_TABLE,
      `/systems/${String(systemID)}/entities/${entityID}`,
      state,
    );
    if (!writeResult || writeResult.success !== true) {
      return writeResult || { success: false, errorMsg };
    }
    // P5-a: the rows this call wrote, in the bytes the flush will carry (the boot reports its largest
    // group). Measured here because the store's handoff result carries rows, not bytes.
    if (stats) stats.bytes += Buffer.byteLength(JSON.stringify(state), "utf8");
  }
  return null;
}

// Hand a freshly seeded baseline to the persistence journal without waiting for
// whatever batch the worker is already holding.
//
// A baseline row is reconstructible: it is built from the authored belt, an
// existing row always wins over it, and depletion is written by the mining
// batch path rather than here -- so a seed lost to a crash is simply seeded
// again, identically, on the next call. The synchronous flush this replaced
// bought durability nothing needed and paid for it by reconciling the
// in-flight batch on the only thread that runs game logic, which on a played
// world stalled the tick for up to twelve seconds at a time.
//
// perf-minerows (1 Nov 2026): "async" was still not "without waiting". An unqueued
// flushTableAsync journals the batch on the main connection straight away, and when
// another table's batch (or a sibling process) holds the SQLite write lock that INSERT
// waits for it on the game thread: 6.0 s, then 14.3 s x3 with "database is locked"
// (busy_timeout 5 s). queue:true parks the flush behind the in-flight batch instead (the
// acknowledgment schedules it) and answers success with blocked:true -- same durability
// contract as before for a reconstructible baseline, no wait. syncFallback:false keeps the
// rollback switch (EVEJS_DURABLE_FENCE_QUEUE=0) from turning this back into a sync flush.
function handOffBaselineFlush() {
  if (typeof repo.flushTableAsync === "function") {
    // b25: budgeted -- a pending answer was already accepted here (blocked:true), so a large
    // diff runs in debounce slices instead of one ~240 ms turn (b24 R1).
    const handoff = repo.flushTableAsync(MINING_RUNTIME_TABLE, { queue: true, syncFallback: false, budgeted: true });
    if (handoff) return handoff;
  }
  return typeof repo.flushTableSync === "function"
    ? repo.flushTableSync(MINING_RUNTIME_TABLE, { caller: "mining.baselineHandoffFallback" })
    : { success: true };
}

// Establish deterministic, full-quantity baseline rows for authored asteroid
// belts. Existing (including partially depleted) rows always win. This gives
// off-grid miners a real resource ledger while keeping the solar-system scene
// unloaded and therefore costs no physics or visibility budget.
function ensurePersistedAsteroidBaselines(systemID, options = {}) {
  const normalizedSystemID = toInt(systemID, 0);
  if (normalizedSystemID <= 0) {
    return {
      success: false,
      errorMsg: "SOLAR_SYSTEM_NOT_FOUND",
    };
  }

  const asteroidService = require(path.join(__dirname, "../../space/asteroids"));
  const buildResult = asteroidService.buildSystemAsteroidEntities(
    normalizedSystemID,
    {
      beltIDs: options.beltIDs,
      maximumBelts: options.maximumBelts,
      // go1q 41 (4 Dec): freeze the drawn generation for a belt nobody occupies, so the next
      // boot's reset can keep these baseline rocks instead of dropping and re-seeding them all.
      persistBeltGeneration: true,
    },
  );
  if (!buildResult || buildResult.success !== true) {
    return (
      buildResult || {
        success: false,
        errorMsg: "ASTEROID_BASELINE_BUILD_FAILED",
      }
    );
  }

  const existingEntities = readPersistedSystemEntities(normalizedSystemID);
  // Covered belts need no deep copy of saved depletion or receipt histories.
  // Missing rows still use the native builder; see docs/MINERAL-RESERVES.md.
  const baseline = coveredAsteroidBaseline(buildResult.data && buildResult.data.entities, existingEntities) || buildPersistedAsteroidBaselines(
    normalizedSystemID,
    buildResult.data && buildResult.data.entities,
    existingEntities,
    options.nowMs,
  );
  const persistedCount = Object.keys(baseline.entities).length;
  const seedStats = { bytes: 0 };
  if (baseline.seededCount > 0) {
    const writeFailure = writeSeededEntities(
      normalizedSystemID,
      baseline.seeded,
      "ASTEROID_BASELINE_WRITE_FAILED",
      seedStats,
    );
    if (writeFailure) {
      return writeFailure;
    }
    if (options.flush !== false) {
      const flushResult = handOffBaselineFlush();
      if (!flushResult || flushResult.success !== true) {
        return (
          flushResult || {
            success: false,
            errorMsg: "ASTEROID_BASELINE_FLUSH_FAILED",
          }
        );
      }
    }
  }

  return {
    success: true,
    data: {
      systemID: normalizedSystemID,
      beltIDs: Array.isArray(buildResult.data && buildResult.data.beltIDs)
        ? [...buildResult.data.beltIDs]
        : [],
      generatedCount: baseline.generatedCount,
      seededCount: baseline.seededCount,
      persistedCount,
      bytes: seedStats.bytes,
    },
  };
}

// LU C31: what a belt holds, without writing any of it: the saved rows, and the
// rows its seeding (moon slot included) would add. Corp miners rank belts on
// this and seed only the belt they go to.
function surveyBeltOre(systemID, beltID) {
  const normalizedSystemID = toInt(systemID, 0);
  const asteroidService = require(path.join(__dirname, "../../space/asteroids"));
  const built = asteroidService.buildSystemAsteroidEntities(normalizedSystemID, { beltIDs: [beltID], moonBelts: false });
  if (!built || built.success !== true) return built || { success: false, errorMsg: "ASTEROID_BASELINE_BUILD_FAILED" };
  const existing = readPersistedSystemEntities(normalizedSystemID);
  const saved = built.data.entities.map((entity) => existing[String(entity.itemID)]).filter(Boolean);
  const unsaved = Object.values(buildPersistedAsteroidBaselines(normalizedSystemID, built.data.entities, existing).seeded);
  const moonPolicy = require("../../_secondary/moonBeltPolicy");
  const belt = require("../../space/asteroids/asteroidData").getBeltsForSystem(normalizedSystemID)
    .find((row) => toInt(row.itemID, 0) === toInt(beltID, 0));
  const band = require("./lowsecResourcePolicy").resolveSystemResourceBand(normalizedSystemID);
  if (belt && moonPolicy.occupied(toInt(beltID, 0), band)) {
    // A moon rock counts by what is left, its save pending or not (no resourceSource,
    // so no ready filter): only a visit clears that mark, and the visit re-checks.
    // The renewal is read from the slot, as renewalDue says no while it is marked.
    const moonRuntime = getMoonBeltRuntime();
    const slot = moonRuntime.readSlot(normalizedSystemID, toInt(beltID, 0));
    const renewed = slot?.phase === "ready" && slot.depletedAtOnlineMs !== null &&
      moonRuntime.onlineMs() - slot.depletedAtOnlineMs >= moonPolicy.RENEWAL_MS;
    for (const rock of moonPolicy.definitions(belt, band, (slot?.generation || 1) + (renewed ? 1 : 0))) {
      const row = existing[String(rock.itemID)];
      (row ? saved : unsaved).push({ entityID: rock.itemID, beltID: rock.beltID, yieldTypeID: rock.typeID, yieldKind: "ore",
        unitVolume: rock.volume, remainingQuantity: row ? row.remainingQuantity : rock.quantity });
    }
  }
  return { success: true, data: { saved, unsaved } };
}

// Establish off-grid baseline rows for deterministic generated ice/gas sites.
// Existing rows always win so a server restart cannot replenish depletion.
function ensurePersistedGeneratedResourceBaselines(
  systemID,
  definitions,
  options = {},
) {
  const normalizedSystemID = toInt(systemID, 0);
  if (normalizedSystemID <= 0) {
    return { success: false, errorMsg: "SOLAR_SYSTEM_NOT_FOUND" };
  }
  const existingEntities = readPersistedSystemEntities(normalizedSystemID);
  // b23 D1.1: the saved ledger is read, never deep-copied; only seeded rocks are written.
  const existingCount = Object.keys(existingEntities).length;
  const seeded = {};
  let generatedCount = 0;
  let seededCount = 0;
  for (const definition of Array.isArray(definitions) ? definitions : []) {
    if (
      toInt(definition && definition.solarSystemID, 0) !== normalizedSystemID
    ) {
      continue;
    }
    const yieldKind = String(definition && definition.family || "")
      .trim()
      .toLowerCase();
    const beltID = toInt(definition && definition.siteID, 0);
    if (!yieldKind || beltID <= 0) {
      continue;
    }
    for (const member of Array.isArray(definition.members)
      ? definition.members
      : []) {
      const entityID = toInt(member && member.entityID, 0);
      const originalQuantity = Math.max(
        1,
        toInt(member && member.originalQuantity, 1),
      );
      if (entityID <= 0) {
        continue;
      }
      generatedCount += 1;
      if (existingEntities[String(entityID)] || seeded[String(entityID)]) {
        continue;
      }
      seeded[String(entityID)] = normalizeStateRecord({
        entityID,
        visualTypeID: toInt(member && member.visualTypeID, 0),
        beltID,
        fieldStyleID: null,
        yieldTypeID: toInt(member && member.yieldTypeID, 0),
        yieldKind,
        unitVolume: Math.max(
          0.000001,
          toFiniteNumber(member && member.unitVolume, 1),
        ),
        originalQuantity,
        remainingQuantity: Math.max(
          0,
          Math.min(
            originalQuantity,
            toInt(member && member.remainingQuantity, originalQuantity),
          ),
        ),
        originalRadius: Math.max(
          1,
          toFiniteNumber(member && member.originalRadius, 1),
        ),
        updatedAtMs: Math.max(0, toInt(options.nowMs, Date.now())),
      });
      seededCount += 1;
    }
  }
  const seedStats = { bytes: 0 };
  if (seededCount > 0) {
    const writeFailure = writeSeededEntities(
      normalizedSystemID,
      seeded,
      "RESOURCE_BASELINE_WRITE_FAILED",
      seedStats,
    );
    if (writeFailure) {
      return writeFailure;
    }
    if (options.flush !== false) {
      const flushResult = handOffBaselineFlush();
      if (!flushResult || flushResult.success !== true) {
        return (
          flushResult || {
            success: false,
            errorMsg: "RESOURCE_BASELINE_FLUSH_FAILED",
          }
        );
      }
    }
  }
  return {
    success: true,
    data: {
      systemID: normalizedSystemID,
      generatedCount,
      seededCount,
      persistedCount: existingCount + seededCount,
      bytes: seedStats.bytes,
    },
  };
}

let moonBeltRuntime = null;
function getMoonBeltRuntime() {
  if (!moonBeltRuntime) {
    moonBeltRuntime = require("../../_secondary/moonBeltRuntime").createRuntime({
      read(key) {
        const result = repo.read(MINING_RUNTIME_TABLE, key);
        if (result?.success) return result.data;
        if (result?.errorMsg === "ENTRY_NOT_FOUND" || result?.errorMsg === "TABLE_NOT_FOUND") return null;
        throw Error(result?.errorMsg || "MOON_BELT_READ_FAILED");
      },
      write: (key, value) => repo.write(MINING_RUNTIME_TABLE, key, value),
      remove: key => repo.remove(MINING_RUNTIME_TABLE, key),
      fence() {
        // b25: budgeted -- pendingDirty already answers DURABLE_FLUSH_PENDING (retried).
        const result = repo.flushTableAsync(MINING_RUNTIME_TABLE, { queue: true, budgeted: true });
        if (result?.success && (result.blocked || result.pendingDirty)) {
          return { ...result, success: false, pending: true, errorMsg: "DURABLE_FLUSH_PENDING" };
        }
        return result;
      },
      journalEpoch: () => repo.isDurableFenceQueueEnabled?.() === true
        ? repo.getTableJournalEpoch(MINING_RUNTIME_TABLE) : null,
      // b24 epoch-ack window: what a pending fence stores (see gameStore getTableJournalMark).
      journalMark: () => repo.isDurableFenceQueueEnabled?.() === true
        ? (repo.getTableJournalMark?.(MINING_RUNTIME_TABLE) ?? repo.getTableJournalEpoch(MINING_RUNTIME_TABLE)) : null,
      handoff: handOffBaselineFlush,
      busy: () => repo.isTableFlushInFlight?.() === true,
      elapsedMs: () => process.uptime() * 1000, nowMs: () => Date.now(),
      resolveName: name => resolveItemByName(name, { exactOnly: true, includeSuggestions: false }), normalize: normalizeStateRecord, visual: resolveMiningVisualPresentation,
      band: systemID => require("./lowsecResourcePolicy").resolveSystemResourceBand(systemID),
      belts: systemID => require("../../space/asteroids/asteroidData").getBeltsForSystem(systemID),
      report: (beltID, error) => require("../../_secondary/moonBeltWarn").warn(beltID, error),
    });
    // One small online clock checkpoint; no belt/world scan, scene or sync flush.
    // b23 L3: a slow run is named in the [TickGap] line (utils/mainThreadBlockLedger.wrapTimer).
    const timer = setInterval(require("../../utils/mainThreadBlockLedger").wrapTimer("mining.moonBeltClock", () => {
      try { moonBeltRuntime.checkpointClock(); }
      catch (error) { log.warn(`[Mining] moon clock: ${error.message}`); }
    }), 60_000);
    timer.unref();
    require("../../gameStore").registerShutdownHook("mining:moon-belt-clock", () => {
      clearInterval(timer);
      moonBeltRuntime.checkpointClock(true);
    });
  }
  return moonBeltRuntime;
}
function getMoonBeltEntities(systemID, belt) {
  return getMoonBeltRuntime().entities(systemID, belt).entities;
}
function tickMoonBelts(scene, nowMs) { getMoonBeltRuntime().tickScene(scene, nowMs); }

const virtualMiningTransactionService = createVirtualMiningTransactionService({
  repository: repo,
  tableName: MINING_RUNTIME_TABLE,
  normalizeStateRecord,
  isResourceAvailable: (systemID, state) => state.resourceSource !== "moon-belt" || getMoonBeltRuntime().available(systemID, state),
});

function applyPersistedMiningBatch(request, options = {}) {
  const result = virtualMiningTransactionService.applyPersistedMiningBatch(request, options);
  if (result?.success && result.data?.results?.some(row => row.resourceSource === "moon-belt" && row.remainingAfter === 0)) {
    try { getMoonBeltRuntime().noteDepletion(request.systemID, request.beltID); }
    catch (error) { require("../../_secondary/moonBeltWarn").warn(request.beltID, error); }
  }
  return result;
}

function syncPersistedMiningBatchToScene(scene, transaction, options = {}) {
  if (!scene || !transaction || !Array.isArray(transaction.results)) {
    return {
      success: false,
      errorMsg: "MINING_SCENE_SYNC_INPUT_INVALID",
    };
  }
  const cache = ensureSceneMiningState(scene);
  if (!cache) {
    return {
      success: false,
      errorMsg: "MINING_SCENE_STATE_NOT_FOUND",
    };
  }
  const persisted = readPersistedSystemEntities(scene.systemID);
  let syncedCount = 0;
  for (const row of transaction.results) {
    const entityID = toInt(row && row.entityID, 0);
    if (entityID <= 0 || toInt(row && row.acceptedQuantity, 0) <= 0) {
      continue;
    }
    const state = persisted[String(entityID)];
    if (!state) {
      continue;
    }
    const entity =
      typeof scene.getEntityByID === "function"
        ? scene.getEntityByID(entityID)
        : Array.isArray(scene.staticEntities)
          ? scene.staticEntities.find(
              (candidate) =>
                toInt(candidate && candidate.itemID, 0) === entityID,
            )
          : null;
    if (!entity) {
      cache.byEntityID.set(entityID, normalizeStateRecord(state));
      cache.persistedByEntityID[String(entityID)] = cloneValue(state);
      syncedCount += 1;
      continue;
    }
    const updateResult = updateMineableState(scene, entity, state, {
      broadcast: options.broadcast === true,
      nowMs: options.nowMs,
    });
    if (updateResult && updateResult.success === true) {
      syncedCount += 1;
    }
  }
  return {
    success: true,
    data: {
      systemID: toInt(scene.systemID, 0),
      syncedCount,
    },
  };
}

function readPersistedMiningTransaction(systemID, transactionID) {
  return virtualMiningTransactionService.readTransaction(
    systemID,
    transactionID,
  );
}

function clearPersistedSystemState(systemID) {
  const normalizedSystemID = toInt(systemID, 0);
  if (normalizedSystemID <= 0) {
    return {
      success: false,
      errorMsg: "SOLAR_SYSTEM_NOT_FOUND",
    };
  }

  const saved = repo.read(MINING_RUNTIME_TABLE, `/systems/${normalizedSystemID}`).data;
  if (saved?.moonBelts) {
    const entities = Object.fromEntries(Object.entries(saved.entities || {})
      .filter(([, state]) => state.resourceSource === "moon-belt"));
    return repo.write(MINING_RUNTIME_TABLE, `/systems/${normalizedSystemID}`, { ...saved, entities });
  }
  const removeResult = repo.remove(
    MINING_RUNTIME_TABLE,
    `/systems/${String(normalizedSystemID)}`,
  );
  if (
    !removeResult.success &&
    removeResult.errorMsg !== "ENTRY_NOT_FOUND"
  ) {
    return removeResult;
  }

  return {
    success: true,
    data: {
      systemID: normalizedSystemID,
    },
  };
}

// Belt asteroid fields are regenerated deterministically from the belt's
// fieldSeed every time a scene is created, so the ONLY thing keeping a mined
// belt empty is its persisted depletion state: ensureSceneMiningState removes
// any freshly spawned rock whose stored remainingQuantity is 0. Dropping those
// rows in a deliberate downtime reset restores every belt to pristine.
// Ordinary restarts retain both accepted generations and depletion. (LU runs this
// reset at every boot, owner D2; it still keeps the generations, see #608 below.)
//
// Scoped to belt rocks (beltID > 0) on purpose. The same table also holds
// generated ice-site mineables, which already respawn through the dungeon
// lifecycle (completeGeneratedIceSite sets an expiry and drops their rows);
// clearing those here would resurrect members of a completed instance.
// Generated ice rows carry beltID = siteID and fieldStyleID
// "universe-generated-mining", so they are exempt here alongside the lowsec
// anomaly rows; a finite ice field must survive restart half-mined.
//
// Startup-only by contract: this rewrites persisted rows without touching any
// scene's in-memory cache, so it must run before the first scene is built.
//
// LU #608 (b30.3): the reset KEEPS each belt's saved generation (/systems/<id>/belts: ore
// types, count, layout). LU runs it at every boot (owner D2, its only belt refill), and it used
// to remove the generations too, so every boot drew every belt again from the current ore
// catalog and a catalog change (the empire deep-ores switch) changed belts players had seen.
// Owner ore numbers (28 Nov 2026; decision 4 Dec 2026): the first boot on a world whose marker is
// version 1 (b30.3) or missing draws every belt ONCE MORE under the new ore distribution and writes
// version 2; version 2 keeps from then on. #689's first-adoption keep is superseded by this redraw.
// A due redraw is DEFERRED, never cancelled, while saved mining work still needs the old state.
const BELT_GENERATIONS_KEPT_MARKER = "/beltGenerationsKept";
// LU (port W8, M-B): the reset used to drop EVERY saved belt rock and the LU baseline seeders then wrote the
// same rocks back (a double write: ~76k rocks re-added in ~75 s after boot, boot first save 5.7 s). A saved rock
// is now KEPT only when it is provably what the seeders would write again: it equals, on every field except
// updatedAtMs, buildMineableState(scene-less, the CURRENT generator's entity, persistedState = null). Depleted,
// mined-out, other-generation and generator-changed rocks fail that and are dropped exactly as before. Only belts
// whose saved generation is kept and version 2 qualify (a version-1 generation makes the generator write, no
// generation makes it read the saved rocks: circular), and the check runs after the #608 generation step.
// Modes: "off" = stock drop; "duty" = only the belts in options.dutyBeltIDs (LU start-up duty belts); "all" =
// every qualifying belt. Direct callers that pass nothing get "off" (stock).
const BELT_BOOT_KEEP_MODES = Object.freeze(["off", "duty", "all"]);
const BELT_KEEP_IGNORED_FIELDS = new Set(["updatedAtMs"]);

function normalizeBeltBootKeepMode(value) {
  const mode = String(value == null ? "off" : value).trim().toLowerCase();
  return BELT_BOOT_KEEP_MODES.includes(mode) ? mode : "off";
}

function rockEqualsPristine(saved, pristine) {
  if (!saved || !pristine) return false;
  const left = normalizeStateRecord(saved);
  const keys = new Set([...Object.keys(left), ...Object.keys(pristine)]);
  for (const key of keys) {
    if (BELT_KEEP_IGNORED_FIELDS.has(key)) continue;
    if (left[key] !== pristine[key]) return false;
  }
  return true;
}

// Entity keys of `systemNode.entities` (and the belt rows they belong to) that stay saved. Never throws:
// any failure means "keep nothing here" = the stock drop.
function collectKeptBeltRocks(systemID, systemNode, candidates, keepMode, dutyBeltIDs, predicate = rockEqualsPristine) {
  const kept = new Set();
  if (!systemNode || !systemNode.belts) return kept;
  const eligible = new Set();
  for (const [, state] of candidates) {
    const beltID = toInt(state && state.beltID, 0);
    const generation = systemNode.belts[String(beltID)];
    if (!generation || generation.version !== 2) continue;
    if (keepMode === "duty" && !(dutyBeltIDs && dutyBeltIDs.has(beltID))) continue;
    eligible.add(beltID);
  }
  if (eligible.size === 0) return kept;
  try {
    const asteroidService = require(path.join(__dirname, "../../space/asteroids"));
    const built = asteroidService.buildSystemAsteroidEntities(systemID, { beltIDs: [...eligible] });
    if (!built || built.success !== true) return kept;
    const regenerated = new Map();
    for (const entity of built.data.entities || []) {
      if (isMineableStaticEntity(entity) && shouldPersistMineableState(entity)) regenerated.set(String(toInt(entity.itemID, 0)), entity);
    }
    for (const [entityKey, state] of candidates) {
      if (!eligible.has(toInt(state && state.beltID, 0))) continue;
      const entity = regenerated.get(entityKey);
      if (!entity || toInt(entity.beltID, 0) !== toInt(state.beltID, 0)) continue;
      const pristine = buildMineableState({ systemID }, entity, null);
      if (predicate(state, pristine)) kept.add(entityKey);
    }
  } catch (error) {
    return new Set();
  }
  return kept;
}

// Owner ore numbers (28 Nov 2026): every belt is drawn ONCE MORE under the new ore distribution (Bistot, Arkonor and Mercoxit
// in about one ordinary lowsec belt in four). No new key (a converted v35 store has no root for one): the SAME marker row
// carries the generation: version 1 (b30.3) or missing = drop once, then write version 2 = redrawn; version 2 keeps from the
// next boot on. Bump BELT_GENERATIONS_KEPT_VERSION to redraw again.
// PR #696's opt-in miningBeltRerollOnFirstBoot key is NOT shipped on this line (owner decision 4 Dec 2026): the marker
// version alone decides. Its saved-work deferral is kept: a due redraw waits while a saved extraction or an unpaid paid
// Corp cycle still needs the old belt generations, and retries on a later startup.
const BELT_GENERATIONS_KEPT_VERSION = 2;

function isOrdinaryBeltRock(state) {
  return toInt(state && state.beltID, 0) > 0 &&
    state.fieldStyleID !== "lowsec-anomaly" &&
    state.fieldStyleID !== "universe-generated-mining" &&
    state.resourceSource !== "moon-belt";
}

// Saved mining work that still needs the pre-redraw belt state. Returns whether a due redraw must
// be deferred, and which rock entities that work names (a pending receipt's resourceID, a paid Corp
// slot's targetID): a deferred boot keeps those rocks but still refills every other ordinary rock.
function savedExtractionProtection() {
  const commits = repo.read("miningCargoCommits", "/");
  const protectedEntities = new Set();
  if (!commits.success) {
    return { needed: commits.errorMsg !== "TABLE_NOT_FOUND" && commits.errorMsg !== "ENTRY_NOT_FOUND", protectedEntities };
  }
  if (!commits.data || typeof commits.data !== "object" || Array.isArray(commits.data)) {
    return { needed: true, protectedEntities };
  }
  let needed = false;
  for (const [key, record] of Object.entries(commits.data)) {
    // A paid Corp cycle can still be aimed at a pristine, unpersisted rock.
    // Its generation is needed even when there is no separate rock row yet.
    if (key.startsWith("paid-corp:")) {
      for (const slot of Object.values(record || {})) {
        if (slot?.phase !== "paid") continue;
        needed = true;
        const target = toInt(slot.targetID, 0);
        if (target > 0) protectedEntities.add(target);
      }
    }
    if (record?.status === "pending" && (!record.previousState || isOrdinaryBeltRock(record.previousState))) {
      needed = true;
      const resource = toInt(record.resourceID, 0);
      if (resource > 0) protectedEntities.add(resource);
    }
  }
  return { needed, protectedEntities };
}
function resetPersistedBeltAsteroidState(options = {}) {
  const keepMode = normalizeBeltBootKeepMode(options && options.keepMode);
  const dutyBeltIDs = keepMode === "duty" && options.dutyBeltIDs
    ? new Set([...(typeof options.dutyBeltIDs === "function" ? options.dutyBeltIDs() : options.dutyBeltIDs)].map((id) => toInt(id, 0)))
    : null;
  const keepPredicate = typeof options.predicate === "function" ? options.predicate : rockEqualsPristine; // tests only
  const marker = repo.read(MINING_RUNTIME_TABLE, BELT_GENERATIONS_KEPT_MARKER);
  const dropGenerations = !(marker.success && marker.data && Number(marker.data.version) >= BELT_GENERATIONS_KEPT_VERSION);
  const writeMarker = () => {
    if (!performDrop) return;
    const written = repo.write(MINING_RUNTIME_TABLE, BELT_GENERATIONS_KEPT_MARKER, { version: BELT_GENERATIONS_KEPT_VERSION, sinceMs: Date.now() });
    if (!written.success) throw new Error(written.errorMsg || "BELT_GENERATION_MARKER_WRITE_FAILED");
  };
  const result = repo.read(MINING_RUNTIME_TABLE, "/systems");
  // Defer a due redraw while saved mining work still needs the old belt state. No marker is written,
  // so the redraw retries on a later startup. With no saved systems data there is nothing to protect.
  const protection = dropGenerations && result.success && result.data && typeof result.data === "object"
    ? savedExtractionProtection()
    : { needed: false, protectedEntities: new Set() };
  const rerollDeferred = dropGenerations && result.success && result.data && typeof result.data === "object" &&
    protection.needed;
  const performDrop = dropGenerations && !rerollDeferred;
  if (!result.success || !result.data || typeof result.data !== "object") {
    writeMarker();
    return {
      systemsCleared: 0,
      systemsTouched: 0,
      entitiesCleared: 0,
      generationsKept: 0,
      generationsDropped: 0,
      markerWritten: performDrop,
      rerollDeferred,
      keepMode,
      rocksKept: 0,
    };
  }

  if (rerollDeferred) {
    // A deferred boot still refills the universe's ordinary belts, as every other boot does: the
    // belt generations stay, and the rocks named by saved receipts/slots are kept untouched, but
    // every other ordinary belt rock is cleared so the seeds draw it again. No marker is written,
    // so the one-time redraw retries on a later startup.
    let generationsKept = 0;
    let systemsTouched = 0;
    let entitiesCleared = 0;
    let rocksKept = 0;
    for (const [systemKey, systemNode] of Object.entries(result.data)) {
      if (systemNode && systemNode.belts) generationsKept += Object.keys(systemNode.belts).length;
      const entities = systemNode && systemNode.entities;
      if (!entities || typeof entities !== "object") {
        continue;
      }
      const keptKeys = collectKeptBeltRocks(
        toInt(systemKey, 0), systemNode,
        Object.entries(entities).filter(([, state]) => isOrdinaryBeltRock(state)),
        keepMode, dutyBeltIDs, keepPredicate);
      const retained = {};
      let clearedForSystem = 0;
      for (const [entityKey, state] of Object.entries(entities)) {
        if (isOrdinaryBeltRock(state)) {
          const protectedRock = protection.protectedEntities.has(toInt(entityKey, 0));
          if (protectedRock || (keptKeys && keptKeys.has(entityKey))) {
            rocksKept += 1;
            retained[entityKey] = state;
            continue;
          }
          clearedForSystem += 1;
          continue;
        }
        retained[entityKey] = state;
      }
      if (clearedForSystem === 0) {
        continue;
      }
      entitiesCleared += clearedForSystem;
      systemsTouched += 1;
      if (Object.keys(retained).length === 0 && Object.keys(systemNode).length === 1) {
        const removeResult = repo.remove(MINING_RUNTIME_TABLE, `/systems/${systemKey}`);
        if (removeResult.success || removeResult.errorMsg === "ENTRY_NOT_FOUND") {
          continue;
        }
      }
      const written = repo.write(MINING_RUNTIME_TABLE, `/systems/${systemKey}/entities`, retained);
      if (!written.success) {
        throw new Error(written.errorMsg || "BELT_ROCK_RESET_FAILED");
      }
    }
    return { systemsCleared: 0, systemsTouched, entitiesCleared, generationsKept,
      generationsDropped: 0, markerWritten: false, rerollDeferred: true, keepMode, rocksKept };
  }

  let rocksKept = 0;
  let systemsCleared = 0;
  let systemsTouched = 0;
  let entitiesCleared = 0;
  let generationsKept = 0;
  let generationsDropped = 0;

  for (const [systemKey, systemNode] of Object.entries(result.data)) {
    if (systemNode && systemNode.belts) {
      const count = Object.keys(systemNode.belts).length;
      if (performDrop) {
        const removed = repo.remove(MINING_RUNTIME_TABLE, `/systems/${systemKey}/belts`);
        if (!removed.success && removed.errorMsg !== "ENTRY_NOT_FOUND") {
          throw new Error(removed.errorMsg || "BELT_GENERATION_RESET_FAILED");
        }
        generationsDropped += count;
      } else {
        generationsKept += count;
      }
    }
    const entities = systemNode && systemNode.entities;
    if (!entities || typeof entities !== "object") {
      continue;
    }

    const retained = {};
    let clearedForSystem = 0;
    // LU (M-B): rocks that equal what a seed would write again stay saved; see collectKeptBeltRocks.
    const keptKeys = keepMode === "off" || performDrop ? null : collectKeptBeltRocks(
      toInt(systemKey, 0), systemNode,
      Object.entries(entities).filter(([, state]) => isOrdinaryBeltRock(state)),
      keepMode, dutyBeltIDs, keepPredicate);
    for (const [entityKey, state] of Object.entries(entities)) {
      if (isOrdinaryBeltRock(state)) {
        if (keptKeys && keptKeys.has(entityKey)) {
          rocksKept += 1;
          retained[entityKey] = state;
          continue;
        }
        clearedForSystem += 1;
        continue;
      }
      retained[entityKey] = state;
    }

    if (clearedForSystem === 0) {
      continue;
    }

    entitiesCleared += clearedForSystem;
    systemsTouched += 1;

    if (Object.keys(retained).length === 0 && Object.keys(systemNode).length === 1) {
      const removeResult = repo.remove(
        MINING_RUNTIME_TABLE,
        `/systems/${systemKey}`,
      );
      if (removeResult.success || removeResult.errorMsg === "ENTRY_NOT_FOUND") {
        systemsCleared += 1;
        continue;
      }
    }

    const written = repo.write(
      MINING_RUNTIME_TABLE,
      `/systems/${systemKey}/entities`,
      retained,
    );
    if (performDrop && !written.success) {
      throw new Error(written.errorMsg || "BELT_ROCK_RESET_FAILED");
    }
  }

  writeMarker();
  return {
    systemsCleared,
    systemsTouched,
    entitiesCleared,
    generationsKept,
    generationsDropped,
    markerWritten: performDrop,
    rerollDeferred,
    keepMode,
    rocksKept,
  };
}

function summarizeSceneMiningState(scene) {
  const cache = ensureSceneMiningState(scene);
  if (!cache) {
    return null;
  }

  const activeStaticEntityIDs = new Set(
    [...(scene && scene.staticEntities ? scene.staticEntities : [])]
      .map((entity) => toInt(entity && entity.itemID, 0))
      .filter((entityID) => entityID > 0),
  );
  const summary = {
    systemID: toInt(scene && scene.systemID, 0),
    trackedCount: 0,
    activeCount: 0,
    depletedCount: 0,
    oreCount: 0,
    iceCount: 0,
    gasCount: 0,
    activeAsteroidEntityCount: [...(scene && scene.staticEntities ? scene.staticEntities : [])]
      .filter((entity) => String(entity && entity.kind || "").toLowerCase() === "asteroid")
      .length,
  };

  for (const state of cache.byEntityID.values()) {
    if (!state) {
      continue;
    }
    summary.trackedCount += 1;
    if (state.remainingQuantity > 0 && activeStaticEntityIDs.has(toInt(state.entityID, 0))) {
      summary.activeCount += 1;
    } else {
      summary.depletedCount += 1;
    }

    if (state.yieldKind === "ice") {
      summary.iceCount += 1;
    } else if (state.yieldKind === "gas") {
      summary.gasCount += 1;
    } else {
      summary.oreCount += 1;
    }
  }

  return summary;
}

function resetSceneMiningState(scene, options = {}) {
  if (!scene) {
    return {
      success: false,
      errorMsg: "SCENE_NOT_FOUND",
    };
  }

  const clearResult = clearPersistedSystemState(scene.systemID);
  if (!clearResult.success) {
    return clearResult;
  }

  let asteroidResetResult = null;
  if (options.rebuildAsteroids !== false) {
    const asteroidService = require(path.join(__dirname, "../../space/asteroids"));
    if (
      asteroidService &&
      typeof asteroidService.resetSceneAsteroidFields === "function"
    ) {
      asteroidResetResult = asteroidService.resetSceneAsteroidFields(scene, {
        broadcast: options.broadcast === true,
        nowMs: options.nowMs,
      });
      if (!asteroidResetResult.success) {
        return asteroidResetResult;
      }
    }
  }

  let generatedResourceSiteResetResult = null;
  if (options.rebuildResourceSites !== false) {
    const miningResourceSiteService = require("./miningResourceSiteService");
    if (
      miningResourceSiteService &&
      typeof miningResourceSiteService.resetSceneGeneratedResourceSites === "function"
    ) {
      generatedResourceSiteResetResult =
        miningResourceSiteService.resetSceneGeneratedResourceSites(scene, {
          broadcast: options.broadcast === true,
          nowMs: options.nowMs,
        });
      if (!generatedResourceSiteResetResult.success) {
        return generatedResourceSiteResetResult;
      }
    }
  }

  scene._miningRuntimeState = null;
  const cache = ensureSceneMiningState(scene);
  return {
    success: true,
    data: {
      systemID: toInt(scene.systemID, 0),
      mineableCount: cache ? cache.byEntityID.size : 0,
      asteroidResetResult:
        asteroidResetResult && asteroidResetResult.data
          ? asteroidResetResult.data
          : null,
      generatedResourceSiteResetResult:
        generatedResourceSiteResetResult && generatedResourceSiteResetResult.data
          ? generatedResourceSiteResetResult.data
          : null,
      summary: summarizeSceneMiningState(scene),
    },
  };
}

// One flush for a caller that has just seeded many systems with `flush: false`.
// Startup seeds every active duty site in a loop, and flushing inside each call
// put one synchronous write on the main thread per site -- 52 of them on this
// world -- for a table whose on-disk copy only has to be right once the loop is
// done. The rows are already written by then; this is what makes them durable.
//
// It is a handoff, not a synchronous flush, for the reason handOffBaselineFlush
// gives: every row it carries is a reconstructible baseline. The one sync flush
// left here still cost 654 ms on a played world's boot tick, because a seeded
// system row also carries its virtual-mining receipt ring (~650 KB of a 700 KB
// row), and the sync path applied every such row on the main connection.
function flushPersistedBaselines() {
  if (
    typeof repo.flushTableAsync !== "function" &&
    typeof repo.flushTableSync !== "function"
  ) {
    return { success: true, data: { flushed: false } };
  }
  const flushResult = handOffBaselineFlush();
  if (!flushResult || flushResult.success !== true) {
    return (
      flushResult || {
        success: false,
        errorMsg: "MINING_BASELINE_FLUSH_FAILED",
      }
    );
  }
  // P5-a: a paced caller has to tell "this batch is durable" from "it is with the worker (or still
  // being diffed)" without waiting on the game thread: the handoff's own pending answer says which.
  return {
    success: true,
    data: {
      flushed: flushResult.flushed === true,
      pendingDirty: flushResult.pendingDirty === true,
      blocked: flushResult.blocked === true,
      rows: flushResult.rows,
    },
  };
}

module.exports = {
  MINING_RUNTIME_TABLE,
  flushPersistedBaselines,
  ensureSceneMiningState,
  getMoonBeltEntities,
  isMoonRockAvailable: (systemID, state) => getMoonBeltRuntime().available(systemID, state),
  readMoonBeltSlot: (systemID, beltID) => getMoonBeltRuntime().readSlot(systemID, beltID),
  isMoonBeltRenewalDue: (systemID, beltID) => getMoonBeltRuntime().renewalDue(systemID, beltID),
  tickMoonBelts,
  getMineableState,
  prepareCareerGasStock,
  prepareRetailMiningStock,
  updateMineableState,
  applyMiningDelta,
  applyPersistedMiningBatch,
  syncPersistedMiningBatchToScene,
  ensurePersistedAsteroidBaselines,
  ensurePersistedGeneratedResourceBaselines,
  surveyBeltOre,
  readPersistedMiningTransaction,
  commitCargoDepletion,
  isMineableStaticEntity,
  shouldPersistMineableState,
  clearPersistedSystemState,
  resetPersistedBeltAsteroidState,
  BELT_BOOT_KEEP_MODES,
  normalizeBeltBootKeepMode,
  summarizeSceneMiningState,
  resetSceneMiningState,
  readPersistedSystemEntities,
  readPersistedBeltGeneration,
  persistBeltGeneration,
  removeBeltGeneration,
  getBeltGenerationHandoffStats: () => ({ ...beltGenerationHandoffStats }),
  upgradeBeltGenerationGeometry,
  writePersistedSystemEntity,
  removePersistedSystemEntity,
  // Hotfix 261205.3: the typed rock record, for writers outside this module (lowsecAnomalyResources.seed).
  normalizeStateRecord,
  _testing: {
    getTemplateEntriesForFieldStyle,
    buildTemplateEntriesForOreDefinition,
    ORE_GRADE_VARIANTS,
    normalizeStateRecord,
    buildPersistedAsteroidBaselines,
    virtualMiningTransactionService,
  },
};
