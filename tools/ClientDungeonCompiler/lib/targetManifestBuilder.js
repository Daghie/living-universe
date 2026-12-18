"use strict";

// Shared builder for reviewed client-dungeon target manifests.
//
// A family spec (build-combat-anomaly-target-manifest.js,
// build-drone-anomaly-target-manifest.js) supplies the content boundary; this
// module does the evidence work the same way for every family: a record is a
// target only when its resolved en-us name is one of the reviewed tier names,
// its archetype is the combat-anomaly archetype, its client factionID agrees
// with the name, it is not referenced by any mission, it is not part of the
// reviewed resource manifest, and it is not a "Mission Specific" archetype.
// Every archetype-24 record that is not a target is listed with the reason it
// was left out, and every other record is accounted for by archetype so nothing
// is silent. The build fails when the source drifts from the reviewed counts.

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { missingClientSdeRootMessage, resolveClientSdeRoot, resolveClientBuild } = require("./clientSdeRoot");

const repoRoot = path.resolve(__dirname, "../../..");

const CLIENT_BUILD = 3475087;
const COMBAT_ANOMALY_ARCHETYPE_ID = 24;
const MISSION_SPECIFIC_ARCHETYPE_IDS = Object.freeze([20, 21]);
const COSMIC_ANOMALY_ENTRY_TYPE_ID = 28356;
const MANIFESTS_ROOT = path.join(repoRoot, "tools", "ClientDungeonCompiler", "manifests");
const RESOURCE_MANIFEST_PATH = path.join(MANIFESTS_ROOT, "resource-dungeons-3475087.json");
const EXPECTED_SOURCE_DUNGEON_COUNT = 5502;
const EXPECTED_MISSION_DUNGEON_COUNT = 1460;

const REQUIRED_SOURCE_FILES = Object.freeze([
  "archetypes.jsonl",
  "dungeons.jsonl",
  "localization_fsd_en-us.jsonl",
  "missions.jsonl",
  "objectives.jsonl",
  "types.jsonl",
  "groups.jsonl",
  "categories.jsonl",
  "typelist.jsonl",
  "dungeonobjectives.jsonl",
  "objectivechains.jsonl",
  "objectivetypes.jsonl",
  "objectivetasktypes.jsonl",
]);

async function scanJsonl(filePath, visitor) {
  const input = fs.createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber += 1;
    if (!line.trim()) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      throw new Error(`${filePath}:${lineNumber}: ${error.message}`);
    }
    await visitor(record, lineNumber);
  }
}

// The localization stream carries a handful of rows that are not valid JSON
// (unterminated strings in unrelated text). Only the requested keys are parsed,
// and a requested key that fails to parse is a hard error.
async function readSelectedLocalization(filePath, wantedIDs) {
  const rows = new Map();
  const input = fs.createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber += 1;
    const keyMatch = line.match(/"_key"\s*:\s*(-?\d+)/);
    if (!keyMatch || !wantedIDs.has(Number(keyMatch[1]))) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      throw new Error(`${filePath}:${lineNumber}: requested localization row: ${error.message}`);
    }
    if (typeof record.text === "string") {
      rows.set(toInt(record._key, 0), record.text.replace(/^﻿/, "").trim());
    }
  }
  return rows;
}

async function hashFile(filePath) {
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = fs.createReadStream(filePath);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", reject);
    input.on("end", resolve);
  });
  return hash.digest("hex");
}

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function sortedUniqueInts(values) {
  return [...new Set((values || []).map((value) => toInt(value, 0)).filter((value) => value > 0))]
    .sort((left, right) => left - right);
}

// Walks any JSON value and returns every positive integer stored under a key
// named dungeonID/dungeonIDs, at any depth. Missions reference dungeons through
// killMission.dungeonID today, but nested shapes must not slip past this.
function collectDungeonReferences(value, out = []) {
  if (Array.isArray(value)) {
    for (const entry of value) {
      collectDungeonReferences(entry, out);
    }
    return out;
  }
  if (value && typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (/^dungeonIDs?$/i.test(key)) {
        for (const candidate of Array.isArray(child) ? child : [child]) {
          if (Number.isInteger(candidate) && candidate > 0) {
            out.push(candidate);
          }
        }
      }
      collectDungeonReferences(child, out);
    }
  }
  return out;
}

