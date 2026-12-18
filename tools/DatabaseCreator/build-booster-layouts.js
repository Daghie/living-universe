"use strict";

const assert = require("node:assert/strict");
const native = require("./build-anomaly-layouts");
const nativeFacts = require("./native-room-layout-facts");
const selector = require("../ClientDungeonCompiler/build-booster-site-target-manifests");
const FAMILIES = Object.freeze(["booster_lab", "booster_facility"]);

function familySpec(family) {
  assert.ok(FAMILIES.includes(family), `Unknown native booster family ${family}`);
  const names = selector.buildNameIndex(selector.FAMILY_SPECS[family].entries());
  return { family, packID: selector.PACK_ID,
    schema: "evejs.generated-pack-booster-family.v1", siteFamily: "combat_hacking", siteKinds: ["signature"],
    selector: { serializeManifest: selector.serializeManifest,
      buildManifest: options => selector.buildManifest(family, options) }, projectLayout: nativeFacts,
    validateTarget(target) {
      const reviewed = names.get(target.resolvedName);
      assert.ok(reviewed, `${target.templateID} is not a reviewed ${family} layout`);
      assert.ok(selector.ARCHETYPE_IDS.includes(target.archetypeID), "Booster archetype changed");
      assert.equal(target.entryTypeID, 19728, "Booster signature entry changed");
      for (const [field, expected] of [["factionID", reviewed.factionID], ["factionKey", reviewed.factionKey],
        ["siteTier", reviewed.tier], ["siteVariant", reviewed.variant], ["boosterLine", reviewed.boosterLine],
        ["difficulty", reviewed.expectedDifficulty]])
        assert.equal(target[field], expected, `${target.templateID} ${field} changed`);
      assert.deepEqual(target.securityBands, [reviewed.band], "Booster selection band changed");
    } };
}

const compileBoosterLayouts = async options => native.compileAnomalyLayouts(options, familySpec(options.manifest.family));

async function buildBoosterLayouts(options) {
  const result = { schema: "evejs.generated-pack-booster-production.v1", clientBuild: options.build,
    targetManifestsByFamily: {}, targetManifestSha256ByFamily: {}, sourcesByFamily: {}, countsByFamily: {}, layoutsByTemplateID: {} };
  for (const family of FAMILIES) {
    const generated = await native.buildAnomalyLayouts(options, familySpec(family));
    for (const [id, layout] of Object.entries(generated.layoutsByTemplateID)) {
      assert.ok(!Object.hasOwn(result.layoutsByTemplateID, id), `Duplicate native booster layout ${id}`);
      result.layoutsByTemplateID[id] = layout;
    }
    result.targetManifestsByFamily[family] = generated.targetManifest;
    result.targetManifestSha256ByFamily[family] = generated.targetManifestSha256;
    result.sourcesByFamily[family] = generated.source;
    result.countsByFamily[family] = generated.counts;
  }
  return result;
}

module.exports = { FAMILIES, buildBoosterLayouts, compileBoosterLayouts };
