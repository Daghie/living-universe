"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { EXTRACTION_PROFILE, SETUP_SCHEMA_VERSION, GENERATED, DUNGEON_CLIENT_TABLES } = require("./setup-inputs");
const { assertOutsideClientFolder, runPython, extractClientRecords, validateClientRecords } = require("./client-static-resources");
const { buildResearchFields } = require("./build-research-field-authority");
const { buildMissionAuthority } = require("./build-mission-authority");
const { buildNpcTables } = require("./build-npc-tables");
const { buildNpcEncounters } = require("./build-npc-encounters");
const { buildTrigDrifterSystems } = require("./build-trig-drifter-systems");
const { buildCapitalNpcAuthority } = require("./build-capital-npc-authority");
const { buildInsurancePrices } = require("./build-insurance-prices");
const { buildMoonMiningPoints } = require("./build-moon-mining-points");
const { buildStoreDefaults } = require("./build-store-defaults");
const { readClientStationFacts } = require("./build-station-placements");
const { buildSkinrMarketAuthority } = require("./build-skinr-economy");
const { buildWormholeSelections } = require("./build-wormhole-policy");
const { rebuildDungeonTemplateFacts } = require("./build-dungeon-template-facts");
const { buildMercenaryOperationLayouts } = require("./build-mercenary-operation-layouts");
const { buildWormholeTypes, buildExplorationItems, buildExplorationBase } = require("./build-exploration-items");
const { rebuildStandings, rebuildWormholeUniverse } = require("./rebuild-sde-overlays");

const read = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const rows = (file) => fs.readFileSync(file, "utf8").split(/\r?\n/).filter(Boolean).map(JSON.parse);

function extractionRecord(build, started, recordsSha256) {
  return { profile: EXTRACTION_PROFILE, schemaVersion: SETUP_SCHEMA_VERSION, build, recordsSha256, tables: [...GENERATED],
    elapsedMs: Math.round(performance.now() - started) };
}

function dungeonSummary({ rooms: _rooms, entryObjectID: _entryObjectID, objectivesID = null, missionBriefingID = null, ...summary }) {
  return { ...summary, objectivesID, missionBriefingID };
}

function archetypeSummary({ descriptionID = null, contentTags = null, location = null, titleID = null }) {
  return { descriptionID, contentTags, location, titleID };
}

