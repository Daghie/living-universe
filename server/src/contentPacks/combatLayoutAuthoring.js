"use strict";

// Versioned native-reference representation for retained combat authoring.
// Rendering replaces explicit native slots only; arbitrary capture annotations
// remain literal policy. No population catalogue or wave planner runs here.
const crypto = require("node:crypto");
const { isDeepStrictEqual } = require("node:util");
const { buildEnvironmentProp, buildMiningRock, buildSentryEntry } =
  require("../../../tools/ClientDungeonCompiler/lib/anomalyPackCompiler");

const REF = "$combatNative";
const LITERAL = "$combatLiteral";
const ROOT_FIELDS = ["resolvedName", "description", "archetypeID", "archetype", "dungeonNameID", "descriptionID",
  "factionID", "difficulty", "entryObjectTypeID", "entryRoomKey", "connections", "objectivesID", "clientObjectives",
  "objectiveMetadata", "environmentTemplates", "useDefaultSpaceMusic", "resourceComposition"];
const CONTENT_FIELDS = ["source", "clientBuild", "dungeonID", "entryObjectID", "useDefaultSpaceMusic",
  "rawDungeonRecord", "sourceDungeonFields", "connections", "dungeonObjective", "objectives", "unsupportedSemantics"];
const OBJECT_FIELDS = ["objectID", "roomID", "roomKey", "typeID", "typeName", "groupID", "groupName", "categoryID",
  "categoryName", "groupTag", "order", "role", "radius", "objectNameID", "objectName", "localName", "notes",
  "sourcePosition", "position", "rotation", "guardCommand", "objectTriggerSpawn", "entities", "entityCount", "sourceFields"];
const ANCHOR_FIELDS = ["key", "source", "exactAnchor", "objectID", "roomID", "roomKey", "objectRole", "objectOrder",
  "objectLocalName", "objectTriggerSpawn", "sourcePosition", "positionOffset", "entityKey", "entityID", "npcGroupingID",
  "entityNameID", "entityName", "triggerSpawn", "sourceFields"];
const ROOM_FIELDS = ["roomKey", "roomID", "label", "shortName", "grid", "position", "stage", "initialState", "source", "sourceFields"];
const MESSAGE_FIELDS = ["headerID", "textID", "header", "text", "icon"];
const AUDIT_FIELDS = ["valid", "errors", "sourceObjectCount", "roomCount", "connectionCount", "entityAnchorCount",
  "initialEntityAnchorCount", "deferredEntityAnchorCount", "guardCommandCount", "triggerCount", "roleCounts",
  "unsupportedSemanticCount", "asteroidReconciliation"];
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, structuredClone(value[key])]));
const triggerID = row => `${row.kind}:${row.objectID}:${row.entityID || 0}`;
const anchorID = row => `client-entity:${row.objectID}:${row.entityKey ?? row.entityID}`;
const clone = value => structuredClone(value);
const DED_PROFILE = "ded_v1";
const ROOM_PROFILE = "room_v1";
const roomProfile = profile => [DED_PROFILE, ROOM_PROFILE].includes(profile);
const ROOM_POLICY_FIELDS = ["stage", "initialState"];
const DED_GATE_NATIVE_FIELDS = ["allowedShipRaces", "allowedShipsList", "allowedShipsTypeList", "disallowedFittedTypeList",
  "disallowedFittedTypesList", "dunObjectID", "dunRotation", "exact", "gateKey", "groupTag", "objectID", "positionOffset",
  "roomID", "roomKey", "source", "sourceConnectionIndex", "sourceFields", "sourcePosition", "typeID"];

// Historical DED dispersion uses spreadOffset's millimetre grid. Preserve
// those authored offsets as decimal integer strings even at large room
// origins. Unshifted axes use the native coordinate at its full precision.
// The published combat/drone v1 representation stays unchanged.
function decimalPosition(units) {
  const negative = units < 0n, digits = (negative ? -units : units).toString().padStart(4, "0");
  return `${negative ? "-" : ""}${digits.slice(0, -3)}.${digits.slice(-3)}`;
}
function millimetreUnits(value, exact = false) {
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error("Invalid DED placement coordinate");
  const text = value.toFixed(3);
  if (!/^-?\d{1,22}\.\d{3}$/.test(text) || (exact && Number(text) !== value))
    throw new Error("DED placement needs an explicit captured-coordinate override");
  return BigInt(text.replace(".", ""));
}
function validUnitsText(value) {
  return typeof value === "string" && /^(?:0|-?[1-9]\d{0,29})$/.test(value);
}

