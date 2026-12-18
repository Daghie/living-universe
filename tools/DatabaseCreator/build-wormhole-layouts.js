"use strict";

const assert = require("node:assert/strict");
const native = require("./build-anomaly-layouts");
const nativeFacts = require("./native-room-layout-facts");
const selector = require("../ClientDungeonCompiler/build-wormhole-site-target-manifests");
const FAMILIES = Object.freeze(Object.keys(selector.FAMILY_SPECS));

function familySpec(family) {
  const selected = selector.FAMILY_SPECS[family];
  assert.ok(selected, `Unknown native wormhole family ${family}`);
  const names = selector.buildNameIndex(selected.classesByName);
  return { family, packID: selector.PACK_ID,
    schema: "evejs.generated-pack-wormhole-family.v1", siteFamily: selected.siteFamily, siteKinds: [selected.siteKind],
    selector: { serializeManifest: selector.serializeManifest,
      buildManifest: options => selector.buildManifest(family, options) }, projectLayout: nativeFacts,
    validateTarget(target) {
      const reviewed = names.get(target.resolvedName);
      assert.ok(reviewed, `${target.templateID} is not a reviewed ${family} layout`);
      assert.ok(selected.archetypeIDs.includes(target.archetypeID), "Wormhole archetype changed");
      assert.equal(target.entryTypeID, selected.entryTypeID, "Wormhole entry changed");
      for (const [field, expected] of [["factionID", selector.SLEEPER_FACTION_ID], ["factionKey", selector.SLEEPER_FACTION_KEY],
        ["siteTier", reviewed.tier], ["siteVariant", reviewed.variant], ["difficulty", reviewed.expectedDifficulty],
        ["wormholeClassID", reviewed.classID]])
        assert.equal(target[field], expected, `${target.templateID} ${field} changed`);
      assert.deepEqual(target.wormholeClasses, [reviewed.classID], "Wormhole class selection changed");
    } };
}

const compileWormholeLayouts = async options => native.compileAnomalyLayouts(options, familySpec(options.manifest.family));

async function buildWormholeLayouts(options) {
  const result = { schema: "evejs.generated-pack-wormhole-sites.v1", clientBuild: options.build,
    targetManifestsByFamily: {}, targetManifestSha256ByFamily: {}, sourcesByFamily: {}, countsByFamily: {}, layoutsByTemplateID: {} };
  for (const family of FAMILIES) {
    const generated = await native.buildAnomalyLayouts(options, familySpec(family));
    for (const [id, layout] of Object.entries(generated.layoutsByTemplateID)) {
      assert.ok(!Object.hasOwn(result.layoutsByTemplateID, id), `Duplicate native wormhole layout ${id}`);
      result.layoutsByTemplateID[id] = layout;
    }
    result.targetManifestsByFamily[family] = generated.targetManifest;
    result.targetManifestSha256ByFamily[family] = generated.targetManifestSha256;
    result.sourcesByFamily[family] = generated.source;
    result.countsByFamily[family] = generated.counts;
  }
  return result;
}

module.exports = { FAMILIES, buildWormholeLayouts, compileWormholeLayouts };
