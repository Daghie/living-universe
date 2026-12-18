#!/usr/bin/env node
"use strict";

// Builds the reviewed target manifest for the mining mission dungeons.
//
// The content boundary here is the mission itself, not an archetype or a name
// pattern. A mining mission is an agent mission whose killMission names a
// dungeon and asks for a quantity of a mission-only resource; the dungeon holds
// that resource as ordinary dungeon objects.
//
// The one fact worth stating plainly, because it is what makes this manifest
// possible: a resource object's `radius` in the client dungeon record is the
// ore quantity in units, not a size. The radii of a dungeon's resource objects
// sum to exactly the mission's objectiveQuantity. Every target below is checked
// against that, and a dungeon that does not reconcile is excluded with a reason
// rather than guessed at.
//
// The manifest is emitted in the resource-dungeon schema so the existing
// resource compiler can compile it unchanged: that compiler already reads
// quantities from dunRadius and audits the rock counts against the client's own
// asteroid aggregate.

const fs = require("node:fs");
const path = require("node:path");

const {
  CLIENT_BUILD,
  flattenDungeonObjects,
  hashFile,
  scanJsonl,
  toInt,
  toNumber,
} = require("./lib/compiler");
// The localization stream carries a few rows that are not valid JSON; this
// reader parses only the keys we ask for and fails hard if one of those is bad.
const { readSelectedLocalization } = require("./lib/targetManifestBuilder");
const { missingClientSdeRootMessage, resolveClientSdeRoot, resolveClientBuild } = require("./lib/clientSdeRoot");

const DEFAULT_OUTPUT = path.join(__dirname, "manifests", `mining-missions-${CLIENT_BUILD}.json`);

// Agent mission dungeons.
const MISSION_ARCHETYPE_ID = 20;

// Mission resources are classified by the group the client puts them in.
// Everything else in the mission-only range is ore.
const ICE_GROUP_ID = 465;
const HARVESTABLE_CLOUD_GROUP_ID = 711;

// Two dungeons hold asteroids but their mission has no mining objective: they
// are storyline combat sites where the rocks are scenery. They are named here
// so the exclusion is deliberate rather than a side effect of a filter.
const EXCLUDED_DUNGEON_IDS = Object.freeze({
  13339: "storyline combat site; its mission has no mining objective",
  13340: "storyline combat site; its mission has no mining objective",
});

function parseArgs(argv) {
  const args = { apply: false, check: false };
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--apply") args.apply = true;
    else if (token === "--check") args.check = true;
    else if (token === "--source-root") args.sourceRoot = argv[++index];
    else if (token === "--output") args.output = argv[++index];
  }
  args.sourceRoot = resolveClientSdeRoot(args.sourceRoot);
  args.output = path.resolve(args.output || (args.sourceRoot
    ? path.join(__dirname, "manifests", `mining-missions-${resolveClientBuild(args.sourceRoot, { fallbackBuild: CLIENT_BUILD })}.json`)
    : DEFAULT_OUTPUT));
  return args;
}

function resourceFamilyForGroup(groupID) {
  if (toInt(groupID, 0) === HARVESTABLE_CLOUD_GROUP_ID) return "gas";
  if (toInt(groupID, 0) === ICE_GROUP_ID) return "ice";
  return "ore";
}