function sourceSnapshot(template) {
  const c = template.clientDungeonContent;
  if (!c?.rawDungeonRecord || !Array.isArray(c.objects) || !Array.isArray(c.entityAnchors))
    throw new Error(`${template.templateID} has no qualified native source snapshot`);
  return { dungeonID: template.sourceDungeonID, source: c.source, clientBuild: c.clientBuild,
    dungeon: c.rawDungeonRecord, archetype: template.archetype, resolvedName: template.resolvedName,
    description: template.description, entryObject: c.entryObject,
    entryRoom: c.rooms.find(row => row.roomKey === template.entryRoomKey), rooms: c.rooms,
    objects: c.objects, entityAnchors: c.entityAnchors, guardCommands: c.guardCommands, triggers: c.triggers,
    gates: template.siteSceneProfile.gateProfiles, objectives: c.objectives,
    environmentTemplates: template.environmentTemplates, unsupportedSemantics: c.unsupportedSemantics,
    audit: c.audit, layoutFingerprint: c.waveModel.layoutFingerprint };
}

function context(layout, profile = "combat_v1", authoring = null) {
  if (!["combat_v1", DED_PROFILE, ROOM_PROFILE].includes(profile)) throw new Error("Unknown native authoring profile");
  const roomFields = roomProfile(profile) ? ROOM_FIELDS.filter(key => !ROOM_POLICY_FIELDS.includes(key)) : ROOM_FIELDS;
  const containerIDs = new Set();
  if (profile === ROOM_PROFILE) {
    const rows = authoring?.clientDungeonContent?.containerObjects;
    if (!Array.isArray(rows)) throw new Error("Room authoring requires explicit retained container selection");
    for (const row of rows) {
      const id = Object.hasOwn(row, "objectID") ? row.objectID : row[REF] === "object" ? Number(row.id) : null;
      if (!Number.isSafeInteger(id) || id <= 0 || containerIDs.has(String(id))) throw new Error("Invalid or duplicate retained container identity");
      containerIDs.add(String(id));
    }
  }
  // Container classification is retained authoring. The generic client IR
  // classifies these same native objects as structures; do not rerun a family
  // classifier or accidentally count the selected containers as scenery.
  const objectRows = layout.objects.map(row => containerIDs.has(String(row.objectID)) ? { ...row, role: "container" } : row);
  const objects = new Map(objectRows.map(row => [String(row.objectID), row]));
  for (const id of containerIDs) if (!objects.has(id)) throw new Error(`Missing native room container ${id}`);
  const classified = row => containerIDs.has(String(row.objectID)) && Object.hasOwn(row, "objectRole")
    ? { ...row, objectRole: "container" } : row;
  const anchors = new Map(layout.entityAnchors.map(row => [row.key, classified(row)]));
  const rooms = new Map(layout.rooms.map(row => [String(row.roomID), row]));
  const guards = new Map(layout.guardCommands.map(row => [String(row.objectID), classified(row)]));
  const triggers = new Map(layout.triggers.map(row => [triggerID(row), classified(row)]));
  const d = layout.dungeon, o = layout.objectives;
  const objectiveMetadata = o ? pick(o, ["objectivesID", "objectiveRecord", "objectiveChainID", "objectiveChain",
    "objectiveTypeIDs", "objectiveTypesByID", "objectiveTaskTypeIDs", "objectiveTaskTypesByID", "nodeGraphID",
    "nodeGraph", "nodeTypeIDs", "nodeTypesByID"]) : null;
  const root = { resolvedName: layout.resolvedName, description: layout.description, archetypeID: d.archetypeID,
    archetype: layout.archetype, dungeonNameID: d.dungeonNameID, descriptionID: Number(d.descriptionID) || null,
    factionID: d.factionID, difficulty: Math.max(1, Number(d.difficulty) || 1), entryObjectTypeID: d.entryTypeID,
    entryRoomKey: layout.entryRoom.roomKey, connections: d.connections || [], objectivesID: Number(d.objectivesID) || null,
    clientObjectives: o?.clientObjectives || null, objectiveMetadata, environmentTemplates: layout.environmentTemplates,
    useDefaultSpaceMusic: Number(d.useDefaultSpaceMusic) === 1,
    resourceComposition: { oreTypeIDs: [], gasTypeIDs: [], iceTypeIDs: [], hasAnyResources: false } };
  const content = { source: layout.source, clientBuild: layout.clientBuild, dungeonID: layout.dungeonID,
    entryObjectID: d.entryObjectID, useDefaultSpaceMusic: Number(d.useDefaultSpaceMusic) || 0,
    rawDungeonRecord: d, sourceDungeonFields: Object.fromEntries(Object.entries(d).filter(([key]) => key !== "rooms")),
    connections: d.connections || [], dungeonObjective: o?.objectiveRecord || null, objectives: o,
    unsupportedSemantics: layout.unsupportedSemantics };
  const roleCount = role => objectRows.filter(row => row.role === role).length;
  const audit = { ...pick(layout.audit, AUDIT_FIELDS), environmentPropCount: roleCount("environment") + roleCount("structure"),
    miningRockCount: roleCount("mining_rock"), controllerCount: roleCount("controller"), weatherObjectCount: roleCount("weather"),
    sentryGunCount: roleCount("sentry_gun"), spawnAnchorObjectCount: roleCount("spawn_anchor"), gateCount: layout.gates.length,
    ...(profile === ROOM_PROFILE ? { containerCount: containerIDs.size,
      roleCounts: objectRows.reduce((counts, row) => { counts[row.role] = (counts[row.role] || 0) + 1; return counts; }, {}) } : {}) };
  const need = (map, id, kind) => { if (!map.has(String(id))) throw new Error(`Missing native combat ${kind} ${id}`); return map.get(String(id)); };
  function value(kind, id) {
    if (kind === "value") {
      if (id.startsWith("root.") && ROOT_FIELDS.includes(id.slice(5))) return clone(root[id.slice(5)]);
      if (id.startsWith("content.") && CONTENT_FIELDS.includes(id.slice(8))) return clone(content[id.slice(8)]);
      if (id === "layoutFingerprint") return layout.layoutFingerprint;
      if (id === "source") return layout.source;
      if (id === "cap.environmentProps") return audit.environmentPropCount;
      if (id === "cap.miningRocks") return audit.miningRockCount;
      if (id === "cap.gates") return audit.gateCount;
      throw new Error(`Unknown native combat value ${id}`);
    }
    if (kind === "audit") return clone(audit);
    if (kind === "anchor") return pick(need(anchors, id, kind), ANCHOR_FIELDS);
    if (kind === "spawnAnchor") return pick(need(anchors, id, kind), ["objectID", "entityID", "npcGroupingID",
      "sourcePosition", "positionOffset", "triggerSpawn", "objectTriggerSpawn"]);
    if (kind === "anchorPosition") return clone(need(anchors, id, kind).positionOffset);
    if (kind === "guard") return pick(need(guards, id, kind), ["objectID", "roomID", "objectRole", "sourceFields"]);
    if (kind === "trigger") return clone(need(triggers, id, kind));
    if (["room", "sceneRoom", "message", "messageHint"].includes(kind)) {
      const room = need(rooms, id, kind);
      if (kind === "room") return pick(room, roomFields);
      if (kind === "sceneRoom") return pick(room, roomFields.filter(key => key !== "sourceFields"));
      if (kind === "message") return room.message ? pick(room.message, MESSAGE_FIELDS) : null;
      return { roomKey: room.roomKey, roomID: room.roomID, ...pick(room.message || {}, MESSAGE_FIELDS) };
    }
    if (kind === "gate") {
      const row = layout.gates.find(gate => String(gate.objectID) === String(id));
      if (!row) throw new Error(`Missing native combat gate ${id}`);
      return roomProfile(profile) ? pick(row, DED_GATE_NATIVE_FIELDS) : clone(row);
    }
    const object = need(objects, id, kind);
    if (kind === "object") return pick(object, OBJECT_FIELDS);
    if (kind === "container" && profile === ROOM_PROFILE) {
      if (!containerIDs.has(String(id))) throw new Error(`Unselected native room container ${id}`);
      return { key: `client-container:${object.objectID}`, source: layout.source,
        ...pick(object, ["objectID", "roomID", "roomKey", "typeID", "typeName", "order", "objectNameID", "objectName", "sourcePosition"]),
        dunObjectID: object.objectID, typeNameCandidates: [object.typeName].filter(Boolean), label: object.typeName,
        positionOffset: Object.fromEntries(["x", "y", "z"].map((axis, index) => [axis, object.position[index]])),
        dunRotation: clone(object.rotation) };
    }
    if (kind === "structure" && profile === ROOM_PROFILE) return {
      ...pick(object, ["objectID", "roomKey", "typeID"]), source: "client_object",
      typeNameCandidates: [object.typeName].filter(Boolean), label: object.typeName || `Structure ${object.typeID}`,
    };
    if (kind === "environment") {
      const result = buildEnvironmentProp(object, layout.source);
      delete result.suppressSlimName; delete result.suppressSlimGraphicID;
      return result;
    }
    if (kind === "rock") {
      const result = buildMiningRock(object, layout.source);
      delete result.count;
      if (result.quantityProvenance !== "exact_dunRadius") { delete result.quantity; delete result.quantityProvenance; }
      return result;
    }
    if (kind === "sentry") {
      const result = buildSentryEntry(object);
      for (const key of ["entityKind", "role", "sentryGun", "exactType"]) delete result[key];
      return result;
    }
    throw new Error(`Unknown native combat reference ${kind}`);
  }
  return { value, anchors };
}

