"use strict";

const { cloneValue: walkCloneValue } = require("../../common/clone");
const {
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");

const log = require(path.join(__dirname, "../../utils/logger"));
const {
  ITEM_FLAGS,
  createSpaceItemForOwner,
  grantItemsToCharacterLocation,
  moveItemToLocation,
  removeInventoryItem,
  restoreInventoryItemChangesAtomic,
} = require(path.join(__dirname, "../../services/inventory/itemStore"));
const {
  findItemById,
  getProjectionVersion: getItemMutationVersion,
  listContainerItems,
} = require(path.join(
  __dirname,
  "../../services/inventory/simulationInventoryProjection",
));
const {
  getAttributeIDByNames,
  getEffectIDByNames,
  getTypeAttributeMap,
  buildShipResourceState,
} = require(path.join(__dirname, "../../services/fitting/liveFittingState"));
const {
  resolveItemByName,
  resolveItemByTypeID,
} = require(path.join(__dirname, "../../services/inventory/itemTypeRegistry"));
const {
  buildLiveModuleAttributeMap,
} = require(path.join(__dirname, "./liveModuleAttributes"));
const nativeNpcStore = require(path.join(__dirname, "../npc/nativeNpcStore"));
const luWreckRemoval = require("../../_secondary/npcWrecks/luWreckRemoval"); // LU: corp receipt first
const {
  removeSalvagedBlueprintCopyStates,
  transferNativeWreckLootToContainer,
} = require(path.join(__dirname, "../../services/inventory/salvageItemCustody"));
const {
  buildChildEntityScopeMetadata,
  canEntitiesInteractLocally,
} = require(path.join(
  __dirname,
  "../destiny/identity/interactionScope.js",
));
const {
  getActiveImplantLocationModifierSources,
} = require(path.join(__dirname, "../../services/dogma/implants/activeImplantModifiers"));
const {
  LOOT_CUSTOM_INFO_KEY,
  buildSpaceLootRightsSnapshot,
  hasAuthoritativeSpaceLootRightsSnapshot,
  readSpaceLootInfo,
} = require(path.join(__dirname, "../../services/_shared/spaceLootEntitlement"));

const EFFECT_SALVAGING = getEffectIDByNames("salvaging") || 2757;
const EFFECT_SALVAGE_DRONE = getEffectIDByNames("salvageDroneEffect") || 5163;
const HARVEST_SALVAGING = 202;

const ATTRIBUTE_CAPACITOR_NEED = getAttributeIDByNames("capacitorNeed") || 6;
const ATTRIBUTE_DURATION = getAttributeIDByNames("duration") || 73;
const ATTRIBUTE_SPEED = getAttributeIDByNames("speed") || 51;
const ATTRIBUTE_MAX_RANGE = getAttributeIDByNames("maxRange") || 54;
const ATTRIBUTE_MAX_GROUP_ACTIVE = getAttributeIDByNames("maxGroupActive") || 763;
const ATTRIBUTE_REACTIVATION_DELAY =
  getAttributeIDByNames("moduleReactivationDelay", "reactivationDelay") || 669;
const ATTRIBUTE_ACCESS_DIFFICULTY = getAttributeIDByNames("accessDifficulty") || 901;
const ATTRIBUTE_ACCESS_DIFFICULTY_BONUS =
  getAttributeIDByNames("accessDifficultyBonus") || 902;

const SALVAGEABLE_ENTITY_KINDS = new Set(["wreck"]);
const SALVAGE_CUSTOM_INFO_KEY = "evejsSalvage";
const SALVAGED_LOOT_CONTAINER_NAME = "Cargo Container";
const DEFAULT_LOOT_CONTAINER_LIFETIME_MS = 2 * 60 * 60 * 1000;
const DEFAULT_SMALL_WRECK_ACCESS_CHANCE = 30;
const DEFAULT_MEDIUM_WRECK_ACCESS_CHANCE = 20;
const DEFAULT_LARGE_WRECK_ACCESS_CHANCE = 10;
const DEFAULT_ADVANCED_WRECK_ACCESS_CHANCE = 0;
const DEFAULT_SLEEPER_WRECK_ACCESS_CHANCE = -20;
const CARGO_CAPACITY_CACHE = new Map();

// Salvage follows the retail faction matrix: each wreck family can only yield the
// salvage TQ gives for that family (Chruker / EVE University salvage tables). The
// matrix says which items a family drops, not how often. T1 weights come from one
// public tally (2007, ~4,600 pieces from mixed level 4 missions) divided by the number
// of the four empire-region families that drop the item, because the tally mixed
// factions. Contaminated Nanite Compound was missing from the tally and takes the
// median of the mid-rarity items.
const SALVAGE_MATERIALS = Object.freeze({
  scorchedTelemetryProcessor: 25588,
  malfunctioningShieldEmitter: 25589,
  contaminatedNaniteCompound: 25590,
  contaminatedLorentzFluid: 25591,
  defectiveCurrentPump: 25592,
  smashedTriggerUnit: 25593,
  tangledPowerConduit: 25594,
  alloyedTritaniumBar: 25595,
  brokenDroneTransceiver: 25596,
  damagedArtificialNeuralNetwork: 25597,
  trippedPowerCircuit: 25598,
  charredMicroCircuit: 25599,
  burnedLogicCircuit: 25600,
  friedInterfaceCircuit: 25601,
  thrusterConsole: 25602,
  meltedCapacitorConsole: 25603,
  conductivePolymer: 25604,
  armorPlates: 25605,
  wardConsole: 25606,
  telemetryProcessor: 25607,
  intactShieldEmitter: 25608,
  naniteCompound: 25609,
  lorentzFluid: 25610,
  currentPump: 25611,
  triggerUnit: 25612,
  powerConduit: 25613,
  singleCrystalSuperalloyIBeam: 25614,
  droneTransceiver: 25615,
  artificialNeuralNetwork: 25616,
  powerCircuit: 25617,
  microCircuit: 25618,
  logicCircuit: 25619,
  interfaceCircuit: 25620,
  impetusConsole: 25621,
  capacitorConsole: 25622,
  conductiveThermoplastic: 25623,
  intactArmorPlates: 25624,
  enhancedWardConsole: 25625,
});

const T1_SALVAGE_WEIGHTS = Object.freeze({
  [SALVAGE_MATERIALS.alloyedTritaniumBar]: 71,
  [SALVAGE_MATERIALS.armorPlates]: 42,
  [SALVAGE_MATERIALS.brokenDroneTransceiver]: 172,
  [SALVAGE_MATERIALS.burnedLogicCircuit]: 169,
  [SALVAGE_MATERIALS.charredMicroCircuit]: 161,
  [SALVAGE_MATERIALS.conductivePolymer]: 97,
  [SALVAGE_MATERIALS.contaminatedLorentzFluid]: 263,
  [SALVAGE_MATERIALS.contaminatedNaniteCompound]: 57,
  [SALVAGE_MATERIALS.damagedArtificialNeuralNetwork]: 96,
  [SALVAGE_MATERIALS.defectiveCurrentPump]: 22,
  [SALVAGE_MATERIALS.friedInterfaceCircuit]: 179,
  [SALVAGE_MATERIALS.malfunctioningShieldEmitter]: 85,
  [SALVAGE_MATERIALS.meltedCapacitorConsole]: 18,
  [SALVAGE_MATERIALS.scorchedTelemetryProcessor]: 171,
  [SALVAGE_MATERIALS.smashedTriggerUnit]: 164,
  [SALVAGE_MATERIALS.tangledPowerConduit]: 14,
  [SALVAGE_MATERIALS.thrusterConsole]: 65,
  [SALVAGE_MATERIALS.trippedPowerCircuit]: 154,
  [SALVAGE_MATERIALS.wardConsole]: 111,
});

// No public source gives T2 rates. The four circuits every pirate family shares
// weigh double the family's own T2 parts.
const T2_SHARED_CIRCUITS = Object.freeze([
  SALVAGE_MATERIALS.interfaceCircuit,
  SALVAGE_MATERIALS.logicCircuit,
  SALVAGE_MATERIALS.microCircuit,
  SALVAGE_MATERIALS.powerCircuit,
]);

// Per-roll chance that an elite-tier wreck yields T2 instead of T1. Basic wrecks never do.
const T2_CHANCE_BY_TIER = Object.freeze({
  basic: 0,
  elite: 0.15,
  capital: 0.15,
  officer: 0.35,
});

function buildT1Pool(typeIDs) {
  return Object.freeze(typeIDs.map((typeID) => Object.freeze({
    typeID,
    weight: T1_SALVAGE_WEIGHTS[typeID] || 1,
  })));
}

function buildT2Pool(familyTypeIDs) {
  return Object.freeze([
    ...T2_SHARED_CIRCUITS.map((typeID) => Object.freeze({ typeID, weight: 2 })),
    ...familyTypeIDs.map((typeID) => Object.freeze({ typeID, weight: 1 })),
  ]);
}

function buildUniformPool(typeIDs) {
  return Object.freeze(typeIDs.map((typeID) => Object.freeze({ typeID, weight: 1 })));
}

const M = SALVAGE_MATERIALS;
const UNIVERSAL_T1 = [
  M.burnedLogicCircuit, M.charredMicroCircuit, M.friedInterfaceCircuit, M.trippedPowerCircuit,
];
const AMARR_T1 = [
  ...UNIVERSAL_T1, M.armorPlates, M.contaminatedNaniteCompound, M.defectiveCurrentPump,
  M.meltedCapacitorConsole, M.tangledPowerConduit,
];
// Alloyed Tritanium Bar first: the reward roll test picks the first entry.
const MINMATAR_T1 = [
  M.alloyedTritaniumBar, ...UNIVERSAL_T1, M.armorPlates, M.contaminatedNaniteCompound,
  M.malfunctioningShieldEmitter, M.smashedTriggerUnit, M.thrusterConsole,
];
const CALDARI_T1 = [
  ...UNIVERSAL_T1, M.conductivePolymer, M.damagedArtificialNeuralNetwork,
  M.malfunctioningShieldEmitter, M.scorchedTelemetryProcessor, M.wardConsole,
];
const GALLENTE_T1 = [
  ...UNIVERSAL_T1, M.armorPlates, M.brokenDroneTransceiver, M.conductivePolymer,
  M.contaminatedLorentzFluid, M.contaminatedNaniteCompound, M.damagedArtificialNeuralNetwork,
];
const ROGUE_DRONE_T1 = Object.keys(T1_SALVAGE_WEIGHTS)
  .map(Number)
  .filter((typeID) => typeID !== M.damagedArtificialNeuralNetwork);

const ANGEL_T2 = [M.artificialNeuralNetwork, M.impetusConsole, M.singleCrystalSuperalloyIBeam, M.triggerUnit];
const BLOOD_T2 = [M.artificialNeuralNetwork, M.capacitorConsole, M.powerConduit];
const SANSHA_T2 = [M.artificialNeuralNetwork, M.currentPump, M.intactArmorPlates, M.naniteCompound];
const GURISTAS_T2 = [
  M.artificialNeuralNetwork, M.enhancedWardConsole, M.intactShieldEmitter, M.telemetryProcessor,
];
const SERPENTIS_T2 = [M.conductiveThermoplastic, M.droneTransceiver, M.lorentzFluid];

const ANCIENT_SALVAGE = [
  30018, 30019, 30021, 30022, 30024, 30248, 30251, 30252, 30254, 30258,
  30259, 30268, 30269, 30270, 30271, 45660, 45661, 45662, 45663,
];
const EDENCOM_SALVAGE = [54970, 54971, 54972];
// Thermoelectric Catalysts: "Only the most advanced Sleeper drones are known to have
// had their power cores enhanced in this way" (its own description). No source gives
// any other per-class split, so basic and intermediate Sleeper wrecks lose only it.
const THERMOELECTRIC_CATALYSTS = 30252;

// Empire wrecks take the T1 column of their region's pirates. An empire "Elite" wreck
// (a T2 hull) takes that region's pirate T2; Amarr space has two pirate factions.
const SALVAGE_FAMILIES = Object.freeze({
  angel: { t1: buildT1Pool(MINMATAR_T1), t2: buildT2Pool(ANGEL_T2) },
  blood: { t1: buildT1Pool(AMARR_T1), t2: buildT2Pool(BLOOD_T2) },
  sansha: { t1: buildT1Pool(AMARR_T1), t2: buildT2Pool(SANSHA_T2) },
  guristas: { t1: buildT1Pool(CALDARI_T1), t2: buildT2Pool(GURISTAS_T2) },
  serpentis: { t1: buildT1Pool(GALLENTE_T1), t2: buildT2Pool(SERPENTIS_T2) },
  drone: { t1: buildT1Pool(ROGUE_DRONE_T1), t2: null },
  amarr: { t1: buildT1Pool(AMARR_T1), t2: buildT2Pool([...new Set([...BLOOD_T2, ...SANSHA_T2])]) },
  minmatar: { t1: buildT1Pool(MINMATAR_T1), t2: buildT2Pool(ANGEL_T2) },
  caldari: { t1: buildT1Pool(CALDARI_T1), t2: buildT2Pool(GURISTAS_T2) },
  gallente: { t1: buildT1Pool(GALLENTE_T1), t2: buildT2Pool(SERPENTIS_T2) },
  sleeper: { t1: buildUniformPool(ANCIENT_SALVAGE), t2: null },
  edencom: { t1: buildUniformPool(EDENCOM_SALVAGE), t2: null },
  // Unsourced families (Mordu, CONCORD, Triglavian, Drifter, mission-generic hulls):
  // only the four circuits every retail column shares.
  generic: { t1: buildT1Pool(UNIVERSAL_T1), t2: null },
});
const SLEEPER_LESSER_POOLS = Object.freeze({
  t1: buildUniformPool(ANCIENT_SALVAGE.filter((typeID) => typeID !== THERMOELECTRIC_CATALYSTS)),
  t2: null,
});

// Wreck type names, matched from the start of the name.
const WRECK_FAMILY_PATTERNS = Object.freeze([
  ["angel", /^angel\b/],
  ["blood", /^(blood|bloodraider)\b/],
  ["sansha", /^sanshas?\b/],
  ["guristas", /^guristas\b/],
  ["serpentis", /^serpentis\b/],
  ["drone", /^(rogue|faction drone|pirate drone)\b/],
  ["sleeper", /^sleeper\b/],
  ["edencom", /^edencom\b/],
  ["amarr", /^(mission )?(amarr|khanid|imperial navy)\b/],
  ["caldari", /^(mission )?(caldari|state navy)\b/],
  ["gallente", /^(mission )?(gallente|federal navy)\b/],
  ["minmatar", /^(mission )?(minmatar|thukker|republic fleet)\b/],
]);

// The destroyed NPC's type name and group name, for wrecks whose own name says
// nothing (mission-generic hulls, the bare "Wreck").
const SOURCE_FAMILY_PATTERNS = Object.freeze([
  ["blood", /\b(blood raiders?|dark blood|elder blood|corp(ii|um|us|ior|atis))\b/],
  ["sansha", /\b(sansha|sansha's|centii|centum|centus|centior|centatis)\b/],
  ["angel", /\b(angel cartel|angel|domination|gist(ii|um|ior|atis)?)\b/],
  ["guristas", /\b(guristas|pith(i|um|or|atis))\b/],
  ["serpentis", /\b(serpentis|corel(i|um|ior|atis))\b/],
  ["drone", /\b(rogue drones?|infested|alv(i|um|us|ior|atis))\b/],
  ["sleeper", /\bsleepers?\b/],
  ["edencom", /\bedencom\b/],
  ["amarr", /\b(amarr|khanid|ammatar|imperial navy)\b/],
  ["caldari", /\b(caldari|state navy)\b/],
  ["gallente", /\b(gallente|federation navy|federal navy)\b/],
  ["minmatar", /\b(minmatar|thukker|republic fleet)\b/],
]);

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function toPositiveInt(value, fallback = 0) {
  const numeric = toInt(value, fallback);
  return numeric > 0 ? numeric : fallback;
}

function roundNumber(value, digits = 6) {
  return Number(toFiniteNumber(value, 0).toFixed(digits));
}

function normalizeText(value) {
  return String(value || "").trim().toLowerCase();
}

function cloneValue(value) {
  return value === undefined ? JSON.parse(JSON.stringify(value)) : walkCloneValue(value);
}

function cloneVector(value, fallback = { x: 0, y: 0, z: 0 }) {
  return {
    x: toFiniteNumber(value && value.x, fallback.x),
    y: toFiniteNumber(value && value.y, fallback.y),
    z: toFiniteNumber(value && value.z, fallback.z),
  };
}

function normalizeEffectName(effectRecord) {
  return String(effectRecord && effectRecord.name || "").trim();
}

function resolveActivationCharacterID(entity, moduleItem, shipItem, options = {}) {
  return toPositiveInt(
    options.characterID ||
      options.charid ||
      (entity && (entity.characterID || entity.charid || entity.pilotCharacterID)) ||
      (moduleItem && moduleItem.ownerID) ||
      (shipItem && shipItem.ownerID),
    0,
  );
}

function isSalvagingEffectRecord(effectRecord) {
  if (!effectRecord) {
    return false;
  }
  const effectID = toInt(effectRecord.effectID, 0);
  if (effectID === EFFECT_SALVAGING || effectID === EFFECT_SALVAGE_DRONE) {
    return true;
  }
  const name = normalizeEffectName(effectRecord);
  return name === "salvaging" || name === "salvageDroneEffect";
}

function isModuleSalvagingEffectRecord(effectRecord) {
  if (!effectRecord) {
    return false;
  }
  const effectID = toInt(effectRecord.effectID, 0);
  if (effectID === EFFECT_SALVAGING) {
    return true;
  }
  return normalizeEffectName(effectRecord) === "salvaging";
}

function getSurfaceDistance(left, right) {
  const dx = toFiniteNumber(left && left.position && left.position.x, 0) -
    toFiniteNumber(right && right.position && right.position.x, 0);
  const dy = toFiniteNumber(left && left.position && left.position.y, 0) -
    toFiniteNumber(right && right.position && right.position.y, 0);
  const dz = toFiniteNumber(left && left.position && left.position.z, 0) -
    toFiniteNumber(right && right.position && right.position.z, 0);
  const centerDistance = Math.sqrt((dx ** 2) + (dy ** 2) + (dz ** 2));
  return Math.max(
    0,
    centerDistance -
      Math.max(0, toFiniteNumber(left && left.radius, 0)) -
      Math.max(0, toFiniteNumber(right && right.radius, 0)),
  );
}

function parseSalvageCustomInfo(customInfo) {
  if (!customInfo || typeof customInfo !== "string") {
    return {};
  }
  try {
    const parsed = JSON.parse(customInfo);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch (_) {
    // ignored: customInfo that is not JSON counts as empty
    return {};
  }
}

function isInventoryItemMarkedSalvaged(itemRecord) {
  const info = parseSalvageCustomInfo(itemRecord && itemRecord.customInfo);
  return Boolean(info && info[SALVAGE_CUSTOM_INFO_KEY] && info[SALVAGE_CUSTOM_INFO_KEY].salvaged);
}

function isNativeWreckMarkedSalvaged(wreckID) {
  const wreckRecord = nativeNpcStore.getNativeWreck(toPositiveInt(wreckID, 0));
  return Boolean(wreckRecord && wreckRecord.salvaged === true);
}

function resolveLootContainerType() {
  const lookup = resolveItemByName(SALVAGED_LOOT_CONTAINER_NAME);
  if (lookup && lookup.success && lookup.match) {
    return lookup.match;
  }
  return null;
}

function callSalvageMutationSafely(executor, fallbackErrorMsg) {
  try {
    return executor();
  } catch (error) {
    return {
      success: false,
      errorMsg:
        String(error && error.message || "").trim() || fallbackErrorMsg,
    };
  }
}

function hasOwn(object, key) {
  return Boolean(
    object &&
    typeof object === "object" &&
    Object.prototype.hasOwnProperty.call(object, key),
  );
}

function copyExplicitLootField(lootInfo, fieldName, sources = []) {
  if (hasOwn(lootInfo, fieldName)) {
    return;
  }
  for (const source of sources) {
    if (!hasOwn(source, fieldName) || source[fieldName] === undefined) {
      continue;
    }
    lootInfo[fieldName] = source[fieldName];
    return;
  }
}

// Salvaging a wreck with cargo replaces the wreck row with a Cargo Container.
// That is a shape change, not a new loot-right event: the replacement must not
// look up the owner's *current* corporation or fleet and silently mint new
// rights. Preserve persisted evejsLoot first, then fill only fields explicitly
// carried by the source record/live entity. Native wrecks store their snapshot
// as top-level fields, while abandonment can still be live-only.
function buildReplacementContainerLootCustomInfo(targetEntity, sourceRecord) {
  const targetLootInfo = readSpaceLootInfo(targetEntity && targetEntity.customInfo);
  const sourceLootInfo = readSpaceLootInfo(sourceRecord && sourceRecord.customInfo);
  const lootInfo = {
    ...targetLootInfo,
    ...sourceLootInfo,
  };
  const explicitSources = [sourceRecord, targetEntity];

  for (const fieldName of [
    "corporationID",
    "lootRightCorpID",
    "allianceID",
    "warFactionID",
    "lootRightFleetID",
  ]) {
    copyExplicitLootField(lootInfo, fieldName, explicitSources);
  }

  const abandonmentSources = [sourceLootInfo, targetLootInfo, ...explicitSources];
  const hasExplicitAbandonment = abandonmentSources.some(
    (source) => hasOwn(source, "abandoned") || hasOwn(source, "lootAbandoned"),
  );
  if (hasExplicitAbandonment) {
    // Abandonment is one-way. A live true therefore wins over a stale persisted
    // false if both representations happen to be present during replacement.
    lootInfo.abandoned = abandonmentSources.some(
      (source) =>
        source &&
        (source.abandoned === true || source.lootAbandoned === true),
    );
  }

  // Native records use lootRightsSnapshotVersion; inventory customInfo uses
  // rightsSnapshotVersion. Only canonicalize a wreck that already carried an
  // authoritative snapshot. Legacy wrecks deliberately resolve missing
  // corporation/fleet fields from their owner's live membership; stamping an
  // empty v1 snapshot here would silently revoke those pre-salvage rights.
  const hasAuthoritativeSnapshot = Boolean(
    hasAuthoritativeSpaceLootRightsSnapshot(sourceLootInfo) ||
    hasAuthoritativeSpaceLootRightsSnapshot(targetLootInfo) ||
    toPositiveInt(sourceLootInfo.lootRightsSnapshotVersion, 0) >= 1 ||
    toPositiveInt(targetLootInfo.lootRightsSnapshotVersion, 0) >= 1 ||
    toPositiveInt(sourceRecord && sourceRecord.lootRightsSnapshotVersion, 0) >= 1 ||
    toPositiveInt(targetEntity && targetEntity.lootRightsSnapshotVersion, 0) >= 1
  );
  delete lootInfo.lootRightsSnapshotVersion;
  if (!hasAuthoritativeSnapshot) {
    delete lootInfo.rightsSnapshotVersion;
  }
  const canonicalLootInfo = hasAuthoritativeSnapshot
    ? {
      ...lootInfo,
      ...buildSpaceLootRightsSnapshot(lootInfo),
    }
    : lootInfo;

  return JSON.stringify({
    [LOOT_CUSTOM_INFO_KEY]: canonicalLootInfo,
  });
}

function buildSpaceContainerOptions(targetEntity, sourceRecord = null, nowMs = Date.now()) {
  const sourceSpaceState = sourceRecord && sourceRecord.spaceState ? sourceRecord.spaceState : {};
  const position = cloneVector(
    targetEntity && targetEntity.position ? targetEntity.position : sourceSpaceState.position,
  );
  const direction = cloneVector(
    targetEntity && targetEntity.direction ? targetEntity.direction : sourceSpaceState.direction,
    { x: 1, y: 0, z: 0 },
  );
  const velocity = cloneVector(
    targetEntity && targetEntity.velocity ? targetEntity.velocity : sourceSpaceState.velocity,
  );
  const targetPoint = cloneVector(
    targetEntity && targetEntity.targetPoint ? targetEntity.targetPoint : sourceSpaceState.targetPoint,
    position,
  );
  const createdAtMs = Math.max(
    0,
    toFiniteNumber(sourceRecord && sourceRecord.createdAtMs, 0) ||
      toFiniteNumber(nowMs, Date.now()),
  );
  const sourceExpiresAtMs = toFiniteNumber(
    (sourceRecord && sourceRecord.expiresAtMs) ||
      (targetEntity && targetEntity.expiresAtMs),
    0,
  );
  const fallbackExpiresAtMs = toFiniteNumber(nowMs, Date.now()) + DEFAULT_LOOT_CONTAINER_LIFETIME_MS;

  return {
    ...buildChildEntityScopeMetadata({
      ...(sourceRecord || {}),
      ...(
        sourceRecord && sourceRecord.spaceState
          ? sourceRecord.spaceState
          : {}
      ),
      ...(targetEntity || {}),
    }),
    position,
    velocity,
    direction,
    targetPoint,
    mode: "STOP",
    speedFraction: 0,
    createdAtMs,
    expiresAtMs: sourceExpiresAtMs > 0 ? sourceExpiresAtMs : fallbackExpiresAtMs,
    itemName: SALVAGED_LOOT_CONTAINER_NAME,
    customInfo: buildReplacementContainerLootCustomInfo(
      targetEntity,
      sourceRecord,
    ),
  };
}

function createLootContainerAtWreck(targetEntity, sourceRecord, nowMs) {
  const containerType = resolveLootContainerType();
  if (!containerType) {
    return {
      success: false,
      errorMsg: "CONTAINER_TYPE_NOT_FOUND",
    };
  }

  const ownerID = toPositiveInt(
    (sourceRecord && sourceRecord.ownerID) ||
      (targetEntity && targetEntity.ownerID),
    0,
  );
  const systemID = toPositiveInt(
    (sourceRecord && (sourceRecord.systemID || sourceRecord.locationID)) ||
      (targetEntity && targetEntity.systemID),
    0,
  );
  if (!ownerID || !systemID) {
    return {
      success: false,
      errorMsg: "CONTAINER_CREATE_FAILED",
    };
  }

  const createResult = createSpaceItemForOwner(
    ownerID,
    systemID,
    containerType,
    buildSpaceContainerOptions(targetEntity, sourceRecord, nowMs),
  );
  if (!createResult.success || !createResult.data) {
    return {
      success: false,
      errorMsg: createResult.errorMsg || "CONTAINER_CREATE_FAILED",
    };
  }

  return {
    success: true,
    data: {
      container: createResult.data,
      changes: createResult.changes || [],
    },
  };
}

function getWreckSourceText(targetEntity, itemRecord = null, nativeWreckRecord = null) {
  return [
    targetEntity && targetEntity.itemName,
    targetEntity && targetEntity.typeName,
    targetEntity && targetEntity.groupName,
    targetEntity && targetEntity.sourceNpcName,
    targetEntity && targetEntity.sourceFactionName,
    targetEntity && targetEntity.ownerName,
    itemRecord && itemRecord.itemName,
    nativeWreckRecord && nativeWreckRecord.itemName,
    nativeWreckRecord && nativeWreckRecord.sourceNpcName,
    nativeWreckRecord && nativeWreckRecord.sourceFactionName,
  ]
    .filter(Boolean)
    .map(String)
    .join(" ")
    .toLowerCase();
}

function isSalvageableTarget(targetEntity) {
  if (!targetEntity) {
    return false;
  }
  const kind = String(targetEntity.kind || "").trim();
  if (!SALVAGEABLE_ENTITY_KINDS.has(kind) && targetEntity.nativeNpcWreck !== true) {
    return false;
  }
  if (targetEntity.salvaged === true || targetEntity.salvageComplete === true) {
    return false;
  }
  const targetID = toPositiveInt(targetEntity.itemID, 0);
  if (targetID <= 0) {
    return false;
  }
  if (targetEntity.nativeNpcWreck === true) {
    return !isNativeWreckMarkedSalvaged(targetID);
  }
  const itemRecord = findItemById(targetID);
  return !isInventoryItemMarkedSalvaged(itemRecord);
}

function getTargetItemRecord(targetEntity) {
  const targetID = toPositiveInt(targetEntity && targetEntity.itemID, 0);
  if (!targetID) {
    return null;
  }
  if (targetEntity && targetEntity.nativeNpcWreck === true) {
    return nativeNpcStore.buildNativeWreckInventoryItem(targetID);
  }
  return findItemById(targetID);
}

function resolveEntitySize(targetEntity, itemRecord = null, nativeWreckRecord = null) {
  const source = getWreckSourceText(targetEntity, itemRecord, nativeWreckRecord);
  const typeID = toPositiveInt(
    (itemRecord && itemRecord.typeID) ||
      (nativeWreckRecord && nativeWreckRecord.typeID) ||
      (targetEntity && targetEntity.typeID),
    0,
  );
  const typeRecord = resolveItemByTypeID(typeID) || {};
  const combined = `${source} ${normalizeText(typeRecord.name)} ${normalizeText(typeRecord.groupName)}`;

  if (/\b(titan|supercarrier|carrier|dreadnought|freighter|capital|force auxiliary|fax)\b/.test(combined)) {
    return "capital";
  }
  if (/\b(large|battleship|battlecruiser|industrial command|command ship|marauder|black ops)\b/.test(combined)) {
    return "large";
  }
  if (/\b(medium|cruiser|destroyer|logistics|recon|heavy assault|strategic cruiser|battlecruiser)\b/.test(combined)) {
    return "medium";
  }
  return "small";
}

function resolveAccessDifficultyBase(targetEntity, itemRecord = null, nativeWreckRecord = null) {
  const typeID = toPositiveInt(
    (itemRecord && itemRecord.typeID) ||
      (nativeWreckRecord && nativeWreckRecord.typeID) ||
      (targetEntity && targetEntity.typeID),
    0,
  );
  if (typeID > 0) {
    const typeAttrs = getTypeAttributeMap(typeID);
    const directAccessDifficulty = toFiniteNumber(typeAttrs[ATTRIBUTE_ACCESS_DIFFICULTY], NaN);
    if (Number.isFinite(directAccessDifficulty)) {
      return directAccessDifficulty;
    }
  }

  const source = getWreckSourceText(targetEntity, itemRecord, nativeWreckRecord);
  if (/\b(sleeper|drifter)\b/.test(source)) {
    return DEFAULT_SLEEPER_WRECK_ACCESS_CHANCE;
  }
  if (/\b(advanced|officer|commander|elite|tech ii|t2|abyssal|triglavian)\b/.test(source)) {
    return DEFAULT_ADVANCED_WRECK_ACCESS_CHANCE;
  }
  switch (resolveEntitySize(targetEntity, itemRecord, nativeWreckRecord)) {
    case "capital":
    case "large":
      return DEFAULT_LARGE_WRECK_ACCESS_CHANCE;
    case "medium":
      return DEFAULT_MEDIUM_WRECK_ACCESS_CHANCE;
    case "small":
    default:
      return DEFAULT_SMALL_WRECK_ACCESS_CHANCE;
  }
}

function calculateSalvageChancePercent(accessBasePercent, accessBonusPercent) {
  return Math.max(
    0,
    Math.min(
      100,
      roundNumber(
        toFiniteNumber(accessBasePercent, 0) + toFiniteNumber(accessBonusPercent, 0),
        6,
      ),
    ),
  );
}

function buildSalvageChanceSnapshot(targetEntity, accessBonusPercent = 0) {
  const itemRecord = getTargetItemRecord(targetEntity);
  const nativeWreckRecord = targetEntity && targetEntity.nativeNpcWreck === true
    ? nativeNpcStore.getNativeWreck(targetEntity.itemID)
    : null;
  const accessBasePercent = resolveAccessDifficultyBase(
    targetEntity,
    itemRecord,
    nativeWreckRecord,
  );
  const chancePercent = calculateSalvageChancePercent(
    accessBasePercent,
    accessBonusPercent,
  );
  return {
    accessBasePercent,
    accessBonusPercent: toFiniteNumber(accessBonusPercent, 0),
    chancePercent,
    faction: classifyWreckFaction(targetEntity, itemRecord, nativeWreckRecord),
    size: resolveEntitySize(targetEntity, itemRecord, nativeWreckRecord),
  };
}

function matchSalvageFamily(patterns, text) {
  for (const [family, pattern] of patterns) {
    if (pattern.test(text)) {
      return family;
    }
  }
  return "generic";
}

// The wreck's own type name decides, then the destroyed NPC's type. The wreck
// entity's other name fields are never populated for native NPC wrecks.
function resolveSalvageProfile(targetEntity, itemRecord = null, nativeWreckRecord = null) {
  const wreckTypeID = toPositiveInt(
    (itemRecord && itemRecord.typeID) ||
      (nativeWreckRecord && nativeWreckRecord.typeID) ||
      (targetEntity && targetEntity.typeID),
    0,
  );
  const wreckType = wreckTypeID > 0 ? resolveItemByTypeID(wreckTypeID) : null;
  const wreckName = normalizeText(
    (wreckType && wreckType.name) ||
      (itemRecord && itemRecord.itemName) ||
      (targetEntity && targetEntity.itemName),
  );
  const sourceTypeID = toPositiveInt(
    (nativeWreckRecord && nativeWreckRecord.sourceTypeID) ||
      (targetEntity && targetEntity.sourceTypeID),
    0,
  );
  const sourceType = sourceTypeID > 0 ? resolveItemByTypeID(sourceTypeID) : null;
  const sourceName = normalizeText(sourceType && sourceType.name);
  const sourceText = `${sourceName} ${normalizeText(sourceType && sourceType.groupName)}`;

  let family = matchSalvageFamily(WRECK_FAMILY_PATTERNS, wreckName);
  if (family === "generic") {
    family = matchSalvageFamily(SOURCE_FAMILY_PATTERNS, sourceText);
  }

  let size = "small";
  if (/\b(titan|supercarrier|carrier|dreadnought|freighter|force auxiliary|rorqual)\b/.test(wreckName)) {
    size = "capital";
  } else if (/\b(large|battleship)\b/.test(wreckName) || /\bofficer wreck$/.test(wreckName)) {
    size = "large";
  } else if (/\b(medium|battlecruiser|cruiser|mining barge|hauler)\b/.test(wreckName)) {
    size = "medium";
  } else if (!/\b(small|frigate|destroyer|shuttle|rookie ship)\b/.test(wreckName)) {
    size = resolveEntitySize(targetEntity, itemRecord, nativeWreckRecord);
  }

  const tierText = `${wreckName} ${sourceText}`;
  let tier = "basic";
  if (/\bofficer\b/.test(tierText)) {
    tier = "officer";
  } else if (
    /\b(commander|elite|overseer)\b/.test(tierText) ||
    /^(domination|dark blood|dread guristas|true sansha|shadow serpentis)\b/.test(sourceName)
  ) {
    tier = "elite";
  } else if (size === "capital") {
    tier = "capital";
  }

  const advancedSleeper = family === "sleeper" && /\b(advanced|upgraded)\b/.test(wreckName);
  return { family, size, tier, advancedSleeper };
}

function classifyWreckFaction(targetEntity, itemRecord = null, nativeWreckRecord = null) {
  return resolveSalvageProfile(targetEntity, itemRecord, nativeWreckRecord).family;
}

function getRandom(callbacks = {}) {
  if (callbacks && typeof callbacks.random === "function") {
    const value = Number(callbacks.random());
    if (Number.isFinite(value)) {
      return Math.max(0, Math.min(0.999999999, value));
    }
  }
  return Math.random();
}

function chooseWeighted(pool, callbacks = {}) {
  const entries = Array.isArray(pool) ? pool.filter((entry) => entry && entry.weight > 0) : [];
  const totalWeight = entries.reduce((sum, entry) => sum + toFiniteNumber(entry.weight, 0), 0);
  if (totalWeight <= 0) {
    return null;
  }
  let roll = getRandom(callbacks) * totalWeight;
  for (const entry of entries) {
    roll -= toFiniteNumber(entry.weight, 0);
    if (roll <= 0) {
      return entry;
    }
  }
  return entries[entries.length - 1] || null;
}

function mergeGrantEntries(entries) {
  const merged = new Map();
  for (const entry of entries || []) {
    const typeID = toPositiveInt(entry && entry.itemType, 0);
    const quantity = toPositiveInt(entry && entry.quantity, 0);
    if (!typeID || !quantity) {
      continue;
    }
    merged.set(typeID, (merged.get(typeID) || 0) + quantity);
  }
  return [...merged.entries()].map(([itemType, quantity]) => ({ itemType, quantity }));
}

function buildSalvageRewardEntries(targetEntity, options = {}) {
  if (targetEntity?.homefrontRole === "salvage")
    return [{ itemType: 81352, quantity: 1 }];
  const itemRecord = options.itemRecord || getTargetItemRecord(targetEntity);
  const nativeWreckRecord = targetEntity && targetEntity.nativeNpcWreck === true
    ? nativeNpcStore.getNativeWreck(targetEntity.itemID)
    : null;
  const { family, size, tier, advancedSleeper } = resolveSalvageProfile(targetEntity, itemRecord, nativeWreckRecord);
  const pools = family === "sleeper" && !advancedSleeper
    ? SLEEPER_LESSER_POOLS
    : SALVAGE_FAMILIES[family] || SALVAGE_FAMILIES.generic;
  const t2Chance = pools.t2 ? (T2_CHANCE_BY_TIER[tier] || 0) : 0;
  const randomCallbacks = options.callbacks || {};
  const emptyChance =
    size === "small"
      ? 0.22
      : size === "medium"
        ? 0.14
        : size === "large"
          ? 0.08
          : 0.02;
  if (getRandom(randomCallbacks) < emptyChance) {
    return [];
  }

  const rollCount =
    size === "capital"
      ? 4 + Math.floor(getRandom(randomCallbacks) * 5)
      : size === "large"
        ? 1 + Math.floor(getRandom(randomCallbacks) * 3)
        : size === "medium"
          ? 1 + Math.floor(getRandom(randomCallbacks) * 2)
          : 1;
  const grantEntries = [];
  for (let index = 0; index < rollCount; index += 1) {
    const pool = t2Chance > 0 && getRandom(randomCallbacks) < t2Chance ? pools.t2 : pools.t1;
    const selected = chooseWeighted(pool, randomCallbacks);
    if (!selected) {
      continue;
    }
    const quantity =
      size === "capital"
        ? 2 + Math.floor(getRandom(randomCallbacks) * 4)
        : size === "large"
          ? 1 + Math.floor(getRandom(randomCallbacks) * 3)
          : size === "medium"
            ? 1 + Math.floor(getRandom(randomCallbacks) * 2)
            : 1;
    grantEntries.push({
      itemType: selected.typeID,
      quantity,
    });
  }
  return mergeGrantEntries(grantEntries);
}

function computeUsedVolume(items = []) {
  return items.reduce((sum, item) => {
    if (!item) {
      return sum;
    }
    const units =
      toInt(item.singleton, 0) === 1
        ? 1
        : Math.max(0, toInt(item.stacksize ?? item.quantity, 0));
    const volume = Math.max(0, toFiniteNumber(item.volume, 0));
    return sum + (volume * units);
  }, 0);
}

function computeGrantVolume(grantEntries = []) {
  return grantEntries.reduce((sum, entry) => {
    const typeID = toPositiveInt(entry && entry.itemType, 0);
    const itemType = resolveItemByTypeID(typeID);
    const quantity = toPositiveInt(entry && entry.quantity, 0);
    if (!itemType || quantity <= 0) {
      return sum;
    }
    return sum + (Math.max(0, toFiniteNumber(itemType.volume, 0)) * quantity);
  }, 0);
}

function resolveCargoSnapshot(characterID, shipItem, fittedItems = [], skillMap = null) {
  const numericCharacterID = toPositiveInt(characterID, 0);
  const shipID = toPositiveInt(shipItem && shipItem.itemID, 0);
  if (!numericCharacterID || !shipID || !shipItem) {
    return null;
  }
  const mutationVersion = getItemMutationVersion();
  const cacheKey = `${numericCharacterID}:${shipID}:${mutationVersion}`;
  if (CARGO_CAPACITY_CACHE.has(cacheKey)) {
    return CARGO_CAPACITY_CACHE.get(cacheKey);
  }
  const resourceState = buildShipResourceState(numericCharacterID, shipItem, {
    fittedItems,
    skillMap,
  });
  const usedVolume = computeUsedVolume(
    listContainerItems(numericCharacterID, shipID, ITEM_FLAGS.CARGO_HOLD),
  );
  const snapshot = {
    characterID: numericCharacterID,
    shipID,
    cargoCapacity: Math.max(0, toFiniteNumber(resourceState && resourceState.cargoCapacity, 0)),
    usedVolume: roundNumber(usedVolume, 6),
  };
  snapshot.availableVolume = Math.max(
    0,
    roundNumber(snapshot.cargoCapacity - snapshot.usedVolume, 6),
  );
  CARGO_CAPACITY_CACHE.set(cacheKey, snapshot);
  return snapshot;
}

function resolveCharacterID(entity, callbacks = {}) {
  if (callbacks && typeof callbacks.resolveCharacterID === "function") {
    const resolved = toPositiveInt(callbacks.resolveCharacterID(entity), 0);
    if (resolved > 0) {
      return resolved;
    }
  }
  return toPositiveInt(
    entity &&
      (
        entity.characterID ||
        entity.pilotCharacterID ||
        (entity.session && (entity.session.characterID || entity.session.charid))
      ),
    0,
  );
}

function resolveSalvagerActivation({
  scene,
  entity,
  moduleItem,
  effectRecord,
  chargeItem = null,
  shipItem,
  skillMap = null,
  fittedItems = null,
  activeModuleContexts = null,
  additionalDirectModifierEntries = null,
  options = {},
  callbacks = {},
} = {}) {
  if (!isModuleSalvagingEffectRecord(effectRecord)) {
    return { matched: false };
  }

  if (!scene || !entity || !moduleItem || !shipItem) {
    return {
      matched: true,
      success: false,
      errorMsg: "UNSUPPORTED_MODULE",
    };
  }

  const targetID = toPositiveInt(options.targetID, 0);
  if (!targetID) {
    return {
      matched: true,
      success: false,
      errorMsg: "TARGET_REQUIRED",
    };
  }

  const targetEntity = scene.getEntityByID(targetID);
  if (
    !isSalvageableTarget(targetEntity) ||
    !canEntitiesInteractLocally(entity, targetEntity)
  ) {
    return {
      matched: true,
      success: false,
      errorMsg: "TARGET_NOT_FOUND",
    };
  }

  if (
    callbacks.isEntityLockedTarget &&
    !callbacks.isEntityLockedTarget(entity, targetID)
  ) {
    return {
      matched: true,
      success: false,
      errorMsg: "TARGET_NOT_LOCKED",
    };
  }

  const characterID = resolveActivationCharacterID(entity, moduleItem, shipItem, options);
  const additionalLocationModifierSources = [
    ...(characterID > 0 ? getActiveImplantLocationModifierSources(characterID) : []),
    ...(Array.isArray(options.additionalLocationModifierSources)
      ? options.additionalLocationModifierSources
      : []),
  ];
  const moduleAttributes = buildLiveModuleAttributeMap(
    shipItem,
    moduleItem,
    chargeItem,
    skillMap,
    fittedItems,
    activeModuleContexts,
    {
      additionalLocationModifierSources,
      additionalDirectModifierEntries: Array.isArray(
        additionalDirectModifierEntries,
      )
        ? additionalDirectModifierEntries
        : [],
    },
  );
  if (!moduleAttributes) {
    return {
      matched: true,
      success: false,
      errorMsg: "UNSUPPORTED_MODULE",
    };
  }

  const maxRangeMeters = Math.max(
    0,
    roundNumber(toFiniteNumber(moduleAttributes[ATTRIBUTE_MAX_RANGE], 0), 3),
  );
  const surfaceDistance = callbacks.getEntitySurfaceDistance
    ? callbacks.getEntitySurfaceDistance(entity, targetEntity)
    : getSurfaceDistance(entity, targetEntity);
  if (surfaceDistance > maxRangeMeters + 1) {
    return {
      matched: true,
      success: false,
      errorMsg: "TARGET_OUT_OF_RANGE",
    };
  }

  const itemRecord = getTargetItemRecord(targetEntity);
  const nativeWreckRecord = targetEntity.nativeNpcWreck === true
    ? nativeNpcStore.getNativeWreck(targetID)
    : null;
  const accessBasePercent = resolveAccessDifficultyBase(
    targetEntity,
    itemRecord,
    nativeWreckRecord,
  );
  const accessBonusPercent = toFiniteNumber(
    moduleAttributes[ATTRIBUTE_ACCESS_DIFFICULTY_BONUS],
    0,
  );
  if (targetEntity.homefrontRole === "salvage" && accessBonusPercent < 20) {
    return {
      matched: true,
      success: false,
      errorMsg: "SALVAGE_CHANCE_TOO_LOW",
    };
  }
  const chancePercent = calculateSalvageChancePercent(
    accessBasePercent,
    accessBonusPercent,
  );
  const rawDurationMs = toFiniteNumber(
    moduleAttributes[ATTRIBUTE_DURATION],
    moduleAttributes[ATTRIBUTE_SPEED],
  );
  const durationAttributeID =
    toFiniteNumber(moduleAttributes[ATTRIBUTE_DURATION], 0) > 0
      ? ATTRIBUTE_DURATION
      : ATTRIBUTE_SPEED;

  return {
    matched: true,
    success: true,
    data: {
      targetEntity,
      runtimeAttrs: {
        capNeed: Math.max(0, roundNumber(toFiniteNumber(moduleAttributes[ATTRIBUTE_CAPACITOR_NEED], 0), 6)),
        durationMs: Math.max(1, roundNumber(rawDurationMs > 0 ? rawDurationMs : 10000, 3)),
        durationAttributeID,
        reactivationDelayMs: Math.max(
          0,
          roundNumber(toFiniteNumber(moduleAttributes[ATTRIBUTE_REACTIVATION_DELAY], 0), 3),
        ),
        maxGroupActive: Math.max(0, toInt(moduleAttributes[ATTRIBUTE_MAX_GROUP_ACTIVE], 0)),
        weaponFamily: null,
        attributeOverrides: {
          ...moduleAttributes,
        },
        salvagerSnapshot: {
          maxRangeMeters,
          accessBasePercent,
          accessBonusPercent,
          chancePercent,
          targetID,
          faction: classifyWreckFaction(targetEntity, itemRecord, nativeWreckRecord),
          size: resolveEntitySize(targetEntity, itemRecord, nativeWreckRecord),
        },
      },
      effectStatePatch: {
        salvagerEffect: true,
        salvagerRangeMeters: maxRangeMeters,
        salvageAccessBasePercent: accessBasePercent,
        salvageAccessBonusPercent: accessBonusPercent,
        salvageChancePercent: chancePercent,
      },
    },
  };
}

function hasRemainingLoot(targetEntity) {
  const wreckID = toPositiveInt(targetEntity && targetEntity.itemID, 0);
  if (!wreckID) {
    return false;
  }
  if (targetEntity && targetEntity.nativeNpcWreck === true) {
    return nativeNpcStore.listNativeWreckItemsForWreck(wreckID).length > 0;
  }
  return listContainerItems(null, wreckID, null).length > 0;
}

function syncSpawnedLootContainer(scene, containerRecord, callbacks = {}) {
  if (!containerRecord) {
    return {
      success: false,
      errorMsg: "CONTAINER_NOT_FOUND",
    };
  }

  if (callbacks && typeof callbacks.spawnInventoryBackedEntity === "function") {
    return callbacks.spawnInventoryBackedEntity(containerRecord, {
      broadcast: true,
      broadcastOptions: {
        freshAcquire: true,
      },
    });
  }

  if (scene && typeof scene.spawnDynamicInventoryEntity === "function") {
    return scene.spawnDynamicInventoryEntity(containerRecord.itemID, {
      broadcast: true,
    });
  }

  // A persisted container alone is invisible to pilots already in the scene.
  // Refuse completion so the caller restores the wreck and its contents.
  return {
    success: false,
    errorMsg: "CONTAINER_SPAWN_UNAVAILABLE",
  };
}

function transferInventoryWreckLootToContainer(wreckID, containerID) {
  const changes = [];
  const contents = listContainerItems(null, wreckID, null);
  for (const item of contents) {
    const moveResult = callSalvageMutationSafely(
      () => moveItemToLocation(
        item.itemID,
        containerID,
        ITEM_FLAGS.HANGAR,
      ),
      "LOOT_TRANSFER_FAILED",
    );
    if (!moveResult.success) {
      return {
        success: false,
        errorMsg: moveResult.errorMsg || "LOOT_TRANSFER_FAILED",
        changes,
      };
    }
    changes.push(...((moveResult.data && moveResult.data.changes) || []));
  }
  return {
    success: true,
    changes,
  };
}

function replaceInventoryWreckWithLootContainer(scene, targetEntity, nowMs, callbacks = {}) {
  const wreckID = toPositiveInt(targetEntity && targetEntity.itemID, 0);
  const itemRecord = findItemById(wreckID);
  if (!itemRecord) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }

  const createResult = callSalvageMutationSafely(
    () => createLootContainerAtWreck(targetEntity, itemRecord, nowMs),
    "CONTAINER_CREATE_FAILED",
  );
  if (!createResult.success) {
    return createResult;
  }

  const container = createResult.data.container;
  const changes = [...(createResult.data.changes || [])];
  const transferResult = transferInventoryWreckLootToContainer(wreckID, container.itemID);
  if (!transferResult.success) {
    return {
      success: false,
      errorMsg: transferResult.errorMsg || "LOOT_TRANSFER_FAILED",
      changes: [...changes, ...(transferResult.changes || [])],
    };
  }
  changes.push(...(transferResult.changes || []));

  const removeResult = callSalvageMutationSafely(
    () => removeInventoryItem(wreckID, {
      removeContents: false,
    }),
    "WRECK_REMOVE_FAILED",
  );
  if (!removeResult.success) {
    return {
      success: false,
      errorMsg: removeResult.errorMsg || "WRECK_REMOVE_FAILED",
      changes,
    };
  }
  changes.push(...((removeResult.data && removeResult.data.changes) || []));

  return {
    success: true,
    changes,
    containerID: container.itemID,
    container,
  };
}

function replaceNativeWreckWithLootContainer(scene, targetEntity, nowMs, callbacks = {}) {
  const wreckID = toPositiveInt(targetEntity && targetEntity.itemID, 0);
  const wreckRecord = nativeNpcStore.getNativeWreck(wreckID);
  if (!wreckRecord) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }

  const createResult = callSalvageMutationSafely(
    () => createLootContainerAtWreck(targetEntity, wreckRecord, nowMs),
    "CONTAINER_CREATE_FAILED",
  );
  if (!createResult.success) {
    return createResult;
  }

  const container = createResult.data.container;
  const changes = [...(createResult.data.changes || [])];
  const transferResult = transferNativeWreckLootToContainer(
    wreckRecord,
    container.itemID,
    toPositiveInt(container.ownerID, 0),
  );
  if (!transferResult.success) {
    return {
      success: false,
      errorMsg: transferResult.errorMsg || "LOOT_TRANSFER_FAILED",
      changes: [...changes, ...(transferResult.changes || [])],
      nativeRollback: {
        wreckRecord: cloneValue(wreckRecord),
        removedSourceRecords: cloneValue(transferResult.removedSourceRecords || []),
      },
      blueprintCopyItemIDs: [...(transferResult.blueprintCopyItemIDs || [])],
    };
  }
  changes.push(...(transferResult.changes || []));

  const removeResult = callSalvageMutationSafely(
    () => luWreckRemoval.remove(wreckID),
    "WRECK_REMOVE_FAILED",
  );
  if (!removeResult || removeResult.success !== true) {
    return {
      success: false,
      errorMsg: removeResult && removeResult.errorMsg || "WRECK_REMOVE_FAILED",
      changes,
      nativeRollback: {
        wreckRecord: cloneValue(wreckRecord),
        removedSourceRecords: cloneValue(transferResult.removedSourceRecords || []),
      },
      blueprintCopyItemIDs: [...(transferResult.blueprintCopyItemIDs || [])],
    };
  }

  return {
    success: true,
    changes,
    containerID: container.itemID,
    container,
    nativeRollback: {
      wreckRecord: cloneValue(wreckRecord),
      removedSourceRecords: cloneValue(transferResult.removedSourceRecords || []),
    },
    blueprintCopyItemIDs: [...(transferResult.blueprintCopyItemIDs || [])],
  };
}

function removeSalvagedWreck(scene, targetEntity) {
  const wreckID = toPositiveInt(targetEntity && targetEntity.itemID, 0);
  if (!wreckID) {
    return {
      success: false,
      errorMsg: "WRECK_NOT_FOUND",
    };
  }
  if (targetEntity && targetEntity.nativeNpcWreck === true) {
    const wreckRecord = nativeNpcStore.getNativeWreck(wreckID);
    if (!wreckRecord) {
      return {
        success: false,
        errorMsg: "WRECK_NOT_FOUND",
      };
    }
    const removeResult = callSalvageMutationSafely(
      () => luWreckRemoval.remove(wreckID),
      "WRECK_REMOVE_FAILED",
    );
    if (!removeResult || removeResult.success !== true) {
      return {
        success: false,
        errorMsg: removeResult && removeResult.errorMsg || "WRECK_REMOVE_FAILED",
      };
    }
    return {
      success: true,
      changes: [],
      nativeRollback: {
        wreckRecord: cloneValue(wreckRecord),
        removedSourceRecords: [],
      },
    };
  }
  const removeResult = callSalvageMutationSafely(
    () => removeInventoryItem(wreckID, {
      removeContents: true,
    }),
    "WRECK_REMOVE_FAILED",
  );
  if (!removeResult.success) {
    return removeResult;
  }
  return {
    success: true,
    changes: (removeResult.data && removeResult.data.changes) || [],
  };
}

function completeSuccessfulSalvage(scene, targetEntity, nowMs, callbacks = {}) {
  const luReady = luWreckRemoval.prepare(targetEntity);
  if (!luReady.success) return luReady;
  if (hasRemainingLoot(targetEntity)) {
    return targetEntity && targetEntity.nativeNpcWreck === true
      ? replaceNativeWreckWithLootContainer(scene, targetEntity, nowMs, callbacks)
      : replaceInventoryWreckWithLootContainer(scene, targetEntity, nowMs, callbacks);
  }
  return removeSalvagedWreck(scene, targetEntity);
}

function restoreNativeSalvageState(nativeRollback = null) {
  if (!nativeRollback || !nativeRollback.wreckRecord) {
    return { success: true };
  }
  const wreckRecord = cloneValue(nativeRollback.wreckRecord);
  const wreckResult = callSalvageMutationSafely(
    () => nativeNpcStore.upsertNativeWreck(wreckRecord, {
      transient: wreckRecord.transient === true,
    }),
    "NATIVE_WRECK_ROLLBACK_FAILED",
  );
  if (!wreckResult || wreckResult.success !== true) {
    return {
      success: false,
      errorMsg: wreckResult && wreckResult.errorMsg || "NATIVE_WRECK_ROLLBACK_FAILED",
    };
  }
  for (const sourceRecord of nativeRollback.removedSourceRecords || []) {
    const itemResult = callSalvageMutationSafely(
      () => nativeNpcStore.upsertNativeWreckItem(sourceRecord, {
        transient: sourceRecord && sourceRecord.transient === true,
      }),
      "NATIVE_WRECK_ROLLBACK_FAILED",
    );
    if (!itemResult || itemResult.success !== true) {
      return {
        success: false,
        errorMsg: itemResult && itemResult.errorMsg || "NATIVE_WRECK_ROLLBACK_FAILED",
      };
    }
  }
  return { success: true };
}

function compensateSalvageCompletion(completionResult, additionalChanges = []) {
  const inventoryChanges = [
    ...((completionResult && completionResult.changes) || []),
    ...(Array.isArray(additionalChanges) ? additionalChanges : []),
  ];
  const inventoryResult = callSalvageMutationSafely(
    () => restoreInventoryItemChangesAtomic(inventoryChanges),
    "SALVAGE_INVENTORY_ROLLBACK_FAILED",
  );
  if (!inventoryResult || inventoryResult.success !== true) {
    return {
      success: false,
      errorMsg:
        inventoryResult && inventoryResult.errorMsg ||
        "SALVAGE_INVENTORY_ROLLBACK_FAILED",
    };
  }
  // The copies are gone with the inventory rows; drop their industry state.
  // The wreck is restored even if that fails: stray state is the lesser loss.
  const blueprintResult = removeSalvagedBlueprintCopyStates(
    completionResult && completionResult.blueprintCopyItemIDs,
  );
  const nativeResult = restoreNativeSalvageState(
    completionResult && completionResult.nativeRollback,
  );
  if (!nativeResult.success) {
    return nativeResult;
  }
  if (!blueprintResult.success) {
    return blueprintResult;
  }
  return { success: true };
}

function removeSalvageSceneEntity(scene, entityID) {
  if (!scene || typeof scene.removeDynamicEntity !== "function") {
    return { success: true };
  }
  return callSalvageMutationSafely(
    () => scene.removeDynamicEntity(entityID, {
      allowSessionOwned: true,
      // The compensated salvage transaction has already settled the wreck or
      // replacement container in inventory. Generic scene persistence would
      // otherwise try to update a removed wreck and report ITEM_NOT_FOUND.
      persistSpaceState: false,
    }),
    "DYNAMIC_ENTITY_REMOVE_FAILED",
  );
}

function syncInventoryChangesToSession(session, changes = [], callbacks = {}) {
  if (!session || !Array.isArray(changes) || changes.length <= 0) {
    return;
  }
  if (callbacks && typeof callbacks.syncInventoryChangesToSession === "function") {
    callbacks.syncInventoryChangesToSession(session, changes);
  }
}

function resolveInventorySession(entity, callbacks = {}) {
  if (callbacks && typeof callbacks.resolveSession === "function") {
    return callbacks.resolveSession(entity) || null;
  }
  return entity && entity.session ? entity.session : null;
}

function notifySalvageResult(session, targetEntity, message, rewards = []) {
  if (!session || typeof session.sendNotification !== "function") {
    return;
  }
  const entries = message === "CustomNotify"
    ? [["notify", rewards.length === 0
      ? "Salvaging succeeded, but nothing of value was found."
      : `Salvaging succeeded. Recovered ${rewards.map((entry) => {
      const type = resolveItemByTypeID(entry.itemType);
      return `${entry.quantity} x ${type ? type.name : entry.itemType}`;
    }).join(", ")} and placed it in your cargo hold.`]]
    : [
      ["itemID", targetEntity.itemID],
      ["type", [4, targetEntity.typeID]],
    ];
  session.sendNotification("OnRemoteMessage", "clientID", [
    message,
    { type: "dict", entries },
  ]);
}

function syncSalvageRewardsToSession(session, shipID, changes) {
  if (!session || changes.length === 0) {
    return;
  }
  // Match the cargo delivery protocol used by mining: the plural event and
  // ShipCargo context refresh the open inventory and its count/value footer.
  const { emitItemsChangedForSession } = require("../../services/character/characterState");
  for (const change of changes) {
    emitItemsChangedForSession(
      session,
      change.item,
      change.previousData || change.previousState || {},
      { locationContext: ["Ship", shipID, "ShipCargo"] },
    );
  }
}

function executeSalvagerCycle({
  scene,
  entity,
  effectState,
  nowMs = Date.now(),
  callbacks = {},
} = {}) {
  if (!scene || !entity || !effectState) {
    return { success: false, stopReason: "module" };
  }
  const targetID = toPositiveInt(effectState.targetID, 0);
  const targetEntity = scene.getEntityByID(targetID);
  if (
    !isSalvageableTarget(targetEntity) ||
    !canEntitiesInteractLocally(entity, targetEntity)
  ) {
    return { success: false, stopReason: "target" };
  }
  if (
    callbacks.isEntityLockedTarget &&
    !callbacks.isEntityLockedTarget(entity, targetID)
  ) {
    return { success: false, stopReason: "target" };
  }
  const surfaceDistance = callbacks.getEntitySurfaceDistance
    ? callbacks.getEntitySurfaceDistance(entity, targetEntity)
    : getSurfaceDistance(entity, targetEntity);
  if (surfaceDistance > Math.max(0, toFiniteNumber(effectState.salvagerRangeMeters, 0)) + 1) {
    return { success: false, stopReason: "range" };
  }

  const missionSalvage = require("../../services/dungeon/missionSalvage");
  const missionContext = targetEntity.dungeonSiteContentRole === "salvage_objective" ? { scene, sourceEntity: entity, targetEntity, effectState, nowMs,
    characterID: resolveCharacterID(entity, callbacks),
    shipItem: callbacks.getEntityRuntimeShipItem?.(entity),
    locked: callbacks.isEntityLockedTarget?.(entity, targetID) === true } : null;
  const missionValidation = missionContext ? missionSalvage.validateCycle(missionContext) : { matched: false };
  if (missionValidation.matched && !missionValidation.success) return { success: false, stopReason: "target" };

  const chancePercent = Math.max(0, toFiniteNumber(effectState.salvageChancePercent, 0));
  const messageSession = callbacks.suppressSalvageMessages === true
    ? null
    : resolveInventorySession(entity, callbacks);
  const rollPercent = getRandom(callbacks) * 100;
  if (rollPercent >= chancePercent) {
    notifySalvageResult(
      messageSession, targetEntity, "SalvagingFailure",
    );
    return {
      success: true,
      data: {
        targetID,
        salvaged: false,
        chancePercent,
        rollPercent: roundNumber(rollPercent, 6),
      },
    };
  }

  const characterID = resolveCharacterID(entity, callbacks);
  const shipItem = callbacks.getEntityRuntimeShipItem
    ? callbacks.getEntityRuntimeShipItem(entity)
    : null;
  if (characterID <= 0 || !shipItem) {
    return { success: false, stopReason: "cargo" };
  }

  if (missionValidation.matched) {
    const capacity = resolveCargoSnapshot(characterID, shipItem,
      callbacks.getEntityRuntimeFittedItems?.(entity) || [], callbacks.getEntityRuntimeSkillMap?.(entity));
    const objectiveVolume = Number(resolveItemByTypeID(27276)?.volume) || 1;
    if (!capacity || capacity.availableVolume + 1e-6 < objectiveVolume) return { success: false, stopReason: "cargo" };
    const completed = missionSalvage.completeCycle(missionContext);
    if (!completed.success) return { success: false, stopReason: "cargo", errorMsg: completed.errorMsg };
    notifySalvageResult(messageSession, targetEntity, "SalvagingSuccess");
    return { success: false, stopReason: "target", data: { targetID, salvaged: true, missionObjective: true } };
  }

  const fittedItems = callbacks.getEntityRuntimeFittedItems
    ? callbacks.getEntityRuntimeFittedItems(entity)
    : [];
  const skillMap = callbacks.getEntityRuntimeSkillMap
    ? callbacks.getEntityRuntimeSkillMap(entity)
    : null;
  const rewardEntries = buildSalvageRewardEntries(targetEntity, {
    callbacks,
  });
  const rewardVolume = roundNumber(computeGrantVolume(rewardEntries), 6);
  // Drones carry the recovered items home before depositing them in ship cargo.
  // Their inventory rows participate in the same rollback as module rewards.
  const shipID = toPositiveInt(shipItem.itemID, toPositiveInt(entity && entity.itemID, 0));
  const rewardLocationID = toPositiveInt(callbacks.salvageRewardLocationID, shipID);
  const cargoSnapshot = rewardLocationID === shipID
    ? resolveCargoSnapshot(characterID, shipItem, fittedItems, skillMap)
    : null;
  if (rewardLocationID === shipID &&
      (!cargoSnapshot || rewardVolume > cargoSnapshot.availableVolume + 1e-6)) {
    return {
      success: false,
      stopReason: "cargo",
      data: {
        requiredVolume: rewardVolume,
        availableVolume: cargoSnapshot ? cargoSnapshot.availableVolume : 0,
      },
    };
  }

  const completionResult = completeSuccessfulSalvage(scene, targetEntity, nowMs, callbacks);
  if (!completionResult.success) {
    const rollbackResult = compensateSalvageCompletion(completionResult);
    if (!rollbackResult.success) {
      log.error(
        `[SalvagerRuntime] failed to compensate incomplete salvage target=${targetID}: ` +
          rollbackResult.errorMsg,
      );
    }
    return {
      success: false,
      stopReason: "target",
      data: rollbackResult.success
        ? undefined
        : { rollbackErrorMsg: rollbackResult.errorMsg },
    };
  }

  // Rewards are deliberately granted only after the wreck replacement/removal
  // reached its authoritative store boundary. They remain part of the same
  // compensated saga: a failed grant, scene spawn, or scene removal restores
  // the original wreck and all of its contents before the cycle may be retried.
  let grantChanges = [];
  if (rewardEntries.length > 0) {
    const grantResult = callSalvageMutationSafely(
      () => grantItemsToCharacterLocation(
        characterID,
        rewardLocationID,
        ITEM_FLAGS.CARGO_HOLD,
        rewardEntries,
      ),
      "SALVAGE_REWARD_GRANT_FAILED",
    );
    if (!grantResult.success || !grantResult.data) {
      const rollbackResult = compensateSalvageCompletion(completionResult);
      if (!rollbackResult.success) {
        log.error(
          `[SalvagerRuntime] failed to compensate salvage reward target=${targetID}: ` +
            rollbackResult.errorMsg,
        );
      }
      return {
        success: false,
        stopReason: "cargo",
        data: rollbackResult.success
          ? undefined
          : { rollbackErrorMsg: rollbackResult.errorMsg },
      };
    }
    grantChanges = grantResult.data.changes || [];
  }

  let replacementSpawned = false;
  if (completionResult.container) {
    const spawnResult = callSalvageMutationSafely(
      () => syncSpawnedLootContainer(
        scene,
        completionResult.container,
        callbacks,
      ),
      "CONTAINER_SPAWN_FAILED",
    );
    if (!spawnResult || spawnResult.success !== true) {
      const rollbackResult = compensateSalvageCompletion(
        completionResult,
        grantChanges,
      );
      if (!rollbackResult.success) {
        log.error(
          `[SalvagerRuntime] failed to compensate container spawn target=${targetID}: ` +
            rollbackResult.errorMsg,
        );
      }
      return {
        success: false,
        stopReason: "target",
        data: rollbackResult.success
          ? undefined
          : { rollbackErrorMsg: rollbackResult.errorMsg },
      };
    }
    replacementSpawned = true;
  }

  let topologyRollbackErrorMsg = null;
  const sceneRemoveResult = removeSalvageSceneEntity(scene, targetID);
  if (sceneRemoveResult && sceneRemoveResult.success === false) {
    const replacementCleanupResult = replacementSpawned
      ? removeSalvageSceneEntity(scene, completionResult.containerID)
      : { success: true };
    if (!replacementCleanupResult || replacementCleanupResult.success !== true) {
      // The replacement is still a live scene entity backed by the already
      // committed container row. Rolling inventory back now would orphan that
      // ball and make a retry duplicate both cargo and reward. Try once more to
      // settle toward the committed replacement topology. If the old wreck
      // still refuses removal, make it inert and surface a hard rollback error;
      // custody remains authoritative for the replacement that is still live.
      const settleOriginalResult = removeSalvageSceneEntity(scene, targetID);
      if (!settleOriginalResult || settleOriginalResult.success !== true) {
        targetEntity.salvaged = true;
        targetEntity.salvageComplete = true;
        topologyRollbackErrorMsg =
          replacementCleanupResult && replacementCleanupResult.errorMsg ||
          "SALVAGE_SCENE_ROLLBACK_FAILED";
        log.error(
          `[SalvagerRuntime] retained committed salvage after scene rollback failure ` +
            `target=${targetID} container=${completionResult.containerID}: ` +
            topologyRollbackErrorMsg,
        );
      }
    } else {
      const rollbackResult = compensateSalvageCompletion(
        completionResult,
        grantChanges,
      );
      if (!rollbackResult.success) {
        log.error(
          `[SalvagerRuntime] failed to compensate scene removal target=${targetID}: ` +
            rollbackResult.errorMsg,
        );
      }
      return {
        success: false,
        stopReason: "target",
        data: rollbackResult.success
          ? undefined
          : { rollbackErrorMsg: rollbackResult.errorMsg },
      };
    }
  }

  syncSalvageRewardsToSession(
    rewardLocationID === shipID ? resolveInventorySession(entity, callbacks) : null,
    shipID,
    grantChanges,
  );
  syncInventoryChangesToSession(
    resolveInventorySession(entity, callbacks),
    completionResult.changes || [],
    callbacks,
  );

  notifySalvageResult(
    messageSession,
    targetEntity,
    "CustomNotify",
    rewardEntries,
  );

  if (callbacks && typeof callbacks.onWreckSalvaged === "function") {
    callbacks.onWreckSalvaged({
      scene,
      sourceEntity: entity,
      targetEntity,
      targetID,
      characterID,
      moduleID: toPositiveInt(effectState.moduleID, 0),
      moduleTypeID: toPositiveInt(effectState.typeID, 0),
      rewards: cloneValue(rewardEntries),
      nowMs,
    });
  }

  if (targetEntity.homefrontRole === "salvage") {
    require("../../services/homefront/homefrontHooks").runtime.objectiveEvent(
      scene,
      targetEntity,
      characterID,
      "salvage",
      1,
      nowMs,
    );
  }
  // Advance the "Salvage N Wrecks" AIR daily goal on each successful salvage
  // (covers both salvager modules and salvage drones, which share this cycle).
  // Defensive so daily-goal bookkeeping can never disrupt salvaging.
  try {
    require(path.join(
      __dirname,
      "../../services/dailyGoals/dailyGoalsState",
    )).recordActivity(characterID, "salvage_wreck", 1);
  } catch (dailyGoalError) {
    log.debug(
      `[SalvagerRuntime] daily-goal salvage_wreck hook failed char=${characterID}: ${dailyGoalError.message}`,
    );
  }

  return {
    success: false,
    stopReason: "target",
    data: {
      targetID,
      salvaged: true,
      rewards: rewardEntries,
      chancePercent,
      rollPercent: roundNumber(rollPercent, 6),
      emptyReward: rewardEntries.length === 0,
      containerID: toPositiveInt(completionResult.containerID, 0) || null,
      ...(topologyRollbackErrorMsg
        ? {
          rollbackErrorMsg: topologyRollbackErrorMsg,
          authoritativeReplacementRetained: true,
        }
        : {}),
    },
  };
}

module.exports = {
  EFFECT_SALVAGING,
  EFFECT_SALVAGE_DRONE,
  HARVEST_SALVAGING,
  isSalvagingEffectRecord,
  isModuleSalvagingEffectRecord,
  isSalvageableTarget,
  buildSalvageChanceSnapshot,
  resolveSalvagerActivation,
  executeSalvagerCycle,
  _testing: {
    calculateSalvageChancePercent,
    buildSalvageChanceSnapshot,
    buildSalvageRewardEntries,
    classifyWreckFaction,
    computeGrantVolume,
    buildReplacementContainerLootCustomInfo,
    resolveAccessDifficultyBase,
    resolveEntitySize,
    isInventoryItemMarkedSalvaged,
  },
};
