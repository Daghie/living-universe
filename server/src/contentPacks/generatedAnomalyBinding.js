"use strict";

// Families share native validation and retained-authoring rules, while each
// wrapper owns its identity, namespace and published binding format.
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const codec = require("./combatLayoutAuthoring");
const { buildClientLayoutFingerprint } = require("../../../tools/ClientDungeonCompiler/lib/anomalyPackCompiler");
const POLICY_VERSION = 1;
const IDENTITY = ["templateID", "source", "sourceDungeonID", "siteFamily", "siteKind", "spawnFamilyKey"];
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
function validateNativeCoverage(result, layout, environmentExclusions = new Set()) {
  const same = (rows, expected, identity, label) => {
    if (!Array.isArray(rows) || rows.length !== expected.length ||
        !isDeepStrictEqual(rows.map(identity).sort(), expected.map(identity).sort()))
      throw new Error(`rendered native ${label} coverage differs`);
  };
  const objectID = row => row.objectID, anchorID = row => row.key;
  const c = result.clientDungeonContent, p = result.populationHints;
  same(c.objects, layout.objects, objectID, "objects");
  same(c.entityAnchors, layout.entityAnchors, anchorID, "anchors");
  same(p.entityAnchors, layout.entityAnchors, anchorID, "population anchors");
  same(result.rooms, layout.rooms, row => row.roomID, "rooms");
  same(c.rooms, layout.rooms, row => row.roomID, "content rooms");
  const families = { environmentProps: ["environment", "structure"], miningRocks: ["mining_rock"],
    controllers: ["controller"], weatherObjects: ["weather"], sentryGuns: ["sentry_gun"] };
  for (const [field, roles] of Object.entries(families))
    // Retained container selection replaces the generic object's role. Some
    // native containers classify as controllers rather than scenery.
    same(p[field], layout.objects.filter(row => roles.includes(row.role) &&
      !environmentExclusions.has(row.objectID)), objectID, field);
}

