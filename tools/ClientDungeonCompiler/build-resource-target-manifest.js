#!/usr/bin/env node
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { missingClientSdeRootMessage, resolveClientSdeRoot, resolveClientBuild } = require("./lib/clientSdeRoot");

// First-party exports declare their build in records.json. This constant is
// only the reviewed legacy fallback when that index is absent; explicit build
// declarations must agree with the selected export.
const CLIENT_BUILD = Number.parseInt(process.env.EVEJS_DUNGEON_CLIENT_BUILD || "", 10) || 3475087;
const DEFAULT_OUTPUT = path.join(
  __dirname,
  "manifests",
  `resource-dungeons-${CLIENT_BUILD}.json`,
);

const FAMILY_BY_ARCHETYPE = new Map([
  [27, { family: "ore", archetypeName: "Ore Anomalies", siteKind: "anomaly" }],
  // siteKind must be a value the scene providers accept: sceneAnomalySiteProvider keys on
  // "anomaly" and sceneSignatureSiteProvider on "signature". "belt" is neither, so a belt-kind
  // template routes to sceneSignatureSite but is listed by neither provider. Ice belts are
  // anomalies (archetype 28 = dunArchetypeIceBelt, ore-site bracket icon), which is also what
  // the generated-mining instance layer already emits.
  [28, { family: "ice", archetypeName: "Ice Belts", siteKind: "anomaly" }],
  [30, { family: "gas", archetypeName: "Gas Sites", siteKind: "signature" }],
  [81, { family: "hidden_ore", archetypeName: "Hidden Belts", siteKind: "signature" }],
]);

// Reviewed target counts per build. 3693310 adds six ore anomalies (14408 to 14411, 14604, 14605)
// and two hidden belts (14536, 14537).
const EXPECTED_INCLUDED_COUNTS_BY_BUILD = Object.freeze({
  3475087: Object.freeze({ ore: 118, ice: 20, gas: 74, hidden_ore: 6 }),
  3693310: Object.freeze({ ore: 124, ice: 20, gas: 74, hidden_ore: 8 }),
  3698585: Object.freeze({ ore: 124, ice: 20, gas: 74, hidden_ore: 8 }),
  // 3724492: the same 226 targets as 3698585 (--discover-counts, 2026-11-25).
  3724492: Object.freeze({ ore: 124, ice: 20, gas: 74, hidden_ore: 8 }),
});

const QUESTIONABLE_OR_INTERNAL = new Map([
  [4088, "Ore Training Site"],
  [6366, "Soft Penalty; incomplete client record with no valid entry object"],
  [13341, "GREAD4 internal name"],
  [13342, "GREAD5 internal name"],
  [13441, "QA Test Dungeon Hidden Asteroid Belt"],
  [14037, "Raspite Deposit Tier2; missing client ore-index row"],
  [4093, "Gas Training Site"],
  [13431, "Phased Field Prototype"],
  [13448, "Phased Fields - Development"],
]);

const OUT_OF_SCOPE_GROUPS = Object.freeze([
  {
    category: "mission_specific_resource_pockets",
    dungeonIDs: [1161, 1171, 2475, 2476, 2478, 2482, 2483, 3117],
    reason: "Mission-specific gas or ice pocket",
  },
  {
    category: "combat_escalations",
    dungeonIDs: [1717, 1724],
    reason: "Combat escalation containing gas",
  },
  {
    category: "seasonal_combat_resource_site",
    dungeonIDs: [6438],
    reason: "Seasonal combat/resource dungeon",
  },
  {
    category: "resource_wars",
    dungeonIDs: [5788, 5789, 5790, 5791],
    reason: "Resource Wars fleet content",
  },
  {
    category: "homefront_operations",
    dungeonIDs: [10312, 10346, 10387, 10388, 10389],
    reason: "Homefront fleet operation rather than a normal resource site",
  },
  {
    category: "unclassified_event_or_test_resources",
    dungeonIDs: [9034, 10366, 13622, 13874, 13875, 13876, 13877],
    reason: "Unclassified, event, or test resource dungeon",
  },
]);

