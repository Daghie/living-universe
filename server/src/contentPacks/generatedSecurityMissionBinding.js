"use strict";

// Resolve client facts before the existing Security admission validator runs.
// Retained encounter choices cannot create a process-local installation receipt.
const assert = require("node:assert/strict"), crypto = require("node:crypto");
const codec = require("./securityLayoutAuthoring");
const missions = require("./securityMissionBinding");
const rooms = require("./nativeRoomBindingValidation");
const { CORE_FILES } = require("../../../tools/ClientDungeonCompiler/lib/dungeonCompiler");
const { buildClientLayoutFingerprint } = require("../../../tools/ClientDungeonCompiler/lib/anomalyPackCompiler");
const { applyAnomicMissionEncounters } = require("./anomicMissionEncounters");
const { ANOMIC_AGENT_LEVEL, isAnomicMission } = require("../config/securityMissionAnomic");
const { requireStaticJsonTable } = require("../services/_shared/staticJsonTableReader");
const CAPABILITY = "dungeon.generated-security-bindings.v1", POLICY_VERSION = 1;
const ANOMIC_ROSTER_CAPABILITY = "dungeon.security-anomic-roster.v1";
const IDENTITY = ["templateID", "sourceDungeonID", "siteFamily", "siteKind", "siteOrigin", "missionLevel"];
const MISSION_IDENTITY = ["missionID", "dungeonID", "agentLevel"];
const CAPTURED_SCENES = new Set([1218, 2545, 4661, 4728]);
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const digest = value => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const positive = value => Number.isSafeInteger(value) && value > 0;
const keys = (value, expected) => assert.deepEqual(Object.keys(value).sort(), [...expected].sort());
const requireRef = (node, id) => assert.deepEqual(node, { [codec.REF]: "value", id }, `Security policy caches native ${id}`);
const unavailable = cause => Object.assign(new Error(`Matching generated Security facts are required; run CreateDatabase.bat /force with matching client/SDE inputs: ${cause.message}`),
  { code: "CONTENT_PACK_GENERATED_SECURITY_UNAVAILABLE", cause });