function createAnomalyBinding(spec) {
  const { bindingField, authoringField } = spec;
  const identity = [...IDENTITY, ...(spec.identityFields || [])];
  const siteKinds = spec.siteKinds || ["anomaly"];
  const encodeAuthoring = spec.encodeAuthoring || ((template, layout) => codec.encodeCombatAuthoring(template, layout));
  const renderAuthoring = spec.renderAuthoring || codec.renderCombatAuthoring;
  const unavailable = detail => Object.assign(new Error(`Matching generated ${spec.label} layouts and retained policy are required; run CreateDatabase.bat /force with matching client/SDE inputs${detail ? `: ${detail}` : ""}`),
    { code: spec.errorCode });

  function projectAuthoring(template, layout, retainedPolicy) {
    const authoring = encodeAuthoring(template, layout, retainedPolicy);
    return { ...Object.fromEntries(identity.map(key => [key, template[key]])),
      [bindingField]: { policyVersion: POLICY_VERSION, clientBuild: layout.clientBuild,
        layoutFingerprint: layout.layoutFingerprint, nativeSha256: codec.policySha256(layout),
        policySha256: codec.policySha256(authoring) }, [authoringField]: authoring };
  }

  function validateBinding(template, id) {
    const binding = template[bindingField];
    if (!plain(binding) || !plain(template[authoringField]) ||
        !isDeepStrictEqual(Object.keys(template).sort(), [...identity, bindingField, authoringField].sort()) ||
        !isDeepStrictEqual(Object.keys(binding).sort(), ["policyVersion", "clientBuild", "layoutFingerprint", "nativeSha256", "policySha256"].sort()) ||
        binding.policyVersion !== POLICY_VERSION || !Number.isSafeInteger(binding.clientBuild) || binding.clientBuild <= 0 ||
        !/^sha256:[a-f0-9]{64}$/.test(binding.layoutFingerprint || "") || !/^[a-f0-9]{64}$/.test(binding.policySha256 || "") ||
        !/^[a-f0-9]{64}$/.test(binding.nativeSha256 || "") ||
        !Number.isSafeInteger(template.sourceDungeonID) || template.sourceDungeonID <= 0 ||
        id !== `client-dungeon:${template.sourceDungeonID}` || template.templateID !== id || template.source !== "client" ||
        template.siteFamily !== (spec.siteFamily || "combat") || !siteKinds.includes(template.siteKind) || template.spawnFamilyKey !== spec.family ||
        !identity.every(key => isDeepStrictEqual(template[key], template[authoringField][key])) ||
        binding.policySha256 !== codec.policySha256(template[authoringField]))
      throw new Error(`${id} has an invalid generated ${spec.label} binding or policy digest`);
    spec.validateIdentity?.(template);
    for (const key of codec.ROOT_FIELDS) if (Object.hasOwn(template[authoringField], key)) {
      const node = template[authoringField][key];
      if (node?.[codec.REF] !== "value" || node.id !== `root.${key}`)
        throw new Error(`${id} caches native ${spec.label} ${key}`);
    }
    const content = template[authoringField].clientDungeonContent;
    if (!plain(content)) throw new Error(`${id} has no native ${spec.label} content references`);
    for (const key of codec.CONTENT_FIELDS) if (Object.hasOwn(content, key)) {
      if (content[key]?.[codec.REF] !== "value" || content[key].id !== `content.${key}`)
        throw new Error(`${id} caches native ${spec.label} content ${key}`);
    }
  }

  function resolveBinding(template, base) {
    if (!template[bindingField]) return structuredClone(template);
    validateBinding(template, template.templateID);
    const generated = base[spec.namespace];
    const manifest = spec.manifestsByFamily ? generated?.targetManifestsByFamily?.[spec.family] : generated?.targetManifest;
    const manifestSha256 = spec.manifestsByFamily ? generated?.targetManifestSha256ByFamily?.[spec.family] : generated?.targetManifestSha256;
    const layout = generated?.layoutsByTemplateID?.[template.templateID], binding = template[bindingField];
    const matches = Array.isArray(manifest?.targets) ? manifest.targets.filter(row => row.templateID === template.templateID) : [];
    if (generated?.schema !== spec.schema ||
        generated.clientBuild !== binding.clientBuild || base.clientData?.build !== binding.clientBuild ||
        manifest?.schema !== "evejs.client-dungeon-target-manifest.v1" || manifest.family !== spec.family ||
        manifest.packID !== spec.packID || manifest.source?.clientBuild !== binding.clientBuild ||
        manifestSha256 !== crypto.createHash("sha256").update(JSON.stringify(manifest, null, 2) + "\n").digest("hex") ||
        matches.length !== 1 || matches[0].sourceDungeonID !== template.sourceDungeonID ||
        layout?.templateID !== template.templateID || layout.sourceDungeonID !== template.sourceDungeonID ||
        layout.dungeonID !== template.sourceDungeonID || layout.clientBuild !== binding.clientBuild || layout.audit?.valid !== true ||
        layout.layoutFingerprint !== binding.layoutFingerprint ||
        !Array.isArray(layout.objects) || !Array.isArray(layout.entityAnchors) || !Array.isArray(layout.rooms) ||
        layout.objects.length !== matches[0].objectCount || layout.rooms.length !== matches[0].roomCount ||
        layout.entityAnchors.length !== matches[0].entityAnchorCount || layout.entityAnchors.length <= 0 ||
        layout.audit.sourceObjectCount !== layout.objects.length || layout.audit.entityAnchorCount !== layout.entityAnchors.length)
      throw unavailable(template.templateID);
    try {
      spec.validateTarget?.(template, matches[0], layout);
      if (codec.policySha256(layout) !== binding.nativeSha256) throw new Error("full native record digest differs");
      if (buildClientLayoutFingerprint(layout) !== binding.layoutFingerprint) throw new Error("native layout fingerprint differs");
      const ids = new Set(layout.objects.map(row => row.objectID));
      if (ids.size !== layout.objects.length || layout.objects.some(row => !Number.isSafeInteger(row.objectID) || row.objectID <= 0 ||
          !isDeepStrictEqual(row.sourceFields, layout.dungeon.rooms?.[row.roomID]?.objects?.[row.objectID])))
        throw new Error("native object identities/source fields differ");
      const result = renderAuthoring(template[authoringField], layout);
      validateNativeCoverage(result, layout, spec.environmentExclusions?.(result));
      spec.validateResolved?.(result, layout);
      if (!isDeepStrictEqual(encodeAuthoring(result, layout, template[authoringField]), template[authoringField]))
        throw new Error("retained authoring is noncanonical or caches native fields");
      result.metadataOnly = false;
      return result;
    } catch (cause) { throw unavailable(`${template.templateID}: ${cause.message}`); }
  }

  return { CAPABILITY: spec.capability, POLICY_VERSION, projectAuthoring, validateBinding, resolveBinding };
}

module.exports = { createAnomalyBinding };