// dungeonID -> { objectiveTypeID, objectiveQuantity, missionIDs }
function readMissionObjectives(clientBuild, missionAuthority) {
  const { staticJsonTablePath } = require("../../server/src/services/_shared/staticJsonTableReader");
  const payload = missionAuthority || JSON.parse(fs.readFileSync(staticJsonTablePath("missionAuthority"), "utf8"));
  if (payload.source?.build !== clientBuild) {
    throw new Error(`Generated mission catalogue build ${payload.source?.build} does not match selected client ${clientBuild}; set EVEJS_DUNGEON_CLIENT_BUILD to the export build and run CreateDatabase.bat /force if its generated catalogue is stale.`);
  }
  const byDungeonID = new Map();
  for (const mission of Object.values(payload.missionsByID || {})) {
    const kill = mission && mission.killMission;
    const dungeonID = toInt(kill && kill.dungeonID, 0);
    const objectiveTypeID = toInt(kill && kill.objectiveTypeID, 0);
    const objectiveQuantity = toInt(kill && kill.objectiveQuantity, 0);
    if (dungeonID <= 0 || objectiveTypeID <= 0 || objectiveQuantity <= 0) continue;
    const existing = byDungeonID.get(dungeonID);
    if (existing) {
      if (existing.objectiveTypeID !== objectiveTypeID || existing.objectiveQuantity !== objectiveQuantity) {
        throw new Error(
          `Dungeon ${dungeonID} is used by missions with different objectives ` +
            `(${existing.objectiveTypeID}x${existing.objectiveQuantity} and ${objectiveTypeID}x${objectiveQuantity})`,
        );
      }
      existing.missionIDs.push(toInt(mission.missionID, 0));
      continue;
    }
    byDungeonID.set(dungeonID, {
      objectiveTypeID,
      objectiveQuantity,
      missionIDs: [toInt(mission.missionID, 0)],
    });
  }
  return byDungeonID;
}

async function readTypeGroups(sourceRoot, typeIDs) {
  const typesByID = new Map();
  await scanJsonl(path.join(sourceRoot, "types.jsonl"), (row) => {
    const typeID = toInt(row.typeID ?? row._key, 0);
    if (typeIDs.has(typeID)) typesByID.set(typeID, row);
  });
  return typesByID;
}

async function readNames(sourceRoot, nameIDs) {
  return readSelectedLocalization(path.join(sourceRoot, "localization_fsd_en-us.jsonl"), nameIDs);
}

// The client's own per-room asteroid aggregate, which the compiler audits
// against. Keeping the manifest's resource index in step with it is what makes
// that audit meaningful.
async function readAsteroidAggregate(sourceRoot, dungeonIDs) {
  const byDungeonID = new Map();
  await scanJsonl(path.join(sourceRoot, "asteroidcountbytypeidroomiddungeonid.jsonl"), (row) => {
    const dungeonID = toInt(row._key ?? row.dungeonID, 0);
    if (!dungeonIDs.has(dungeonID)) return;
    const rooms = {};
    for (const [key, value] of Object.entries(row)) {
      if (key === "_key" || key === "dungeonID") continue;
      rooms[key] = value;
    }
    byDungeonID.set(dungeonID, rooms);
  });
  return byDungeonID;
}

