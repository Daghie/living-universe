"use strict";

const assert = require("node:assert/strict");
const native = require("./build-anomaly-layouts");
const nativeFacts = require("./native-room-layout-facts");
const selector = require("../ClientDungeonCompiler/build-ghost-site-target-manifest");
const names = selector.buildTargetNameIndex();
const spec = Object.freeze({ family: "ghost", packID: selector.PACK_ID,
  schema: "evejs.generated-pack-ghost-sites.v1", siteFamily: "ghost", siteKinds: ["signature"],
  selector, projectLayout: nativeFacts,
  validateTarget(target) {
    const reviewed = names.get(target.resolvedName);
    assert.ok(reviewed, `${target.templateID} is not a reviewed ghost layout`);
    assert.equal(target.archetypeID, selector.GHOST_SITE_ARCHETYPE_ID, "Ghost archetype changed");
    assert.equal(target.entryTypeID, selector.DEADSPACE_SIGNATURE_ENTRY_TYPE_ID, "Ghost signature entry changed");
    for (const [field, expected] of [["factionID", reviewed.factionID], ["factionKey", reviewed.factionKey],
      ["siteTier", reviewed.tier], ["siteVariant", reviewed.variant], ["difficulty", reviewed.expectedDifficulty],
      ["initialEntityAnchorCount", 0], ["deferredEntityAnchorCount", 1]])
      assert.equal(target[field], expected, `${target.templateID} ${field} changed`);
  } });

const compileGhostLayouts = options => native.compileAnomalyLayouts(options, spec);
const buildGhostLayouts = options => native.buildAnomalyLayouts(options, spec);

module.exports = { buildGhostLayouts, compileGhostLayouts };
