"use strict";

// Homefront combines native layouts and companion records with independently
// retained encounter rules. Resolving the pack also regenerates admission lists.
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const codec = require("./homefrontLayoutAuthoring");
const { buildClientLayoutFingerprint } = require("../../../tools/ClientDungeonCompiler/lib/anomalyPackCompiler");
const rooms = require("./nativeRoomBindingValidation");
const CAPABILITY = "dungeon.generated-homefront-bindings.v1", POLICY_VERSION = 1;
const IDENTITY = ["templateID", "source", "sourceDungeonID", "siteFamily", "siteKind", "spawnFamilyKey"];
const FAMILIES = ["emergency_aid", "suspicious_signal", "metaliminal_meteoroid", "dread_assault", "abyssal_artifact_recovery",
  "raid", "traffic_stop", "salvage_research", "stabilize_rift"];
const EMPIRES = ["Amarr", "Caldari", "Gallente", "Minmatar"];
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const keys = (value, expected) => assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
const unavailable = cause => Object.assign(new Error(`Matching generated Homefront facts are required; run CreateDatabase.bat /force with matching client/SDE inputs: ${cause.message}`),
  { code: "CONTENT_PACK_GENERATED_HOMEFRONT_UNAVAILABLE", cause });
function scope(template) {
  const h = template.populationHints?.homefront;
  assert.ok(plain(h) && FAMILIES.includes(h.family) && EMPIRES.includes(h.empire) && typeof h.universal === "boolean", "Invalid Homefront family/empire policy");
  assert.equal(template.templateID, `evejs-homefront:${h.family}:${template.sourceDungeonID}`, "Homefront template identity differs");
  assert.equal(template.spawnFamilyKey, `homefront_${h.family}${h.universal ? "" : "_" + h.empire.toLowerCase()}`, "Homefront spawn identity differs");
  return h.universal ? "all" : h.empire;
}
function validateHomefrontBinding(template, id = template.templateID) {
  const b = template.nativeHomefrontBinding, policy = template.homefrontAuthoring;
  assert.ok(plain(b) && plain(policy), `${id} lacks Homefront native binding/authoring`);
  keys(template, [...IDENTITY, "nativeHomefrontBinding", "homefrontAuthoring"]);
  keys(b, ["policyVersion", "clientBuild", "layoutFingerprint", "factsSha256", "policySha256"]);
  assert.equal(b.policyVersion, POLICY_VERSION); assert.ok(Number.isSafeInteger(b.clientBuild) && b.clientBuild > 0);
  assert.ok(digest(b.factsSha256) && digest(b.policySha256) && /^sha256:[a-f0-9]{64}$/.test(b.layoutFingerprint));
  assert.ok(Number.isSafeInteger(template.sourceDungeonID) && template.sourceDungeonID > 0);
  assert.equal(template.templateID, id); assert.equal(template.source, "client");
  assert.equal(template.siteFamily, "combat"); assert.equal(template.siteKind, "anomaly");
  for (const key of IDENTITY) assert.deepEqual(policy[key], template[key], `Homefront authored ${key} differs`);
  scope(policy);
  assert.equal(codec.policySha256(policy), b.policySha256, "Homefront retained policy digest differs");
  // These whole native records must never be hidden in the authored payload.
  const requireRef = (node, kind, refID) => assert.deepEqual(node, { [codec.REF]: kind, id: refID }, `Homefront caches native ${refID}`);
  for (const key of ["archetypeID", "dungeonNameID", "descriptionID", "entryObjectTypeID", "entryRoomKey"])
    requireRef(policy[key], "value", key);
  for (const key of ["clientBuild", "rawDungeonRecord", "audit", "objectives", "unsupportedSemantics"])
    requireRef(policy.clientDungeonContent?.[key], "value", key);
  requireRef(policy.populationHints.homefront.empireSystems, "value", "empireSystems");
}
function validateHomefrontPack(pack) {
  const d = pack.payload?.dungeon || {}, templates = d.templatesByID || {}, profiles = d.spawnProfilesByFamily || {};
  const hasBinding = Object.values(templates).some(t => Object.hasOwn(t, "nativeHomefrontBinding"));
  const hasSystems = Object.values(profiles).some(p => Object.hasOwn(p, "nativeHomefrontSystems"));
  const declared = pack.manifest?.capabilities?.includes(CAPABILITY);
  if (!hasBinding && !hasSystems) return false;
  assert.equal(pack.manifest?.id, "evejs.homefront", "Native Homefront references have the wrong pack owner");
  assert.ok(declared && hasBinding && hasSystems, "Native Homefront references require their capability and complete admission bindings");
  assert.equal(Object.keys(profiles).length, Object.keys(templates).length, "Homefront profile coverage differs");
  const used = new Set();
  for (const [id, template] of Object.entries(templates)) {
    validateHomefrontBinding(template, id);
    const b = template.nativeHomefrontBinding, profile = profiles[template.spawnFamilyKey];
    assert.equal(pack.manifest.builtAgainst?.clientDungeonBuild, b.clientBuild, "Homefront manifest/client builds differ");
    assert.equal(pack.manifest.builtAgainst?.serverSdeBuild, b.clientBuild, "Homefront manifest/SDE builds differ");
    assert.ok(plain(profile) && !Object.hasOwn(profile, "systemIDs"), "Homefront profile caches native systems");
    assert.equal(used.has(template.spawnFamilyKey), false, "Duplicate Homefront profile owner"); used.add(template.spawnFamilyKey);
    assert.deepEqual(profile.templateIDs, [id], "Homefront profile template selection differs");
    assert.deepEqual(profile.nativeHomefrontSystems, { policyVersion: POLICY_VERSION, clientBuild: b.clientBuild,
      factsSha256: b.factsSha256, scope: scope(template.homefrontAuthoring) }, "Homefront admission binding differs");
  }
  return true;
}
function projectHomefrontPack(pack, facts) {
  assert.equal(pack.manifest?.id, "evejs.homefront");
  const result = structuredClone(pack), d = result.payload.dungeon, factsSha256 = codec.policySha256(facts);
  for (const [id, template] of Object.entries(d.templatesByID)) {
    const policy = codec.encodeHomefrontAuthoring(template, facts), selectedScope = scope(template);
    const layout = facts.layoutsByTemplateID[`client-dungeon:${template.sourceDungeonID}`];
    const profile = d.spawnProfilesByFamily[template.spawnFamilyKey];
    assert.deepEqual(profile.templateIDs, [id]);
    assert.deepEqual(profile.systemIDs, codec.empireSystemIDs(facts, selectedScope), `Homefront ${id} territory changed`);
    delete profile.systemIDs;
    profile.nativeHomefrontSystems = { policyVersion: POLICY_VERSION, clientBuild: facts.clientBuild, factsSha256, scope: selectedScope };
    d.templatesByID[id] = { ...Object.fromEntries(IDENTITY.map(key => [key, template[key]])),
      nativeHomefrontBinding: { policyVersion: POLICY_VERSION, clientBuild: facts.clientBuild, factsSha256,
        layoutFingerprint: layout.layoutFingerprint, policySha256: codec.policySha256(policy) }, homefrontAuthoring: policy };
  }
  result.manifest.capabilities = [...new Set([...result.manifest.capabilities, CAPABILITY])];
  result.manifest.builtAgainst = { serverSdeBuild: facts.clientBuild, clientDungeonBuild: facts.clientBuild };
  return result;
}
function resolveHomefrontPack(pack, base) {
  if (!validateHomefrontPack(pack)) return structuredClone(pack.payload?.dungeon || {});
  try {
    const facts = base.generatedPackHomefront, d = pack.payload.dungeon;
    assert.equal(facts?.schema, "evejs.generated-pack-homefront.v1");
    assert.equal(facts.clientBuild, base.clientData?.build);
    assert.equal(facts.source?.clientBuild, facts.clientBuild); assert.equal(facts.source?.sde?.build, facts.clientBuild);
    assert.ok(plain(facts.systemFactsByID) && Object.keys(facts.systemFactsByID).length > 0);
    for (const name of ["dungeons", "grouprewards", "typedogma", "spacecomponentsbytype"])
      assert.ok(digest(facts.source.resources?.[name]?.sha256), `Missing Homefront ${name} provenance`);
    const manifest = facts.targetManifest;
    assert.equal(manifest?.schema, "evejs.client-dungeon-target-manifest.v1");
    assert.equal(manifest.family, "homefront"); assert.equal(manifest.packID, "evejs.homefront");
    assert.equal(manifest.source?.clientBuild, facts.clientBuild);
    assert.equal(facts.targetManifestSha256, crypto.createHash("sha256").update(JSON.stringify(manifest, null, 2) + "\n").digest("hex"));
    const factsSha256 = codec.policySha256(facts), result = structuredClone(d);
    for (const [id, template] of Object.entries(d.templatesByID)) {
      const b = template.nativeHomefrontBinding, nativeID = `client-dungeon:${template.sourceDungeonID}`;
      const layout = facts.layoutsByTemplateID?.[nativeID], targets = manifest.targets.filter(t => t.templateID === nativeID);
      assert.equal(b.clientBuild, facts.clientBuild); assert.equal(b.factsSha256, factsSha256, "Homefront native facts digest differs");
      assert.equal(targets.length, 1); const target = targets[0];
      assert.equal(target.sourceDungeonID, template.sourceDungeonID); assert.equal(layout?.templateID, nativeID);
      assert.equal(layout.sourceDungeonID, template.sourceDungeonID); assert.equal(layout.dungeonID, template.sourceDungeonID);
      assert.equal(layout.clientBuild, facts.clientBuild); assert.equal(layout.audit?.valid, true);
      assert.equal(layout.dungeon.archetypeID, 70); assert.equal(layout.dungeon.entryTypeID, 28356);
      assert.equal(layout.objects.length, target.objectCount); assert.equal(layout.rooms.length, target.roomCount);
      assert.equal(layout.entityAnchors.length, target.entityAnchorCount);
      assert.equal(layout.layoutFingerprint, b.layoutFingerprint);
      assert.equal(buildClientLayoutFingerprint(layout), b.layoutFingerprint);
      rooms.validateNativeRoomLayout(layout, { ...target, connectionCount: target.gateCount }, "Homefront");
      const rendered = codec.renderHomefrontAuthoring(template.homefrontAuthoring, facts);
      assert.deepEqual(rendered.clientDungeonContent.objects, layout.objects, "Homefront native object coverage differs");
      assert.deepEqual(rendered.rooms.map(r => r.roomID), layout.rooms.map(r => r.roomID), "Homefront native room coverage differs");
      assert.deepEqual(rendered.clientDungeonContent.entityAnchors.map(r => r.key), layout.entityAnchors.map(r => r.key));
      rooms.validateRetainedGateRouting(rendered, layout, "Homefront");
      assert.deepEqual(codec.encodeHomefrontAuthoring(rendered, facts), template.homefrontAuthoring, "Homefront policy caches native facts or is noncanonical");
      rendered.metadataOnly = false; result.templatesByID[id] = rendered;
      const profile = result.spawnProfilesByFamily[template.spawnFamilyKey];
      profile.systemIDs = codec.empireSystemIDs(facts, profile.nativeHomefrontSystems.scope);
      delete profile.nativeHomefrontSystems;
    }
    return result;
  } catch (cause) { throw unavailable(cause); }
}
module.exports = { CAPABILITY, POLICY_VERSION, projectHomefrontPack, validateHomefrontBinding, validateHomefrontPack, resolveHomefrontPack };
