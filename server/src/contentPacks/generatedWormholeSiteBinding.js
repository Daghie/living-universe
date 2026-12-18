"use strict";

const assert = require("node:assert/strict");
const { createAnomalyBinding } = require("./generatedAnomalyBinding");
const codec = require("./wormholeLayoutAuthoring");
const nativeCodec = require("./combatLayoutAuthoring");
const selector = require("../../../tools/ClientDungeonCompiler/build-wormhole-site-target-manifests");
const rooms = require("./nativeRoomBindingValidation");
const CAPABILITY = "dungeon.generated-wormhole-site-bindings.v1", POLICY_VERSION = 1;
const fields = ["factionKey", "siteTier", "siteVariant", "wormholeClassID", "wormholeClasses"];
const identity = evidence => [evidence.factionKey, evidence.tier, evidence.variant, evidence.classID, [evidence.classID]];

const families = Object.fromEntries(Object.entries(selector.FAMILY_SPECS).map(([family, spec]) => {
  const names = selector.buildNameIndex(spec.classesByName);
  return [family, createAnomalyBinding({ label: "wormhole", family, packID: selector.PACK_ID,
    namespace: "generatedPackWormholeSites", schema: "evejs.generated-pack-wormhole-sites.v1", manifestsByFamily: true,
    siteFamily: spec.siteFamily, siteKinds: [spec.siteKind], bindingField: "nativeWormholeBinding", authoringField: "wormholeAuthoring",
    identityFields: fields, encodeAuthoring: codec.encodeWormholeAuthoring, renderAuthoring: codec.renderWormholeAuthoring,
    capability: CAPABILITY, errorCode: "CONTENT_PACK_GENERATED_WORMHOLE_UNAVAILABLE",
    environmentExclusions: result => new Set((result.clientDungeonContent.containerObjects || []).map(row => row.objectID)),
    validateIdentity(template) {
      assert.ok([...names.values()].some(evidence => {
        try { assert.deepEqual(fields.map(field => template[field]), identity(evidence)); return true; }
        catch { return false; }
      }), `${template.templateID} has an unreviewed wormhole identity`);
    },
    validateTarget(template, target, layout) {
      const evidence = names.get(layout.resolvedName);
      assert.ok(evidence, "Wormhole native name is outside the reviewed family");
      for (const [index, field] of fields.entries()) {
        assert.deepEqual(template[field], identity(evidence)[index], `Wormhole retained ${field} differs`);
        assert.deepEqual(target[field], template[field], `Wormhole target ${field} differs`);
      }
      for (const [field, expected] of [["resolvedName", layout.resolvedName], ["spawnFamilyKey", family],
        ["siteFamily", spec.siteFamily], ["siteKind", spec.siteKind]])
        assert.equal(target[field], expected, `Wormhole target ${field} differs`);
      for (const source of [target, layout.dungeon]) {
        assert.ok(spec.archetypeIDs.includes(source.archetypeID), "Wormhole native archetype differs");
        assert.equal(source.factionID, selector.SLEEPER_FACTION_ID, "Wormhole native faction differs");
        assert.equal(source.difficulty, evidence.expectedDifficulty, "Wormhole native difficulty differs");
        assert.equal(source.entryTypeID, spec.entryTypeID, "Wormhole native entry differs");
      }
      rooms.validateNativeRoomLayout(layout, target, "Wormhole");
    },
    validateResolved(result, layout) {
      rooms.validateRetainedGateRouting(result, layout, "Wormhole");
      if (spec.siteKind === "signature") rooms.validateRetainedContainers(result, layout, "Wormhole", [306, 1207]);
      else assert.equal((result.clientDungeonContent.containerObjects || []).length, 0, "Wormhole combat container selection differs");
      const c = result.clientDungeonContent, values = nativeCodec.createNativeContext(layout, "room_v1", {
        clientDungeonContent: { containerObjects: c.containerObjects || [] },
      });
      for (const object of c.objects) for (const [field, value] of Object.entries(values.value("object", String(object.objectID))))
        assert.deepEqual(object[field], value, `Wormhole object ${object.objectID} ${field} differs from native facts`);
      for (const [field, kind] of [["environmentProps", "environment"], ["miningRocks", "rock"], ["controllers", "object"],
        ["weatherObjects", "object"], ["sentryGuns", "sentry"]]) for (const row of result.populationHints[field]) {
        const native = values.value(kind, String(row.objectID));
        for (const key of ["typeID", "roomID", "roomKey", "dunObjectID", "sourcePosition", "positionOffset", "dunRotation", "sourceFields"])
          if (Object.hasOwn(native, key)) assert.deepEqual(row[key], native[key], `Wormhole ${field} ${row.objectID} ${key} differs from native facts`);
      }
      for (const parent of [c, result.populationHints]) {
        for (const [field, expected, kind, key] of [["guardCommands", layout.guardCommands, "guard", row => String(row.objectID)],
          ["triggers", layout.triggers, "trigger", row => `${row.kind}:${row.objectID}:${row.entityID || 0}`]]) {
          assert.deepEqual(parent[field].map(key), expected.map(key), `Wormhole native ${field} coverage differs`);
          for (const row of parent[field]) for (const [name, value] of Object.entries(values.value(kind, key(row))))
            assert.deepEqual(row[name], value, `Wormhole native ${field} ${name} differs`);
        }
      }
    } })];
}));

function bindingFor(template) {
  const binding = families[template.spawnFamilyKey];
  assert.ok(binding, `${template.templateID} has an unreviewed wormhole family`);
  return binding;
}

module.exports = { CAPABILITY, POLICY_VERSION,
  projectWormholeAuthoring: (template, layout, prior) => bindingFor(template).projectAuthoring(template, layout, prior),
  validateWormholeBinding: (template, id) => bindingFor(template).validateBinding(template, id),
  resolveWormholeBinding: (template, base) => bindingFor(template).resolveBinding(template, base) };
