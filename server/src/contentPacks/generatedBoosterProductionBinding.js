"use strict";

const assert = require("node:assert/strict");
const { createAnomalyBinding } = require("./generatedAnomalyBinding");
const codec = require("./combatLayoutAuthoring");
const selector = require("../../../tools/ClientDungeonCompiler/build-booster-site-target-manifests");
const rooms = require("./nativeRoomBindingValidation");
const CAPABILITY = "dungeon.generated-booster-production-bindings.v1", POLICY_VERSION = 1;
const fields = ["factionKey", "siteTier", "siteVariant", "boosterLine"];
const expectedIdentity = evidence => [evidence.factionKey, evidence.tier, evidence.variant, evidence.boosterLine];

const families = Object.fromEntries(Object.entries(selector.FAMILY_SPECS).map(([family, spec]) => {
  const names = selector.buildNameIndex(spec.entries());
  const validateIdentity = template => {
    assert.ok([...names.values()].some(evidence => expectedIdentity(evidence).every((value, index) => template[fields[index]] === value)),
      `${template.templateID} has an unreviewed booster identity`);
  };
  return [family, createAnomalyBinding({ label: "booster", family, packID: selector.PACK_ID,
    namespace: "generatedPackBoosterProduction", schema: "evejs.generated-pack-booster-production.v1", manifestsByFamily: true,
    siteFamily: "combat_hacking", siteKinds: ["signature"], bindingField: "nativeBoosterBinding", authoringField: "boosterAuthoring",
    identityFields: fields, encodeAuthoring: codec.encodeRoomAuthoring, renderAuthoring: codec.renderRoomAuthoring,
    capability: CAPABILITY, errorCode: "CONTENT_PACK_GENERATED_BOOSTER_UNAVAILABLE", validateIdentity,
    environmentExclusions: rooms.retainedContainerIDs,
    validateTarget(template, target, layout) {
      const reviewed = names.get(layout.resolvedName);
      assert.ok(reviewed, "Booster native name is outside the reviewed family");
      for (const [index, field] of fields.entries()) {
        assert.equal(template[field], expectedIdentity(reviewed)[index], `Booster retained ${field} differs`);
        assert.equal(target[field], template[field], `Booster target ${field} differs`);
      }
      assert.equal(target.resolvedName, layout.resolvedName, "Booster target name differs");
      assert.equal(target.spawnFamilyKey, family, "Booster target family differs");
      assert.equal(target.siteFamily, "combat_hacking", "Booster target site family differs");
      assert.equal(target.siteKind, "signature", "Booster target kind differs");
      assert.deepEqual(target.securityBands, [reviewed.band], "Booster target band differs");
      assert.deepEqual(template.securityBands || template.boosterAuthoring.securityBands, [reviewed.band], "Booster retained band differs");
      for (const source of [target, layout.dungeon]) {
        assert.ok(selector.ARCHETYPE_IDS.includes(source.archetypeID), "Booster native archetype differs");
        assert.equal(source.factionID, reviewed.factionID, "Booster native faction differs");
        assert.equal(source.difficulty, reviewed.expectedDifficulty, "Booster native difficulty differs");
        assert.equal(source.entryTypeID, 19728, "Booster signature entry differs");
      }
      rooms.validateNativeRoomLayout(layout, target, "Booster");
    },
    validateResolved(result, layout) {
      rooms.validateRetainedGateRouting(result, layout, "Booster");
      rooms.validateRetainedContainers(result, layout, "Booster", [306, 1207]);
    } })];
}));

function bindingFor(template) {
  const binding = families[template.spawnFamilyKey];
  if (!binding) throw new Error(`${template.templateID} has an unreviewed booster family`);
  return binding;
}

module.exports = { CAPABILITY, POLICY_VERSION,
  projectBoosterAuthoring: (template, layout) => bindingFor(template).projectAuthoring(template, layout),
  validateBoosterBinding: (template, id) => bindingFor(template).validateBinding(template, id),
  resolveBoosterBinding: (template, base) => bindingFor(template).resolveBinding(template, base) };
