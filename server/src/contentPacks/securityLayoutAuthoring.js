"use strict";

// Native facts and profile projections for retained security authoring.
// Encounter composition and captured scenes remain authored data.
const { isDeepStrictEqual } = require("node:util");
const crypto = require("node:crypto");
const reviewed = require("./securityNativeSourceReview.json");
const { buildEnvironmentProp, buildMiningRock, buildSentryEntry } = require("../../../tools/ClientDungeonCompiler/lib/anomalyPackCompiler");
const { buildGateProfiles } = require("../../../tools/ClientDungeonCompiler/lib/dungeonCompiler");
const REF = "$securityNative", LITERAL = "$securityLiteral";
const CONTENT_FIELDS = Object.freeze(["source", "clientBuild", "dungeonID", "rawDungeonRecord", "entryObject", "rooms", "objects",
  "connections", "objectives", "environmentTemplates", "entityAnchors", "guardCommands", "triggers", "unsupportedSemantics"]);
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const ROOM_POLICY = ["stage", "initialState"], GATE_POLICY = ["destinationRoomID", "destinationRoomKey", "destinationInference", "initialState"];
const omit = (row, keys) => Object.fromEntries(Object.entries(row).filter(([key]) => !keys.includes(key)));
const PROFILE_ROLES = Object.freeze({ environmentProps: ["environment", "structure"], miningRocks: ["mining_rock"], sentryGuns: ["sentry_gun"] });
const LIFECYCLE_CAPABILITY = "security-mission-native-object-lifecycle-v1";
const OBJECT_FIELDS = Object.freeze({ objectID: "objectID", dunObjectID: "objectID", roomID: "roomID", roomKey: "roomKey", typeID: "typeID",
  typeName: "typeName", groupID: "groupID", categoryID: "categoryID", groupTag: "groupTag", order: "order", objectNameID: "objectNameID",
  objectName: "objectName", localName: "localName", objectTriggerSpawn: "objectTriggerSpawn", sourceRadius: "radius", sourcePosition: "sourcePosition",
  dunRotation: "rotation", nameID: "objectNameID", dunObjectNameID: "objectNameID" });
function validateProfileRules(kind, rules) {
  if (!Object.hasOwn(PROFILE_ROLES, kind) || !plain(rules) ||
      Object.keys(rules).some(k => !["excludedObjectIDs", "suppressObjectNames", "fallbackQuantity"].includes(k)))
    throw new Error("Invalid security profile policy");
  for (const key of ["excludedObjectIDs", "suppressObjectNames"]) if (rules[key] !== undefined &&
    (!Array.isArray(rules[key]) || new Set(rules[key]).size !== rules[key].length || rules[key].some(id => !Number.isSafeInteger(id) || id <= 0)))
    throw new Error("Invalid security profile object selection");
  if (rules.suppressObjectNames !== undefined && kind !== "environmentProps" ||
      rules.fallbackQuantity !== undefined && (kind !== "miningRocks" || !Number.isSafeInteger(rules.fallbackQuantity) || rules.fallbackQuantity <= 0))
    throw new Error("Invalid security profile display/stock policy");
}
function validateProfilePolicy(hints) {
  const policy = hints.securityProfilePolicy;
  if (policy === undefined) return;
  if (!plain(policy) || policy.version !== 1 || Object.keys(policy).some(k => !["version", "requirements"].includes(k) && !Object.hasOwn(PROFILE_ROLES, k)))
    throw new Error("Unrecognized reserved security profile policy");
  if (policy.requirements !== undefined) {
    const rules = policy.requirements;
    if (!plain(rules) || Object.keys(rules).sort().join() !== ["base", "lifecycleIndex"].sort().join() ||
        !Array.isArray(rules.base) || rules.base.some(key => typeof key !== "string" || !key || key === LIFECYCLE_CAPABILITY) ||
        !Number.isSafeInteger(rules.lifecycleIndex) || rules.lifecycleIndex < 0 || rules.lifecycleIndex > rules.base.length)
      throw new Error("Invalid retained security requirements");
  }
  for (const [kind, rules] of Object.entries(policy)) if (!["version", "requirements"].includes(kind)) {
    if (!Object.hasOwn(hints, kind)) throw new Error("Security profile policy has no matching profile");
    validateProfileRules(kind, rules);
  }
}
function policySha256(value) {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : plain(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, canonical(v[key])])) : v;
  return crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
