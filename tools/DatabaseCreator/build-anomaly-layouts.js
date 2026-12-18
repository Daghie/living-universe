"use strict";

// Shared native facts for combat-site families. Selection belongs to the family
// manifest; NPC composition and trigger planning stay in retained authoring.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { resolveClientBuild } = require("../ClientDungeonCompiler/lib/clientSdeRoot");
const native = require("../ClientDungeonCompiler/lib/dungeonCompiler");
const { buildClientLayoutFingerprint } = require("../ClientDungeonCompiler/lib/anomalyPackCompiler");

function jsonLayout(value, audit) {
  if (typeof value === "number") {
    assert.ok(Number.isFinite(value), "Native anomaly layout contains a non-finite number");
    if (Object.is(value, -0)) { audit.signedZeroNormalizationCount++; return 0; }
    return value;
  }
  if (value === null || ["string", "boolean"].includes(typeof value)) return value;
  if (Array.isArray(value)) return value.map(item => jsonLayout(item, audit));
  assert.ok(value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype,
    "Native anomaly layout contains a value JSON cannot preserve");
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, jsonLayout(item, audit)]));
}

async function compileAnomalyLayouts({ sourceRoot, build, manifest }, spec) {
  resolveClientBuild(sourceRoot, { clientBuild: build, manifestBuild: manifest.source?.clientBuild });
  assert.equal(manifest.schema, "evejs.client-dungeon-target-manifest.v1");
  assert.equal(manifest.family, spec.family); assert.equal(manifest.packID, spec.packID);
  assert.ok(Array.isArray(manifest.targets) && manifest.targets.length > 0, "Missing native anomaly layout targets");
  assert.equal(manifest.summary?.targetCount, manifest.targets.length, "Anomaly manifest target count differs");
  const ids = manifest.targets.map(target => target.sourceDungeonID);
  assert.ok(ids.every(id => Number.isSafeInteger(id) && id > 0) && new Set(ids).size === ids.length,
    "Invalid or duplicate anomaly dungeon IDs");
  const inputs = await native.loadDungeonInputs(sourceRoot, ids, { clientBuild: build });
  const layoutsByTemplateID = {};
  const counts = { layoutCount: 0, sourceObjectCount: 0, roomCount: 0, connectionCount: 0,
    entityAnchorCount: 0, guardCommandCount: 0, unsupportedSemanticCount: 0, roleCounts: {} };
  for (const target of manifest.targets) {
    assert.equal(target.templateID, `client-dungeon:${target.sourceDungeonID}`);
    assert.equal(target.spawnFamilyKey, spec.family);
    assert.equal(target.siteFamily, spec.siteFamily || "combat");
    assert.ok((spec.siteKinds || ["anomaly"]).includes(target.siteKind), `${target.templateID} has an unsupported site kind`);
    if (spec.validateTarget) spec.validateTarget(target);
    const dungeon = inputs.dungeonsByID.get(target.sourceDungeonID);
    assert.ok(dungeon, `Missing anomaly dungeon ${target.sourceDungeonID}`);
    const ir = native.compileDungeonIR(dungeon, inputs, { clientBuild: build });
    for (const field of ["archetypeID", "factionID", "entryObjectID", "entryTypeID", "difficulty"])
      assert.equal(dungeon[field], target[field], `${target.templateID} ${field} differs from manifest`);
    assert.equal(ir.resolvedName, target.resolvedName, `${target.templateID} name differs from manifest`);
    for (const [actual, expected] of [["roomCount", "roomCount"], ["sourceObjectCount", "objectCount"],
      ["connectionCount", "connectionCount"], ["entityAnchorCount", "entityAnchorCount"],
      ["guardCommandCount", "guardedObjectCount"]])
      assert.equal(ir.audit[actual], target[expected], `${target.templateID} ${actual} differs from manifest`);
    assert.ok(ir.audit.entityAnchorCount > 0, `${target.templateID} has no native NPC anchors`);
    // The Map is only a derived lookup. JSON has no signed zero; count that
    // normalization explicitly and reject other values it cannot preserve.
    const { objectsByID: _lookup, ...layout } = ir;
    const projected = spec.projectLayout ? spec.projectLayout(layout) : layout;
    const serializationAudit = { signedZeroNormalizationCount: 0 };
    const serialized = jsonLayout(projected, serializationAudit);
    layoutsByTemplateID[target.templateID] = { templateID: target.templateID,
      sourceDungeonID: target.sourceDungeonID, layoutFingerprint: buildClientLayoutFingerprint(projected),
      ...serialized, serializationAudit };
    counts.layoutCount++;
    for (const key of Object.keys(counts).filter(key => !["layoutCount", "roleCounts"].includes(key)))
      counts[key] += ir.audit[key];
    for (const [role, count] of Object.entries(ir.audit.roleCounts))
      counts.roleCounts[role] = (counts.roleCounts[role] || 0) + count;
  }
  // Reviewed selectors intentionally omit some optional statistics through
  // their JSON serializer. Return that same representation to callers, rather
  // than retaining undefined properties that disappear only when setup writes.
  const manifestText = spec.selector.serializeManifest(manifest);
  return { schema: spec.schema, clientBuild: build, targetManifest: JSON.parse(manifestText),
    targetManifestSha256: crypto.createHash("sha256").update(manifestText).digest("hex"),
    source: { provider: "Installed EVE client", clientBuild: build,
      files: await native.buildSourceFileManifest(sourceRoot, [...native.CORE_FILES, ...Object.values(native.COMPANION_FILES)]) },
    counts, layoutsByTemplateID };
}

async function buildAnomalyLayouts(options, spec) {
  const { sourceRoot, build, resourceManifest, clientData } = options;
  resolveClientBuild(sourceRoot, { clientBuild: build });
  assert.equal(clientData.build, build, "Anomaly layouts need matching native dungeon facts");
  assert.ok(resourceManifest, "Anomaly selection needs the freshly generated resource manifest");
  const manifest = await spec.selector.buildManifest({ sourceRoot, clientBuild: build, resourceManifest });
  return compileAnomalyLayouts({ sourceRoot, build, manifest }, spec);
}

module.exports = { buildAnomalyLayouts, compileAnomalyLayouts, jsonLayout };