function dungeonStats(dungeon) {
  const stats = {
    roomCount: 0,
    objectCount: 0,
    connectionCount: Array.isArray(dungeon.connections) ? dungeon.connections.length : 0,
    entityAnchorCount: 0,
    initialEntityAnchorCount: 0,
    deferredEntityAnchorCount: 0,
    guardedObjectCount: 0,
    objectTriggerSpawnObjectCount: 0,
    spawnerObjectCount: 0,
    roomMessageCount: 0,
    distinctNpcGroupingIDs: new Set(),
  };
  for (const room of Object.values(dungeon.rooms || {})) {
    stats.roomCount += 1;
    if (room.messageTextID || room.messageHeaderID) {
      stats.roomMessageCount += 1;
    }
    for (const object of Object.values(room.objects || {})) {
      stats.objectCount += 1;
      if (object.guardCommand) {
        stats.guardedObjectCount += 1;
        if (toInt(object.guardCommand.objectTriggerSpawn, 0) === 1) {
          stats.objectTriggerSpawnObjectCount += 1;
        }
      }
      const entities = Object.values(object.entities || {});
      if (entities.length > 0) {
        stats.spawnerObjectCount += 1;
      }
      for (const entity of entities) {
        stats.entityAnchorCount += 1;
        if (toInt(entity.triggerSpawn, 0) === 1) {
          stats.deferredEntityAnchorCount += 1;
        } else {
          stats.initialEntityAnchorCount += 1;
        }
        stats.distinctNpcGroupingIDs.add(toInt(entity.npcGroupingID, 0));
      }
    }
  }
  return {
    ...stats,
    distinctNpcGroupingIDCount: stats.distinctNpcGroupingIDs.size,
    distinctNpcGroupingIDs: undefined,
  };
}

function readResourceManifestIDs(resourceManifestPath, provided) {
  if (!provided && (!resourceManifestPath || !fs.existsSync(resourceManifestPath))) {
    throw new Error(`Resource manifest is required for exclusion but does not exist: ${resourceManifestPath}`);
  }
  const manifest = provided || JSON.parse(fs.readFileSync(resourceManifestPath, "utf8"));
  if (manifest.schema !== "evejs.client-resource-dungeon-target-manifest.v1" ||
      !Number.isSafeInteger(manifest.source?.clientBuild) || manifest.source.clientBuild <= 0) {
    throw new Error("Resource exclusion manifest needs its schema and client build; regenerate from the matching client records");
  }
  const selected = Array.isArray(manifest.targets) ? manifest.targets.map(target => target.sourceDungeonID) : [];
  if (!selected.length || selected.some(id => !Number.isSafeInteger(id) || id <= 0) ||
      new Set(selected).size !== selected.length) {
    throw new Error("Resource exclusion manifest has invalid or duplicate target IDs");
  }
  const ids = sortedUniqueInts(selected);
  return { ids, schema: manifest.schema, clientBuild: manifest.source.clientBuild,
    sha256: crypto.createHash("sha256").update(JSON.stringify(manifest)).digest("hex") };
}

function classifyByRules(name, rules, fallbackCategory) {
  for (const rule of rules) {
    if (rule.names && rule.names.has(name)) {
      return rule.category;
    }
    if (rule.pattern && rule.pattern.test(name)) {
      return rule.category;
    }
  }
  return fallbackCategory;
}

function serializeManifest(manifest) {
  return `${JSON.stringify(manifest, null, 2)}\n`;
}