const REQUIRED_SOURCE_FILES = Object.freeze([
  "dungeons.jsonl",
  "localization_fsd_en-us.jsonl",
  "oretypesbydungeonid.jsonl",
  "gastypesbydungeonid.jsonl",
  "icetypesbydungeonid.jsonl",
]);

function parseArgs(argv) {
  const args = {};
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--client-sde-root") {
      args.sourceRoot = argv[++index];
    } else if (token === "--output") {
      args.output = argv[++index];
    } else if (token === "--discover-counts") {
      args.discoverCounts = true;
    } else if (token === "--help" || token === "-h") {
      args.help = true;
    } else {
      throw new Error(`Unknown argument: ${token}`);
    }
  }
  args.sourceRoot = resolveClientSdeRoot(args.sourceRoot);
  args.output = path.resolve(args.output || (args.sourceRoot
    ? path.join(__dirname, "manifests", `resource-dungeons-${resolveClientBuild(args.sourceRoot, { fallbackBuild: CLIENT_BUILD })}.json`)
    : DEFAULT_OUTPUT));
  return args;
}

function printHelp() {
  process.stdout.write([
    "Usage:",
    "  node tools/ClientDungeonCompiler/build-resource-target-manifest.js [--client-sde-root PATH] [--output PATH]",
    "",
    "Builds the resource-dungeon target manifest for the selected client records build.",
    `Reviewed counts exist for ${Object.keys(EXPECTED_INCLUDED_COUNTS_BY_BUILD).join(", ")}.`,
    "records.json supplies the build; explicit manifest/environment declarations must agree.",
    "It does not compile, install, or modify dungeon content.",
    "",
  ].join("\n"));
}

async function scanJsonl(filePath, visitor) {
  const input = fs.createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber += 1;
    if (!line.trim()) {
      continue;
    }
    await visitor(line, lineNumber);
  }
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

async function readKeyedRows(filePath) {
  const rows = new Map();
  await scanJsonl(filePath, (line, lineNumber) => {
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      throw new Error(`${filePath}:${lineNumber}: ${error.message}`);
    }
    rows.set(Number(record._key), record);
  });
  return rows;
}

async function readSelectedLocalization(filePath, wantedIDs) {
  const rows = new Map();
  await scanJsonl(filePath, (line, lineNumber) => {
    const keyMatch = line.match(/"_key"\s*:\s*(-?\d+)/);
    if (!keyMatch || !wantedIDs.has(Number(keyMatch[1]))) {
      return;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      throw new Error(`${filePath}:${lineNumber}: requested localization row: ${error.message}`);
    }
    rows.set(Number(record._key), record);
  });
  return rows;
}

function dungeonStats(dungeon) {
  let objectCount = 0;
  let embeddedEntityAnchorCount = 0;
  let guardedObjectCount = 0;
  for (const room of Object.values(dungeon.rooms || {})) {
    for (const object of Object.values(room.objects || {})) {
      objectCount += 1;
      embeddedEntityAnchorCount += Object.keys(object.entities || {}).length;
      if (object.guardCommand) {
        guardedObjectCount += 1;
      }
    }
  }
  return {
    roomCount: Object.keys(dungeon.rooms || {}).length,
    objectCount,
    connectionCount: Array.isArray(dungeon.connections) ? dungeon.connections.length : 0,
    embeddedEntityAnchorCount,
    guardedObjectCount,
  };
}

function sortedUniqueIntegers(values) {
  return [...new Set((values || []).map(Number).filter(Number.isFinite))]
    .sort((left, right) => left - right);
}

function assertExpectedCounts(targets, expectedCounts) {
  const counts = {};
  for (const target of targets) {
    counts[target.resourceFamily] = (counts[target.resourceFamily] || 0) + 1;
  }
  for (const [family, expected] of Object.entries(expectedCounts)) {
    const actual = counts[family] || 0;
    if (actual !== expected) {
      throw new Error(`Expected ${expected} ${family} targets, found ${actual}`);
    }
  }
  const expectedTotal = Object.values(expectedCounts)
    .reduce((sum, count) => sum + count, 0);
  if (targets.length !== expectedTotal) {
    throw new Error(`Expected ${expectedTotal} total targets, found ${targets.length}`);
  }
}

