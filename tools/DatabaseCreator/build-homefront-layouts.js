"use strict";

// Optional native facts only. Admission, encounters, rewards selected for a
// particular operation, quantities and timing remain retained pack authoring.
const assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const { createInterface } = require("node:readline");
const native = require("../ClientDungeonCompiler/lib/dungeonCompiler");
const { resolveClientBuild } = require("../ClientDungeonCompiler/lib/clientSdeRoot");
const { buildClientLayoutFingerprint } = require("../ClientDungeonCompiler/lib/anomalyPackCompiler");
const { jsonLayout } = require("./build-anomaly-layouts");
const nativeRoomFacts = require("./native-room-layout-facts");
const { validateSdeDirectory } = require("./validate-sde-directory");

// Existing reviewed layouts. New client records do not automatically add sites.
const DUNGEON_IDS = Object.freeze([10238, 10309, 10312, 10320, 10346, 10347, 10367, 10368,
  10369, 10373, 10376, 10377, 10378, 10379, 10380, 10381, 10383, 10384, 10387, 10388,
  10389, 10705, 10713, 10714]);
// Shared Homefront utility hulls and the existing weather choices have native
// facts even when an individual dungeon does not place them as static objects.
const UTILITY_TYPES = [77019, 77183, 77184, 77185, 81402];
const WEATHER_TYPES = [83909, 83910, 83911, 83912, 83913, 85067, 85068, 85069, 85070, 85071,
  85072, 85073, 85074, 85075, 85076];
const EXTRA_TYPE_IDS = Object.freeze([...UTILITY_TYPES, ...WEATHER_TYPES]);
const COMPANIONS = ["grouprewards.jsonl", "typedogma.jsonl", "spacecomponentsbytype.jsonl"];

async function readRecords(sourceRoot, name, selected = null) {
  const result = {};
  const stream = createInterface({ input: fs.createReadStream(path.join(sourceRoot, name), { encoding: "utf8" }), crlfDelay: Infinity });
  for await (const line of stream) {
    if (!line) continue;
    const { _key, ...record } = JSON.parse(line);
    assert.ok(Number.isSafeInteger(_key) && _key > 0, `Invalid native ${name} record key`);
    if (selected && !selected.has(_key)) continue;
    assert.ok(!Object.hasOwn(result, _key), `Repeated native ${name} record ${_key}`);
    result[_key] = record;
  }
  assert.ok(Object.keys(result).length > 0, `Missing selected native ${name} records`);
  return result;
}