/**
 * spec:
 *   FAMILY, PACK_ID, SITE_FAMILY, SITE_KIND
 *   archetypeID (default 24, the combat-anomaly archetype), archetypeLabel
 *   DEFAULT_OUTPUT, distributionTarget, scriptPath (for help text)
 *   EXPECTED_TARGET_COUNT, countGroupField, summaryCountKey, expectedCountsByGroup
 *   buildTargetNameIndex() -> Map<name, evidence{factionKey, variant, tier, expectedDifficulty, ...}>
 *   factionMismatchReason(dungeon, evidence) -> string | null
 *   entryTypeID (default 28356, the cosmic anomaly beacon) or null to skip the check
 *   exclusionRules: [{ category, pattern } | { category, names: Set }]
 *   unclassifiedCategory, excludedReason
 *   buildScope(archetypesByID) -> object
 */
function createTargetManifestBuilder(spec) {
  for (const key of ["FAMILY", "PACK_ID", "SITE_FAMILY", "SITE_KIND", "DEFAULT_OUTPUT", "distributionTarget",
    "EXPECTED_TARGET_COUNT", "countGroupField", "summaryCountKey", "expectedCountsByGroup", "buildTargetNameIndex",
    "factionMismatchReason", "exclusionRules", "unclassifiedCategory", "excludedReason", "buildScope"]) {
    if (spec[key] === undefined || spec[key] === null) {
      throw new Error(`Target manifest spec is missing ${key}`);
    }
  }
  // A family may span several archetypes (Sleeper data sites are archetype 45
  // with one archetype-24 record) and accept several entry beacons.
  const archetypeIDs = Array.isArray(spec.archetypeIDs) && spec.archetypeIDs.length > 0
    ? sortedUniqueInts(spec.archetypeIDs)
    : [toInt(spec.archetypeID, COMBAT_ANOMALY_ARCHETYPE_ID)];
  const archetypeID = archetypeIDs[0];
  const archetypeLabel = String(spec.archetypeLabel || (archetypeID === COMBAT_ANOMALY_ARCHETYPE_ID ? "combat-anomaly" : `archetype-${archetypeID}`));
  const expectedEntryTypeID = spec.entryTypeID === null ? null : toInt(spec.entryTypeID, COSMIC_ANOMALY_ENTRY_TYPE_ID);
  const expectedEntryTypeIDs = expectedEntryTypeID === null
    ? null
    : (Array.isArray(spec.entryTypeIDs) && spec.entryTypeIDs.length > 0 ? sortedUniqueInts(spec.entryTypeIDs) : [expectedEntryTypeID]);

  function parseArgs(argv) {
    const args = {};
    for (let index = 0; index < argv.length; index += 1) {
      const token = argv[index];
      if (token === "--client-sde-root" || token === "--source-root") {
        args.sourceRoot = argv[++index];
      } else if (token === "--output") {
        args.output = argv[++index];
      } else if (token === "--resource-manifest") {
        args.resourceManifestPath = argv[++index];
      } else if (token === "--check") {
        args.check = true;
      } else if (token === "--help" || token === "-h") {
        args.help = true;
      } else {
        throw new Error(`Unknown argument: ${token}`);
      }
    }
    // Null when unset, so tests can call parseArgs([]) to decide whether to skip.
    args.sourceRoot = resolveClientSdeRoot(args.sourceRoot);
    const build = args.sourceRoot ? resolveClientBuild(args.sourceRoot, { fallbackBuild: CLIENT_BUILD }) : CLIENT_BUILD;
    args.clientBuild = build;
    args.output = path.resolve(args.output || path.join(path.dirname(spec.DEFAULT_OUTPUT),
      path.basename(spec.DEFAULT_OUTPUT).replace(String(CLIENT_BUILD), String(build))));
    args.resourceManifestPath = args.resourceManifestPath ? path.resolve(args.resourceManifestPath)
      : build === CLIENT_BUILD ? RESOURCE_MANIFEST_PATH : null;
    return args;
  }

  function printHelp() {
    process.stdout.write([
      "Usage:",
      `  node ${spec.scriptPath || "tools/ClientDungeonCompiler/build-target-manifest.js"} [--source-root PATH] [--output PATH] [--check]`,
      "",
      `Builds the reviewed ${spec.FAMILY} target manifest for the selected client records build.`,
      "--check rebuilds in memory and fails if the committed manifest differs.",
      "It does not compile, install, or modify dungeon content.",
      "",
    ].join("\n"));
  }

  function classifyExcludedName(name) {
    return classifyByRules(name, spec.exclusionRules, spec.unclassifiedCategory);
  }

  async function buildManifest(options) {
    const { sourceRoot } = options;
    if (!sourceRoot) throw new Error(missingClientSdeRootMessage("--source-root"));
    const clientBuild = resolveClientBuild(sourceRoot, { clientBuild: options.clientBuild, fallbackBuild: CLIENT_BUILD });
    for (const fileName of REQUIRED_SOURCE_FILES) {
      const filePath = path.join(sourceRoot, fileName);
      if (!fs.existsSync(filePath)) {
        throw new Error(`Missing required client source file: ${filePath}`);
      }
    }
    const resourceManifestPath = options.resourceManifestPath ||
      (!options.resourceManifest && clientBuild === CLIENT_BUILD ? RESOURCE_MANIFEST_PATH : null);
    const provided = options.resourceManifest || (!resourceManifestPath
      ? await require("../build-resource-target-manifest").buildManifest(sourceRoot, { discoverCounts: true }) : null);
    const resourceManifest = readResourceManifestIDs(resourceManifestPath, provided);
    resolveClientBuild(sourceRoot, { manifestBuild: resourceManifest.clientBuild, clientBuild, fallbackBuild: CLIENT_BUILD });
    const resourceIDs = new Set(resourceManifest.ids);

    const missionReferences = [];
    let missionCount = 0;
    await scanJsonl(path.join(sourceRoot, "missions.jsonl"), (mission) => {
      missionCount += 1;
      collectDungeonReferences(mission, missionReferences);
    });
    const objectiveReferences = [];
    await scanJsonl(path.join(sourceRoot, "objectives.jsonl"), (objective) => {
      collectDungeonReferences(objective, objectiveReferences);
    });
    const missionDungeonIDs = new Set(sortedUniqueInts(missionReferences));
    const objectiveDungeonIDs = new Set(sortedUniqueInts(objectiveReferences));
    if (clientBuild === CLIENT_BUILD && missionDungeonIDs.size !== EXPECTED_MISSION_DUNGEON_COUNT) {
      throw new Error(`Expected ${EXPECTED_MISSION_DUNGEON_COUNT} unique mission dungeon IDs, found ${missionDungeonIDs.size}`);
    }

    const archetypesByID = new Map();
    await scanJsonl(path.join(sourceRoot, "archetypes.jsonl"), (archetype) => {
      archetypesByID.set(toInt(archetype._key, 0), archetype);
    });

    const dungeons = [];
    const localizationIDs = new Set();
    await scanJsonl(path.join(sourceRoot, "dungeons.jsonl"), (dungeon) => {
      dungeons.push(dungeon);
      if (dungeon.dungeonNameID != null) {
        localizationIDs.add(toInt(dungeon.dungeonNameID, 0));
      }
    });
    if (clientBuild === CLIENT_BUILD && dungeons.length !== EXPECTED_SOURCE_DUNGEON_COUNT) {
      throw new Error(`Expected ${EXPECTED_SOURCE_DUNGEON_COUNT} dungeon records, found ${dungeons.length}`);
    }
    const dungeonIDs = dungeons.map(row => row._key ?? row.dungeonID);
    if (!missionCount || !dungeonIDs.length || dungeonIDs.some(id => !Number.isSafeInteger(id) || id <= 0) ||
        new Set(dungeonIDs).size !== dungeonIDs.length) {
      throw new Error("Client records need a nonempty mission catalogue and unique positive dungeon IDs");
    }
    const namesByID = await readSelectedLocalization(
      path.join(sourceRoot, "localization_fsd_en-us.jsonl"),
      localizationIDs,
    );

    const targetNames = spec.buildTargetNameIndex();
    const targets = [];
    const excludedInArchetype = [];
    const excludedByArchetype = {};
    const excluded = [];
    const quarantined = [];
    const nameMatchesOutsideArchetype = [];

    for (const dungeon of dungeons.sort((left, right) => toInt(left._key ?? left.dungeonID, 0) - toInt(right._key ?? right.dungeonID, 0))) {
      const sourceDungeonID = toInt(dungeon._key ?? dungeon.dungeonID, 0);
      const dungeonArchetypeID = toInt(dungeon.archetypeID, 0);
      const resolvedName = namesByID.get(toInt(dungeon.dungeonNameID, 0)) || "";
      const evidence = typeof spec.resolveTargetEvidence === "function"
        ? (spec.resolveTargetEvidence({
          dungeon,
          sourceDungeonID,
          resolvedName,
          targetNames,
        }) || null)
        : (targetNames.get(resolvedName) || null);
      const inMissions = missionDungeonIDs.has(sourceDungeonID) || objectiveDungeonIDs.has(sourceDungeonID);
      const inResources = resourceIDs.has(sourceDungeonID);

      if (!archetypeIDs.includes(dungeonArchetypeID)) {
        if (evidence) {
          nameMatchesOutsideArchetype.push({ sourceDungeonID, resolvedName, archetypeID: dungeonArchetypeID });
        }
        const key = String(dungeonArchetypeID);
        excludedByArchetype[key] = excludedByArchetype[key] || {
          archetypeID: dungeonArchetypeID,
          archetypeLocation: String(archetypesByID.get(dungeonArchetypeID) && archetypesByID.get(dungeonArchetypeID).location || ""),
          missionSpecific: MISSION_SPECIFIC_ARCHETYPE_IDS.includes(dungeonArchetypeID),
          reason: MISSION_SPECIFIC_ARCHETYPE_IDS.includes(dungeonArchetypeID)
            ? "Mission Specific archetype"
            : `not the ${archetypeLabel} archetype`,
          sourceDungeonIDs: [],
        };
        excludedByArchetype[key].sourceDungeonIDs.push(sourceDungeonID);
        if (spec.detailedExclusions === true) {
          excluded.push({
            sourceDungeonID,
            resolvedName: resolvedName || `<dungeonNameID ${toInt(dungeon.dungeonNameID, 0)}>`,
            dungeonNameID: toInt(dungeon.dungeonNameID, 0),
            archetypeID: dungeonArchetypeID,
            inferredSiteKind: MISSION_SPECIFIC_ARCHETYPE_IDS.includes(dungeonArchetypeID)
              ? "mission"
              : `archetype_${dungeonArchetypeID}`,
            factionID: toInt(dungeon.factionID, 0) || null,
            difficulty: toInt(dungeon.difficulty, 0),
            objectivesID: dungeon.objectivesID != null ? toInt(dungeon.objectivesID, 0) : null,
            referencedByMissions: inMissions,
            inResourceManifest: inResources,
            ...dungeonStats(dungeon),
            classificationConfidence: "exact_archetype_exclusion",
            status: "excluded",
            reason: excludedByArchetype[key].reason,
          });
        }
        continue;
      }

      if (!evidence) {
        const category = classifyExcludedName(resolvedName);
        const exclusion = {
          sourceDungeonID,
          resolvedName: resolvedName || `<dungeonNameID ${toInt(dungeon.dungeonNameID, 0)}>`,
          dungeonNameID: toInt(dungeon.dungeonNameID, 0),
          archetypeID: dungeonArchetypeID,
          inferredSiteKind: spec.SITE_KIND,
          factionID: toInt(dungeon.factionID, 0) || null,
          difficulty: toInt(dungeon.difficulty, 0),
          objectivesID: dungeon.objectivesID != null ? toInt(dungeon.objectivesID, 0) : null,
          referencedByMissions: inMissions,
          inResourceManifest: inResources,
          ...dungeonStats(dungeon),
          category,
          classificationConfidence: category === spec.unclassifiedCategory ? "low" : "reviewed_rule",
          status: "excluded",
          reason: typeof spec.excludedReason === "function"
            ? spec.excludedReason({ dungeon, sourceDungeonID, resolvedName, category, inMissions, inResources })
            : spec.excludedReason,
        };
        excludedInArchetype.push(exclusion);
        if (spec.detailedExclusions === true) {
          excluded.push(exclusion);
        }
        continue;
      }

      // Name matched. Every remaining rule must also hold, or the record is
      // quarantined with the exact reason rather than dropped quietly.
      const stats = dungeonStats(dungeon);
      const quarantineReasons = [];
      if (inMissions) {
        quarantineReasons.push("referenced by missions.jsonl/objectives.jsonl");
      }
      if (inResources) {
        quarantineReasons.push("listed in the reviewed resource manifest");
      }
      const factionMismatch = spec.factionMismatchReason(dungeon, evidence);
      if (factionMismatch) {
        quarantineReasons.push(factionMismatch);
      }
      if (expectedEntryTypeIDs !== null && !expectedEntryTypeIDs.includes(toInt(dungeon.entryTypeID, 0))) {
        quarantineReasons.push(`entryTypeID ${toInt(dungeon.entryTypeID, 0)} is not the expected entry beacon ${expectedEntryTypeIDs.join("/")}`);
      }
      if (stats.roomCount <= 0 || stats.objectCount <= 0) {
        quarantineReasons.push("record has no rooms or objects");
      }
      // Families whose sites hold no NPCs at all (pirate relic and data
      // signatures since Odyssey) declare it, and an anchor is then the
      // surprise rather than the absence of one.
      if (spec.requireEntityAnchors === false) {
        if (stats.entityAnchorCount > 0) {
          quarantineReasons.push(`record carries ${stats.entityAnchorCount} NPC entity anchor(s) but this family has none`);
        }
      } else if (stats.entityAnchorCount <= 0) {
        quarantineReasons.push("record has no NPC entity anchors");
      }
      const entryObject = Object.values(dungeon.rooms || {})
        .flatMap((room) => Object.values(room.objects || {}))
        .find((object) => toInt(object.objectID, 0) === toInt(dungeon.entryObjectID, 0));
      if (!entryObject) {
        quarantineReasons.push("entryObjectID does not resolve to a room object");
      }
      const record = {
        templateID: `client-dungeon:${sourceDungeonID}`,
        sourceDungeonID,
        resolvedName,
        dungeonNameID: toInt(dungeon.dungeonNameID, 0),
        descriptionID: dungeon.descriptionID != null ? toInt(dungeon.descriptionID, 0) : null,
        archetypeID: dungeonArchetypeID,
        factionID: toInt(dungeon.factionID, 0),
        factionKey: evidence.factionKey,
        siteTier: evidence.tier,
        siteVariant: evidence.variant,
        difficulty: toInt(dungeon.difficulty, 0),
        expectedDifficulty: evidence.expectedDifficulty,
        difficultyMatchesTier: toInt(dungeon.difficulty, 0) === evidence.expectedDifficulty,
        siteFamily: spec.SITE_FAMILY,
        siteKind: spec.SITE_KIND,
        spawnFamilyKey: spec.FAMILY,
        entryObjectID: toInt(dungeon.entryObjectID, 0),
        entryTypeID: toInt(dungeon.entryTypeID, 0),
        objectivesID: dungeon.objectivesID != null ? toInt(dungeon.objectivesID, 0) : null,
        useDefaultSpaceMusic: toInt(dungeon.useDefaultSpaceMusic, 0),
        ...stats,
        allInitialAnchorsDeferred: stats.entityAnchorCount > 0 && stats.initialEntityAnchorCount === 0,
        ...(typeof spec.extraTargetFields === "function" ? spec.extraTargetFields(dungeon, evidence, stats) : {}),
        classificationConfidence: "exact_name_and_faction",
        status: quarantineReasons.length > 0 ? "quarantined" : "included",
        mergeExistingRegardlessOfPriority: true,
      };
      if (quarantineReasons.length > 0) {
        quarantined.push({ ...record, reasons: quarantineReasons });
        continue;
      }
      targets.push(record);
    }

    // Some site names carry two client records (an original and a later copy).
    // A family may declare that the lower dungeon ID is the canonical one; the
    // rest are quarantined with the reason rather than doubling the name.
    if (spec.dedupeByResolvedName === true) {
      const byName = new Map();
      for (const target of targets) {
        byName.set(target.resolvedName, [...(byName.get(target.resolvedName) || []), target]);
      }
      const kept = [];
      for (const [, list] of byName) {
        const ordered = [...list].sort((left, right) => left.sourceDungeonID - right.sourceDungeonID);
        kept.push(ordered[0]);
        for (const duplicate of ordered.slice(1)) {
          quarantined.push({
            ...duplicate,
            status: "quarantined",
            reasons: [
              `duplicate client record for "${duplicate.resolvedName}"; dungeon ${ordered[0].sourceDungeonID} is taken as the canonical copy`,
            ],
          });
        }
      }
      targets.length = 0;
      targets.push(...kept.sort((left, right) => left.sourceDungeonID - right.sourceDungeonID));
    }

    const targetCountByGroup = {};
    for (const target of targets) {
      const group = target[spec.countGroupField];
      targetCountByGroup[group] = (targetCountByGroup[group] || 0) + 1;
    }
    if (targets.length !== spec.EXPECTED_TARGET_COUNT) {
      throw new Error(`Expected ${spec.EXPECTED_TARGET_COUNT} ${spec.FAMILY} targets, found ${targets.length} (quarantined ${quarantined.length})`);
    }
    for (const [group, expected] of Object.entries(spec.expectedCountsByGroup)) {
      if ((targetCountByGroup[group] || 0) !== expected) {
        throw new Error(`Expected ${expected} ${group} targets, found ${targetCountByGroup[group] || 0}`);
      }
    }
    if (nameMatchesOutsideArchetype.length > 0) {
      throw new Error(`Reviewed tier names matched outside archetype ${archetypeIDs.join("/")}: ${JSON.stringify(nameMatchesOutsideArchetype)}`);
    }
    const unclassified = excludedInArchetype
      .filter((entry) => entry.category === spec.unclassifiedCategory);

    const sourceFiles = {};
    for (const fileName of REQUIRED_SOURCE_FILES) {
      const filePath = path.join(sourceRoot, fileName);
      sourceFiles[fileName] = {
        bytes: fs.statSync(filePath).size,
        sha256: await hashFile(filePath),
      };
    }
    for (const list of Object.values(excludedByArchetype)) {
      list.sourceDungeonIDs.sort((left, right) => left - right);
      list.count = list.sourceDungeonIDs.length;
    }

    const tierSummaries = {};
    for (const target of targets) {
      const key = `${target.siteVariant}:${target.siteTier}`;
      tierSummaries[key] = tierSummaries[key] || { variant: target.siteVariant, tier: target.siteTier, count: 0, difficulties: {} };
      tierSummaries[key].count += 1;
      tierSummaries[key].difficulties[String(target.difficulty)] = (tierSummaries[key].difficulties[String(target.difficulty)] || 0) + 1;
    }

    return {
      schema: "evejs.client-dungeon-target-manifest.v1",
      version: 1,
      family: spec.FAMILY,
      packID: spec.PACK_ID,
      source: {
        provider: "Installed EVE client",
        clientBuild,
        sourceFiles,
        dungeonRecordCount: dungeons.length,
        missionRecordCount: missionCount,
        missionDungeonIDCount: missionDungeonIDs.size,
        resourceManifest: {
          path: resourceManifestPath ? path.relative(repoRoot, resourceManifestPath).replace(/\\/g, "/")
            : "generated_from_matching_client_records",
          schema: resourceManifest.schema,
          targetCount: resourceManifest.ids.length,
          ...(clientBuild !== CLIENT_BUILD ? { clientBuild: resourceManifest.clientBuild, sha256: resourceManifest.sha256 } : {}),
        },
      },
      authorityPolicy: {
        clientDerivedContentIsAuthoritative: true,
        packReplacesExistingTemplates: true,
        overwriteExistingTemplates: false,
        mergeExistingRegardlessOfPriority: true,
        preserveExistingFieldsAbsentFromClientPack: false,
        overlayArraysReplaceExistingArrays: true,
        endUsersRunExtractionOrCompiler: false,
        distributionTarget: spec.distributionTarget.replace(String(CLIENT_BUILD), String(clientBuild)),
        spawnFamilyOwnedByPack: spec.FAMILY,
      },
      scope: spec.buildScope(archetypesByID),
      summary: {
        targetCount: targets.length,
        [spec.summaryCountKey]: targetCountByGroup,
        tierSummaries,
        quarantinedCount: quarantined.length,
        excludedInArchetypeCount: excludedInArchetype.length,
        excludedInArchetypeByCategory: excludedInArchetype.reduce((counts, entry) => {
          counts[entry.category] = (counts[entry.category] || 0) + 1;
          return counts;
        }, {}),
        unclassifiedInArchetypeCount: unclassified.length,
        excludedByOtherArchetypeCount: Object.values(excludedByArchetype)
          .reduce((sum, entry) => sum + entry.count, 0),
        allDeferredAnchorSiteCount: targets.filter((target) => target.allInitialAnchorsDeferred).length,
        difficultyMismatchCount: targets.filter((target) => !target.difficultyMatchesTier).length,
        roomMessageSiteCount: targets.filter((target) => target.roomMessageCount > 0).length,
        totalObjects: targets.reduce((sum, target) => sum + target.objectCount, 0),
        totalEntityAnchors: targets.reduce((sum, target) => sum + target.entityAnchorCount, 0),
        totalGuardedObjects: targets.reduce((sum, target) => sum + target.guardedObjectCount, 0),
      },
      targets,
      quarantined,
      excludedInArchetype,
      ...(spec.detailedExclusions === true ? { excluded } : {}),
      excludedByArchetype: Object.values(excludedByArchetype)
        .sort((left, right) => left.archetypeID - right.archetypeID),
    };
  }

  async function main(argv = process.argv.slice(2)) {
    const args = parseArgs(argv);
    if (args.help) {
      printHelp();
      return;
    }
    if (!args.sourceRoot) {
      throw new Error(missingClientSdeRootMessage("--source-root"));
    }
    const manifest = await buildManifest(args);
    const serialized = serializeManifest(manifest);
    if (args.check) {
      const existing = fs.existsSync(args.output) ? fs.readFileSync(args.output, "utf8") : null;
      if (existing !== serialized) {
        throw new Error(`Committed manifest differs from a fresh build: ${args.output}`);
      }
      process.stdout.write(`${JSON.stringify({ output: args.output, check: "identical", summary: manifest.summary }, null, 2)}\n`);
      return;
    }
    fs.mkdirSync(path.dirname(args.output), { recursive: true });
    fs.writeFileSync(args.output, serialized, "utf8");
    process.stdout.write(`${JSON.stringify({ output: args.output, summary: manifest.summary }, null, 2)}\n`);
  }

  return {
    buildManifest,
    classifyExcludedName,
    main,
    parseArgs,
    printHelp,
    serializeManifest,
  };
}

module.exports = {
  CLIENT_BUILD,
  COMBAT_ANOMALY_ARCHETYPE_ID,
  COSMIC_ANOMALY_ENTRY_TYPE_ID,
  EXPECTED_MISSION_DUNGEON_COUNT,
  EXPECTED_SOURCE_DUNGEON_COUNT,
  MANIFESTS_ROOT,
  MISSION_SPECIFIC_ARCHETYPE_IDS,
  REQUIRED_SOURCE_FILES,
  RESOURCE_MANIFEST_PATH,
  collectDungeonReferences,
  createTargetManifestBuilder,
  dungeonStats,
  readSelectedLocalization,
  repoRoot,
  serializeManifest,
};
