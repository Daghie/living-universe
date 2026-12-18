"use strict";

const assert = require("node:assert/strict");
const { createAnomalyBinding } = require("./generatedAnomalyBinding");
const codec = require("./combatLayoutAuthoring");
const { REVIEWED_BY_ID } = require("../../../tools/ClientDungeonCompiler/build-ded-rated-site-target-manifest");
const { validateNativeRoomLayout, validateRetainedGateRouting } = require("./nativeRoomBindingValidation");

function validateIdentity(template) {
  const reviewed = REVIEWED_BY_ID.get(template.sourceDungeonID);
  if (!reviewed || template.dedRating !== reviewed.rating || template.siteKind !== reviewed.siteKind)
    throw new Error(`${template.templateID} has an unreviewed DED rating or signature/escalation selection`);
}

const binding = createAnomalyBinding({ label: "DED", family: "ded_rated", packID: "evejs.ded-rated-sites",
  namespace: "generatedPackDedRatedSites", schema: "evejs.generated-pack-ded-rated-sites.v1",
  bindingField: "nativeDedBinding", authoringField: "dedAuthoring", identityFields: ["dedRating"],
  siteKinds: ["signature", "escalation"], encodeAuthoring: codec.encodeDedAuthoring, renderAuthoring: codec.renderDedAuthoring,
  capability: "dungeon.generated-ded-rated-site-bindings.v1", errorCode: "CONTENT_PACK_GENERATED_DED_UNAVAILABLE",
  validateIdentity,
  validateTarget(template, target, layout) {
    validateIdentity(template);
    const reviewed = REVIEWED_BY_ID.get(template.sourceDungeonID);
    assert.equal(target.siteKind, template.siteKind, "DED target site kind differs");
    assert.equal(target.dedRating, template.dedRating, "DED target rating differs");
    assert.equal(target.randomSpawnEligible, template.siteKind === "signature", "DED random-signature boundary differs");
    assert.equal(target.factionID, reviewed.factionID, "DED target faction differs");
    assert.equal(layout.dungeon.factionID, reviewed.factionID, "DED native faction differs");
    assert.equal(layout.resolvedName, reviewed.resolvedName, "DED native reviewed name differs");
    validateNativeRoomLayout(layout, target, "DED");
  },
  validateResolved(result, layout) {
    validateRetainedGateRouting(result, layout, "DED");
  } });

module.exports = { CAPABILITY: binding.CAPABILITY, POLICY_VERSION: binding.POLICY_VERSION,
  projectDedAuthoring: binding.projectAuthoring, validateDedBinding: binding.validateBinding, resolveDedBinding: binding.resolveBinding };
