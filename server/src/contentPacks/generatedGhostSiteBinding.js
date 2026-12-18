"use strict";

const assert = require("node:assert/strict");
const { createAnomalyBinding } = require("./generatedAnomalyBinding");
const codec = require("./combatLayoutAuthoring");
const selector = require("../../../tools/ClientDungeonCompiler/build-ghost-site-target-manifest");
const rooms = require("./nativeRoomBindingValidation");
const names = selector.buildTargetNameIndex();
const fields = ["factionKey", "siteTier", "siteVariant"];
const expectedIdentity = evidence => [evidence.factionKey, evidence.tier, evidence.variant];
const binding = createAnomalyBinding({ label: "ghost", family: "ghost", packID: selector.PACK_ID,
  namespace: "generatedPackGhostSites", schema: "evejs.generated-pack-ghost-sites.v1", siteFamily: "ghost", siteKinds: ["signature"],
  bindingField: "nativeGhostBinding", authoringField: "ghostAuthoring", identityFields: fields,
  encodeAuthoring: codec.encodeRoomAuthoring, renderAuthoring: codec.renderRoomAuthoring,
  capability: "dungeon.generated-ghost-site-bindings.v1", errorCode: "CONTENT_PACK_GENERATED_GHOST_UNAVAILABLE",
  environmentExclusions: rooms.retainedContainerIDs,
  validateIdentity(template) {
    assert.ok([...names.values()].some(evidence => expectedIdentity(evidence).every((value, index) => template[fields[index]] === value)),
      `${template.templateID} has an unreviewed ghost identity`);
  },
  validateTarget(template, target, layout) {
    const reviewed = names.get(layout.resolvedName);
    assert.ok(reviewed, "Ghost native name is outside the reviewed family");
    for (const [index, field] of fields.entries()) {
      assert.equal(template[field], expectedIdentity(reviewed)[index], `Ghost retained ${field} differs`);
      assert.equal(target[field], template[field], `Ghost target ${field} differs`);
    }
    assert.equal(target.resolvedName, layout.resolvedName, "Ghost target name differs");
    assert.equal(target.spawnFamilyKey, "ghost", "Ghost target family differs");
    assert.equal(target.siteFamily, "ghost", "Ghost target site family differs");
    assert.equal(target.siteKind, "signature", "Ghost target kind differs");
    for (const source of [target, layout.dungeon]) {
      assert.equal(source.archetypeID, selector.GHOST_SITE_ARCHETYPE_ID, "Ghost native archetype differs");
      assert.equal(source.factionID, reviewed.factionID, "Ghost native faction differs");
      assert.equal(source.difficulty, reviewed.expectedDifficulty, "Ghost native difficulty differs");
      assert.equal(source.entryTypeID, selector.DEADSPACE_SIGNATURE_ENTRY_TYPE_ID, "Ghost signature entry differs");
    }
    assert.equal(target.initialEntityAnchorCount, 0, "Ghost response fleet became an initial wave");
    assert.equal(target.deferredEntityAnchorCount, 1, "Ghost response fleet anchor coverage differs");
    assert.equal(layout.entityAnchors.length, 1, "Ghost native response fleet anchor coverage differs");
    rooms.validateNativeRoomLayout(layout, target, "Ghost");
  },
  validateResolved(result, layout) {
    rooms.validateRetainedGateRouting(result, layout, "Ghost");
    rooms.validateRetainedContainers(result, layout, "Ghost", [306]);
  } });

module.exports = { CAPABILITY: binding.CAPABILITY, POLICY_VERSION: binding.POLICY_VERSION,
  projectGhostAuthoring: binding.projectAuthoring, validateGhostBinding: binding.validateBinding, resolveGhostBinding: binding.resolveBinding };