function encodeCombatAuthoring(template, nextLayout, profile = "combat_v1") {
  const old = context(sourceSnapshot(template), profile, template), next = context(nextLayout, profile, template);
  const result = clone(template);
  const references = new WeakSet();
  const owned = node => { references.add(node); return node; };
  delete result._contentPack; delete result.metadataOnly; delete result.nativeCombatBinding;
  function ref(kind, id, value) {
    const prior = old.value(kind, String(id)), current = next.value(kind, String(id));
    const node = owned({ [REF]: kind, id: String(id) });
    if (plain(value) && plain(prior)) {
      const policy = Object.fromEntries(Object.entries(value).filter(([key, item]) =>
        !Object.hasOwn(prior, key) || !isDeepStrictEqual(item, prior[key])));
      const omit = Object.keys(current).filter(key => !Object.hasOwn(value, key));
      // Only an added descriptive field in the native IR is optional in the
      // former anchor shape. Identity/geometry fields must never disappear.
      if (omit.some(key => kind !== "anchor" || key !== "entityName"))
        throw new Error(`${template.templateID} missing native ${kind} fields: ${omit.join(", ")}`);
      if (omit.length) node.omit = omit;
      if (Object.keys(policy).length) node.policy = policy;
    } else if (!isDeepStrictEqual(value, prior)) node.replace = clone(value);
    return node;
  }
  const field = (object, key, id) => { if (Object.hasOwn(object, key)) object[key] = ref("value", id, object[key]); };
  const records = (object, key, kind, identity) => {
    if (object?.[key] !== undefined) object[key] = object[key].map(row => ref(kind, identity(row), row));
  };
  function room(row) {
    const message = Object.hasOwn(row, "message") ? ref("message", row.roomID, row.message) : undefined;
    const value = { ...row };
    if (message !== undefined) value.message = message;
    if (Array.isArray(row.objects)) value.objects = row.objects.map(object => ref("object", object.objectID, object));
    return ref("room", row.roomID, value);
  }
  function encounters(plans) {
    return plans.map(plan => ({ ...plan, spawnEntries: plan.spawnEntries.map(entry => {
      if (entry.sentryGun && !entry.documentedNpcSentry) return ref("sentry", entry.objectID, entry);
      const value = clone(entry);
      if (entry.exactAnchor && entry.provenance?.anchor === "exact") {
        const key = anchorID(entry.exactAnchor), prior = old.value("anchorPosition", key);
        value.exactAnchor = ref("spawnAnchor", key, entry.exactAnchor);
        if (entry.positionOffset && roomProfile(profile)) value.positionOffset = owned({ [REF]: "anchorPosition", id: key,
          millimetreOffsets: Object.fromEntries(["x", "y", "z"].map(axis =>
            [axis, entry.positionOffset[axis] === prior[axis] ? null
              : (millimetreUnits(entry.positionOffset[axis], true) - millimetreUnits(prior[axis])).toString()])) });
        else if (entry.positionOffset) value.positionOffset = owned({ [REF]: "anchorPosition", id: key,
          deltaUnits: Object.fromEntries(["x", "y", "z"].map(axis => {
            const position = Math.round(entry.positionOffset[axis] * 1e8), anchor = Math.round(prior[axis] * 1e8);
            if (!Number.isSafeInteger(position) || !Number.isSafeInteger(anchor) ||
                position / 1e8 !== entry.positionOffset[axis] || anchor / 1e8 !== prior[axis])
              throw new Error(`${template.templateID} placement needs an explicit captured-coordinate override`);
            return [axis, position - anchor];
          })) });
      }
      return value;
    }) }));
  }
  for (const key of ROOT_FIELDS) field(result, key, `root.${key}`);
  result.rooms = result.rooms.map(room);
  const p = result.populationHints, c = result.clientDungeonContent, s = result.siteSceneProfile;
  for (const key of CONTENT_FIELDS) field(c, key, `content.${key}`);
  c.entryObject = ref("object", c.entryObject.objectID, c.entryObject);
  c.rooms = c.rooms.map(room);
  for (const key of ["objects", "controllers", "weatherObjects", "sentryGuns", "spawnAnchorObjects"])
    records(c, key, "object", row => row.objectID);
  for (const parent of [p, c]) {
    records(parent, "entityAnchors", "anchor", row => row.key);
    records(parent, "guardCommands", "guard", row => row.objectID);
    records(parent, "triggers", "trigger", triggerID);
  }
  records(p, "environmentProps", "environment", row => row.objectID);
  records(p, "miningRocks", "rock", row => row.objectID);
  records(p, "controllers", "object", row => row.objectID);
  records(p, "weatherObjects", "object", row => row.objectID);
  records(p, "sentryGuns", "sentry", row => row.objectID);
  records(p, "roomMessages", "messageHint", row => row.roomID);
  records(s, "roomProfiles", "sceneRoom", row => row.roomID);
  records(s, "gateProfiles", "gate", row => row.objectID);
  if (profile === ROOM_PROFILE) {
    records(c, "containerObjects", "object", row => row.objectID);
    records(p, "containers", "container", row => row.objectID);
    records(s, "structureProfiles", "structure", row => row.objectID);
  }
  for (const parent of [p, s]) field(parent, "source", "source");
  for (const key of ["environmentProps", "miningRocks", "gates"]) field(p.exactContentCaps, key, `cap.${key}`);
  p.encounters = encounters(p.encounters);
  if (p.encounter) p.encounter = encounters([p.encounter])[0];
  c.waveModel.waves = c.waveModel.waves.map(wave => ({ ...wave,
    anchors: wave.anchors.map(anchor => ref("anchor", anchor.key, anchor)),
    sentries: wave.sentries.map(object => ref("object", object.objectID, object)) }));
  for (const model of [p.waveModel, c.waveModel, p.populationResearch, result.provenance])
    if (model) for (const key of ["layoutFingerprint", "clientLayoutFingerprint"]) field(model, key, "layoutFingerprint");
  field(result.provenance, "clientBuild", "content.clientBuild");
  const audit = { ...c.audit, authoredQuantity: owned({ [REF]: "stockTotal", id: "miningRocks" }) };
  c.audit = ref("audit", "native", audit);
  function escape(value) {
    if (Array.isArray(value)) return value.map(escape);
    if (!plain(value)) return value;
    if (!references.has(value) && (Object.hasOwn(value, REF) || Object.hasOwn(value, LITERAL)))
      return { [LITERAL]: value };
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, escape(item)]));
  }
  return escape(result);
}

