"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { resolveClientBuild } = require("../ClientDungeonCompiler/lib/clientSdeRoot");
const selector = require("../ClientDungeonCompiler/build-pirate-exploration-target-manifests");
const { compilers } = require("../ClientDungeonCompiler/lib/pirateExplorationCompiler");
const { rebuildDungeonTemplateFacts } = require("./build-dungeon-template-facts");

// Native optional layouts are generated independently of installed packs. This
// namespace does not admit sites; a pack still owns selection and server policy.
async function buildPirateLayouts({ sourceRoot, scratch, build, resourceManifest, clientData }) {
  resolveClientBuild(sourceRoot, { clientBuild: build });
  assert.equal(clientData.build, build, "Pirate layouts need matching native dungeon facts");
  assert.ok(resourceManifest, "Pirate selection needs the freshly generated resource manifest");
  const result = {
    schema: "evejs.generated-pack-pirate-exploration.v1", clientBuild: build,
    targetManifestsByFamily: {}, targetManifestSha256ByFamily: {},
    sourcesByFamily: {}, countsByFamily: {}, templatesByID: {},
  };
  for (const family of ["pirate_relic", "pirate_data"]) {
    const manifest = await selector.buildManifest(family, { sourceRoot, clientBuild: build, resourceManifest });
    const text = selector.serializeManifest(manifest);
    const manifestPath = path.join(scratch, `${family}.json`);
    fs.writeFileSync(manifestPath, text);
    const compiler = compilers[family];
    const compiled = await compiler.compilePack({ sourceRoot, manifestPath, clientBuild: build });
    const audit = compiler.auditPack(compiled, { clientBuild: build });
    assert.ok(audit.valid, `Invalid native ${family} layouts: ${audit.errors.join("; ")}`);
    await rebuildDungeonTemplateFacts({ templatesByID: compiled.templatesByID, clientData, counts: {}, source: {} }, sourceRoot);
    for (const [id, template] of Object.entries(compiled.templatesByID)) {
      assert.ok(!Object.hasOwn(result.templatesByID, id), `Duplicate native pirate layout ${id}`);
      template.metadataOnly = false;
      result.templatesByID[id] = template;
    }
    result.targetManifestsByFamily[family] = manifest;
    result.targetManifestSha256ByFamily[family] = crypto.createHash("sha256").update(text).digest("hex");
    result.sourcesByFamily[family] = compiled.source;
    result.countsByFamily[family] = compiled.counts;
  }
  return result;
}

module.exports = { buildPirateLayouts };