async function compileDungeons(folder, scratch, build, seed, authority, missionAuthority, sdeDir, sdeBuild = build) {
  process.env.EVEJS_DUNGEON_CLIENT_BUILD = String(build);
  const { buildManifest } = require("../ClientDungeonCompiler/build-resource-target-manifest");
  const { compileResourcePack, selectBaseResourceTemplates } = require("../ClientDungeonCompiler/lib/resourceCompiler");
  const { refreshFromClient } = require("../../scripts/ContentPacks/enrich-retained-security-missions");
  const manifest = path.join(scratch, "resource-dungeons.json");
  const text = JSON.stringify(await buildManifest(folder, { discoverCounts: true }));
  fs.writeFileSync(manifest, text);
  const resourcesOverlay = await compileResourcePack({ manifestPath: manifest, sourceRoot: folder });
  assert.equal(resourcesOverlay.source.clientBuild, build);
  delete resourcesOverlay.targetManifest.sourcePath;
  resourcesOverlay.targetManifest.sha256 = crypto.createHash("sha256").update(text).digest("hex");
  const base = seed("dungeonAuthority");
  base.clientData = { build, tables: {}, resourceFiles: {} };
  const resources = read(path.join(folder, "resources.json"));
  for (const [dataset, key, count, valueField] of DUNGEON_CLIENT_TABLES) {
    const file = createInterface({
      input: fs.createReadStream(path.join(folder, dataset + ".jsonl"), { encoding: "utf8" }),
      crlfDelay: Infinity,
    });
    const byID = {};
    for await (const line of file) {
      if (!line) continue;
      const { _key, ...record } = JSON.parse(line);
      assert.ok(Number.isInteger(_key), `Invalid client dungeon key in ${dataset}.jsonl`);
      assert.ok(!Object.hasOwn(byID, _key), `Repeated client dungeon key ${_key} in ${dataset}.jsonl`);
      switch (dataset) {
        case "dungeons":
          byID[_key] = dungeonSummary(record);
          break;
        case "archetypes":
          byID[_key] = archetypeSummary(record);
          break;
        default:
          byID[_key] = valueField ? record[valueField] : record;
      }
    }
    const countRows = Object.keys(byID).length;
    assert.ok(countRows > 0, `Missing client dungeon records in ${dataset}.jsonl`);
    const { md5, size, resource, sha256 } = resources[dataset];
    base.clientData.tables[key] = byID;
    base.clientData.resourceFiles[key] = { resourceHash: md5, sizeBytes: size, resourcePath: resource, sha256 };
    base.counts[count] = countRows;
  }
  await rebuildDungeonTemplateFacts(base, folder);
  // Keep native resource data independently of pack ownership. Only the base
  // subset is admitted directly; optional packs select the remaining layouts.
  await rebuildDungeonTemplateFacts({ templatesByID: resourcesOverlay.templatesByID,
    clientData: base.clientData, counts: {}, source: {} }, folder);
  for (const template of Object.values(resourcesOverlay.templatesByID)) template.metadataOnly = false;
  for (const template of Object.values(resourcesOverlay.templatesByID).filter(t => t.resourceFamily === "gas")) {
    template.gasTypeNames = template.resourceComposition.gasTypeIDs.map(id => authority.typeByID.get(id)?.name);
    assert.ok(template.gasTypeNames.length > 0 && template.gasTypeNames.every(name => typeof name === "string" && name.trim()),
      `Missing matching SDE gas names for ${template.templateID}`);
  }
  const overlay = selectBaseResourceTemplates(resourcesOverlay);
  Object.assign(overlay.templatesByID, await buildMercenaryOperationLayouts(folder, build, sdeDir));
  overlay.generatedPackResources = {
    schema: "evejs.generated-pack-resources.v1", clientBuild: build,
    templatesByID: Object.fromEntries(Object.entries(resourcesOverlay.templatesByID)
      .filter(([, template]) => ["ore", "gas"].includes(template.resourceFamily))),
  };
  // Optional mining sites are selected from the freshly generated mission
  // catalogue, never from a previous store or a shipped layout snapshot.
  const { buildManifest: buildMiningManifest } = require("../ClientDungeonCompiler/build-mining-mission-target-manifests");
  const miningManifest = await buildMiningManifest(folder, { missionAuthority });
  assert.ok(miningManifest.targets.length > 0, "Missing native mining mission targets");
  const miningPath = path.join(scratch, "mining-missions.json");
  const miningText = JSON.stringify(miningManifest);
  fs.writeFileSync(miningPath, miningText);
  const miningOverlay = await compileResourcePack({ manifestPath: miningPath, sourceRoot: folder });
  assert.equal(miningOverlay.source.clientBuild, build);
  await rebuildDungeonTemplateFacts({ templatesByID: miningOverlay.templatesByID,
    clientData: base.clientData, counts: {}, source: {} }, folder);
  for (const template of Object.values(miningOverlay.templatesByID)) template.metadataOnly = false;
  const missionNamesByID = {};
  for (const target of miningManifest.targets) for (const id of target.missionIDs) {
    const mission = missionAuthority.missionsByID[id];
    assert.ok(mission?.killMission?.dungeonID === target.sourceDungeonID && mission.localizedName?.text?.trim(),
      `Missing matching native mining mission name ${id}`);
    missionNamesByID[id] = structuredClone(mission.localizedName);
  }
  overlay.generatedPackMiningMissions = {
    schema: "evejs.generated-pack-mining-missions.v1", clientBuild: build,
    targetManifest: miningManifest, targetManifestSha256: crypto.createHash("sha256").update(miningText).digest("hex"),
    templatesByID: miningOverlay.templatesByID,
    missionNamesByID,
  };
  const { buildPirateLayouts } = require("./build-pirate-layouts");
  overlay.generatedPackPirateExploration = await buildPirateLayouts({ sourceRoot: folder, scratch, build,
    resourceManifest: JSON.parse(text), clientData: base.clientData });
  const { buildCombatLayouts } = require("./build-combat-layouts");
  overlay.generatedPackCombatAnomalies = await buildCombatLayouts({ sourceRoot: folder, build,
    resourceManifest: JSON.parse(text), clientData: base.clientData });
  const { buildDroneLayouts } = require("./build-drone-layouts");
  overlay.generatedPackDroneAnomalies = await buildDroneLayouts({ sourceRoot: folder, build,
    resourceManifest: JSON.parse(text), clientData: base.clientData });
  const { buildDedLayouts } = require("./build-ded-layouts");
  overlay.generatedPackDedRatedSites = await buildDedLayouts({ sourceRoot: folder, build,
    resourceManifest: JSON.parse(text), clientData: base.clientData });
  const { buildBoosterLayouts } = require("./build-booster-layouts");
  overlay.generatedPackBoosterProduction = await buildBoosterLayouts({ sourceRoot: folder, build,
    resourceManifest: JSON.parse(text), clientData: base.clientData });
  const { buildGhostLayouts } = require("./build-ghost-layouts");
  overlay.generatedPackGhostSites = await buildGhostLayouts({ sourceRoot: folder, build,
    resourceManifest: JSON.parse(text), clientData: base.clientData });
  const { buildHomefrontLayouts } = require("./build-homefront-layouts");
  overlay.generatedPackHomefront = await buildHomefrontLayouts({ sourceRoot: folder, build, clientData: base.clientData, sdeDir, sdeBuild });
  const { buildSecurityLayouts } = require("./build-security-layouts");
  overlay.generatedPackSecurityMissions = await buildSecurityLayouts({ sourceRoot: folder, build, clientData: base.clientData });
  const { buildWormholeLayouts } = require("./build-wormhole-layouts");
  overlay.generatedPackWormholeSites = await buildWormholeLayouts({ sourceRoot: folder, build,
    resourceManifest: JSON.parse(text), clientData: base.clientData });
  const retained = await refreshFromClient(JSON.stringify(base, null, 2), folder);
  return { dungeonClientContent: overlay, dungeonAuthority: JSON.parse(retained.serialized) };
}

