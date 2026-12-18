"use strict";

// Generic client-site pack compiler.
//
// Builds runtime templates from the generic lossless IR for one family of
// client sites (pirate combat anomalies, rogue drone anomalies, ghost sites).
// Geometry, environment objects, sentry guns, containers and NPC anchors are
// exact client data. NPC composition comes either from a validated research
// catalog or from the family's deterministic fallback reconstruction; both
// authority paths are labelled on every entry. A family adapter supplies the spec (see
// combatAnomalyCompiler.js, droneAnomalyCompiler.js, ghostSiteCompiler.js):
//
//   FAMILY, SITE_FAMILY, SITE_KIND   template boundary
//   LABEL                            human label used in error text
//   composition                      spec module (VERSION, SOURCES, ASSUMPTIONS,
//                                    CHANCE_GROUP_*, isChanceGroup, reconstructWave)
//   shipRole                         role written on every reconstructed ship
//   resolveSpawnQuery(target)        pool query the engine falls back to
//   compositionInput(target)         extra reconstructWave inputs
//   buildObjectiveMarkers(target, waveModel, ir)
//   buildLootProfiles(target, waveModel, ir)
//
// Optional hooks:
//   classifyObject(context)          extra object roles (ghost caches -> "container")
//   encounterMode                    "waves" (default) or "timed_response": every
//                                    anchor forms one visible-countdown response wave
//   responseTiming(target, ir)       { countdownSeconds, notes } for timed_response
//   buildExtraPopulationHints(ir, target, context)   merged into populationHints
//   buildStructureProfiles(ir, target)
//   buildCompletion(target, waveModel)
//   buildProvenanceExtras(target, waveModel, ir)     merged into provenance
//   applyExactShipSpawnEntries({ ir, target, wave, shipEntries })  may pin
//                                    documented NPC profiles without changing
//                                    client layout, anchors, or sentries

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { missingClientSdeRootMessage, resolveClientBuild } = require("./clientSdeRoot");
const { MAX_RUNTIME_SPAWN_ENTRIES, sha256Canonical } = require("./populationCatalog");

const {
  CLIENT_BUILD,
  positionObject,
  toInt,
  toNumber,
} = require("./compiler");
const dungeonCompiler = require("./dungeonCompiler");

const {
  COMPANION_FILES,
  CORE_FILES,
  SOURCE_TAG,
  clone,
  compileDungeonIR,
  hashText,
  loadDungeonInputs,
  withoutKeys,
} = dungeonCompiler;

const MANIFEST_SCHEMA = "evejs.client-dungeon-target-manifest.v1";
const OVERLAY_SCHEMA = "evejs.dungeon-client-content.v1";
const DEFAULT_SPREAD_METERS = 1500;
const RECONSTRUCTED_ASTEROID_QUANTITY = 1000;
const ENCOUNTER_MODES = Object.freeze(["waves", "timed_response"]);
const CLIENT_LAYOUT_FINGERPRINT_SCHEMA = "evejs.client-dungeon-layout-fingerprint.v1";
const RESEARCHED_RUNTIME_HULL_CLASSES = Object.freeze([
  "frigate",
  "destroyer",
  "cruiser",
  "battlecruiser",
  "battleship",
]);

function auditEncounterGraph(encounters) {
  const plans = Array.isArray(encounters) ? encounters : [];
  const errors = [];
  const keys = new Set();
  for (const plan of plans) {
    const key = String(plan && plan.key || "").trim();
    if (keys.has(key)) errors.push(`duplicate encounter key ${key}`);
    keys.add(key);
  }
  for (const plan of plans) {
    const prerequisites = [
      plan && plan.prerequisiteKey,
      ...(Array.isArray(plan && plan.prerequisiteKeys) ? plan.prerequisiteKeys : []),
    ].filter((key) => key != null && String(key).trim()).map((key) => String(key).trim());
    for (const key of new Set(prerequisites)) {
      if (!keys.has(key)) {
        errors.push(`encounter ${plan.key} references missing prerequisite ${key}`);
      }
    }
  }
  return errors;
}