function normalizeRaw(value) {
  if (typeof value === "number") return Object.is(value, -0) ? 0 : value;
  if (Array.isArray(value)) return value.map(normalizeRaw);
  if (!plain(value)) return value;
  if (Object.keys(value).sort().join() === "x,y,z" && Object.values(value).every(Number.isFinite)) return [value.x, value.y, value.z].map(normalizeRaw);
  const result = Object.fromEntries(Object.entries(value).map(([key, child]) => [key, normalizeRaw(child)]));
  if (plain(result.rooms)) for (const [id, room] of Object.entries(result.rooms)) if (!Object.hasOwn(room, "roomID")) room.roomID = Number(id);
  return result;
}
function context(template, facts, historical) {
  const mission = facts.missionRecordsByID?.[template.securityMission?.missionID];
  const layout = facts.layoutsByDungeonID?.[template.sourceDungeonID];
  if (facts.schema !== "evejs.generated-pack-security-missions.v1" || !Number.isSafeInteger(facts.clientBuild) || facts.clientBuild <= 0 ||
      !Number.isSafeInteger(template.securityMission?.missionID) || !Number.isSafeInteger(template.sourceDungeonID) ||
      !mission || !layout || mission.contentTemplate !== "agent.missionTemplatizedContent_BasicKillMission" ||
      mission.killMission?.dungeonID !== template.sourceDungeonID || layout.sourceDungeonID !== template.sourceDungeonID ||
      layout.dungeonID !== template.sourceDungeonID || layout.clientBuild !== facts.clientBuild || layout.audit?.valid !== true)
    throw new Error(`Missing matching native security mission/layout ${template.templateID}; run CreateDatabase.bat /force`);
  const content = historical ? template.clientDungeonContent : { ...layout, rawDungeonRecord: layout.dungeon,
    connections: layout.dungeon.connections || [] };
  const rawMission = historical ? template.securityMission.nativeMission : mission;
  const legacyLabels = reviewed.legacyAnchorSourceLabelsByMissionID?.[template.securityMission.missionID] || {};
  const anchors = new Map(content.entityAnchors.map(row => [row.key, row]));
  const objects = new Map(content.objects.map(row => [String(row.objectID), row]));
  const legacyObjectLabel = id => {
    const [objectID, field] = id.split("/");
    return field === "source" ? reviewed.legacyObjectSourceLabelsByMissionID?.[template.securityMission.missionID]?.[objectID] : undefined;
  };
  function objectField(id) {
    const [objectID, field, extra] = id.split("/"), row = objects.get(objectID);
    if (extra !== undefined || !/^[1-9]\d*$/.test(objectID) ||
        !Object.hasOwn(OBJECT_FIELDS, field) && !["source", "labelByType", "labelByName"].includes(field))
      throw new Error("Invalid native security object field");
    if (!row) throw new Error(`Missing native security object ${objectID}; run CreateDatabase.bat /force`);
    if (field === "source") return content.source;
    if (field === "labelByType") return row.typeName || `Sentry ${row.typeID}`;
    if (field === "labelByName") return row.objectName || row.localName;
    return row[OBJECT_FIELDS[field]];
  }
  validateProfilePolicy(template.populationHints);
  const localPosition = (offset, roomID) => {
    const room = content.rooms.find(r => r.roomID === roomID), first = content.rooms.find(r => r.roomID === content.entryObject.roomID);
    if (!room || !first) throw new Error("Missing native security profile room");
    return Object.fromEntries(["x", "y", "z"].map((axis, i) => [axis, offset[axis] - (room.position[i] - first.position[i])]));
  };
  function placement(id, policy) {
    if (!/^[1-9]\d*$/.test(id) || !plain(policy) ||
        Object.keys(policy).sort().join() !== ["count", "index", "roomID", "spread"].sort().join() ||
        !["object_v1", "generic_500m_v1", "onslaught_500m_v1"].includes(policy.spread) ||
        !Number.isSafeInteger(policy.roomID) || policy.roomID <= 0 || !Number.isSafeInteger(policy.count) || policy.count < 1 ||
        !Number.isSafeInteger(policy.index) || policy.index < 0 || policy.index >= policy.count ||
        policy.spread === "object_v1" && (policy.index !== 0 || policy.count !== 1))
      throw new Error("Invalid retained security placement rule");
    if (policy.spread === "onslaught_500m_v1" &&
        (![15168, 15170].includes(template.securityMission.missionID) || template.sourceDungeonID !== 4257))
      throw new Error("Onslaught placement requires its authored mission scope");
    const object = objects.get(id);
    if (!object || !Array.isArray(object.position) || object.position.length !== 3 || !object.position.every(Number.isFinite))
      throw new Error(`Missing native security placement object ${id}; run CreateDatabase.bat /force`);
    const center = Object.fromEntries(["x", "y", "z"].map((axis, i) => [axis, object.position[i]]));
    if (policy.spread === "object_v1" || policy.spread === "generic_500m_v1" && policy.count === 1)
      return localPosition(center, policy.roomID);
    // Preserve each existing compiler's arithmetic order, including sub-metre
    // floating-point differences. Count/order/room are retained server choices.
    const angle = policy.spread === "onslaught_500m_v1" ? policy.index * 2 * Math.PI / policy.count : policy.index * Math.PI * 2 / policy.count;
    return localPosition({ x: center.x + Math.cos(angle) * 500, y: center.y, z: center.z + Math.sin(angle) * 500 }, policy.roomID);
  }
  let historicalGates;
  function scene(kind, id) {
    if (!/^[1-9]\d*$/.test(id)) throw new Error("Invalid native security scene identity");
    if (kind === "room") {
      const room = content.rooms.find(row => String(row.roomID) === id);
      if (!room) throw new Error("Missing native security room " + id);
      return omit(room, [...ROOM_POLICY, "objects"]);
    }
    if (kind !== "gate") throw new Error("Unknown native security scene kind");
    if (historical && !historicalGates) {
      const lists = new Map(), currentLists = new Map();
      for (const gate of layout.gates) for (const key of ["allowedShipsTypeList", "disallowedFittedTypeList"])
        if (gate[key]?.sourceFields) currentLists.set(gate[key].typeListID, gate[key].sourceFields);
      for (const gate of template.siteSceneProfile.gateProfiles) for (const key of ["allowedShipsTypeList", "disallowedFittedTypeList"]) {
        const list = gate[key]; if (!list) continue;
        const previous = list.sourceFields, current = currentLists.get(list.typeListID), pair = reviewed.hashesByTypeListID?.[list.typeListID];
        if (!previous || previous._key !== list.typeListID || !current || (!isDeepStrictEqual(previous, current) &&
            (facts.clientBuild !== reviewed.clientBuild || !pair || pair.previous !== policySha256(previous) || pair.current !== policySha256(current))))
          throw new Error("Security native gate type-list changes require source review");
        if (lists.has(list.typeListID) && !isDeepStrictEqual(lists.get(list.typeListID), previous)) throw new Error("Conflicting historical security type lists");
        lists.set(list.typeListID, previous);
      }
      historicalGates = buildGateProfiles(content.rawDungeonRecord, new Map(content.objects.map(row => [row.objectID, row])),
        content.rooms.map(row => row.roomID).sort((a, b) => a - b), { typeListsByID: lists }, content.source);
    }
    const gate = (historical ? historicalGates : layout.gates).find(row => String(row.objectID) === id);
    if (!gate) throw new Error("Missing native security gate " + id);
    return { ...omit(gate, GATE_POLICY), positionOffset: localPosition(gate.positionOffset, gate.roomID) };
  }
  function profiles(kind, rules = {}) {
    validateProfileRules(kind, rules);
    const excluded = new Set(rules.excludedObjectIDs || []), suppressed = new Set(rules.suppressObjectNames || []);
    return content.objects.filter(row => PROFILE_ROLES[kind].includes(row.role) && !excluded.has(row.objectID)).map(row => {
      let result;
      if (kind === "environmentProps") result = { ...buildEnvironmentProp(row, content.source),
        ...(!suppressed.has(row.objectID) && (row.objectName || row.localName) ? { label: row.objectName || row.localName, suppressSlimName: false } : {}),
        ...(!suppressed.has(row.objectID) && row.objectNameID ? { dunObjectNameID: row.objectNameID, nameID: row.objectNameID } : {}) };
      else if (kind === "miningRocks") {
        result = buildMiningRock(row, content.source);
        if (result.quantityProvenance !== "exact_dunRadius") {
          if (rules.fallbackQuantity === undefined) throw new Error("Missing native mining quantity requires explicit retained stock policy");
          result.quantity = rules.fallbackQuantity;
        }
      } else result = buildSentryEntry(row);
      if (kind !== "miningRocks") result.positionOffset = localPosition(result.positionOffset, row.roomID);
      return Object.fromEntries(Object.entries(result).filter(([, value]) => value !== undefined));
    });
  }
  function conditionalObjectIDs() {
    const rows = historical ? template.populationHints.environmentProps || []
      : profiles("environmentProps", template.populationHints.securityProfilePolicy?.environmentProps);
    return rows.filter(row => row.objectTriggerSpawn === true).map(row => row.dunObjectID);
  }
  function anchorEvidence(key) {
    if (!/^client-(?:entity:[1-9]\d*:[1-9]\d*|object:[1-9]\d*)$/.test(key)) throw new Error("Invalid security anchor evidence identity");
    if (anchors.has(key)) return anchors.get(key);
    if (key.startsWith("client-object:")) {
      const row = objects.get(key.slice(14));
      if (row) return { key, objectID: row.objectID, entityID: null, roomKey: row.roomKey, roomID: row.roomID,
        sourcePosition: row.sourcePosition, positionOffset: Object.fromEntries(["x", "y", "z"].map((axis, i) => [axis, row.position[i]])), triggerSpawn: false };
    }
    // Evidence metadata is not an NPC spawn command. A removed client anchor
    // becomes explicitly unavailable; the retained roster/placement is separate.
    return { key, unavailable: true };
  }
  return {
    layout,
    profiles,
    scene,
    placement,
    objectField,
    legacyObjectLabel,
    anchorEvidence,
    legacyLabel: key => legacyLabels[key],
    value(id) {
      if (id.startsWith("content.") && CONTENT_FIELDS.includes(id.slice(8))) return content[id.slice(8)];
      if (id === "mission.raw") return rawMission;
      if (id === "mission.goal") return rawMission.killMission;
      if (id === "mission.rewards") return rawMission.missionRewards ?? null;
      if (id === "mission.fixedLP") return Object.fromEntries(["fixedLpRewardAlpha", "fixedLpRewardOmega"]
        .filter(key => Object.hasOwn(rawMission, key)).map(key => [key, rawMission[key]]));
      if (id === "mission.agentFactionID") return rawMission.factionID ?? null;
      if (id === "mission.name" && historical) return template.resolvedName;
      if (id === "mission.briefings" && historical) return template.securityMission.localizedBriefings;
      if (["mission.name", "mission.briefings"].includes(id)) {
        const text = messageID => {
          const value = facts.missionLocalizationByID?.[messageID]?.text;
          if (typeof value !== "string") throw new Error("Missing native security localization; run CreateDatabase.bat /force");
          return value.replace(/^\uFEFF/, "");
        };
        return id === "mission.name" ? text(rawMission.nameID) : Object.fromEntries(Object.entries(rawMission.messages || {})
          .map(([key, messageID]) => [key, { messageID, text: text(messageID) }]));
      }
      if (id === "layout.connections") return content.rawDungeonRecord.connections || [];
      if (id === "layout.entryRoomKey") return content.entryObject.roomKey;
      if (id === "layout.factionID") return content.rawDungeonRecord.factionID ?? null;
      if (id === "layout.description") return historical ? template.description : layout.description;
      if (id === "population.nativeObjectLifecycle") return { version: 1, unresolvedActivationObjectIDs: conditionalObjectIDs() };
      if (id === "layout.requiresMechanics") {
        if (historical) return template.requiresMechanics;
        const rules = template.populationHints.securityProfilePolicy?.requirements;
        if (!rules) throw new Error("Missing retained security requirements");
        const requirements = [...rules.base];
        if (conditionalObjectIDs().length) requirements.splice(rules.lifecycleIndex, 0, LIFECYCLE_CAPABILITY);
        return requirements;
      }
      if (id === "population.controllers") return content.objects.filter(row => row.role === "controller");
      if (id === "population.weatherObjects") return content.objects.filter(row => row.role === "weather");
      if (["population.entityAnchors", "population.guardCommands", "population.triggers"].includes(id)) return content[id.slice(11)];
      if (id.startsWith("profiles.count.")) {
        const kind = id.slice(15), p = template.populationHints;
        if (!Object.hasOwn(PROFILE_ROLES, kind)) throw new Error("Invalid security profile count");
        return historical ? p[kind].length : profiles(kind, p.securityProfilePolicy?.[kind]).length;
      }
      if (id === "layout.gateCount") return historical ? content.connections.length : layout.gates.length;
      throw new Error(`Unknown native security metadata slot ${id}`);
    },
  };
}
function qualifyRawSource(template, facts, layout) {
  const old = normalizeRaw(template.clientDungeonContent.rawDungeonRecord), next = normalizeRaw(layout.dungeon);
  if (isDeepStrictEqual(old, next)) return;
  const pair = reviewed.hashesByDungeonID[template.sourceDungeonID];
  if (facts.clientBuild !== reviewed.clientBuild || !pair || pair.previous !== policySha256(old) || pair.current !== policySha256(next))
    throw new Error(`${template.templateID} raw native differences require source review before conversion`);
}
function encodeSecurityAuthoring(template, facts) {
  const before = context(template, facts, true), next = context(template, facts, false);
  qualifyRawSource(template, facts, next.layout);
  const result = structuredClone(template), owned = new WeakSet();
  delete result._contentPack; delete result.metadataOnly;
  function field(object, key, id) {
    if (!Object.hasOwn(object, key)) return;
    if (!isDeepStrictEqual(object[key], before.value(id))) throw new Error(`Unqualified native security metadata ${id}`);
    const node = { [REF]: "value", id }; owned.add(node); object[key] = node;
  }
  for (const key of CONTENT_FIELDS) field(result.clientDungeonContent, key, "content." + key);
  const mission = result.securityMission;
  if (Object.hasOwn(template, "resolvedName") && isDeepStrictEqual(template.resolvedName, next.value("mission.name"))) {
    field(result, "resolvedName", "mission.name");
    if (isDeepStrictEqual(mission.localizedName, template.resolvedName)) field(mission, "localizedName", "mission.name");
  }
  if (Object.hasOwn(mission, "localizedBriefings") && isDeepStrictEqual(mission.localizedBriefings, next.value("mission.briefings")))
    field(mission, "localizedBriefings", "mission.briefings");
  field(mission, "agentFactionID", "mission.agentFactionID");
  for (const key of ["connections", "entryRoomKey", "factionID"]) field(result, key, "layout." + key);
  if (isDeepStrictEqual(template.description, next.layout.description)) field(result, "description", "layout.description");
  function sceneRows(parent, key, kind, idField) {
    if (!Array.isArray(parent?.[key])) return;
    const policyKeys = kind === "room" ? ROOM_POLICY : GATE_POLICY;
    parent[key] = parent[key].map(row => {
      const id = String(row[idField]), native = before.scene(kind, id);
      if (!isDeepStrictEqual(omit(row, policyKeys), native)) throw new Error(`Unqualified native security ${kind} ${id}`);
      const node = { [REF]: kind, id, policy: Object.fromEntries(Object.entries(row).filter(([k]) => policyKeys.includes(k))) };
      owned.add(node); return node;
    });
  }
  sceneRows(result, "rooms", "room", "roomID");
  if (template.siteSceneProfile.source !== "tq_mission_log_decoder") {
    sceneRows(result.siteSceneProfile, "roomProfiles", "room", "roomID");
    sceneRows(result.siteSceneProfile, "gateProfiles", "gate", "objectID");
  }
  field(mission, "nativeMission", "mission.raw"); field(mission.objective, "native", "mission.goal");
  field(mission.rewards, "nativeMissionRewards", "mission.rewards");
  field(mission.rewards, "nativeFixedLPFields", "mission.fixedLP");
  for (const row of [result, result.populationHints, result.siteSceneProfile])
    if (/^client_static_\d+$/.test(row?.source || "")) field(row, "source", "content.source");
  for (const key of ["controllers", "weatherObjects", "entityAnchors", "guardCommands", "triggers"])
    field(result.populationHints, key, "population." + key);
  const hints = result.populationHints, oldHints = template.populationHints;
  if (oldHints.source !== "tq_mission_log_decoder") {
    const priorPolicy = oldHints.securityProfilePolicy;
    const profilePolicy = { version: 1 };
    for (const kind of Object.keys(PROFILE_ROLES)) {
      if (!Object.hasOwn(oldHints, kind)) continue;
      const rules = structuredClone(priorPolicy?.[kind] || {});
      if (!priorPolicy) {
        const nativeIDs = template.clientDungeonContent.objects.filter(o => PROFILE_ROLES[kind].includes(o.role)).map(o => o.objectID);
        const selectedIDs = oldHints[kind].map(o => o.objectID ?? o.dunObjectID);
        if (new Set(selectedIDs).size !== selectedIDs.length || selectedIDs.some(id => !nativeIDs.includes(id)))
          throw new Error("Security profiles require review before selecting non-native or duplicate objects");
        const excluded = nativeIDs.filter(id => !selectedIDs.includes(id)); if (excluded.length) rules.excludedObjectIDs = excluded;
        if (kind === "miningRocks") {
          const quantities = [...new Set(oldHints[kind].filter(r => r.quantityProvenance === "reconstructed_minimum").map(r => r.quantity))];
          if (quantities.length > 1) throw new Error("Security resource stock policy requires review");
          if (quantities.length) rules.fallbackQuantity = quantities[0];
        }
        if (kind === "environmentProps") {
          const expected = new Map(before.profiles(kind, rules).map(row => [row.objectID, row]));
          const suppressed = oldHints[kind].filter(row => !isDeepStrictEqual(row, expected.get(row.objectID ?? row.dunObjectID)))
            .map(row => row.objectID ?? row.dunObjectID);
          if (suppressed.length) rules.suppressObjectNames = suppressed;
        }
      }
      if (!isDeepStrictEqual(oldHints[kind], before.profiles(kind, rules))) throw new Error(`Unqualified native security profile ${kind}`);
      profilePolicy[kind] = rules;
      const node = { [REF]: "profiles", id: kind }; owned.add(node); hints[kind] = node;
      if (hints.exactContentCaps) field(hints.exactContentCaps, kind, "profiles.count." + kind);
    }
    hints.securityProfilePolicy = profilePolicy;
    const lifecycle = before.value("population.nativeObjectLifecycle"), previousLifecycle = oldHints.nativeObjectLifecycle;
    if (previousLifecycle !== undefined && !isDeepStrictEqual(previousLifecycle, lifecycle))
      throw new Error("Security native lifecycle metadata requires source review");
    const lifecycleNode = { [REF]: "value", id: "population.nativeObjectLifecycle" };
    owned.add(lifecycleNode); hints.nativeObjectLifecycle = lifecycleNode;
    if (Object.hasOwn(template, "requiresMechanics")) {
      if (!Array.isArray(template.requiresMechanics)) throw new Error("Invalid retained security requirements");
      const requirements = template.requiresMechanics, index = requirements.indexOf(LIFECYCLE_CAPABILITY);
      const rules = priorPolicy?.requirements || { base: requirements.filter(key => key !== LIFECYCLE_CAPABILITY),
        lifecycleIndex: index < 0 ? Math.min(3 + Number(requirements[3] === "security-mission-group-prerequisites-v1"), requirements.length) : index };
      profilePolicy.requirements = structuredClone(rules);
      validateProfilePolicy(hints);
      const expected = [...rules.base];
      if (lifecycle.unresolvedActivationObjectIDs.length) expected.splice(rules.lifecycleIndex, 0, LIFECYCLE_CAPABILITY);
      if (priorPolicy?.requirements && !isDeepStrictEqual(requirements, expected)) throw new Error("Unqualified derived security lifecycle requirement");
      field(result, "requiresMechanics", "layout.requiresMechanics");
    }
    if (hints.exactContentCaps) field(hints.exactContentCaps, "gates", "layout.gateCount");
    const placements = new Map(), onslaught = [15168, 15170].includes(template.securityMission.missionID) && template.sourceDungeonID === 4257;
    for (const [planIndex, plan] of (oldHints.encounters || []).entries()) for (const [ordinal, entry] of (plan.spawnEntries || []).entries()) {
      const room = template.clientDungeonContent.rooms.find(row => row.roomKey === plan.roomKey);
      if (!room || typeof entry.key !== "string" || !plain(entry.positionOffset)) continue;
      let objectID, rule;
      if (entry.exactAnchor) {
        const match = /^client-(?:entity:([1-9]\d*):[1-9]\d*|object:([1-9]\d*))$/.exec(entry.exactAnchor.key || "");
        if (!match) continue;
        objectID = Number(match[1] || match[2]);
        const suffix = entry.key.startsWith(plan.key + ":") ? entry.key.slice(plan.key.length + 1).split(":").map(Number) : [];
        const count = onslaught ? plan.spawnEntries.length : plan.rosterSelections?.[suffix[0] - 1]?.count;
        const index = onslaught ? ordinal : suffix[1] - 1;
        if (!Number.isSafeInteger(count) || !Number.isSafeInteger(index)) continue;
        rule = { roomID: room.roomID, count, index, spread: onslaught ? "onslaught_500m_v1" : "generic_500m_v1" };
      } else if (["sentry_gun", "structure"].includes(entry.role) && Number.isSafeInteger(entry.objectID ?? entry.dunObjectID)) {
        objectID = entry.objectID ?? entry.dunObjectID; rule = { roomID: room.roomID, count: 1, index: 0, spread: "object_v1" };
      } else continue;
      const id = String(objectID);
      if (!isDeepStrictEqual(entry.positionOffset, before.placement(id, rule))) throw new Error(`Unqualified native security placement ${entry.key}`);
      const node = { [REF]: "placement", id, policy: rule }, key = JSON.stringify([plan.key, entry.key]);
      if (placements.has(key)) throw new Error("Duplicate security placement identity");
      placements.set(key, { node, original: entry.positionOffset }); owned.add(node);
      hints.encounters[planIndex].spawnEntries[ordinal].positionOffset = node;
    }
    // The runtime's first-encounter alias is a distinct retained object. Rebind
    // only matching positions; arbitrary capture annotations remain literal.
    if (oldHints.encounter) for (const [index, entry] of (oldHints.encounter.spawnEntries || []).entries()) {
      const selected = placements.get(JSON.stringify([oldHints.encounter.key, entry.key]));
      if (selected && isDeepStrictEqual(entry.positionOffset, selected.original)) {
        const node = structuredClone(selected.node); owned.add(node); hints.encounter.spawnEntries[index].positionOffset = node;
      }
    }
    function objectFields(row, original) {
      const objectID = original.objectID ?? original.dunObjectID;
      if (!Number.isSafeInteger(objectID) || objectID <= 0) throw new Error("Missing authored security object identity");
      function reference(key, nativeField = key) {
        if (!Object.hasOwn(original, key)) return;
        const id = objectID + "/" + nativeField, expected = before.objectField(id), legacySource = before.legacyObjectLabel(id);
        if (!isDeepStrictEqual(original[key], expected) && !(legacySource && original[key] === legacySource))
          throw new Error(`Unqualified native security object field ${id}`);
        const node = { [REF]: "objectField", id, ...(legacySource ? { legacySource } : {}) };
        owned.add(node); row[key] = node;
      }
      for (const key of Object.keys(OBJECT_FIELDS)) reference(key);
      reference("source");
      if (Object.hasOwn(original, "label")) {
        if (original.label && original.label === before.objectField(objectID + "/labelByName")) reference("label", "labelByName");
        else if (original.label === before.objectField(objectID + "/labelByType")) reference("label", "labelByType");
      }
    }
    for (const [i, plan] of (oldHints.encounters || []).entries()) for (const [j, entry] of (plan.spawnEntries || []).entries())
      if (!entry.exactAnchor && ["sentry_gun", "structure"].includes(entry.role)) objectFields(hints.encounters[i].spawnEntries[j], entry);
    if (oldHints.encounter) for (const [j, entry] of (oldHints.encounter.spawnEntries || []).entries())
      if (!entry.exactAnchor && ["sentry_gun", "structure"].includes(entry.role)) objectFields(hints.encounter.spawnEntries[j], entry);
    for (const [index, container] of (oldHints.containers || []).entries()) {
      const id = String(container.objectID ?? container.dunObjectID), room = template.clientDungeonContent.rooms.find(r => r.roomKey === container.roomKey);
      if (!room) throw new Error("Missing authored security container room");
      const policy = { roomID: room.roomID, count: 1, index: 0, spread: "object_v1" };
      if (!isDeepStrictEqual(container.positionOffset, before.placement(id, policy))) throw new Error("Unqualified native security container position");
      const node = { [REF]: "placement", id, policy }; owned.add(node); hints.containers[index].positionOffset = node;
      objectFields(hints.containers[index], container);
    }
  }
  function anchorReferences(value) {
    if (Array.isArray(value)) return value.map(anchorReferences);
    if (!plain(value) || owned.has(value) || Object.hasOwn(value, REF) || Object.hasOwn(value, LITERAL)) return value;
    return Object.fromEntries(Object.entries(value).map(([key, child]) => {
      if (key === "exactAnchor" && plain(child) && typeof child.key === "string" &&
          /^client-(?:entity:[1-9]\d*:[1-9]\d*|object:[1-9]\d*)$/.test(child.key)) {
        const expected = before.anchorEvidence(child.key), legacySource = before.legacyLabel(child.key);
        const comparable = legacySource && !expected.unavailable && [legacySource, expected.source].includes(child.source)
          ? { ...child, source: expected.source } : child;
        if (isDeepStrictEqual(comparable, expected)) {
          const node = { [REF]: "anchorEvidence", id: child.key, ...(legacySource ? { legacySource } : {}) };
          owned.add(node); return [key, node];
        }
      }
      return [key, anchorReferences(child)];
    }));
  }
  function escape(value) {
    if (Array.isArray(value)) return value.map(escape);
    if (!plain(value)) return value;
    if (!owned.has(value) && (Object.hasOwn(value, REF) || Object.hasOwn(value, LITERAL))) return { [LITERAL]: value };
    return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, escape(child)]));
  }
  return escape(anchorReferences(result));
}
function renderSecurityAuthoring(authoring, facts, { historicalTemplate } = {}) {
  const native = context(historicalTemplate || authoring, facts, Boolean(historicalTemplate));
  function render(value, depth = 0) {
    if (depth > 128) throw new Error("Security authoring nesting limit exceeded");
    if (Array.isArray(value)) return value.map(child => render(child, depth + 1));
    if (!plain(value)) return structuredClone(value);
    if (Object.hasOwn(value, LITERAL)) {
      if (Object.keys(value).length !== 1) throw new Error("Malformed security literal");
      return structuredClone(value[LITERAL]);
    }
    if (!Object.hasOwn(value, REF)) return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, render(child, depth + 1)]));
    const isScene = ["room", "gate"].includes(value[REF]), isPlacement = value[REF] === "placement";
    const fields = [REF, "id", ...(Object.hasOwn(value, "legacySource") ? ["legacySource"] : []), ...(isScene || isPlacement ? ["policy"] : [])];
    const legacyLabel = value[REF] === "anchorEvidence" ? native.legacyLabel(value.id)
      : value[REF] === "objectField" ? native.legacyObjectLabel(value.id) : undefined;
    if (!["value", "anchorEvidence", "profiles", "room", "gate", "placement", "objectField"].includes(value[REF]) || typeof value.id !== "string" || Object.keys(value).sort().join() !== fields.sort().join() ||
        Object.hasOwn(value, "legacySource") && (typeof value.legacySource !== "string" || value.legacySource !== legacyLabel))
      throw new Error("Malformed native security reference");
    if (isPlacement) return native.placement(value.id, value.policy);
    if (isScene) {
      const allowed = value[REF] === "room" ? ROOM_POLICY : GATE_POLICY;
      if (!plain(value.policy) || Object.keys(value.policy).some(key => !allowed.includes(key)))
        throw new Error("Security scene policy overrides a native field");
      return { ...structuredClone(native.scene(value[REF], value.id)), ...render(value.policy, depth + 1) };
    }
    if ((value[REF] === "profiles" || value[REF] === "value" && value.id.startsWith("profiles.count.")) &&
        !Object.hasOwn(authoring.populationHints.securityProfilePolicy || {}, value[REF] === "profiles" ? value.id : value.id.slice(15)))
      throw new Error("Missing explicit security profile policy");
    let result = value[REF] === "objectField" ? native.objectField(value.id) : value[REF] === "anchorEvidence" ? native.anchorEvidence(value.id)
      : value[REF] === "profiles" ? native.profiles(value.id, authoring.populationHints.securityProfilePolicy?.[value.id]) : native.value(value.id);
    if (historicalTemplate && value.legacySource) result = value[REF] === "objectField" ? value.legacySource
      : result.unavailable ? result : { ...result, source: value.legacySource };
    if (result === undefined) throw new Error(`Missing native security slot ${value.id}`);
    return structuredClone(result);
  }
  const result = render(authoring);
  if (authoring.populationHints.nativeObjectLifecycle?.[REF] === "value" && authoring.populationHints.nativeObjectLifecycle.id === "population.nativeObjectLifecycle" &&
      (historicalTemplate ? !Object.hasOwn(historicalTemplate.populationHints, "nativeObjectLifecycle")
        : result.populationHints.nativeObjectLifecycle.unresolvedActivationObjectIDs.length === 0)) delete result.populationHints.nativeObjectLifecycle;
  if (historicalTemplate && !Object.hasOwn(historicalTemplate.populationHints, "securityProfilePolicy")) delete result.populationHints.securityProfilePolicy;
  return result;
}
module.exports = { REF, LITERAL, CONTENT_FIELDS, normalizeRaw, policySha256, encodeSecurityAuthoring, renderSecurityAuthoring };
