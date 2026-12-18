"use strict";

const assert = require("node:assert/strict");
const native = require("./build-anomaly-layouts");
const selector = require("../ClientDungeonCompiler/build-ded-rated-site-target-manifest");
const nativeFacts = require("./native-room-layout-facts");

const spec = Object.freeze({ family: "ded_rated", packID: "evejs.ded-rated-sites",
  schema: "evejs.generated-pack-ded-rated-sites.v1", selector,
  siteKinds: ["signature", "escalation"], projectLayout: nativeFacts,
  validateTarget(target) {
    const reviewed = selector.REVIEWED_BY_ID.get(target.sourceDungeonID);
    assert.ok(reviewed, `${target.templateID} is not a reviewed DED layout`);
    assert.equal(target.siteKind, reviewed.siteKind, `${target.templateID} signature/escalation selection changed`);
    assert.equal(target.dedRating, reviewed.rating, `${target.templateID} DED rating changed`);
  } });

const compileDedLayouts = options => native.compileAnomalyLayouts(options, spec);
const buildDedLayouts = options => native.buildAnomalyLayouts(options, spec);

module.exports = { buildDedLayouts, compileDedLayouts };