async function buildHomefrontLayouts({ sourceRoot, build, clientData, sdeDir, sdeBuild = build }) {
  resolveClientBuild(sourceRoot, { clientBuild: build });
  assert.equal(clientData?.build, build, "Homefront facts require matching native dungeon facts");
  for (const file of COMPANIONS)
    assert.ok(fs.existsSync(path.join(sourceRoot, file)), `Missing native ${file}; export matching client records and run CreateDatabase.bat /force`);
  validateSdeDirectory(sdeDir, sdeBuild);
  const inputs = await native.loadDungeonInputs(sourceRoot, DUNGEON_IDS, { clientBuild: build, additionalTypeIDs: EXTRA_TYPE_IDS });
  assert.equal(inputs.dungeonsByID.size, DUNGEON_IDS.length, "Missing reviewed Homefront dungeons");
  const layoutsByTemplateID = {}, targets = [], typeIDs = new Set(EXTRA_TYPE_IDS);
  const counts = { layoutCount: 0, sourceObjectCount: 0, roomCount: 0, gateCount: 0, entityAnchorCount: 0 };
  for (const id of DUNGEON_IDS) {
    const dungeon = inputs.dungeonsByID.get(id);
    assert.ok(dungeon, `Missing reviewed Homefront dungeon ${id}`);
    assert.equal(dungeon.archetypeID, 70, `Homefront ${id} archetype changed`);
    assert.equal(dungeon.entryTypeID, 28356, `Homefront ${id} anomaly entry changed`);
    const ir = native.compileDungeonIR(dungeon, inputs, { clientBuild: build });
    assert.equal(ir.audit.valid, true, `Invalid native Homefront layout ${id}`);
    const { objectsByID: _lookup, ...layout } = ir, projected = nativeRoomFacts(layout);
    const serializationAudit = { signedZeroNormalizationCount: 0 };
    const serialized = jsonLayout(projected, serializationAudit), templateID = `client-dungeon:${id}`;
    layoutsByTemplateID[templateID] = { templateID, sourceDungeonID: id,
      layoutFingerprint: buildClientLayoutFingerprint(projected), ...serialized, serializationAudit };
    for (const object of ir.objects) typeIDs.add(object.typeID);
    targets.push({ templateID, sourceDungeonID: id, resolvedName: ir.resolvedName,
      archetypeID: dungeon.archetypeID, entryTypeID: dungeon.entryTypeID,
      objectCount: ir.objects.length, roomCount: ir.rooms.length, gateCount: ir.gates.length,
      entityAnchorCount: ir.entityAnchors.length });
    counts.layoutCount++; counts.sourceObjectCount += ir.objects.length; counts.roomCount += ir.rooms.length;
    counts.gateCount += ir.gates.length; counts.entityAnchorCount += ir.entityAnchors.length;
  }
  const targetManifest = { schema: "evejs.client-dungeon-target-manifest.v1", family: "homefront", packID: "evejs.homefront",
    source: { clientBuild: build }, summary: { targetCount: targets.length }, targets };
  const groupRewardsByID = await readRecords(sourceRoot, "grouprewards.jsonl");
  const dogmaByTypeID = await readRecords(sourceRoot, "typedogma.jsonl", typeIDs);
  const componentsByTypeID = await readRecords(sourceRoot, "spacecomponentsbytype.jsonl", typeIDs);
  for (const id of EXTRA_TYPE_IDS) {
    assert.ok(inputs.typesByID.has(id), `Missing native Homefront utility/weather type ${id}`);
  }
  for (const id of WEATHER_TYPES) assert.ok(componentsByTypeID[id]?.appliedProximityEffects, `Missing native Homefront weather effects ${id}`);
  for (const id of UTILITY_TYPES) assert.ok(dogmaByTypeID[id], `Missing native Homefront utility Dogma ${id}`);
  const regions = await readRecords(sdeDir, "mapRegions.jsonl");
  const systems = await readRecords(sdeDir, "mapSolarSystems.jsonl");
  const systemFactsByID = Object.fromEntries(Object.entries(systems).map(([key, row]) => {
    assert.ok(regions[row.regionID] && Number.isFinite(row.securityStatus), `Missing native Homefront system facts ${key}`);
    return [key, { solarSystemID: Number(key), regionID: row.regionID, security: row.securityStatus,
      factionID: row.factionID ?? null, regionFactionID: regions[row.regionID].factionID ?? null }];
  }));
  const serializationAudit = { signedZeroNormalizationCount: 0 };
  const resources = JSON.parse(fs.readFileSync(path.join(sourceRoot, "resources.json"), "utf8"));
  return jsonLayout({ schema: "evejs.generated-pack-homefront.v1", clientBuild: build, targetManifest,
    targetManifestSha256: crypto.createHash("sha256").update(JSON.stringify(targetManifest, null, 2) + "\n").digest("hex"),
    source: { provider: "Installed EVE client", clientBuild: build,
      resources: Object.fromEntries(["dungeons", "grouprewards", "typedogma", "spacecomponentsbytype"].map(name => {
        assert.ok(/^[a-f0-9]{64}$/.test(resources[name]?.sha256 || ""), `Missing native Homefront resource provenance ${name}`);
        return [name, resources[name]];
      })),
      files: await native.buildSourceFileManifest(sourceRoot, [...native.CORE_FILES, ...Object.values(native.COMPANION_FILES), ...COMPANIONS]),
      sde: { provider: "CCP public static-data JSONL", build: sdeBuild,
        files: await native.buildSourceFileManifest(sdeDir, ["_sde.jsonl", "mapSolarSystems.jsonl", "mapRegions.jsonl"]) } },
    counts: { ...counts, groupRewardCount: Object.keys(groupRewardsByID).length,
      dogmaTypeCount: Object.keys(dogmaByTypeID).length, componentTypeCount: Object.keys(componentsByTypeID).length,
      systemCount: Object.keys(systemFactsByID).length },
    layoutsByTemplateID, groupRewardsByID, dogmaByTypeID, componentsByTypeID, systemFactsByID }, serializationAudit);
}

module.exports = { DUNGEON_IDS, EXTRA_TYPE_IDS, buildHomefrontLayouts };