function validateSecurityBinding(template, id = template.templateID) {
  const b = template.nativeSecurityBinding, policy = template.securityAuthoring, mission = template.securityMission;
  assert.ok(plain(b) && plain(policy) && plain(mission), `${id} lacks Security native binding/authoring`);
  keys(template, [...IDENTITY, "source", "securityMission", "nativeSecurityBinding", "securityAuthoring"]);
  keys(b, ["policyVersion", "clientBuild", "layoutFingerprint", "factsSha256", "policySha256"]); keys(mission, MISSION_IDENTITY);
  assert.equal(b.policyVersion, POLICY_VERSION); assert.ok(positive(b.clientBuild));
  assert.ok(digest(b.factsSha256) && digest(b.policySha256) && /^sha256:[a-f0-9]{64}$/.test(b.layoutFingerprint));
  assert.ok(positive(mission.missionID) && positive(template.sourceDungeonID));
  assert.equal(template.templateID, id); assert.equal(id, `security-mission:${mission.missionID}`);
  assert.equal(mission.dungeonID, template.sourceDungeonID);
  assert.ok(Number.isInteger(template.missionLevel) && template.missionLevel >= 1 && template.missionLevel <= 5);
  assert.equal(mission.agentLevel, template.missionLevel);
  assert.equal(template.source, "client"); assert.equal(template.siteFamily, "combat");
  assert.equal(template.siteKind, "signature"); assert.equal(template.siteOrigin, "client_dungeon");
  for (const key of IDENTITY) assert.deepEqual(policy[key], template[key], `Security authored ${key} differs`);
  for (const key of MISSION_IDENTITY) assert.deepEqual(policy.securityMission?.[key], mission[key], `Security mission ${key} differs`);
  assert.equal(codec.policySha256(policy), b.policySha256, "Security retained policy digest differs");
  for (const key of codec.CONTENT_FIELDS) requireRef(policy.clientDungeonContent?.[key], "content." + key);
  requireRef(policy.source, "content.source"); requireRef(policy.securityMission.nativeMission, "mission.raw");
  requireRef(policy.securityMission.objective?.native, "mission.goal");
  for (const row of [policy.populationHints, policy.siteSceneProfile])
    if (row?.source === "tq_mission_log_decoder") assert.ok(CAPTURED_SCENES.has(mission.missionID), "Unreviewed Security capture scope");
  if (policy.populationHints?.source !== "tq_mission_log_decoder") {
    requireRef(policy.populationHints?.source, "content.source");
    requireRef(policy.populationHints?.nativeObjectLifecycle, "population.nativeObjectLifecycle");
    requireRef(policy.requiresMechanics, "layout.requiresMechanics");
  }
  return mission;
}
function validateSecurityPack(pack) {
  const d = pack.payload?.dungeon || {}, templates = d.templatesByID || {};
  const declared = pack.manifest?.capabilities?.includes(CAPABILITY);
  if (!Object.values(templates).some(t => Object.hasOwn(t, "nativeSecurityBinding"))) return false;
  const owner = /^evejs\.security-missions\.level-([1-5])$/.exec(pack.manifest?.id || "");
  assert.ok(owner && declared && Object.keys(templates).length, "Native Security references require their pack owner and capability");
  assert.equal(Object.keys(d.spawnProfilesByFamily || {}).length, 0, "Security aliases must not add ambient spawn profiles");
  assert.ok(pack.manifest.capabilities.includes(missions.CAPABILITY), "Security mission admission capability is required");
  for (const [id, template] of Object.entries(templates)) {
    const mission = validateSecurityBinding(template, id);
    const policy = template.securityAuthoring.securityMission;
    if (Object.hasOwn(policy, "anomicEncounterPolicyVersion")) {
      assert.equal(policy.anomicEncounterPolicyVersion, 1);
      assert.ok(isAnomicMission(mission.missionID), "Reviewed Anomic roster requires a native Anomic mission");
      assert.ok(mission.agentLevel === ANOMIC_AGENT_LEVEL || mission.agentLevel === 5 && policy.legacyRestoreOnly === true,
        "Reviewed Anomic roster requires a level 4 or legacy level 5 binding");
      assert.ok(pack.manifest.capabilities.includes(ANOMIC_ROSTER_CAPABILITY), "Reviewed Anomic roster capability is required");
    }
    assert.equal(template.missionLevel, Number(owner[1]), "Security pack/mission levels differ");
    assert.equal(pack.manifest.builtAgainst?.clientDungeonBuild, template.nativeSecurityBinding.clientBuild);
    assert.equal(pack.manifest.builtAgainst?.serverSdeBuild, template.nativeSecurityBinding.clientBuild);
  }
  return true;
}
function projectSecurityPack(pack, facts) {
  const result = structuredClone(pack), factsSha256 = codec.policySha256(facts);
  for (const [id, template] of Object.entries(result.payload.dungeon.templatesByID)) {
    missions.validateSecurityMissionBinding(template, id);
    const policy = codec.encodeSecurityAuthoring(template, facts), layout = facts.layoutsByDungeonID[template.sourceDungeonID];
    result.payload.dungeon.templatesByID[id] = { ...Object.fromEntries(IDENTITY.map(key => [key, template[key]])), source: "client",
      securityMission: Object.fromEntries(MISSION_IDENTITY.map(key => [key, template.securityMission[key]])),
      nativeSecurityBinding: { policyVersion: POLICY_VERSION, clientBuild: facts.clientBuild, factsSha256,
        layoutFingerprint: layout.layoutFingerprint, policySha256: codec.policySha256(policy) }, securityAuthoring: policy };
  }
  result.manifest.capabilities = [...new Set([...result.manifest.capabilities, CAPABILITY])];
  result.manifest.builtAgainst = { serverSdeBuild: facts.clientBuild, clientDungeonBuild: facts.clientBuild };
  validateSecurityPack(result); return result;
}
function resolveSecurityPack(pack, base, readOptions = {}) {
  if (!validateSecurityPack(pack)) return structuredClone(pack.payload?.dungeon || {});
  try {
    const facts = base.generatedPackSecurityMissions, d = pack.payload.dungeon;
    assert.equal(facts?.schema, "evejs.generated-pack-security-missions.v1");
    assert.equal(facts.clientBuild, base.clientData?.build); assert.equal(facts.source?.clientBuild, facts.clientBuild);
    for (const name of ["missions", "dungeons", "localization_fsd_en-us"]) assert.ok(digest(facts.source.resources?.[name]?.sha256));
    for (const name of [...CORE_FILES, "missions.jsonl", "typelist.jsonl"]) assert.ok(digest(facts.source.files?.[name]?.sha256), `Missing Security ${name} provenance`);
    const manifest = facts.targetManifest;
    assert.equal(manifest?.schema, "evejs.client-dungeon-target-manifest.v1"); assert.equal(manifest.family, "security_missions");
    assert.equal(manifest.source?.clientBuild, facts.clientBuild);
    assert.equal(facts.targetManifestSha256, crypto.createHash("sha256").update(JSON.stringify(manifest, null, 2) + "\n").digest("hex"));
    const factsSha256 = codec.policySha256(facts), result = structuredClone(d), checkedLayouts = new Set();
    let npcProfiles;
    for (const [id, template] of Object.entries(d.templatesByID)) {
      const b = template.nativeSecurityBinding, layout = facts.layoutsByDungeonID?.[template.sourceDungeonID];
      assert.equal(b.clientBuild, facts.clientBuild); assert.equal(b.factsSha256, factsSha256, "Security native facts digest differs");
      assert.equal(layout?.layoutFingerprint, b.layoutFingerprint);
      if (!checkedLayouts.has(template.sourceDungeonID)) {
        const targets = manifest.targets.filter(t => t.sourceDungeonID === template.sourceDungeonID); assert.equal(targets.length, 1);
        const target = targets[0]; assert.equal(target.templateID, `client-dungeon:${template.sourceDungeonID}`);
        assert.equal(layout.sourceDungeonID, template.sourceDungeonID); assert.equal(layout.dungeonID, template.sourceDungeonID);
        assert.equal(layout.clientBuild, facts.clientBuild); assert.equal(layout.audit?.valid, true);
        assert.equal(layout.objects.length, target.objectCount); assert.equal(layout.rooms.length, target.roomCount);
        assert.equal(layout.entityAnchors.length, target.entityAnchorCount);
        assert.equal(layout.audit.sourceObjectCount, layout.objects.length); assert.equal(layout.audit.entityAnchorCount, layout.entityAnchors.length);
        assert.equal(new Set(layout.objects.map(o => o.objectID)).size, layout.objects.length);
        for (const object of layout.objects) {
          assert.ok(positive(object.objectID));
          assert.deepEqual(object.sourceFields, layout.dungeon.rooms?.[object.roomID]?.objects?.[object.objectID], "Security native object source differs");
        }
        assert.equal(buildClientLayoutFingerprint(layout), b.layoutFingerprint);
        rooms.validateNativeRoomLayout(layout, { ...target, connectionCount: target.gateCount }, "Security");
        checkedLayouts.add(template.sourceDungeonID);
      }
      const rendered = codec.renderSecurityAuthoring(template.securityAuthoring, facts);
      missions.validateSecurityMissionBinding(rendered, id);
      if (rendered.populationHints?.fetchObjective?.mechanic === "container_at_object")
        assert.ok(pack.manifest.capabilities.includes("dungeon-fetch-object-container-v1"), "Security fetch-container capability is required");
      if (rendered.siteSceneProfile.source !== "tq_mission_log_decoder") rooms.validateRetainedGateRouting(rendered, layout, "Security");
      assert.deepEqual(codec.encodeSecurityAuthoring(rendered, facts), template.securityAuthoring, "Security policy caches native facts or is noncanonical");
      if (rendered.securityMission.anomicEncounterPolicyVersion === 1) {
        npcProfiles ??= requireStaticJsonTable("npcProfiles", readOptions).profiles;
        applyAnomicMissionEncounters(rendered, npcProfiles);
        missions.validateSecurityMissionBinding(rendered, id);
      }
      rendered.metadataOnly = false; result.templatesByID[id] = rendered;
    }
    return result;
  } catch (cause) { throw unavailable(cause); }
}
module.exports = { CAPABILITY, POLICY_VERSION, ANOMIC_ROSTER_CAPABILITY, projectSecurityPack, validateSecurityBinding, validateSecurityPack, resolveSecurityPack };