function requireCoreSourceRoot(sourceRoot) {
  if (!sourceRoot) {
    throw new Error(missingClientSdeRootMessage());
  }
  const resolvedRoot = path.resolve(String(sourceRoot));
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Client SDE root does not exist: ${resolvedRoot}`);
  }
  for (const fileName of CORE_FILES) {
    if (!fs.existsSync(path.join(resolvedRoot, fileName))) {
      throw new Error(`Required client SDE stream is missing: ${path.join(resolvedRoot, fileName)}`);
    }
  }
  return resolvedRoot;
}

function buildEnvironmentProp(object, source = SOURCE_TAG) {
  return {
    key: `client-object:${object.objectID}`,
    source,
    exact: true,
    role: object.role,
    objectID: object.objectID,
    dunObjectID: object.objectID,
    roomID: object.roomID,
    roomKey: object.roomKey,
    typeID: object.typeID,
    typeName: object.typeName,
    groupID: object.groupID,
    categoryID: object.categoryID,
    groupTag: object.groupTag,
    order: object.order,
    objectNameID: object.objectNameID,
    objectName: object.objectName,
    localName: object.localName,
    objectTriggerSpawn: object.objectTriggerSpawn === true,
    sourceRadius: object.radius,
    sourcePosition: object.sourcePosition,
    positionOffset: positionObject(object.position),
    dunRotation: object.rotation,
    suppressSlimName: true,
    suppressSlimGraphicID: true,
  };
}

function buildMiningRock(object, source = SOURCE_TAG) {
  const hasQuantity = Number.isFinite(Number(object.radius)) && Number(object.radius) > 0;
  return {
    key: `client-object:${object.objectID}`,
    source,
    exact: true,
    objectID: object.objectID,
    dunObjectID: object.objectID,
    roomID: object.roomID,
    roomKey: object.roomKey,
    typeID: object.typeID,
    typeName: object.typeName,
    groupTag: object.groupTag,
    order: object.order,
    count: 1,
    quantity: hasQuantity ? Number(object.radius) : RECONSTRUCTED_ASTEROID_QUANTITY,
    quantityProvenance: hasQuantity ? "exact_dunRadius" : "reconstructed_minimum",
    sourcePosition: object.sourcePosition,
    positionOffset: positionObject(object.position),
    dunRotation: object.rotation,
  };
}

function spreadOffset(anchorOffset, index, total, radiusMeters, seedText) {
  if (total <= 1) {
    return { ...anchorOffset };
  }
  const phase = (hashText(seedText) / 4294967296) * Math.PI * 2;
  const angle = phase + ((index / total) * Math.PI * 2);
  return {
    x: Math.round((anchorOffset.x + (Math.cos(angle) * radiusMeters)) * 1000) / 1000,
    y: anchorOffset.y,
    z: Math.round((anchorOffset.z + (Math.sin(angle) * radiusMeters)) * 1000) / 1000,
  };
}

function anchorSpreadRadius(anchor, objectsByID) {
  const object = objectsByID.get(anchor.objectID);
  const jitter = object && object.guardCommand && Number.isFinite(Number(object.guardCommand.jitterRadius))
    ? Number(object.guardCommand.jitterRadius)
    : 0;
  return jitter > 0 ? jitter : DEFAULT_SPREAD_METERS;
}

function compareClientAnchors(left, right) {
  const leftOrder = left.objectOrder == null ? Number.MAX_SAFE_INTEGER : toInt(left.objectOrder, 0);
  const rightOrder = right.objectOrder == null ? Number.MAX_SAFE_INTEGER : toInt(right.objectOrder, 0);
  return (toInt(left.roomID, 0) - toInt(right.roomID, 0)) ||
    (leftOrder - rightOrder) ||
    (toInt(left.objectID, 0) - toInt(right.objectID, 0)) ||
    (toInt(left.entityID, 0) - toInt(right.entityID, 0));
}

// A catalog binding is tied to both an expected manifest identity and this
// exact layout evidence. Names are shared by distinct Rock/Gas Haven and
// Ring/Station Sanctum layouts; the payload covers rooms, structures,
// guard commands, geometry and NPC anchors.
function buildClientLayoutFingerprintPayload(ir) {
  const rooms = [...(ir.rooms || [])]
    .sort((left, right) => toInt(left.roomID, 0) - toInt(right.roomID, 0))
    .map((room) => ({
      roomID: toInt(room.roomID, 0),
      grid: clone(room.grid),
      position: clone(room.position),
      stage: room.stage,
      initialState: room.initialState,
      message: clone(room.message),
    }));
  const objects = [...(ir.objects || [])]
    .sort((left, right) => (
      (toInt(left.roomID, 0) - toInt(right.roomID, 0)) ||
      (toInt(left.objectID, 0) - toInt(right.objectID, 0))
    ))
    .map((object) => ({
      objectID: toInt(object.objectID, 0),
      roomID: toInt(object.roomID, 0),
      typeID: toInt(object.typeID, 0),
      groupID: toInt(object.groupID, 0),
      categoryID: toInt(object.categoryID, 0),
      groupTag: object.groupTag,
      role: object.role,
      order: object.order,
      radius: object.radius,
      objectNameID: object.objectNameID,
      localName: object.localName,
      sourcePosition: clone(object.sourcePosition),
      position: clone(object.position),
      rotation: clone(object.rotation),
      guardCommand: clone(object.guardCommand),
      objectTriggerSpawn: object.objectTriggerSpawn === true,
    }));
  const entityAnchors = [...(ir.entityAnchors || [])]
    .sort(compareClientAnchors)
    .map((anchor) => ({
      key: anchor.key,
      objectID: toInt(anchor.objectID, 0),
      roomID: toInt(anchor.roomID, 0),
      objectOrder: anchor.objectOrder,
      entityID: toInt(anchor.entityID, 0),
      npcGroupingID: toInt(anchor.npcGroupingID, 0) || null,
      sourcePosition: clone(anchor.sourcePosition),
      positionOffset: clone(anchor.positionOffset),
      triggerSpawn: anchor.triggerSpawn === true,
      objectTriggerSpawn: anchor.objectTriggerSpawn === true,
    }));
  return {
    schema: CLIENT_LAYOUT_FINGERPRINT_SCHEMA,
    clientBuild: ir.clientBuild ?? CLIENT_BUILD,
    sourceDungeonID: toInt(ir.dungeonID, 0),
    entryObjectID: toInt(ir.dungeon && ir.dungeon.entryObjectID, 0),
    rooms,
    connections: clone(Array.isArray(ir.dungeon && ir.dungeon.connections) ? ir.dungeon.connections : []),
    objects,
    entityAnchors,
    guardCommands: [...(ir.guardCommands || [])]
      .sort((left, right) => (
        (toInt(left.roomID, 0) - toInt(right.roomID, 0)) ||
        (toInt(left.objectID, 0) - toInt(right.objectID, 0))
      ))
      .map((command) => ({
        objectID: toInt(command.objectID, 0),
        roomID: toInt(command.roomID, 0),
        objectRole: command.objectRole,
        sourceFields: clone(command.sourceFields),
      })),
  };
}

function buildClientLayoutFingerprint(ir) {
  return `sha256:${sha256Canonical(buildClientLayoutFingerprintPayload(ir))}`;
}

function researchedRangeTotal(hulls, edge) {
  return Object.values(hulls || {}).reduce((sum, range) => sum + Math.max(0, toInt(range && range[edge], 0)), 0);
}

// Catalogs are private compiler inputs. Only this explicit, reviewed subset is
// allowed to cross the boundary into a distributable overlay/pack.
function projectResearchedWave(wave) {
  return {
    key: String(wave && wave.key || ""),
    ...(wave && wave.label != null ? { label: String(wave.label) } : {}),
    position: String(wave && wave.position || ""),
    hulls: clone(wave && wave.hulls || {}),
    ...(Array.isArray(wave && wave.sourceRefs) ? { sourceRefs: [...wave.sourceRefs] } : {}),
  };
}

function projectResearchedOptionalGroup(group) {
  return {
    key: String(group && group.key || ""),
    ...(group && group.label != null ? { label: String(group.label) } : {}),
    role: String(group && group.role || ""),
    hullClass: String(group && group.hullClass || ""),
    occurrences: clone(group && group.occurrences || {}),
    probability: group && group.probability != null ? Number(group.probability) : null,
    ...(Array.isArray(group && group.sourceRefs) ? { sourceRefs: [...group.sourceRefs] } : {}),
    ...(group && group.runtimeTrigger != null ? { runtimeTrigger: String(group.runtimeTrigger) } : {}),
    ...(group && group.prerequisiteWaveKey != null
      ? { prerequisiteWaveKey: String(group.prerequisiteWaveKey) }
      : {}),
  };
}

function projectPopulationBinding(binding) {
  return {
    sourceDungeonID: toInt(binding && binding.sourceDungeonID, 0),
    resolutionID: String(binding && binding.resolutionID || ""),
    layoutFingerprint: String(binding && binding.layoutFingerprint || ""),
    expectedName: String(binding && binding.expectedName || ""),
    expectedSiteVariant: String(binding && binding.expectedSiteVariant || ""),
    ...(binding && binding.waveAnchors ? { waveAnchors: clone(binding.waveAnchors) } : {}),
    ...(binding && binding.optionalGroupAnchors
      ? { optionalGroupAnchors: clone(binding.optionalGroupAnchors) }
      : {}),
  };
}

function materializeResearchedShips(wave) {
  const optional = wave.researchedOptionalGroup || null;
  if (optional) {
    const occurrences = optional.occurrences || {};
    const total = Math.max(0, toInt(occurrences.max, 0));
    return Array.from({ length: total }, () => ({
      hullClass: optional.hullClass,
      commander: optional.role === "commander",
    }));
  }
  const ships = [];
  for (const hullClass of Object.keys(wave.researchedHullRanges || {}).sort()) {
    const range = wave.researchedHullRanges[hullClass];
    for (let index = 0; index < Math.max(0, toInt(range && range.min, 0)); index += 1) {
      ships.push({ hullClass, commander: false });
    }
  }
  return ships;
}

function buildResearchedWaveModel(ir, target, catalogMatch) {
  const binding = catalogMatch && catalogMatch.binding;
  const resolution = catalogMatch && catalogMatch.resolution;
  if (!binding || !resolution) {
    return null;
  }
  const actualName = String(target && target.resolvedName || ir.resolvedName || "");
  if (String(binding.expectedName || "") !== actualName) {
    throw new Error(
      `Dungeon ${ir.dungeonID} population binding expected name ${binding.expectedName || "missing"} ` +
      `does not match target name ${actualName || "missing"}`,
    );
  }
  const actualSiteVariant = String(target && target.siteVariant || "");
  if (String(binding.expectedSiteVariant || "") !== actualSiteVariant) {
    throw new Error(
      `Dungeon ${ir.dungeonID} population binding expected site variant ${binding.expectedSiteVariant || "missing"} ` +
      `does not match target site variant ${actualSiteVariant || "missing"}`,
    );
  }
  const actualFingerprint = buildClientLayoutFingerprint(ir);
  if (String(binding.layoutFingerprint || "") !== actualFingerprint) {
    throw new Error(
      `Dungeon ${ir.dungeonID} population binding layout fingerprint ${binding.layoutFingerprint || "missing"} ` +
      `does not match client layout ${actualFingerprint}`,
    );
  }

  const anchors = [...ir.entityAnchors].sort(compareClientAnchors);
  if (anchors.length <= 0) {
    throw new Error(`Dungeon ${ir.dungeonID} researched population has no client anchors`);
  }
  const anchorsByKey = new Map(anchors.map((anchor) => [anchor.key, anchor]));
  const initialAnchors = anchors.filter((anchor) => !anchor.triggerSpawn && !anchor.objectTriggerSpawn);
  const deferredAnchors = anchors.filter((anchor) => anchor.triggerSpawn || anchor.objectTriggerSpawn);
  const initialAnchorKeys = new Set(initialAnchors.map((anchor) => anchor.key));
  const reservedExplicitAnchorKeys = new Set([
    ...Object.values(binding.waveAnchors || {}).flat(),
    ...Object.values(binding.optionalGroupAnchors || {}).flat(),
  ].map(String));
  const useCounts = new Map();
  const placementUseCounts = new Map();
  const markUsed = (selected) => {
    for (const anchor of selected) {
      useCounts.set(anchor.key, (useCounts.get(anchor.key) || 0) + 1);
      placementUseCounts.set(anchor.objectID, (placementUseCounts.get(anchor.objectID) || 0) + 1);
    }
    return selected;
  };
  const automaticPool = (pool) => pool.filter((anchor) => !reservedExplicitAnchorKeys.has(anchor.key));
  const unusedFrom = (pool) => automaticPool(pool).find((anchor) => !useCounts.has(anchor.key)) || null;
  const unusedPlacementFrom = (pool) => pool.find(
    (anchor) => !reservedExplicitAnchorKeys.has(anchor.key) &&
      !useCounts.has(anchor.key) && !placementUseCounts.has(anchor.objectID),
  ) || null;
  const explicitAnchors = (mapping, key, mappingName) => {
    if (!mapping || !Object.prototype.hasOwnProperty.call(mapping, key)) {
      return null;
    }
    const keys = mapping[key];
    if (!Array.isArray(keys) || keys.length <= 0) {
      throw new Error(`Dungeon ${ir.dungeonID} ${mappingName}.${key} must name at least one client anchor`);
    }
    return keys.map((anchorKey) => {
      const anchor = anchorsByKey.get(String(anchorKey));
      if (!anchor) {
        throw new Error(`Dungeon ${ir.dungeonID} ${mappingName}.${key} names unknown client anchor ${anchorKey}`);
      }
      return anchor;
    });
  };
  const pickAutomatic = (wave, index) => {
    // The client is authoritative that every non-trigger anchor participates
    // in the on-load population. Preserve all of those groups for the first
    // researched wave; later waves prefer new placement objects before
    // consuming additional entity anchors at an already-used position.
    if (index === 0 && initialAnchors.length > 0) {
      return [...initialAnchors];
    }
    const preferred = index === 0 || wave.position === "initial" ? initialAnchors : deferredAnchors;
    const selected =
      unusedPlacementFrom(preferred) ||
      unusedPlacementFrom(anchors) ||
      unusedFrom(preferred) ||
      unusedFrom(anchors);
    if (!selected) {
      throw new Error(
        `Dungeon ${ir.dungeonID} researched wave ${wave.key} has no unreserved client anchor ` +
        "available for automatic assignment",
      );
    }
    return [selected];
  };

  const regularWaves = (resolution.waves || []).map((researchedWave, index) => {
    const selected = markUsed(
      explicitAnchors(binding.waveAnchors, researchedWave.key, "waveAnchors") ||
      pickAutomatic(researchedWave, index),
    );
    const previous = index > 0 ? resolution.waves[index - 1] : null;
    const hulls = clone(researchedWave.hulls || {});
    const minimumShipCount = researchedRangeTotal(hulls, "min");
    if (minimumShipCount <= 0) {
      throw new Error(`Dungeon ${ir.dungeonID} researched wave ${researchedWave.key} has no guaranteed ships`);
    }
    if (selected.length > minimumShipCount) {
      throw new Error(
        `Dungeon ${ir.dungeonID} researched wave ${researchedWave.key} assigns ${selected.length} client anchors ` +
        `but materializes only ${minimumShipCount} guaranteed ships`,
      );
    }
    if (index === 0 && initialAnchors.length > 0 &&
        (selected.length !== initialAnchors.length ||
          selected.some((anchor) => !initialAnchorKeys.has(anchor.key)))) {
      throw new Error(
        `Dungeon ${ir.dungeonID} researched first wave must include all and only the ` +
        `${initialAnchors.length} exact client on-load anchor(s)`,
      );
    }
    if (index > 0 && selected.some((anchor) => initialAnchorKeys.has(anchor.key))) {
      throw new Error(
        `Dungeon ${ir.dungeonID} researched wave ${researchedWave.key} cannot reuse an exact ` +
        "client on-load anchor",
      );
    }
    const exactInitialAssignment = index === 0 && selected.every(
      (anchor) => !anchor.triggerSpawn && !anchor.objectTriggerSpawn,
    );
    return {
      key: researchedWave.key,
      label: researchedWave.label || null,
      waveIndex: index + 1,
      position: researchedWave.position,
      trigger: index === 0 ? "on_load" : "wave_cleared",
      prerequisiteKey: previous ? previous.key : null,
      anchors: selected,
      sentries: [],
      chance: false,
      promotedUnit: index === 0 && !exactInitialAssignment
        ? { kind: "researched_anchor_assignment", objectID: selected[0].objectID }
        : null,
      roomKey: selected[0].roomKey,
      researchedWave: projectResearchedWave(researchedWave),
      researchedHullRanges: hulls,
      anchorAssignment: binding.waveAnchors && binding.waveAnchors[researchedWave.key]
        ? "reviewed_binding"
        : "deterministic_client_anchor",
      orderProvenance: `researched_${resolution.status}`,
      triggerProvenance: index === 0
        ? (exactInitialAssignment ? "exact_initial" : "engine_policy_researched_initial_on_load")
        : "engine_policy_previous_wave_cleared",
      notes: [
        "Wave count and hull ranges come from the reviewed population catalog.",
        "The runtime materializes the documented minimum for each hull range.",
      ],
    };
  });
  if (regularWaves.length <= 0) {
    throw new Error(`Dungeon ${ir.dungeonID} researched population has no waves`);
  }

  // Sentries are exact client objects but the client does not expose their
  // server trigger graph. Preserve each exactly once without allowing them to
  // alter the researched number of NPC waves.
  const sentries = ir.objects
    .filter((object) => object.role === "sentry_gun")
    .sort((left, right) => (
      (toInt(left.order, Number.MAX_SAFE_INTEGER) - toInt(right.order, Number.MAX_SAFE_INTEGER)) ||
      (toInt(left.objectID, 0) - toInt(right.objectID, 0))
    ));
  const initialSentries = sentries.filter((sentry) => !sentry.objectTriggerSpawn);
  regularWaves[0].sentries.push(...initialSentries);
  sentries.filter((sentry) => sentry.objectTriggerSpawn).forEach((sentry, index) => {
    regularWaves[Math.min(index + 1, regularWaves.length - 1)].sentries.push(sentry);
  });
  for (const wave of regularWaves) {
    const entryCount = researchedRangeTotal(wave.researchedHullRanges, "min") + wave.sentries.length;
    if (entryCount > MAX_RUNTIME_SPAWN_ENTRIES) {
      throw new Error(
        `Dungeon ${ir.dungeonID} researched wave ${wave.key} materializes ${entryCount} NPC and ` +
        `sentry entries, exceeding runtime cap ${MAX_RUNTIME_SPAWN_ENTRIES}`,
      );
    }
  }

  const optionalWaves = (resolution.optionalGroups || []).map((optional, index) => {
    const selected = markUsed(
      explicitAnchors(binding.optionalGroupAnchors, optional.key, "optionalGroupAnchors") ||
      [
        unusedPlacementFrom(anchors) ||
        unusedFrom(anchors) ||
        anchors[(regularWaves.length + index) % anchors.length],
      ],
    );
    const probability = Number(optional.probability);
    const knownProbability = optional.probability != null && Number.isFinite(probability) && probability >= 0 && probability <= 1;
    const runtimeHullSupported = RESEARCHED_RUNTIME_HULL_CLASSES.includes(optional.hullClass);
    const runtimeRoleSupported = optional.role === "commander";
    const runtimeTrigger = String(optional.runtimeTrigger || "");
    const runtimePolicySupported = runtimeTrigger === "on_load" ||
      (runtimeTrigger === "wave_cleared" && resolution.waves.some(
        (wave) => wave.key === optional.prerequisiteWaveKey,
      ));
    const supported = knownProbability && probability > 0 && runtimeHullSupported &&
      runtimeRoleSupported && runtimePolicySupported;
    return {
      key: optional.key,
      label: optional.label || null,
      waveIndex: regularWaves.length + index + 1,
      position: "optional",
      trigger: supported ? runtimeTrigger : "on_load",
      prerequisiteKey: supported && runtimeTrigger === "wave_cleared"
        ? optional.prerequisiteWaveKey
        : null,
      anchors: selected,
      sentries: [],
      chance: true,
      spawnChance: knownProbability && probability > 0 && probability < 1 ? probability : null,
      supported,
      promotedUnit: null,
      roomKey: selected[0].roomKey,
      researchedOptionalGroup: projectResearchedOptionalGroup(optional),
      anchorAssignment: binding.optionalGroupAnchors && binding.optionalGroupAnchors[optional.key]
        ? "reviewed_binding"
        : "deterministic_client_anchor",
      orderProvenance: `researched_optional_${resolution.status}`,
      triggerProvenance: !runtimeHullSupported || !runtimeRoleSupported
        ? "unsupported_hull_class_disabled"
        : !knownProbability
          ? "unknown_probability_disabled"
          : probability === 0
            ? "zero_probability_disabled"
            : !runtimePolicySupported
              ? "missing_runtime_trigger_disabled"
              : `researched_probability_${runtimeTrigger}_policy`,
      notes: !runtimeHullSupported || !runtimeRoleSupported
        ? ["This optional researched group is recorded but disabled because the runtime has no supported spawn semantics for its role and hull class."]
        : !knownProbability
          ? ["This optional researched group is recorded but disabled because its occurrence probability is unknown."]
          : probability === 0
          ? ["This optional researched group is recorded but disabled because its reviewed probability is zero."]
          : !runtimePolicySupported
            ? ["This optional researched group is recorded but disabled because it has no reviewed runtime trigger policy."]
            : runtimeTrigger === "on_load"
          ? ["This optional researched group rolls independently and never gates a guaranteed wave."]
              : ["This optional researched group rolls after its reviewed prerequisite wave clears."],
    };
  });
  const activeUseCounts = new Map();
  for (const wave of [...regularWaves, ...optionalWaves.filter((entry) => entry.supported !== false)]) {
    for (const anchor of wave.anchors) {
      activeUseCounts.set(anchor.key, (activeUseCounts.get(anchor.key) || 0) + 1);
    }
  }
  const usedAnchorKeys = anchors.filter((anchor) => activeUseCounts.has(anchor.key)).map((anchor) => anchor.key);
  const unusedAnchorKeys = anchors.filter((anchor) => !activeUseCounts.has(anchor.key)).map((anchor) => anchor.key);
  const reusedAnchorKeys = anchors.filter((anchor) => (activeUseCounts.get(anchor.key) || 0) > 1).map((anchor) => anchor.key);
  if (reusedAnchorKeys.length > 0) {
    throw new Error(
      `Dungeon ${ir.dungeonID} researched population reuses active client anchor(s): ` +
      reusedAnchorKeys.join(", "),
    );
  }
  const assignedAnchorKeys = anchors.filter((anchor) => useCounts.has(anchor.key)).map((anchor) => anchor.key);
  const disabledOptionalAnchorKeys = [...new Set(optionalWaves
    .filter((wave) => wave.supported === false)
    .flatMap((wave) => wave.anchors.map((anchor) => anchor.key)))];
  const spawnerObjectIDs = new Set(anchors.map((anchor) => anchor.objectID));
  return {
    waves: [...regularWaves, ...optionalWaves],
    populationAuthority: "researched",
    populationResolutionID: resolution.id,
    populationResolutionSiteName: String(resolution.siteName || ""),
    populationResolutionLayoutVariant: resolution.layoutVariant == null
      ? null
      : String(resolution.layoutVariant),
    populationResolutionStatus: resolution.status,
    populationResolutionSourceRefs: clone(resolution.sourceRefs || []),
    populationObservationRefs: clone(resolution.observationRefs || []),
    populationBinding: projectPopulationBinding(binding),
    layoutFingerprint: actualFingerprint,
    guaranteedWaveCount: regularWaves.length,
    initialAnchorCount: initialAnchors.length,
    deferredUnitCount: Math.max(0, regularWaves.length - 1),
    promotedInitialWave: Boolean(regularWaves[0].promotedUnit),
    chanceWaveCount: optionalWaves.filter((wave) => wave.supported !== false).length,
    recordedOptionalGroupCount: optionalWaves.length,
    disabledOptionalGroupCount: optionalWaves.filter((wave) => wave.supported === false).length,
    singleSpawnerSite: spawnerObjectIDs.size <= 1,
    spawnerObjectCount: spawnerObjectIDs.size,
    usedAnchorKeys,
    unusedAnchorKeys,
    reusedAnchorKeys,
    assignedAnchorKeys,
    disabledOptionalAnchorKeys,
    rule: "reviewed wave count and hull ranges; deterministic placement on exact client anchors; optional groups never gate guaranteed waves",
  };
}

// Applies a reviewed population catalog to a family-specific client wave
// planner.  Most families have one client anchor per documented wave, but a
// handful of live combat layouts expose fewer (or more) anchors than the
// public tables.  In those cases the client remains authoritative for the
// anchor positions and trigger flags while the reviewed wave counts stay
// authoritative for ships.  The planner is therefore allowed to share an
// anchor between adjacent waves; this is the same explicit policy used by the
// wormhole adapter and is intentionally isolated from the strict generic
// planner above.
function buildResearchedPlannedWaveModel(ir, target, catalogMatch, planner) {
  const binding = catalogMatch && catalogMatch.binding;
  const resolution = catalogMatch && catalogMatch.resolution;
  if (!binding || !resolution) return null;
  const actualName = String(target && target.resolvedName || ir.resolvedName || "");
  const actualVariant = String(target && target.siteVariant || "");
  if (String(binding.expectedName || "") !== actualName) {
    throw new Error(`Dungeon ${ir.dungeonID} population binding expected name ${binding.expectedName || "missing"} does not match target name ${actualName || "missing"}`);
  }
  if (String(binding.expectedSiteVariant || "") !== actualVariant) {
    throw new Error(`Dungeon ${ir.dungeonID} population binding expected site variant ${binding.expectedSiteVariant || "missing"} does not match target site variant ${actualVariant || "missing"}`);
  }
  const actualFingerprint = buildClientLayoutFingerprint(ir);
  if (String(binding.layoutFingerprint || "") !== actualFingerprint) {
    throw new Error(`Dungeon ${ir.dungeonID} population binding layout fingerprint ${binding.layoutFingerprint || "missing"} does not match client layout ${actualFingerprint}`);
  }
  const base = planner();
  const regular = (base.waves || []).filter((wave) => wave.chance !== true);
  const chances = (base.waves || []).filter((wave) => wave.chance === true);
  const researched = Array.isArray(resolution.waves) ? resolution.waves : [];
  if (regular.length <= 0 || researched.length <= 0) {
    throw new Error(`Dungeon ${ir.dungeonID} researched population requires at least one regular planner and catalog wave`);
  }
  const planned = regular.map((wave) => ({
    ...wave,
    anchors: [...(wave.anchors || [])],
    sentries: [...(wave.sentries || [])],
  }));
  // A client spawner can expose the same placement anchor in more than one
  // trigger unit. Prefer an unused anchor at the same object (then any unused
  // client anchor) for the second occurrence so a reviewed table does not
  // accidentally double-spawn at one entity key when the extract gives us
  // enough distinct positions.
  const seenAnchorKeys = new Set();
  const seenObjectIDs = new Set();
  const availableAnchors = [...(ir.entityAnchors || [])];
  planned.forEach((wave) => {
    const waveObjectIDs = new Set();
    wave.anchors = wave.anchors.map((anchor) => {
      // Keep multiple NPC groups that genuinely share one client object in
      // the same trigger unit, but prefer a fresh object for each subsequent
      // unit when the extract exposes one. This preserves the client's
      // placement geometry without making a reviewed wave table collapse
      // onto an earlier spawner merely because its first planner choice did.
      if (!seenAnchorKeys.has(anchor.key) &&
          (!seenObjectIDs.has(anchor.objectID) || waveObjectIDs.has(anchor.objectID))) {
        seenAnchorKeys.add(anchor.key);
        waveObjectIDs.add(anchor.objectID);
        return anchor;
      }
      const replacement = availableAnchors.find((candidate) =>
        !seenAnchorKeys.has(candidate.key) && !seenObjectIDs.has(candidate.objectID)) ||
        availableAnchors.find((candidate) => !seenAnchorKeys.has(candidate.key) && candidate.objectID === anchor.objectID) ||
        availableAnchors.find((candidate) => !seenAnchorKeys.has(candidate.key));
      if (!replacement) return anchor;
      seenAnchorKeys.add(replacement.key);
      waveObjectIDs.add(replacement.objectID);
      return replacement;
    });
    for (const objectID of waveObjectIDs) seenObjectIDs.add(objectID);
  });
  // If the public table has fewer waves than the client planner, repeat the
  // last client unit (same position, new clear trigger).  If it has more,
  // merge the overflow into the final client unit.  Both operations preserve
  // exact client geometry and avoid inventing a new spawn object.
  while (planned.length < researched.length) {
    const previous = planned[planned.length - 1];
    planned.push({
      ...previous,
      key: `wave_${planned.length + 1}`,
      waveIndex: planned.length + 1,
      position: "wave",
      trigger: "wave_cleared",
      prerequisiteKey: previous.key,
      anchors: [...previous.anchors],
      sentries: [],
      chance: false,
      promotedUnit: null,
      orderProvenance: "researched_shared_anchor_positions",
      triggerProvenance: "engine_policy_previous_wave_cleared",
      notes: ["The reviewed table has more waves than the client exposes anchors; this wave reuses the prior client anchor positions."],
    });
  }
  while (planned.length > researched.length) {
    const overflow = planned.splice(researched.length);
    const last = planned[planned.length - 1];
    overflow.forEach((wave) => {
      last.anchors.push(...wave.anchors);
      last.sentries.push(...wave.sentries);
    });
  }
  // Wave-count reconciliation can append a copy of the final planner unit.
  // Run the same fresh-object preference once more after that step so a
  // repeated client unit gets a distinct extracted spawner whenever one is
  // available (while still allowing shared anchors when the client has no
  // alternative).
  {
    const seenKeys = new Set();
    const seenObjects = new Set();
    const anchors = [...(ir.entityAnchors || [])];
    planned.forEach((wave) => {
      const waveObjects = new Set();
      wave.anchors = (wave.anchors || []).map((anchor) => {
        if (!seenKeys.has(anchor.key) &&
            (!seenObjects.has(anchor.objectID) || waveObjects.has(anchor.objectID))) {
          seenKeys.add(anchor.key);
          waveObjects.add(anchor.objectID);
          return anchor;
        }
        const replacement = anchors.find((candidate) =>
          !seenKeys.has(candidate.key) && !seenObjects.has(candidate.objectID)) ||
          anchors.find((candidate) => !seenKeys.has(candidate.key) && candidate.objectID === anchor.objectID) ||
          anchors.find((candidate) => !seenKeys.has(candidate.key));
        if (!replacement) return anchor;
        seenKeys.add(replacement.key);
        waveObjects.add(replacement.objectID);
        return replacement;
      });
      for (const objectID of waveObjects) seenObjects.add(objectID);
    });
  }
  planned.forEach((wave, index) => {
    wave.waveIndex = index + 1;
    wave.position = index === 0 ? "initial" : index === planned.length - 1 ? "final" : "wave";
    const reviewedWave = researched[index];
    if (binding.waveAnchors && Object.prototype.hasOwnProperty.call(binding.waveAnchors, reviewedWave.key)) {
      const anchorsByKey = new Map((ir.entityAnchors || []).map((anchor) => [anchor.key, anchor]));
      const selected = binding.waveAnchors[reviewedWave.key].map((anchorKey) => {
        const anchor = anchorsByKey.get(String(anchorKey));
        if (!anchor) {
          throw new Error(`Dungeon ${ir.dungeonID} waveAnchors.${reviewedWave.key} names unknown client anchor ${anchorKey}`);
        }
        return anchor;
      });
      const initialAnchors = (ir.entityAnchors || []).filter((anchor) => !anchor.triggerSpawn && !anchor.objectTriggerSpawn);
      if (index === 0 && initialAnchors.length > 0 &&
          (selected.length !== initialAnchors.length ||
            selected.some((anchor) => !initialAnchors.some((candidate) => candidate.key === anchor.key)))) {
        throw new Error(
          `Dungeon ${ir.dungeonID} researched first wave must include all and only the ` +
          `${initialAnchors.length} exact client on-load anchor(s)`,
        );
      }
      wave.anchors = selected;
      wave.anchorAssignment = "reviewed_binding";
    }
  });
  const waves = planned.map((wave, index) => {
    const reviewedWave = researched[index];
    const hulls = clone(reviewedWave.hulls || {});
    const minimum = researchedRangeTotal(hulls, "min");
    if (minimum <= 0) {
      throw new Error(`Dungeon ${ir.dungeonID} researched wave ${reviewedWave.key} has no guaranteed ships`);
    }
    return {
      ...wave,
      key: reviewedWave.key,
      prerequisiteKey: index > 0 ? researched[index - 1].key : null,
      label: reviewedWave.label || wave.label || null,
      researchedWave: projectResearchedWave(reviewedWave),
      researchedHullRanges: hulls,
      anchorAssignment: wave.anchorAssignment === "reviewed_binding"
        ? "reviewed_binding"
        : wave.orderProvenance === "researched_shared_anchor_positions"
          ? "researched_shared_anchor_positions"
          : "deterministic_client_anchor",
      orderProvenance: `researched_${resolution.status}`,
      triggerProvenance: wave.triggerProvenance || (wave.trigger === "on_load" ? "exact_initial" : "engine_policy_previous_wave_cleared"),
      notes: [
        ...(Array.isArray(wave.notes) ? wave.notes : []),
        "Wave count and hull ranges come from the reviewed population catalog.",
        "The runtime materializes the documented minimum for each hull range.",
      ],
    };
  });
  const optionalWaves = Array.isArray(resolution.optionalGroups)
    ? resolution.optionalGroups.map((optional, index) => {
      const anchorsByKey = new Map((ir.entityAnchors || []).map((anchor) => [anchor.key, anchor]));
      const explicit = binding.optionalGroupAnchors && binding.optionalGroupAnchors[optional.key];
      const selected = (Array.isArray(explicit) && explicit.length > 0)
        ? explicit.map((anchorKey) => anchorsByKey.get(String(anchorKey))).filter(Boolean)
        : [ir.entityAnchors[(waves.length + index) % Math.max(1, ir.entityAnchors.length)]];
      const probability = Number(optional.probability);
      const knownProbability = optional.probability != null && Number.isFinite(probability) && probability >= 0 && probability <= 1;
      const supported = knownProbability && probability > 0 &&
        RESEARCHED_RUNTIME_HULL_CLASSES.includes(optional.hullClass) && optional.role === "commander";
      return {
        key: optional.key,
        label: optional.label || null,
        waveIndex: waves.length + index + 1,
        position: "optional",
        trigger: supported ? (optional.runtimeTrigger || "on_load") : "on_load",
        prerequisiteKey: supported && optional.runtimeTrigger === "wave_cleared" ? optional.prerequisiteWaveKey : null,
        anchors: selected,
        sentries: [],
        chance: true,
        spawnChance: supported && probability < 1 ? probability : null,
        supported,
        promotedUnit: null,
        roomKey: selected[0] && selected[0].roomKey,
        researchedOptionalGroup: projectResearchedOptionalGroup(optional),
        anchorAssignment: explicit ? "reviewed_binding" : "deterministic_client_anchor",
        orderProvenance: `researched_optional_${resolution.status}`,
        triggerProvenance: supported ? `researched_probability_${optional.runtimeTrigger || "on_load"}_policy` : "unknown_probability_disabled",
        notes: supported
          ? ["This optional researched group never gates a guaranteed wave."]
          : ["This optional researched group is recorded but disabled because its probability or runtime hull/role is unsupported."],
      };
    })
    : [];
  // An explicit optionalGroups array is authoritative (including an empty
  // array), so do not leak the client's generic chance-group heuristic into a
  // researched model. If the catalog omits optionalGroups, retain those client
  // chance waves as the fallback evidence. The reviewed waves replaced the
  // planner's keys and wave count, so the retained tail needs a fresh chain:
  // old keys can collide with reviewed waves or point at removed planner units.
  const retainedChances = [];
  const usedWaveKeys = new Set(waves.map((wave) => wave.key));
  if (!Object.prototype.hasOwnProperty.call(resolution, "optionalGroups")) {
    for (const [index, wave] of chances.entries()) {
      const baseKey = `chance_wave_${index + 1}`;
      let key = baseKey;
      for (let suffix = 2; usedWaveKeys.has(key); suffix += 1) {
        key = `${baseKey}_${suffix}`;
      }
      usedWaveKeys.add(key);
      retainedChances.push({
        ...wave,
        key,
        waveIndex: waves.length + index + 1,
        trigger: "wave_cleared",
        prerequisiteKey: (retainedChances.at(-1) || waves.at(-1)).key,
      });
    }
  }
  const allWaves = [
    ...waves,
    ...optionalWaves,
    ...retainedChances,
  ];
  const useCounts = new Map();
  allWaves.filter((wave) => wave.supported !== false).forEach((wave) => (wave.anchors || []).forEach((anchor) => {
    useCounts.set(anchor.key, (useCounts.get(anchor.key) || 0) + 1);
  }));
  for (const wave of waves) {
    const entries = researchedRangeTotal(wave.researchedHullRanges, "min") + (wave.sentries || []).length;
    if (entries > MAX_RUNTIME_SPAWN_ENTRIES) {
      throw new Error(`Dungeon ${ir.dungeonID} researched wave ${wave.key} materializes ${entries} NPC and sentry entries, exceeding runtime cap ${MAX_RUNTIME_SPAWN_ENTRIES}`);
    }
  }
  const anchorKeys = (ir.entityAnchors || []).map((anchor) => anchor.key);
  return {
    ...base,
    waves: allWaves,
    populationAuthority: "researched",
    populationResolutionID: resolution.id,
    populationResolutionSiteName: String(resolution.siteName || ""),
    populationResolutionLayoutVariant: resolution.layoutVariant == null ? null : String(resolution.layoutVariant),
    populationResolutionStatus: resolution.status,
    populationResolutionSourceRefs: clone(resolution.sourceRefs || []),
    populationObservationRefs: clone(resolution.observationRefs || []),
    populationBinding: projectPopulationBinding(binding),
    layoutFingerprint: actualFingerprint,
    guaranteedWaveCount: waves.length,
    initialAnchorCount: base.initialAnchorCount,
    deferredUnitCount: Math.max(0, waves.length - 1),
    promotedInitialWave: Boolean(base.promotedInitialWave),
    chanceWaveCount: allWaves.filter((wave) => wave.chance === true && wave.supported !== false).length,
    recordedOptionalGroupCount: optionalWaves.length,
    disabledOptionalGroupCount: optionalWaves.filter((wave) => wave.supported === false).length,
    usedAnchorKeys: anchorKeys.filter((key) => useCounts.has(key)),
    unusedAnchorKeys: anchorKeys.filter((key) => !useCounts.has(key)),
    reusedAnchorKeys: anchorKeys.filter((key) => (useCounts.get(key) || 0) > 1),
    assignedAnchorKeys: anchorKeys.filter((key) => useCounts.has(key)),
    disabledOptionalAnchorKeys: [],
    rule: "reviewed wave count and hull ranges; family planner retains exact client trigger geometry and may share anchor positions when the published table and client layout differ",
  };
}

function buildSentryEntry(object) {
  return {
    key: `client-sentry:${object.objectID}`,
    entityKind: "npc",
    role: "sentry_gun",
    sentryGun: true,
    exactType: true,
    typeID: object.typeID,
    label: object.typeName || `Sentry ${object.typeID}`,
    dunObjectID: object.objectID,
    objectID: object.objectID,
    roomKey: object.roomKey,
    positionOffset: positionObject(object.position),
    dunRotation: object.rotation,
    objectTriggerSpawn: object.objectTriggerSpawn === true,
    provenance: {
      type: "exact",
      position: "exact",
    },
  };
}

function summarizeUnsupportedSemantics(templatesByID) {
  const byKind = {};
  const byTemplateID = {};
  for (const [templateID, template] of Object.entries(templatesByID)) {
    const entries = template.clientDungeonContent.unsupportedSemantics || [];
    const kinds = {};
    for (const entry of entries) {
      byKind[entry.kind] = (byKind[entry.kind] || 0) + 1;
      kinds[entry.kind] = (kinds[entry.kind] || 0) + 1;
    }
    byTemplateID[templateID] = kinds;
  }
  return { byKind, byTemplateID };
}

async function buildOverlaySourceManifest(sourceRoot, options = {}) {
  return {
    provider: "Installed EVE client",
    clientBuild: resolveClientBuild(sourceRoot, { clientBuild: options.clientBuild, fallbackBuild: CLIENT_BUILD }),
    files: await dungeonCompiler.buildSourceFileManifest(
      sourceRoot,
      [...CORE_FILES, ...Object.values(COMPANION_FILES)],
      options,
    ),
  };
}

function createAnomalyPackCompiler(spec) {
  const {
    FAMILY,
    SITE_FAMILY,
    SITE_KIND,
    LABEL,
    composition,
    shipRole,
  } = spec;
  for (const key of ["FAMILY", "SITE_FAMILY", "SITE_KIND", "LABEL", "composition", "shipRole"]) {
    if (!spec[key]) {
      throw new Error(`Anomaly pack compiler spec is missing ${key}`);
    }
  }
  for (const key of ["resolveSpawnQuery", "compositionInput", "buildObjectiveMarkers", "buildLootProfiles"]) {
    if (typeof spec[key] !== "function") {
      throw new Error(`Anomaly pack compiler spec is missing ${key}()`);
    }
  }
  const encounterMode = String(spec.encounterMode || "waves");
  if (!ENCOUNTER_MODES.includes(encounterMode)) {
    throw new Error(`Unknown encounter mode ${encounterMode}`);
  }
  if (encounterMode === "timed_response" && typeof spec.responseTiming !== "function") {
    throw new Error("timed_response encounter mode requires responseTiming()");
  }
  const irOptions = typeof spec.classifyObject === "function"
    ? { classifyObject: spec.classifyObject }
    : undefined;
  const exactContainers = spec.exactContainers === true;
  const acceptedSiteKinds = new Set(
    (Array.isArray(spec.siteKinds) && spec.siteKinds.length > 0 ? spec.siteKinds : [SITE_KIND])
      .map((value) => String(value)),
  );
  // Catalog objects are mutable implementation details of the loader. Only
  // compilePack may pass one into template compilation, and only after loading
  // it from a validated path through the family adapter.
  const populationCatalogAccessToken = Symbol("populationCatalogAccessToken");

  function readTargetManifest(manifestPath) {
    const resolved = path.resolve(String(manifestPath || ""));
    if (!fs.existsSync(resolved)) {
      throw new Error(`Target manifest does not exist: ${resolved}`);
    }
    const manifest = JSON.parse(fs.readFileSync(resolved, "utf8"));
    if (manifest.schema !== MANIFEST_SCHEMA) {
      throw new Error(`Unsupported target manifest schema: ${manifest.schema || "missing"}`);
    }
    if (manifest.family !== FAMILY) {
      throw new Error(`Target manifest family ${manifest.family || "missing"} is not ${FAMILY}`);
    }
    const targets = Array.isArray(manifest.targets) ? manifest.targets : [];
    if (targets.length <= 0) {
      throw new Error("Target manifest contains no targets");
    }
    const ids = targets.map((target) => toInt(target.sourceDungeonID, 0));
    if (ids.some((id) => id <= 0) || new Set(ids).size !== ids.length) {
      throw new Error("Target manifest contains invalid or duplicate dungeon IDs");
    }
    return { manifest, manifestPath: resolved, targets };
  }

  // Every anchor belongs to one timed response fleet (ghost sites): nothing
  // spawns on load, the fleet arrives when the site's countdown ends.
  function buildTimedResponseWaveModel(ir) {
    const anchors = ir.entityAnchors;
    const sentryObjects = ir.objects.filter((object) => object.role === "sentry_gun");
    const spawnerObjectIDs = new Set(anchors.map((anchor) => anchor.objectID));
    return {
      waves: [{
        key: "response_fleet",
        waveIndex: 1,
        position: "response",
        trigger: "visible_countdown",
        prerequisiteKey: null,
        anchors: [...anchors],
        sentries: [...sentryObjects],
        chance: false,
        promotedUnit: null,
      }],
      initialAnchorCount: 0,
      deferredUnitCount: 1,
      promotedInitialWave: false,
      chanceWaveCount: 0,
      singleSpawnerSite: spawnerObjectIDs.size <= 1,
      spawnerObjectCount: spawnerObjectIDs.size,
      rule: "nothing spawns on load; every anchor forms the response fleet that arrives when the site's hidden timer and visible countdown have run out",
    };
  }

  function buildResearchedTimedResponseWaveModel(ir, target, catalogMatch) {
    const binding = catalogMatch && catalogMatch.binding;
    const resolution = catalogMatch && catalogMatch.resolution;
    if (!binding || !resolution || resolution.waves.length !== 1) {
      throw new Error(`Dungeon ${ir.dungeonID} timed-response population requires exactly one researched wave`);
    }
    const researchedWave = resolution.waves[0];
    const hulls = clone(researchedWave.hulls || {});
    const anchors = [...ir.entityAnchors].sort(compareClientAnchors);
    const sentries = ir.objects.filter((object) => object.role === "sentry_gun");
    const minimumShipCount = researchedRangeTotal(hulls, "min");
    if (minimumShipCount < anchors.length) {
      throw new Error(`Dungeon ${ir.dungeonID} timed-response researched wave has fewer guaranteed ships than client anchors`);
    }
    return {
      waves: [{
        key: researchedWave.key,
        label: researchedWave.label || null,
        waveIndex: 1,
        position: researchedWave.position || "final",
        trigger: "visible_countdown",
        prerequisiteKey: null,
        anchors,
        sentries,
        chance: false,
        promotedUnit: null,
        roomKey: anchors[0].roomKey,
        researchedWave: projectResearchedWave(researchedWave),
        researchedHullRanges: hulls,
        anchorAssignment: "deterministic_client_anchor",
        orderProvenance: `researched_${resolution.status}`,
        triggerProvenance: "engine_policy_hidden_timer_then_visible_countdown",
        notes: [
          "Response-fleet count and hull ranges come from the reviewed population catalog.",
          "The runtime materializes the documented minimum for each hull range after the visible countdown.",
        ],
      }],
      populationAuthority: "researched",
      populationResolutionID: resolution.id,
      populationResolutionSiteName: String(resolution.siteName || ""),
      populationResolutionLayoutVariant: resolution.layoutVariant == null ? null : String(resolution.layoutVariant),
      populationResolutionStatus: resolution.status,
      populationResolutionSourceRefs: clone(resolution.sourceRefs || []),
      populationObservationRefs: clone(resolution.observationRefs || []),
      populationBinding: projectPopulationBinding(binding),
      layoutFingerprint: buildClientLayoutFingerprint(ir),
      guaranteedWaveCount: 1,
      initialAnchorCount: 0,
      deferredUnitCount: 1,
      promotedInitialWave: false,
      chanceWaveCount: 0,
      recordedOptionalGroupCount: 0,
      disabledOptionalGroupCount: 0,
      singleSpawnerSite: new Set(anchors.map((anchor) => anchor.objectID)).size <= 1,
      spawnerObjectCount: new Set(anchors.map((anchor) => anchor.objectID)).size,
      usedAnchorKeys: anchors.map((anchor) => anchor.key),
      unusedAnchorKeys: [],
      reusedAnchorKeys: [],
      assignedAnchorKeys: anchors.map((anchor) => anchor.key),
      disabledOptionalAnchorKeys: [],
      rule: "reviewed response-fleet count and hull ranges; exact client anchor geometry; hidden timer then visible countdown",
    };
  }

  // Groups the client anchors and trigger objects into ordered waves. See the
  // composition spec for the reconstruction rules; everything here is deterministic.
  // A family may plan its own waves (planWaves hook) when the client trigger
  // flags do not carry its wave structure (Sleeper sites).
  function buildWaveModel(ir, target, catalogMatch = null) {
    if (catalogMatch) {
      // Families whose documented wave semantics are richer than the generic
      // one-anchor-per-wave model may consume the reviewed population while
      // retaining their own trigger/anchor planner (for example Sleeper
      // wormhole data sites, where the first reinforcement answers a hack and
      // later waves may deliberately reuse client anchor positions).
      if (typeof spec.buildPopulationWaveModel === "function") {
        return spec.buildPopulationWaveModel(ir, target, catalogMatch, {
          buildResearchedWaveModel,
          buildResearchedPlannedWaveModel,
          planWaves: () => typeof spec.planWaves === "function"
            ? spec.planWaves(ir, target, {
              timedResponse: () => buildTimedResponseWaveModel(ir, target),
              anchorWaves: () => buildAnchorWaveModel(ir, target),
              isChanceGroup: composition.isChanceGroup,
            })
            : buildAnchorWaveModel(ir, target),
        });
      }
      if (encounterMode === "timed_response") {
        return buildResearchedTimedResponseWaveModel(ir, target, catalogMatch);
      }
      return buildResearchedWaveModel(ir, target, catalogMatch);
    }
    if (typeof spec.planWaves === "function") {
      return spec.planWaves(ir, target, {
        timedResponse: () => buildTimedResponseWaveModel(ir, target),
        anchorWaves: () => buildAnchorWaveModel(ir, target),
        isChanceGroup: composition.isChanceGroup,
      });
    }
    if (encounterMode === "timed_response") {
      return buildTimedResponseWaveModel(ir, target);
    }
    return buildAnchorWaveModel(ir, target);
  }

  // Default wave model: the client trigger flags decide the wave order.
  function buildAnchorWaveModel(ir, _target) {
    const anchors = ir.entityAnchors;
    const sentryObjects = ir.objects.filter((object) => object.role === "sentry_gun");
    const initialAnchors = anchors.filter((anchor) => !anchor.triggerSpawn && !anchor.objectTriggerSpawn);
    const initialSentries = sentryObjects.filter((object) => !object.objectTriggerSpawn);

    // Granularity of a trigger unit (see the composition spec): a site with a
    // single spawner object releases its deferred anchors one at a time; a site
    // with several spawner objects releases one object's deferred anchors
    // together. Chance groups are always their own follow-up unit.
    const spawnerObjectIDs = new Set(anchors.map((anchor) => anchor.objectID));
    const singleSpawnerSite = spawnerObjectIDs.size <= 1;
    const units = [];
    const deferredByObject = new Map();
    for (const anchor of anchors) {
      if (!anchor.triggerSpawn || anchor.objectTriggerSpawn) {
        continue;
      }
      if (singleSpawnerSite || composition.isChanceGroup(anchor.npcGroupingID)) {
        units.push({
          kind: "entity_trigger",
          objectID: anchor.objectID,
          objectOrder: anchor.objectOrder,
          anchors: [anchor],
          sentries: [],
          chance: composition.isChanceGroup(anchor.npcGroupingID),
          minEntityID: anchor.entityID,
        });
        continue;
      }
      deferredByObject.set(anchor.objectID, [...(deferredByObject.get(anchor.objectID) || []), anchor]);
    }
    for (const [objectID, objectAnchors] of deferredByObject) {
      units.push({
        kind: "object_group",
        objectID,
        objectOrder: objectAnchors[0].objectOrder,
        anchors: objectAnchors,
        sentries: [],
        chance: false,
        minEntityID: Math.min(...objectAnchors.map((anchor) => anchor.entityID)),
      });
    }
    for (const object of ir.objects) {
      if (!object.objectTriggerSpawn) {
        continue;
      }
      const objectAnchors = anchors.filter((anchor) => anchor.objectID === object.objectID);
      if (objectAnchors.length <= 0 && object.role !== "sentry_gun") {
        continue;
      }
      units.push({
        kind: "object_trigger",
        objectID: object.objectID,
        objectOrder: object.order,
        anchors: objectAnchors,
        sentries: object.role === "sentry_gun" ? [object] : [],
        chance: false,
        minEntityID: objectAnchors.length > 0 ? Math.min(...objectAnchors.map((anchor) => anchor.entityID)) : -1,
      });
    }
    units.sort((left, right) => {
      const leftOrder = left.objectOrder == null ? Number.MAX_SAFE_INTEGER : left.objectOrder;
      const rightOrder = right.objectOrder == null ? Number.MAX_SAFE_INTEGER : right.objectOrder;
      return (leftOrder - rightOrder) ||
        (left.objectID - right.objectID) ||
        ((left.chance ? 1 : 0) - (right.chance ? 1 : 0)) ||
        (left.minEntityID - right.minEntityID);
    });

    let promoted = null;
    if (initialAnchors.length <= 0) {
      const index = units.findIndex((unit) => !unit.chance && unit.anchors.length > 0);
      if (index >= 0) {
        promoted = units.splice(index, 1)[0];
      }
    }
    const lastRegularIndex = units.reduce((last, unit, index) => (unit.chance ? last : index), -1);
    const waves = [{
      key: "wave_1",
      waveIndex: 1,
      position: "initial",
      trigger: "on_load",
      prerequisiteKey: null,
      anchors: [...initialAnchors, ...(promoted ? promoted.anchors : [])],
      sentries: [...initialSentries, ...(promoted ? promoted.sentries : [])],
      chance: false,
      promotedUnit: promoted ? { kind: promoted.kind, objectID: promoted.objectID } : null,
    }];
    units.forEach((unit, index) => {
      waves.push({
        key: `wave_${index + 2}`,
        waveIndex: index + 2,
        position: unit.chance ? "chance" : (index === lastRegularIndex ? "final" : "wave"),
        trigger: "wave_cleared",
        prerequisiteKey: `wave_${index + 1}`,
        anchors: unit.anchors,
        sentries: unit.sentries,
        chance: unit.chance,
        unitKind: unit.kind,
        unitObjectID: unit.objectID,
        promotedUnit: null,
      });
    });
    return {
      waves,
      initialAnchorCount: initialAnchors.length,
      deferredUnitCount: units.length + (promoted ? 1 : 0),
      promotedInitialWave: Boolean(promoted),
      chanceWaveCount: units.filter((unit) => unit.chance).length,
      singleSpawnerSite,
      spawnerObjectCount: spawnerObjectIDs.size,
      layoutFingerprint: buildClientLayoutFingerprint(ir),
      rule: singleSpawnerSite
        ? "initial anchors spawn on load; the single spawner object releases one trigger-spawn anchor per wave, each when the previous wave is fully destroyed, in entity order with chance groups last"
        : "initial anchors spawn on load; each spawner object's trigger-spawn anchors form one wave (trigger-spawn objects are their own wave), released when the previous wave is fully destroyed, ordered by object order then object ID, with chance groups as separate follow-up waves",
    };
  }

  function planLabel(wave) {
    if (wave.position === "initial") {
      return "Initial defenders";
    }
    if (wave.position === "chance") {
      return `Wave ${wave.waveIndex} (commander chance)`;
    }
    if (wave.position === "response") {
      return "Response fleet";
    }
    if (wave.position === "optional") {
      return `Optional group ${wave.waveIndex}`;
    }
    return `Wave ${wave.waveIndex}`;
  }

  function buildEncounterPlans(ir, target, waveModel) {
    const factionKey = String(target.factionKey || "");
    const spawnQuery = spec.resolveSpawnQuery(target);
    const entryRoomKey = ir.entryRoom.roomKey;
    const timing = encounterMode === "timed_response" ? spec.responseTiming(target, ir) : null;
    return waveModel.waves.map((wave) => {
      const groups = wave.anchors.map((anchor) => ({
        objectID: anchor.objectID,
        entityID: anchor.entityID,
        npcGroupingID: anchor.npcGroupingID,
      }));
      let composedGroups;
      if (groups.length > 0 && (wave.researchedWave || wave.researchedOptionalGroup)) {
        composedGroups = groups.map((group) => ({ group, ships: [] }));
        materializeResearchedShips(wave).forEach((ship, index) => {
          composedGroups[index % composedGroups.length].ships.push(ship);
        });
      } else {
        composedGroups = groups.length > 0
          ? composition.reconstructWave({
            ...spec.compositionInput(target),
            wavePosition: wave.position,
            waveIndex: wave.waveIndex,
            waveCount: waveModel.waves.length,
            waveKey: wave.key,
            wave: wave.meta || null,
            groups,
            hashText,
          })
          : [];
      }
      const generatedShipEntries = [];
      composedGroups.forEach(({ group, ships }) => {
        const anchor = wave.anchors.find((candidate) => candidate.entityID === group.entityID);
        const radius = anchorSpreadRadius(anchor, ir.objectsByID);
        ships.forEach((ship, index) => {
          generatedShipEntries.push({
            key: wave.researchedWave || wave.researchedOptionalGroup
              ? `client-entity:${anchor.objectID}:${anchor.entityID}#${wave.key}:${index + 1}`
              : `client-entity:${anchor.objectID}:${anchor.entityID}#${index + 1}`,
            entityKind: "npc",
            role: shipRole,
            factionKey,
            hullClass: ship.hullClass,
            commander: ship.commander === true,
            label: `${target.resolvedName} ${ship.commander ? "commander" : ship.hullClass}`,
            positionOffset: spreadOffset(
              anchor.positionOffset,
              index,
              ships.length,
              radius,
              `${ir.dungeonID}:${anchor.objectID}:${anchor.entityID}`,
            ),
            spreadMeters: ships.length > 1 ? radius : 0,
            exactAnchor: {
              objectID: anchor.objectID,
              entityID: anchor.entityID,
              npcGroupingID: anchor.npcGroupingID,
              sourcePosition: anchor.sourcePosition,
              positionOffset: anchor.positionOffset,
              triggerSpawn: anchor.triggerSpawn,
              objectTriggerSpawn: anchor.objectTriggerSpawn,
            },
            provenance: {
              anchor: "exact",
              composition: wave.researchedWave
                ? `researched_${waveModel.populationResolutionStatus}`
                : wave.researchedOptionalGroup
                  ? `researched_optional_${waveModel.populationResolutionStatus}`
                  : "reconstructed",
              faction: "exact_client_factionID",
              ...(wave.researchedWave || wave.researchedOptionalGroup
                ? { anchorAssignment: wave.anchorAssignment, hullClass: "researched" }
                : {}),
            },
          });
        });
      });
      const exactShipEntries = typeof spec.applyExactShipSpawnEntries === "function"
        ? spec.applyExactShipSpawnEntries({
          ir,
          target,
          wave,
          shipEntries: clone(generatedShipEntries),
        })
        : generatedShipEntries;
      if (!Array.isArray(exactShipEntries) || exactShipEntries.some((entry) => (
        !entry || typeof entry !== "object" || entry.role !== shipRole
      ))) {
        throw new Error(
          `${LABEL} applyExactShipSpawnEntries must return only ${shipRole} spawn entries`,
        );
      }
      let spawnEntries = [...exactShipEntries];
      for (const sentry of wave.sentries) {
        spawnEntries.push(buildSentryEntry(sentry));
      }
      if (typeof spec.applyExactEncounterSpawnEntries === "function") {
        spawnEntries = spec.applyExactEncounterSpawnEntries({ ir, target, wave, spawnEntries });
      }
      const timedResponse = wave.trigger === "visible_countdown";
      const researchedHullRanges = wave.researchedWave ? clone(wave.researchedHullRanges) : null;
      const researchedAmountRange = wave.researchedWave
        ? {
            min: researchedRangeTotal(researchedHullRanges, "min"),
            max: researchedRangeTotal(researchedHullRanges, "max"),
          }
        : wave.researchedOptionalGroup
          ? clone(wave.researchedOptionalGroup.occurrences)
          : null;
      const hasExplicitSpawnChance = Object.prototype.hasOwnProperty.call(wave, "spawnChance");
      const plan = {
        key: wave.key,
        label: wave.label || planLabel(wave),
        supported: wave.supported !== false,
        exact: waveModel.populationAuthority === "researched" ? false : true,
        spawnQuery,
        amount: spawnEntries.length,
        maxSpawnEntries: spawnEntries.length,
        spawnEntries,
        trigger: wave.trigger,
        prerequisiteKey: wave.prerequisiteKey,
        ...(timedResponse ? { countdownSeconds: toInt(timing && timing.countdownSeconds, 0) } : {}),
        ...(Array.isArray(wave.triggerContainerObjectIDs) && wave.triggerContainerObjectIDs.length > 0
          ? { triggerContainerObjectIDs: [...wave.triggerContainerObjectIDs] }
          : {}),
        waveIndex: wave.waveIndex,
        // A multi-room site keeps each wave in the room its anchors sit in;
        // single-room families all resolve to the entry room.
        roomKey: wave.roomKey || entryRoomKey,
        deadspace: false,
        chanceGroup: wave.chance,
        spawnChance: wave.chance
          ? (hasExplicitSpawnChance
              ? (Number.isFinite(Number(wave.spawnChance)) && Number(wave.spawnChance) > 0 && Number(wave.spawnChance) < 1
                  ? Number(wave.spawnChance)
                  : null)
              : composition.CHANCE_GROUP_SPAWN_CHANCE)
          : null,
        wavePosition: wave.position,
        sourceAnchorKeys: wave.anchors.map((anchor) => anchor.key),
        sourceObjectIDs: [...new Set([
          ...wave.anchors.map((anchor) => anchor.objectID),
          ...wave.sentries.map((sentry) => sentry.objectID),
        ])],
        npcGroupingIDs: wave.anchors.map((anchor) => anchor.npcGroupingID),
        ...(researchedHullRanges ? { researchedHullRanges } : {}),
        ...(researchedAmountRange ? { researchedAmountRange } : {}),
        ...(wave.researchedWave ? {
          populationResolutionID: waveModel.populationResolutionID,
          researchSourceRefs: clone(wave.researchedWave.sourceRefs || waveModel.populationResolutionSourceRefs || []),
          materializationPolicy: "documented_minimum_per_hull",
        } : {}),
        ...(wave.researchedOptionalGroup ? {
          populationResolutionID: waveModel.populationResolutionID,
          researchedOptionalGroup: clone(wave.researchedOptionalGroup),
          researchSourceRefs: clone(wave.researchedOptionalGroup.sourceRefs || waveModel.populationResolutionSourceRefs || []),
          materializationPolicy: "optional_maximum_if_enabled",
        } : {}),
        provenance: {
          anchors: "exact",
          sentryGuns: wave.sentries.length > 0 ? "exact" : null,
          composition: groups.length > 0
            ? (waveModel.populationAuthority === "researched"
                ? `researched_${waveModel.populationResolutionStatus}`
                : "reconstructed")
            : null,
          ...(waveModel.layoutFingerprint ? { layoutFingerprint: waveModel.layoutFingerprint } : {}),
          ...(waveModel.populationAuthority === "researched" ? {
            waveCount: `researched_${waveModel.populationResolutionStatus}`,
            hullCounts: wave.researchedWave ? "researched_range_minimum_materialized" : "researched_optional_range",
            anchorAssignment: wave.anchorAssignment,
          } : {}),
          order: wave.orderProvenance || (wave.promotedUnit
            ? "reconstructed_promoted_initial"
            : wave.trigger === "on_load"
              ? "exact_initial"
              : timedResponse ? "reconstructed_single_response" : "reconstructed_wave_order"),
          trigger: wave.triggerProvenance || (wave.trigger === "on_load"
            ? "exact_initial"
            : timedResponse ? "reconstructed_hidden_timer_then_visible_countdown" : "reconstructed_previous_wave_cleared"),
        },
        notes: [
          ...(wave.promotedUnit ? ["No anchor in this site spawns on load in the client data; the first trigger-spawn group is promoted to the initial wave."] : []),
          ...(wave.chance && !wave.label ? ["Late-added npcGroupingID modelled as a chance commander spawn."] : []),
          ...(timedResponse ? (timing && Array.isArray(timing.notes) ? timing.notes : []) : []),
          ...(Array.isArray(wave.notes) ? wave.notes : []),
        ],
      };
      return plan;
    }).filter((plan) => plan.amount > 0 && plan.supported !== false);
  }

  function buildTemplate(target, ir, options = {}) {
    if (options.populationCatalog && options.populationCatalogAccessToken !== populationCatalogAccessToken) {
      throw new Error("Population catalogs must be provided by path to compilePack");
    }
    const dungeon = ir.dungeon;
    const siteKind = String(target.siteKind || SITE_KIND);
    if (!acceptedSiteKinds.has(siteKind)) {
      throw new Error(`${LABEL} target ${target.sourceDungeonID} has unsupported site kind ${siteKind}`);
    }
    const catalogMatch = options.populationCatalog && typeof options.populationCatalog.resolve === "function"
      ? options.populationCatalog.resolve(ir.dungeonID)
      : null;
    const waveModel = buildWaveModel(ir, target, catalogMatch);
    const encounters = buildEncounterPlans(ir, target, waveModel);
    const environmentProps = ir.objects
      .filter((object) => object.role === "environment" || object.role === "structure")
      .map((object) => buildEnvironmentProp(object, ir.source));
    const miningRocks = ir.objects.filter((object) => object.role === "mining_rock").map((object) => buildMiningRock(object, ir.source));
    const controllers = ir.objects.filter((object) => object.role === "controller");
    const weatherObjects = ir.objects.filter((object) => object.role === "weather");
    const sentryGuns = ir.objects.filter((object) => object.role === "sentry_gun");
    const spawnAnchorObjects = ir.objects.filter((object) => object.role === "spawn_anchor");
    const containerObjects = ir.objects.filter((object) => object.role === "container");
    const rooms = ir.rooms.map(({ objects: _objects, ...room }) => room);
    const roomMessages = ir.rooms.filter((room) => room.message).map((room) => ({
      roomKey: room.roomKey,
      roomID: room.roomID,
      ...room.message,
    }));
    const npcSpawnEntryCount = encounters.reduce((sum, plan) => sum + plan.spawnEntries.filter((entry) => entry.role === shipRole).length, 0);
    const objectiveMetadata = ir.objectives
      ? {
          objectivesID: ir.objectives.objectivesID,
          objectiveRecord: ir.objectives.objectiveRecord,
          objectiveChainID: ir.objectives.objectiveChainID,
          objectiveChain: ir.objectives.objectiveChain,
          objectiveTypeIDs: ir.objectives.objectiveTypeIDs,
          objectiveTypesByID: ir.objectives.objectiveTypesByID,
          objectiveTaskTypeIDs: ir.objectives.objectiveTaskTypeIDs,
          objectiveTaskTypesByID: ir.objectives.objectiveTaskTypesByID,
          nodeGraphID: ir.objectives.nodeGraphID,
          nodeGraph: ir.objectives.nodeGraph,
          nodeTypeIDs: ir.objectives.nodeTypeIDs,
          nodeTypesByID: ir.objectives.nodeTypesByID,
        }
      : null;

    // Engine contract values, not client data: the base templates carry the same
    // marker and loot profile shapes, and the site UI / loot resolution read them.
    const objectiveMarkers = spec.buildObjectiveMarkers(target, waveModel, ir);
    const lootProfiles = spec.buildLootProfiles(target, waveModel, ir);
    const hintContext = { environmentProps, miningRocks, containerObjects, encounters, waveModel, hashText };
    const extraHints = typeof spec.buildExtraPopulationHints === "function"
      ? spec.buildExtraPopulationHints(ir, target, hintContext)
      : {};
    const completion = typeof spec.buildCompletion === "function"
      ? spec.buildCompletion(target, waveModel)
      : {
          objectiveMode: "destroy_all_encounters",
          completeObjectiveOnEncounterClear: true,
        };
    const structureProfiles = typeof spec.buildStructureProfiles === "function"
      ? spec.buildStructureProfiles(ir, target)
      : [];
    const provenanceExtras = typeof spec.buildProvenanceExtras === "function"
      ? spec.buildProvenanceExtras(target, waveModel, ir)
      : {};

    const template = {
      templateID: String(target.templateID),
      source: "client",
      sourcePriority: 100,
      sourceConfidence: {
        label: waveModel.populationAuthority === "researched"
          ? "Exact Client Layout + Reviewed Population"
          : "Exact Client Layout + Reconstructed Population",
        score: 100,
      },
      mergeExistingRegardlessOfPriority: true,
      siteFamily: SITE_FAMILY,
      siteKind,
      siteOrigin: "client_dungeon",
      spawnFamilyKey: FAMILY,
      sourceDungeonID: ir.dungeonID,
      resolvedName: String(target.resolvedName),
      description: ir.description,
      archetypeID: toInt(dungeon.archetypeID, 0),
      archetype: ir.archetype ? clone(ir.archetype) : null,
      dungeonNameID: toInt(dungeon.dungeonNameID, 0),
      descriptionID: toInt(dungeon.descriptionID, 0) || null,
      factionID: toInt(dungeon.factionID, 0),
      factionKey: String(target.factionKey),
      siteTier: String(target.siteTier),
      siteVariant: String(target.siteVariant),
      difficulty: Math.max(1, toInt(dungeon.difficulty, 1)),
      entryObjectTypeID: toInt(dungeon.entryTypeID, toInt(ir.entryObject.typeID, 0)),
      entryRoomKey: ir.entryRoom.roomKey,
      rooms,
      connections: clone(Array.isArray(dungeon.connections) ? dungeon.connections : []),
      objectivesID: toInt(dungeon.objectivesID, 0) || null,
      clientObjectives: ir.objectives ? clone(ir.objectives.clientObjectives) : null,
      objectiveMetadata,
      environmentTemplates: ir.environmentTemplates,
      useDefaultSpaceMusic: toInt(dungeon.useDefaultSpaceMusic, 0) === 1,
      resourceComposition: {
        oreTypeIDs: [],
        gasTypeIDs: [],
        iceTypeIDs: [],
        hasAnyResources: false,
      },
      populationHints: {
        source: ir.source,
        exactClientContent: true,
        geometryAuthority: "exact_client_extract",
        populationAuthority: waveModel.populationAuthority || "reconstructed",
        siteFamily: SITE_FAMILY,
        siteKind,
        spawnFamilyKey: FAMILY,
        factionKey: String(target.factionKey),
        safeFromNpc: false,
        dangerousWarpIn: true,
        environmentProps,
        miningRocks,
        controllers,
        weatherObjects,
        entityAnchors: ir.entityAnchors,
        guardCommands: ir.guardCommands,
        triggers: ir.triggers,
        sentryGuns: sentryGuns.map(buildSentryEntry),
        encounter: encounters[0] || null,
        encounters,
        waveModel: {
          rule: waveModel.rule,
          waveCount: encounters.length,
          initialAnchorCount: waveModel.initialAnchorCount,
          deferredUnitCount: waveModel.deferredUnitCount,
          promotedInitialWave: waveModel.promotedInitialWave,
          chanceWaveCount: waveModel.chanceWaveCount,
          singleSpawnerSite: waveModel.singleSpawnerSite,
          spawnerObjectCount: waveModel.spawnerObjectCount,
          populationAuthority: waveModel.populationAuthority || "reconstructed",
          ...(waveModel.layoutFingerprint ? { layoutFingerprint: waveModel.layoutFingerprint } : {}),
          ...(waveModel.populationAuthority === "researched" ? {
            populationResolutionID: waveModel.populationResolutionID,
            populationResolutionSiteName: waveModel.populationResolutionSiteName,
            populationResolutionLayoutVariant: waveModel.populationResolutionLayoutVariant,
            populationResolutionStatus: waveModel.populationResolutionStatus,
            guaranteedWaveCount: waveModel.guaranteedWaveCount,
            usedAnchorKeys: clone(waveModel.usedAnchorKeys),
            unusedAnchorKeys: clone(waveModel.unusedAnchorKeys),
            reusedAnchorKeys: clone(waveModel.reusedAnchorKeys),
            assignedAnchorKeys: clone(waveModel.assignedAnchorKeys),
            disabledOptionalAnchorKeys: clone(waveModel.disabledOptionalAnchorKeys),
            recordedOptionalGroupCount: waveModel.recordedOptionalGroupCount,
            disabledOptionalGroupCount: waveModel.disabledOptionalGroupCount,
          } : {}),
        },
        ...(waveModel.populationAuthority === "researched" ? {
          populationResearch: {
            authority: "reviewed_online_research",
            catalogID: options.populationCatalog?.catalog?.catalogID || null,
            catalogVersion: options.populationCatalog?.catalog?.catalogVersion || null,
            catalogSha256: options.populationCatalog?.canonicalSha256 || options.populationCatalog?.sha256 || null,
            resolutionID: waveModel.populationResolutionID,
            siteName: waveModel.populationResolutionSiteName,
            layoutVariant: waveModel.populationResolutionLayoutVariant,
            status: waveModel.populationResolutionStatus,
            sourceRefs: clone(waveModel.populationResolutionSourceRefs),
            observationRefs: clone(waveModel.populationObservationRefs),
            layoutFingerprint: waveModel.layoutFingerprint,
            materializationPolicy: "documented_minimum_per_hull",
            optionalGroups: waveModel.waves
              .filter((wave) => wave.researchedOptionalGroup)
              .map((wave) => ({
                ...clone(wave.researchedOptionalGroup),
                enabled: wave.supported !== false,
                supported: wave.supported !== false,
                sourceAnchorKeys: wave.anchors.map((anchor) => anchor.key),
                anchorAssignment: wave.anchorAssignment,
                triggerProvenance: wave.triggerProvenance,
              })),
          },
        } : {}),
        roomMessages,
        containers: [],
        hazards: [],
        lootProfiles,
        objectiveMarkers: clone(objectiveMarkers),
        resources: { oreTypeIDs: [], gasTypeIDs: [], iceTypeIDs: [] },
        exactContentCaps: {
          environmentProps: environmentProps.length,
          miningRocks: miningRocks.length,
          encounterNpcs: Math.max(1, ...encounters.map((plan) => plan.amount)),
          gates: ir.gates.length,
        },
        completion,
        ...extraHints,
      },
      siteSceneProfile: {
        source: ir.source,
        exactClientContent: true,
        roomProfiles: rooms.map((room) => ({
          roomKey: room.roomKey,
          roomID: room.roomID,
          label: room.label,
          shortName: room.shortName,
          grid: room.grid,
          position: room.position,
          stage: room.stage,
          initialState: room.initialState,
          source: room.source,
        })),
        gateProfiles: ir.gates,
        structureProfiles,
        objectiveVisualProfiles: clone(objectiveMarkers),
      },
      // Family-level template fields (wormhole classes of a Sleeper site).
      ...(typeof spec.buildTemplateExtras === "function" ? spec.buildTemplateExtras(target, ir) : {}),
      clientDungeonContent: {
        source: ir.source,
        clientBuild: ir.clientBuild,
        dungeonID: ir.dungeonID,
        entryObjectID: toInt(dungeon.entryObjectID, 0),
        entryObject: ir.entryObject,
        useDefaultSpaceMusic: toInt(dungeon.useDefaultSpaceMusic, 0),
        rawDungeonRecord: clone(dungeon),
        sourceDungeonFields: withoutKeys(dungeon, ["rooms"]),
        rooms: ir.rooms,
        connections: clone(Array.isArray(dungeon.connections) ? dungeon.connections : []),
        dungeonObjective: ir.objectives ? clone(ir.objectives.objectiveRecord) : null,
        objectives: ir.objectives,
        objects: ir.objects,
        controllers,
        weatherObjects,
        sentryGuns,
        spawnAnchorObjects,
        ...(exactContainers ? { containerObjects } : {}),
        entityAnchors: ir.entityAnchors,
        guardCommands: ir.guardCommands,
        triggers: ir.triggers,
        waveModel,
        unsupportedSemantics: ir.unsupportedSemantics,
      },
      provenance: {
        kind: "client_static",
        clientBuild: ir.clientBuild,
        geometry: "exact",
        environmentProps: "exact",
        miningRocks: miningRocks.some((rock) => rock.quantityProvenance !== "exact_dunRadius") ? "exact_position_partial_quantity" : "exact",
        entityAnchors: "exact",
        sentryGuns: "exact_type_and_position",
        npcComposition: waveModel.populationAuthority === "researched"
          ? `researched_${waveModel.populationResolutionStatus}`
          : "reconstructed",
        waveCount: waveModel.populationAuthority === "researched"
          ? `researched_${waveModel.populationResolutionStatus}`
          : "reconstructed",
        hullCounts: waveModel.populationAuthority === "researched"
          ? "researched_range_minimum_materialized"
          : "reconstructed",
        anchorAssignment: waveModel.populationAuthority === "researched"
          ? "reviewed_or_deterministic_client_anchor"
          : "reconstructed_client_trigger_grouping",
        waveOrder: waveModel.populationAuthority === "researched"
          ? `researched_${waveModel.populationResolutionStatus}`
          : waveModel.promotedInitialWave ? "reconstructed_with_promoted_initial" : "reconstructed",
        waveTrigger: waveModel.populationAuthority === "researched"
          ? "engine_policy_previous_wave_cleared"
          : encounterMode === "timed_response" ? "reconstructed_hidden_timer_then_visible_countdown" : "reconstructed_previous_wave_cleared",
        spawnBands: "authored_pack_spawn_profile",
        objectiveMarkers: "engine_contract",
        lootProfiles: "engine_contract",
        sourceFields: "lossless",
        compositionSpecVersion: composition.VERSION,
        ...(waveModel.populationAuthority === "researched" ? {
          populationAuthority: "researched",
          populationResolutionID: waveModel.populationResolutionID,
          populationResolutionStatus: waveModel.populationResolutionStatus,
          clientLayoutFingerprint: waveModel.layoutFingerprint,
        } : { populationAuthority: "fallback_reconstructed" }),
        ...provenanceExtras,
      },
    };

    const errors = auditEncounterGraph(template.populationHints.encounters);
    const plannedAnchorKeys = encounters.flatMap((plan) => plan.sourceAnchorKeys);
    if (waveModel.populationAuthority === "researched") {
      const sourceAnchorKeys = new Set(ir.entityAnchors.map((anchor) => anchor.key));
      if (plannedAnchorKeys.some((anchorKey) => !sourceAnchorKeys.has(anchorKey))) {
        errors.push("researched wave uses an anchor outside the client dungeon");
      }
    } else if (spec.sharedAnchorsAllowed === true) {
      // A family that reconstructs more waves than the client has anchors
      // (Sleeper sites) reuses anchor positions; every anchor is still used.
      if (new Set(plannedAnchorKeys).size !== ir.entityAnchors.length) {
        errors.push("every entity anchor must be planned in at least one wave");
      }
    } else if (plannedAnchorKeys.length !== ir.entityAnchors.length || new Set(plannedAnchorKeys).size !== ir.entityAnchors.length) {
      errors.push("every entity anchor must be planned in exactly one wave");
    }
    const plannedSentryIDs = encounters.flatMap((plan) => plan.spawnEntries
      .filter((entry) => entry.sentryGun && !entry.documentedNpcSentry).map((entry) => entry.objectID));
    if (plannedSentryIDs.length !== sentryGuns.length || new Set(plannedSentryIDs).size !== sentryGuns.length) {
      errors.push("every sentry gun must be planned in exactly one wave");
    }
    const roleTotal = environmentProps.length + miningRocks.length + controllers.length +
      weatherObjects.length + sentryGuns.length + spawnAnchorObjects.length + containerObjects.length + ir.gates.length + 1;
    if (roleTotal !== ir.objects.length) {
      errors.push("object role counts do not reconcile to the template");
    }
    if (ir.objects.some((object) => object.role === "entry" && object.objectID !== toInt(dungeon.entryObjectID, 0))) {
      errors.push("entry role must be the dungeon entry object");
    }
    if (exactContainers) {
      const plannedContainerIDs = (template.populationHints.containers || []).map((container) => toInt(container.objectID, 0));
      if (plannedContainerIDs.length !== containerObjects.length || new Set(plannedContainerIDs).size !== containerObjects.length) {
        errors.push("every container object must be planned exactly once");
      }
    }
    if (rooms.length !== toInt(target.roomCount, -1)) errors.push("room count differs from manifest");
    if (ir.objects.length !== toInt(target.objectCount, -1)) errors.push("object count differs from manifest");
    if (ir.gates.length !== toInt(target.connectionCount, -1)) errors.push("connection count differs from manifest");
    if (ir.entityAnchors.length !== toInt(target.entityAnchorCount, -1)) errors.push("entity-anchor count differs from manifest");
    if (ir.guardCommands.length !== toInt(target.guardedObjectCount, -1)) errors.push("guard-command count differs from manifest");
    if (toInt(dungeon.factionID, 0) !== toInt(target.factionID, 0)) errors.push("factionID differs from manifest");
    if (String(ir.resolvedName || "") !== String(target.resolvedName || "")) errors.push("resolved name differs from manifest");
    // Families whose sites carry no NPCs at all (pirate relic and data
    // signatures have been unguarded since Odyssey) declare it, so an empty
    // encounter list is the expected result rather than a compile failure.
    if (encounters.length <= 0 && spec.allowNoEncounters !== true) {
      errors.push("no encounter plan was produced");
    }
    if (spec.allowNoEncounters === true && ir.entityAnchors.length > 0) {
      errors.push("family declares no encounters but the client record carries NPC anchors");
    }
    const expectedFirstTrigger = encounterMode === "timed_response" ? "visible_countdown" : "on_load";
    // A gated multi-room site can have an empty warp-in pocket, so its first
    // hostiles belong to the room behind the first gate.
    const allowedFirstTriggers = spec.roomScopedWaves === true
      ? [expectedFirstTrigger, "on_room_active"]
      : [expectedFirstTrigger];
    if (encounters.length > 0 && !allowedFirstTriggers.includes(encounters[0].trigger)) {
      errors.push(`first wave must spawn on ${allowedFirstTriggers.join(" or ")}`);
    }
    const audit = {
      ...ir.audit,
      valid: ir.audit.valid && errors.length === 0,
      errors: [...ir.audit.errors, ...errors],
      environmentPropCount: environmentProps.length,
      miningRockCount: miningRocks.length,
      controllerCount: controllers.length,
      weatherObjectCount: weatherObjects.length,
      sentryGunCount: sentryGuns.length,
      spawnAnchorObjectCount: spawnAnchorObjects.length,
      ...(exactContainers ? { containerCount: containerObjects.length } : {}),
      gateCount: ir.gates.length,
      encounterPlanCount: encounters.length,
      npcSpawnEntryCount,
      chanceWaveCount: waveModel.chanceWaveCount,
      promotedInitialWave: waveModel.promotedInitialWave,
      populationAuthority: waveModel.populationAuthority || "reconstructed",
      ...(waveModel.populationAuthority === "researched" ? {
        populationResolutionID: waveModel.populationResolutionID,
        usedEntityAnchorCount: waveModel.usedAnchorKeys.length,
        unusedEntityAnchorCount: waveModel.unusedAnchorKeys.length,
        reusedEntityAnchorCount: waveModel.reusedAnchorKeys.length,
      } : {}),
      authoredQuantity: miningRocks.reduce((sum, rock) => sum + toNumber(rock.quantity, 0), 0),
    };
    if (!audit.valid) {
      throw new Error(`Dungeon ${ir.dungeonID} failed ${LABEL} compile audit: ${audit.errors.join("; ")}`);
    }
    template.clientDungeonContent.audit = audit;
    return template;
  }

  function compileTemplate(target, inputs, options = {}) {
    const dungeonID = toInt(target.sourceDungeonID, 0);
    const dungeon = inputs.dungeonsByID.get(dungeonID);
    if (!dungeon) {
      throw new Error(`Missing dungeon ${dungeonID}`);
    }
    if (toInt(dungeon.archetypeID, 0) !== toInt(target.archetypeID, 0)) {
      throw new Error(`Dungeon ${dungeonID} archetype changed from manifest`);
    }
    const ir = compileDungeonIR(dungeon, inputs, { ...irOptions, clientBuild: options.clientBuild });
    return buildTemplate(target, ir, options);
  }

  async function compilePack(options = {}) {
    const sourceRoot = requireCoreSourceRoot(options.sourceRoot);
    const { manifest, manifestPath, targets } = readTargetManifest(options.manifestPath);
    const clientBuild = resolveClientBuild(sourceRoot, { manifestBuild: manifest.source?.clientBuild,
      clientBuild: options.clientBuild, fallbackBuild: CLIENT_BUILD });
    const inputs = await loadDungeonInputs(sourceRoot, targets.map((target) => toInt(target.sourceDungeonID, 0)), { clientBuild });
    if (options.populationCatalog != null) {
      throw new Error("Population catalogs must be provided with populationCatalogPath");
    }
    let populationCatalog = null;
    if (!populationCatalog && options.populationCatalogPath) {
      if (typeof spec.loadPopulationCatalog !== "function") {
        throw new Error(`${LABEL} compiler does not support a population catalog`);
      }
      populationCatalog = spec.loadPopulationCatalog(options.populationCatalogPath, { clientBuild });
    }
    if (populationCatalog && populationCatalog.bindingsByDungeonID instanceof Map) {
      const targetDungeonIDs = new Set(targets.map((target) => toInt(target.sourceDungeonID, 0)));
      const unappliedDungeonIDs = [...populationCatalog.bindingsByDungeonID.keys()]
        .filter((dungeonID) => !targetDungeonIDs.has(toInt(dungeonID, 0)))
        .sort((left, right) => left - right);
      if (unappliedDungeonIDs.length > 0) {
        throw new Error(
          `Population catalog has ${unappliedDungeonIDs.length} binding(s) outside the target manifest: ` +
          unappliedDungeonIDs.join(", "),
        );
      }
    }
    const templatesByID = {};
    const auditsByTemplateID = {};
    for (const target of targets) {
      const template = compileTemplate(target, inputs, {
        clientBuild,
        populationCatalog,
        populationCatalogAccessToken,
      });
      templatesByID[template.templateID] = template;
      auditsByTemplateID[template.templateID] = template.clientDungeonContent.audit;
    }
    const audits = Object.values(auditsByTemplateID);
    const appliedPopulationTemplateCount = audits.filter(
      (audit) => audit.populationAuthority === "researched",
    ).length;
    if (populationCatalog && appliedPopulationTemplateCount <= 0) {
      throw new Error("Population catalog did not apply to any target template");
    }
    const sum = (key) => audits.reduce((total, audit) => total + toNumber(audit[key], 0), 0);
    const manifestBytes = fs.readFileSync(manifestPath);
    const reconstruction = spec.reconstruction == null
      ? {
          compositionSpecVersion: composition.VERSION,
          sources: composition.SOURCES,
          assumptions: composition.ASSUMPTIONS,
          chanceGroupMinNpcGroupingID: composition.CHANCE_GROUP_MIN_NPC_GROUPING_ID,
          chanceGroupSpawnChance: composition.CHANCE_GROUP_SPAWN_CHANCE,
        }
      : clone(spec.reconstruction);
    return {
      version: 1,
      schema: OVERLAY_SCHEMA,
      family: FAMILY,
      source: await buildOverlaySourceManifest(sourceRoot, { ...options, clientBuild }),
      targetManifest: {
        schema: manifest.schema,
        family: manifest.family,
        packID: manifest.packID,
        sourcePath: path.relative(path.dirname(path.dirname(__dirname)), manifestPath).replace(/\\/g, "/"),
        targetCount: targets.length,
        clientBuild,
        sha256: crypto.createHash("sha256").update(manifestBytes).digest("hex"),
      },
      reconstruction,
      ...(populationCatalog ? {
        populationCatalog: {
          schema: populationCatalog.catalog && populationCatalog.catalog.schema || null,
          catalogID: populationCatalog.catalog && populationCatalog.catalog.catalogID || null,
          catalogVersion: populationCatalog.catalog && populationCatalog.catalog.catalogVersion || null,
          clientBuild: populationCatalog.catalog && populationCatalog.catalog.clientBuild || null,
          sha256: populationCatalog.canonicalSha256 || populationCatalog.sha256 || null,
          bindingCount: populationCatalog.bindingsByDungeonID instanceof Map
            ? populationCatalog.bindingsByDungeonID.size
            : null,
          appliedTemplateCount: appliedPopulationTemplateCount,
        },
      } : {}),
      counts: {
        templateCount: targets.length,
        sourceObjectCount: sum("sourceObjectCount"),
        roomCount: sum("roomCount"),
        connectionCount: sum("connectionCount"),
        entityAnchorCount: sum("entityAnchorCount"),
        initialEntityAnchorCount: sum("initialEntityAnchorCount"),
        deferredEntityAnchorCount: sum("deferredEntityAnchorCount"),
        guardCommandCount: sum("guardCommandCount"),
        triggerCount: sum("triggerCount"),
        environmentPropCount: sum("environmentPropCount"),
        miningRockCount: sum("miningRockCount"),
        controllerCount: sum("controllerCount"),
        weatherObjectCount: sum("weatherObjectCount"),
        sentryGunCount: sum("sentryGunCount"),
        spawnAnchorObjectCount: sum("spawnAnchorObjectCount"),
        ...(exactContainers ? { containerCount: sum("containerCount") } : {}),
        gateCount: sum("gateCount"),
        encounterPlanCount: sum("encounterPlanCount"),
        npcSpawnEntryCount: sum("npcSpawnEntryCount"),
        chanceWaveCount: sum("chanceWaveCount"),
        promotedInitialWaveCount: audits.filter((audit) => audit.promotedInitialWave).length,
        researchedPopulationTemplateCount: appliedPopulationTemplateCount,
        fallbackReconstructedTemplateCount: audits.filter((audit) => audit.populationAuthority !== "researched").length,
        unsupportedSemanticCount: sum("unsupportedSemanticCount"),
        authoredQuantity: sum("authoredQuantity"),
      },
      unsupportedSemantics: summarizeUnsupportedSemantics(templatesByID),
      auditsByTemplateID,
      templatesByID,
    };
  }

  function auditPack(pack, options = {}) {
    const errors = [];
    if (!pack || pack.schema !== OVERLAY_SCHEMA) {
      errors.push("unsupported or missing client-content schema");
    }
    if (pack && pack.family !== FAMILY) {
      errors.push(`overlay family is not ${FAMILY}`);
    }
    const clientBuild = pack && pack.source && pack.source.clientBuild;
    if (!Number.isSafeInteger(clientBuild) || clientBuild <= 0) {
      errors.push("missing or invalid client build");
    }
    if (options.clientBuild != null && options.clientBuild !== clientBuild) {
      errors.push(`expected client build ${options.clientBuild}`);
    }
    if (pack?.targetManifest?.clientBuild !== clientBuild) {
      errors.push("target manifest client build differs from source");
    }
    const templates = Object.values(pack && pack.templatesByID || {});
    if (templates.length !== toInt(pack && pack.counts && pack.counts.templateCount, -1)) {
      errors.push("template count does not match pack counts");
    }
    for (const template of templates) {
      const templateID = template && template.templateID || "unknown";
      const storedAudit = template && template.clientDungeonContent && template.clientDungeonContent.audit;
      if (template?.clientDungeonContent?.clientBuild !== clientBuild || template?.provenance?.clientBuild !== clientBuild) {
        errors.push(`${templateID} client build differs from source`);
      }
      if (!storedAudit || storedAudit.valid !== true) {
        errors.push(`${templateID} has no valid compile audit`);
      }
      errors.push(...auditEncounterGraph(template && template.populationHints && template.populationHints.encounters)
        .map((error) => `${templateID}: ${error}`));
      if (!template || template.spawnFamilyKey !== FAMILY || template.siteFamily !== SITE_FAMILY || !acceptedSiteKinds.has(template.siteKind)) {
        errors.push(`${templateID} crossed the ${LABEL} boundary`);
      }
    }
    return {
      valid: errors.length === 0,
      errors,
      counts: pack && pack.counts || {},
    };
  }

  // Writes the smallest lossless input subset that compiles the given dungeons,
  // so CI can run the compiler without the 2 GiB extraction.
  async function writeFixture(options = {}) {
    const sourceRoot = requireCoreSourceRoot(options.sourceRoot);
    const dungeonIDs = [...new Set((options.dungeonIDs || []).map((entry) => toInt(entry, 0)).filter((entry) => entry > 0))]
      .sort((left, right) => left - right);
    if (dungeonIDs.length <= 0) {
      throw new Error("At least one dungeon ID is required");
    }
    const inputs = await loadDungeonInputs(sourceRoot, dungeonIDs, options);
    const outputRoot = path.resolve(options.outputRoot);
    fs.mkdirSync(outputRoot, { recursive: true });
    const keyOf = (row) => toInt(row && row._key, 0);
    const rowsByFile = {
      "dungeons.jsonl": [...inputs.dungeonsByID.values()],
      "types.jsonl": [...inputs.typesByID.values()],
      "groups.jsonl": [...inputs.groupsByID.values()],
      "categories.jsonl": [...inputs.categoriesByID.values()],
      "archetypes.jsonl": [...inputs.archetypesByID.values()],
      "localization_fsd_en-us.jsonl": [...inputs.localizationByID.values()],
      [COMPANION_FILES.dungeonObjectives]: [...inputs.dungeonObjectivesByID.values()],
      [COMPANION_FILES.objectiveChains]: [...inputs.objectiveChainsByID.values()],
      [COMPANION_FILES.objectiveTypes]: [...inputs.objectiveTypesByID.values()],
      [COMPANION_FILES.objectiveTaskTypes]: [...inputs.objectiveTaskTypesByID.values()],
      [COMPANION_FILES.nodeGraphs]: [...inputs.nodeGraphsByID.values()],
      [COMPANION_FILES.nodeTypes]: [...inputs.nodeTypesByID.values()],
      [COMPANION_FILES.typeLists]: [...inputs.typeListsByID.values()],
      [COMPANION_FILES.asteroidCounts]: [...inputs.asteroidCountsByDungeonID.values()],
      [COMPANION_FILES.environmentTemplates]: [...inputs.environmentTemplatesByDungeonID.values()],
    };
    const written = [];
    for (const [fileName, rows] of Object.entries(rowsByFile)) {
      const body = rows
        .sort((left, right) => (keyOf(left) || toInt(left.dungeonID, 0)) - (keyOf(right) || toInt(right.dungeonID, 0)))
        .map((row) => JSON.stringify(row))
        .join("\n");
      fs.writeFileSync(path.join(outputRoot, fileName), body ? `${body}\n` : "", "utf8");
      written.push(fileName);
    }
    const manifest = {
      version: 1,
      family: FAMILY,
      sourceClientBuild: inputs.clientBuild,
      dungeonIDs,
      sourceRootFiles: await buildOverlaySourceManifest(sourceRoot, options),
      fixtureFiles: {
        provider: "Installed EVE client",
        clientBuild: inputs.clientBuild,
        files: await dungeonCompiler.buildSourceFileManifest(outputRoot, written, options),
      },
    };
    fs.writeFileSync(path.join(outputRoot, "fixture-manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
    return manifest;
  }

  return {
    FAMILY,
    SITE_FAMILY,
    SITE_KIND,
    LABEL,
    composition,
    shipRole,
    encounterMode,
    auditPack,
    buildEncounterPlans,
    buildTemplate,
    buildWaveModel,
    compilePack,
    compileTemplate,
    readTargetManifest,
    writeFixture,
  };
}

module.exports = {
  CLIENT_LAYOUT_FINGERPRINT_SCHEMA,
  DEFAULT_SPREAD_METERS,
  ENCOUNTER_MODES,
  MANIFEST_SCHEMA,
  OVERLAY_SCHEMA,
  RECONSTRUCTED_ASTEROID_QUANTITY,
  buildEnvironmentProp,
  buildClientLayoutFingerprint,
  buildClientLayoutFingerprintPayload,
  buildMiningRock,
  buildSentryEntry,
  createAnomalyPackCompiler,
  requireCoreSourceRoot,
};