async function buildManifest(sourceRoot, { missionAuthority } = {}) {
  if (!sourceRoot) {
    throw new Error(missingClientSdeRootMessage("--source-root"));
  }
  if (!fs.existsSync(sourceRoot)) {
    throw new Error(`Client SDE root does not exist: ${sourceRoot}`);
  }

  const clientBuild = resolveClientBuild(sourceRoot, { fallbackBuild: CLIENT_BUILD });
  const objectivesByDungeonID = readMissionObjectives(clientBuild, missionAuthority);

  // Pass 1: keep the mission-archetype dungeons an objective points at.
  const candidates = new Map();
  const nameIDs = new Set();
  await scanJsonl(path.join(sourceRoot, "dungeons.jsonl"), (row) => {
    const dungeonID = toInt(row._key ?? row.dungeonID, 0);
    if (toInt(row.archetypeID, 0) !== MISSION_ARCHETYPE_ID) return;
    if (!objectivesByDungeonID.has(dungeonID)) return;
    candidates.set(dungeonID, row);
    nameIDs.add(toInt(row.dungeonNameID, 0));
  });

  const objectTypeIDs = new Set();
  for (const dungeon of candidates.values()) {
    for (const object of flattenDungeonObjects(dungeon)) objectTypeIDs.add(toInt(object.typeID, 0));
  }
  const typesByID = await readTypeGroups(sourceRoot, objectTypeIDs);
  const namesByID = await readNames(sourceRoot, nameIDs);
  const aggregateByDungeonID = await readAsteroidAggregate(sourceRoot, new Set(candidates.keys()));

  const targets = [];
  const excluded = [];
  for (const [dungeonID, dungeon] of [...candidates].sort((left, right) => left[0] - right[0])) {
    const objective = objectivesByDungeonID.get(dungeonID);
    if (EXCLUDED_DUNGEON_IDS[dungeonID]) {
      excluded.push({ sourceDungeonID: dungeonID, reason: "excluded_by_name", note: EXCLUDED_DUNGEON_IDS[dungeonID] });
      continue;
    }
    const objects = flattenDungeonObjects(dungeon);
    const resourceObjects = objects.filter((object) => toInt(object.typeID, 0) === objective.objectiveTypeID);
    if (resourceObjects.length <= 0) {
      // A combat mission whose objective is an item, not something to mine.
      excluded.push({
        sourceDungeonID: dungeonID,
        reason: "objective_resource_absent_from_dungeon",
        objectiveTypeID: objective.objectiveTypeID,
      });
      continue;
    }
    const quantitySum = resourceObjects.reduce((sum, object) => sum + toNumber(object.radius, 0), 0);
    if (quantitySum !== objective.objectiveQuantity) {
      // Missions that ask for an ordinary ore (Veldspar, Scordite) are mined
      // out of scenery asteroid fields, where radius really is a radius. The
      // client does not say how much ore those rocks hold, so they are left
      // out rather than guessed at.
      excluded.push({
        sourceDungeonID: dungeonID,
        reason: "resource_radius_sum_does_not_match_objective_quantity",
        note: "objective is mined from ordinary asteroids whose radius is a size, not a quantity",
        objectiveTypeID: objective.objectiveTypeID,
        quantitySum,
        objectiveQuantity: objective.objectiveQuantity,
      });
      continue;
    }
    // The manifest resource index has to cover exactly what the client's
    // asteroid aggregate lists, or the compiler audit cannot reconcile.
    const aggregate = aggregateByDungeonID.get(dungeonID) || {};
    const aggregateTypeIDs = new Set();
    for (const byType of Object.values(aggregate)) {
      for (const typeID of Object.keys(byType || {})) aggregateTypeIDs.add(toInt(typeID, 0));
    }
    if (aggregateTypeIDs.size > 0 && !aggregateTypeIDs.has(objective.objectiveTypeID)) {
      excluded.push({
        sourceDungeonID: dungeonID,
        reason: "objective_resource_absent_from_client_asteroid_aggregate",
        objectiveTypeID: objective.objectiveTypeID,
      });
      continue;
    }
    const extraResourceTypeIDs = [...aggregateTypeIDs].filter((typeID) => typeID !== objective.objectiveTypeID);
    if (extraResourceTypeIDs.length > 0) {
      excluded.push({
        sourceDungeonID: dungeonID,
        reason: "dungeon_holds_resource_types_beyond_the_mission_objective",
        extraResourceTypeIDs,
      });
      continue;
    }

    const type = typesByID.get(objective.objectiveTypeID);
    const resourceFamily = resourceFamilyForGroup(type && type.groupID);
    const rooms = dungeon.rooms && typeof dungeon.rooms === "object" ? dungeon.rooms : {};
    const entityAnchorCount = objects.reduce(
      (sum, object) => sum + Object.keys((object.entities && typeof object.entities === "object") ? object.entities : {}).length,
      0,
    );
    const guardedObjectCount = objects.filter((object) => object.guardCommand && typeof object.guardCommand === "object").length;
    targets.push({
      templateID: `client-dungeon:${dungeonID}`,
      sourceDungeonID: dungeonID,
      resolvedName: namesByID.get(toInt(dungeon.dungeonNameID, 0)) || `Client Dungeon ${dungeonID}`,
      dungeonNameID: toInt(dungeon.dungeonNameID, 0),
      archetypeID: MISSION_ARCHETYPE_ID,
      archetypeName: "Agent Missions",
      resourceFamily,
      siteKind: "signature",
      status: "pending",
      mergeExistingRegardlessOfPriority: true,
      entryObjectID: toInt(dungeon.entryObjectID, 0),
      entryTypeID: toInt(dungeon.entryTypeID, 0),
      difficulty: Math.max(1, toInt(dungeon.difficulty, 1)),
      missionLevel: Math.max(1, toInt(dungeon.difficulty, 1)),
      missionIDs: [...objective.missionIDs].sort((left, right) => left - right),
      objectiveTypeID: objective.objectiveTypeID,
      objectiveQuantity: objective.objectiveQuantity,
      resourceTypeIDs: {
        ore: resourceFamily === "ore" ? [objective.objectiveTypeID] : [],
        gas: resourceFamily === "gas" ? [objective.objectiveTypeID] : [],
        ice: resourceFamily === "ice" ? [objective.objectiveTypeID] : [],
      },
      resourceObjectCount: resourceObjects.length,
      roomCount: Object.keys(rooms).length,
      objectCount: objects.length,
      connectionCount: Array.isArray(dungeon.connections) ? dungeon.connections.length : 0,
      embeddedEntityAnchorCount: entityAnchorCount,
      guardedObjectCount,
      hasEmbeddedEntityAnchors: entityAnchorCount > 0,
    });
  }

  const sourceFiles = {};
  for (const fileName of [
    "dungeons.jsonl",
    "localization_fsd_en-us.jsonl",
    "types.jsonl",
    "asteroidcountbytypeidroomiddungeonid.jsonl",
  ]) {
    const filePath = path.join(sourceRoot, fileName);
    sourceFiles[fileName] = { bytes: fs.statSync(filePath).size, sha256: await hashFile(filePath) };
  }

  const byFamily = {};
  const byLevel = {};
  for (const target of targets) {
    byFamily[target.resourceFamily] = (byFamily[target.resourceFamily] || 0) + 1;
    byLevel[target.missionLevel] = (byLevel[target.missionLevel] || 0) + 1;
  }

  const manifest = {
    schema: "evejs.client-resource-dungeon-target-manifest.v1",
    version: 1,
    source: { provider: "Installed EVE client", clientBuild, sourceFiles },
    authorityPolicy: {
      boundary: "agent mission dungeons whose mission asks for a quantity of a mission resource",
      // Mission dungeons tag their scenery "Cosmetic Dungeon Dressing". Without
      // this the compiler reads the word "dungeon" and files all of it as
      // dungeon logic, and the site arrives as bare rocks in empty space.
      cosmeticDressingIsEnvironment: true,
      quantities: "exact_dunRadius; the resource objects' radii sum to the mission objectiveQuantity",
      excludedDungeonIDs: EXCLUDED_DUNGEON_IDS,
    },
    scope: {
      archetypeID: MISSION_ARCHETYPE_ID,
      candidateCount: candidates.size,
      targetCount: targets.length,
      excludedCount: excluded.length,
    },
    summary: {
      targetCountByResourceFamily: byFamily,
      targetCountByMissionLevel: byLevel,
      totalResourceObjects: targets.reduce((sum, target) => sum + target.resourceObjectCount, 0),
      totalObjectiveQuantity: targets.reduce((sum, target) => sum + target.objectiveQuantity, 0),
    },
    excluded,
    targets,
  };

  return manifest;
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  const manifest = await buildManifest(args.sourceRoot);
  const { targets, excluded, scope, summary } = manifest;
  if (args.check) {
    if (!fs.existsSync(args.output)) throw new Error(`Manifest does not exist: ${args.output}`);
    const existing = JSON.parse(fs.readFileSync(args.output, "utf8"));
    const same = JSON.stringify(existing) === JSON.stringify(manifest);
    console.log(same
      ? `Manifest matches the source: ${targets.length} targets.`
      : "Manifest DIFFERS from what the source produces.");
    if (!same) process.exitCode = 1;
    return manifest;
  }

  console.log(
    `Mining mission targets: ${targets.length} of ${scope.candidateCount} objective-bearing mission dungeons ` +
      `(${JSON.stringify(summary.targetCountByResourceFamily)}, by level ${JSON.stringify(summary.targetCountByMissionLevel)}); ${excluded.length} excluded.`,
  );
  for (const entry of excluded) {
    console.log(`  excluded ${entry.sourceDungeonID}: ${entry.reason}`);
  }
  if (!args.apply) {
    console.log("Dry run only; add --apply to write the manifest.");
    return manifest;
  }
  fs.mkdirSync(path.dirname(args.output), { recursive: true });
  fs.writeFileSync(args.output, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  console.log(`Wrote ${args.output}`);
  return manifest;
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[mining-mission-manifest] ${error && error.stack || error}`);
    process.exitCode = 1;
  });
}

module.exports = { EXCLUDED_DUNGEON_IDS, MISSION_ARCHETYPE_ID, buildManifest, main };