async function buildManifest(sourceRoot, { discoverCounts = false } = {}) {
  const clientBuild = resolveClientBuild(sourceRoot, { fallbackBuild: CLIENT_BUILD });
  const expectedCounts = EXPECTED_INCLUDED_COUNTS_BY_BUILD[clientBuild];
  if (!expectedCounts && !discoverCounts) {
    throw new Error(`No reviewed resource target counts for client build ${clientBuild}`);
  }
  for (const fileName of REQUIRED_SOURCE_FILES) {
    const filePath = path.join(sourceRoot, fileName);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Missing required client source file: ${filePath}`);
    }
  }

  const oreByDungeonID = await readKeyedRows(path.join(sourceRoot, "oretypesbydungeonid.jsonl"));
  const gasByDungeonID = await readKeyedRows(path.join(sourceRoot, "gastypesbydungeonid.jsonl"));
  const iceByDungeonID = await readKeyedRows(path.join(sourceRoot, "icetypesbydungeonid.jsonl"));
  const rawTargets = [];
  const observedQuestionableIDs = new Set();
  const localizationIDs = new Set();

  await scanJsonl(path.join(sourceRoot, "dungeons.jsonl"), (line, lineNumber) => {
    let dungeon;
    try {
      dungeon = JSON.parse(line);
    } catch (error) {
      throw new Error(`dungeons.jsonl:${lineNumber}: ${error.message}`);
    }
    const archetypeID = Number(dungeon.archetypeID || 0);
    const family = FAMILY_BY_ARCHETYPE.get(archetypeID);
    if (!family) {
      return;
    }
    // The row's key is its identity: the client looks dungeons up by key, and dungeon 14536 in
    // 3693310 carries the dungeonID field of 13447.
    const sourceDungeonID = Number(dungeon._key ?? dungeon.dungeonID);
    if (QUESTIONABLE_OR_INTERNAL.has(sourceDungeonID)) {
      observedQuestionableIDs.add(sourceDungeonID);
      return;
    }
    localizationIDs.add(Number(dungeon.dungeonNameID));
    rawTargets.push({ dungeon, family, sourceDungeonID });
  });

  for (const sourceDungeonID of QUESTIONABLE_OR_INTERNAL.keys()) {
    if (!observedQuestionableIDs.has(sourceDungeonID)) {
      throw new Error(`Expected questionable/internal dungeon ${sourceDungeonID} was not found`);
    }
  }

  const localizationByID = await readSelectedLocalization(
    path.join(sourceRoot, "localization_fsd_en-us.jsonl"),
    localizationIDs,
  );

  const targets = rawTargets.map(({ dungeon, family, sourceDungeonID }) => {
    const nameRecord = localizationByID.get(Number(dungeon.dungeonNameID));
    if (!nameRecord || !nameRecord.text) {
      throw new Error(`Dungeon ${sourceDungeonID} has no resolved en-us name`);
    }
    const resourceTypeIDs = {
      ore: sortedUniqueIntegers(oreByDungeonID.get(sourceDungeonID)?.value),
      gas: sortedUniqueIntegers(gasByDungeonID.get(sourceDungeonID)?.value),
      ice: sortedUniqueIntegers(iceByDungeonID.get(sourceDungeonID)?.value),
    };
    if (!resourceTypeIDs.ore.length && !resourceTypeIDs.gas.length && !resourceTypeIDs.ice.length) {
      throw new Error(`Dungeon ${sourceDungeonID} has no client resource-index entry`);
    }
    const stats = dungeonStats(dungeon);
    return {
      templateID: `client-dungeon:${sourceDungeonID}`,
      sourceDungeonID,
      resolvedName: String(nameRecord.text).replace(/^\uFEFF/, ""),
      dungeonNameID: Number(dungeon.dungeonNameID),
      archetypeID: Number(dungeon.archetypeID),
      archetypeName: family.archetypeName,
      resourceFamily: family.family,
      siteKind: family.siteKind,
      status: sourceDungeonID === 12982 ? "proven_baseline" : "pending",
      mergeExistingRegardlessOfPriority: true,
      entryObjectID: Number(dungeon.entryObjectID || 0),
      entryTypeID: Number(dungeon.entryTypeID || 0),
      difficulty: Number(dungeon.difficulty || 0),
      resourceTypeIDs,
      ...stats,
      hasEmbeddedEntityAnchors: stats.embeddedEntityAnchorCount > 0,
    };
  }).sort((left, right) => left.sourceDungeonID - right.sourceDungeonID);

  if (expectedCounts) assertExpectedCounts(targets, expectedCounts);
  const familySummaries = {};
  for (const { family } of FAMILY_BY_ARCHETYPE.values()) {
    const familyTargets = targets.filter((target) => target.resourceFamily === family);
    if (familyTargets.length === 0) throw new Error(`No ${family} targets found in the client export`);
    familySummaries[family] = {
      targetCount: familyTargets.length,
      pendingCount: familyTargets.filter((target) => target.status === "pending").length,
      provenBaselineCount: familyTargets.filter((target) => target.status === "proven_baseline").length,
      zeroEmbeddedEntityCount: familyTargets.filter((target) => !target.hasEmbeddedEntityAnchors).length,
      embeddedEntitySiteCount: familyTargets.filter((target) => target.hasEmbeddedEntityAnchors).length,
    };
  }

  const sourceFiles = {};
  for (const fileName of REQUIRED_SOURCE_FILES) {
    const filePath = path.join(sourceRoot, fileName);
    sourceFiles[fileName] = {
      bytes: fs.statSync(filePath).size,
      sha256: await hashFile(filePath),
    };
  }

  return {
    schema: "evejs.client-resource-dungeon-target-manifest.v1",
    version: 1,
    source: {
      provider: "Installed EVE client",
      clientBuild,
      sourceFiles,
    },
    authorityPolicy: {
      clientDerivedContentIsAuthoritative: true,
      cosmeticDressingIsEnvironment: true,
      overwriteExistingTemplates: false,
      mergeExistingRegardlessOfPriority: true,
      preserveExistingFieldsAbsentFromClientPack: true,
      overlayArraysReplaceExistingArrays: true,
      endUsersRunExtractionOrCompiler: false,
      distributionTarget: `content-packs/build/dungeonClientContent-${clientBuild}.json`,
    },
    scope: {
      includedArchetypes: [...FAMILY_BY_ARCHETYPE.entries()].map(([archetypeID, value]) => ({
        archetypeID,
        ...value,
      })),
      questionableOrInternalExclusions: [...QUESTIONABLE_OR_INTERNAL.entries()]
        .map(([sourceDungeonID, reason]) => ({ sourceDungeonID, reason }))
        .sort((left, right) => left.sourceDungeonID - right.sourceDungeonID),
      outOfScopeGroups: OUT_OF_SCOPE_GROUPS,
      incidentalResourceIndexRowsExcluded: true,
      incidentalResourceIndexPolicy:
        "Do not include a dungeon merely because it appears in an ore/gas/ice index; only the reviewed resource-primary archetypes are targets.",
    },
    summary: {
      targetCount: targets.length,
      pendingCount: targets.filter((target) => target.status === "pending").length,
      provenBaselineCount: targets.filter((target) => target.status === "proven_baseline").length,
      zeroEmbeddedEntityCount: targets.filter((target) => !target.hasEmbeddedEntityAnchors).length,
      embeddedEntitySiteCount: targets.filter((target) => target.hasEmbeddedEntityAnchors).length,
      familySummaries,
    },
    targets,
  };
}

async function main(argv = process.argv.slice(2)) {
  const args = parseArgs(argv);
  if (args.help) {
    printHelp();
    return;
  }
  if (!args.sourceRoot) {
    throw new Error(missingClientSdeRootMessage("--client-sde-root"));
  }
  const manifest = await buildManifest(args.sourceRoot, args);
  fs.mkdirSync(path.dirname(args.output), { recursive: true });
  fs.writeFileSync(args.output, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  process.stdout.write(`${JSON.stringify({
    output: args.output,
    summary: manifest.summary,
  }, null, 2)}\n`);
}

if (require.main === module) {
  main().catch((error) => {
    process.stderr.write(`${error && error.stack || error}\n`);
    process.exitCode = 1;
  });
}

module.exports = {
  buildManifest,
  parseArgs,
};