// build is the public SDE build; clientBuild is the stock client the records come from (they can differ).
async function buildSetupTables({ clientRoot, clientRecords, destination, sdeDir, build, clientBuild = build }, buildCore) {
  const started = performance.now();
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "evejs-setup-static-"));
  try {
    const seeds = path.join(__dirname, "setupInputs", "seeds");
    const seed = (name) => read(path.join(seeds, name + ".json"));
    let folder = clientRecords;
    let recordsSha256;
    if (folder) {
      try {
        recordsSha256 = validateClientRecords(folder, clientBuild);
      } catch (error) {
        if (!clientRoot || process.platform !== "win32") throw error;
        console.warn(`Extracting matching client records for setup: ${error.message}`);
      }
    }
    if (!recordsSha256) {
      assertOutsideClientFolder(destination, clientRoot);
      folder = path.join(scratch, "client");
      recordsSha256 = extractClientRecords(clientRoot, clientBuild, folder);
    }
    const native = path.join(scratch, "projected.json");
    runPython("project-setup-datasets.py", ["--export", folder, "--build", String(clientBuild), "--sde-build", String(build), "--sde", sdeDir,
      "--seeds", seeds, "--output", native]);
    const projected = read(native);
    const stationClientFacts = await readClientStationFacts(folder);
    const { authority, tables } = await buildCore({ ...projected, stationClientFacts });
    const source = { provider: "CCP public static-data JSONL", buildNumber: build,
      releaseDate: authority.sdeMeta.releaseDate };
    assert.ok(tables.certificates.count > 0, "Missing certificate records in certificates.jsonl");
    const wreckHulls = rows(path.join(sdeDir, "graphics.jsonl"))
      .map(({ _key, sofHullName }) => [_key, String(sofHullName || "").trim().toLowerCase()])
      .filter(([, hullName]) => hullName.startsWith("wreck_"));
    assert.ok(wreckHulls.length > 0, "Missing wreck hull profiles in graphics.jsonl");
    tables.wreckGraphicProfiles = {
      source: { ...source, sourceFile: "graphics.jsonl" },
      hullByGraphicID: Object.fromEntries(wreckHulls),
    };
    const agentPlacementsFile = "agentsInSpace.jsonl";
    tables.agentAuthority.source.sourceFiles.push(agentPlacementsFile);
    tables.agentAuthority.agentsInSpaceByID = Object.fromEntries(
      rows(path.join(sdeDir, agentPlacementsFile)).map(({ _key: agentID, ...placement }) =>
        [agentID, { agentID, ...placement, sourceBuild: build }]),
    );
    const generatedAt = new Date().toISOString();
    const { buildRows, buildTable, crossCheckSde } = require("../../scripts/DataSync/generate-expert-systems");
    const expert = rows(path.join(folder, "expertsystems.jsonl"));
    crossCheckSde(rows(path.join(sdeDir, "expertSystems.jsonl")), expert);
    const itemTypes = new Map(tables.itemTypes.types.map((row) => [row.typeID, row]));
    const cosmetics = require("../../scripts/DataSync/import-skinr-client-export");
    const clientExport = cosmetics.readExport(folder);
    const publicTypes = cosmetics.readItemTypes(sdeDir, build);
    const skinComponents = cosmetics.buildComponentAuthority(clientExport, publicTypes);
    const { codeTypeIDs, ...wormholeSeed } = buildWormholeSelections();
    const wormholeTypes = buildWormholeTypes(authority.typeByID, authority.dogmaByTypeID, codeTypeIDs);
    const wormholes = await rebuildWormholeUniverse(sdeDir, source, { ...wormholeSeed, ...wormholeTypes }, generatedAt,
      folder, itemTypes);
    const npcTables = buildNpcTables(authority);
    const sequencing = cosmetics.buildSequencingAuthority(clientExport, publicTypes);
    const missionAuthority = await buildMissionAuthority(folder, clientBuild, generatedAt);
    Object.assign(tables, projected, npcTables, buildNpcEncounters(authority, npcTables), buildStoreDefaults(), {
      capitalNpcAuthority: buildCapitalNpcAuthority(authority, generatedAt),
      expertSystems: buildTable(buildRows(expert, itemTypes, clientBuild), clientBuild, generatedAt),
      explorationWormholeStatic: wormholes,
      explorationAuthority: buildExplorationItems(authority,
        buildExplorationBase(read(path.join(folder, "probe-contracts.json")), clientBuild), wormholes, generatedAt),
      npcStandingsAuthority: rebuildStandings(sdeDir, source, generatedAt),
      trigDrifterSpawnAuthority: buildTrigDrifterSystems(authority, generatedAt),
      moonMiningPoints: await buildMoonMiningPoints(authority, folder),
      shipInsurancePrices: buildInsurancePrices(authority),
      researchFieldAuthority: await buildResearchFields(sdeDir),
      missionAuthority,
      shipSkinComponentAuthority: skinComponents,
      shipSkinSequencingAuthority: sequencing,
      shipSkinMarketAuthority: buildSkinrMarketAuthority(authority, sequencing.maxTier),
      ...await compileDungeons(folder, scratch, clientBuild, seed, authority, missionAuthority, sdeDir, build),
    });
    for (const table of GENERATED) assert.ok(tables[table], `Missing regenerated setup table ${table}`);
    return { authority, tables, extraction: extractionRecord(clientBuild, started, recordsSha256) };
  } finally {
    assert.equal(path.dirname(fs.realpathSync(scratch)), fs.realpathSync(os.tmpdir()));
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

module.exports = { buildSetupTables };