function renderCombatAuthoring(policy, layout, profile = "combat_v1") {
  const native = context(layout, profile, policy), active = new Set();
  function render(value, depth = 0) {
    if (depth > 128) throw new Error("Combat authoring nesting limit exceeded");
    if (Array.isArray(value)) return value.map(item => render(item, depth + 1));
    if (!plain(value)) return clone(value);
    if (Object.hasOwn(value, LITERAL)) {
      if (Object.keys(value).length !== 1) throw new Error("Malformed literal combat annotation");
      return clone(value[LITERAL]);
    }
    if (!Object.hasOwn(value, REF)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, render(item, depth + 1)]));
    const kind = value[REF], id = value.id;
    if (typeof kind !== "string" || typeof id !== "string" ||
        Object.keys(value).some(key => ![REF, "id", "policy", "omit", "replace", "deltaUnits",
          ...(roomProfile(profile) ? ["millimetreOffsets"] : [])].includes(key)))
      throw new Error("Malformed native combat reference");
    if (kind === "stockTotal") {
      if (id !== "miningRocks" || Object.keys(value).length !== 2 || active.has(kind)) throw new Error("Invalid combat stock total");
      active.add(kind);
      try { return render(policy.populationHints.miningRocks, depth + 1).reduce((sum, rock) => sum + Number(rock.quantity || 0), 0); }
      finally { active.delete(kind); }
    }
    let result = native.value(kind, id);
    if (value.omit !== undefined) {
      if (!Array.isArray(value.omit) || value.omit.some(key => kind !== "anchor" || key !== "entityName"))
        throw new Error("Invalid native combat omission");
      for (const key of value.omit) delete result[key];
    }
    if (value.deltaUnits !== undefined) {
      if (kind !== "anchorPosition" || !plain(value.deltaUnits) || Object.keys(value.deltaUnits).sort().join() !== "x,y,z" ||
          Object.values(value.deltaUnits).some(number => !Number.isSafeInteger(number))) throw new Error("Invalid combat anchor offset");
      result = Object.fromEntries(["x", "y", "z"].map(axis => {
        const units = Math.round(result[axis] * 1e8) + value.deltaUnits[axis];
        if (!Number.isSafeInteger(units)) throw new Error("Combat placement exceeds the fixed precision range");
        return [axis, units / 1e8];
      }));
    }
    if (value.millimetreOffsets !== undefined) {
      if (kind !== "anchorPosition" || value.deltaUnits !== undefined || !plain(value.millimetreOffsets) ||
          Object.keys(value.millimetreOffsets).sort().join() !== "x,y,z" ||
          !Object.values(value.millimetreOffsets).every(item => item === null || validUnitsText(item)))
        throw new Error("Invalid DED anchor offset");
      result = Object.fromEntries(["x", "y", "z"].map(axis => {
        if (value.millimetreOffsets[axis] === null) {
          if (typeof result[axis] !== "number" || !Number.isFinite(result[axis])) throw new Error("Invalid DED placement coordinate");
          return [axis, result[axis]];
        }
        const units = millimetreUnits(result[axis]) + BigInt(value.millimetreOffsets[axis]);
        const coordinate = Number(decimalPosition(units));
        if (millimetreUnits(coordinate, true) !== units) throw new Error("DED placement needs an explicit captured-coordinate override");
        return [axis, coordinate];
      }));
    }
    if (Object.hasOwn(value, "replace")) result = render(value.replace, depth + 1);
    if (value.policy !== undefined) {
      if (!plain(value.policy) || !plain(result)) throw new Error("Invalid native combat policy overlay");
      result = { ...result, ...render(value.policy, depth + 1) };
    }
    return result;
  }
  return render(policy);
}

function policySha256(policy) {
  const canonical = value => Array.isArray(value) ? value.map(canonical) : plain(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
  return crypto.createHash("sha256").update(JSON.stringify(canonical(policy))).digest("hex");
}

const encodeDedAuthoring = (template, layout) => encodeCombatAuthoring(template, layout, DED_PROFILE);
const renderDedAuthoring = (policy, layout) => renderCombatAuthoring(policy, layout, DED_PROFILE);
const encodeRoomAuthoring = (template, layout) => encodeCombatAuthoring(template, layout, ROOM_PROFILE);
const renderRoomAuthoring = (policy, layout) => renderCombatAuthoring(policy, layout, ROOM_PROFILE);

module.exports = { REF, LITERAL, ROOT_FIELDS, CONTENT_FIELDS, sourceSnapshot, createNativeContext: context, encodeCombatAuthoring, renderCombatAuthoring,
  encodeDedAuthoring, renderDedAuthoring, encodeRoomAuthoring, renderRoomAuthoring, policySha256 };
