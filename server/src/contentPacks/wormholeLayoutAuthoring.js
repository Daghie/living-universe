"use strict";

// Native collections follow the installed client, including added/removed
// scenery. Per-object server rules remain explicit, even when their old native
// object is absent. Encounter planning is never run by this representation.
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const codec = require("./combatLayoutAuthoring");
const REF = "$wormholeNative", LITERAL = "$wormholeLiteral";
const clone = value => structuredClone(value);
const plain = value => value !== null && typeof value === "object" && !Array.isArray(value);
const defaultFields = id => id === "population.environmentProps" ? ["suppressSlimName", "suppressSlimGraphicID"]
  : id === "population.miningRocks" ? ["count"] : id === "scene.structureProfiles" ? ["role"] : [];
const definitions = {
  "content.objects": ["object", null],
  "room.objects": ["object", null],
  "content.controllers": ["object", ["controller"]],
  "content.weatherObjects": ["object", ["weather"]],
  "content.sentryGuns": ["object", ["sentry_gun"]],
  "content.spawnAnchorObjects": ["object", ["spawn_anchor"]],
  "content.containerObjects": ["object", ["container"]],
  "content.guardCommands": ["guard", null],
  "content.triggers": ["trigger", null],
  "population.environmentProps": ["environment", ["environment", "structure"]],
  "population.miningRocks": ["rock", ["mining_rock"]],
  "population.controllers": ["object", ["controller"]],
  "population.weatherObjects": ["object", ["weather"]],
  "population.sentryGuns": ["sentry", ["sentry_gun"]],
  "population.containers": ["container", ["container"]],
  "population.roomMessages": ["messageHint", null],
  "population.guardCommands": ["guard", null],
  "population.triggers": ["trigger", null],
  "scene.structureProfiles": ["structure", ["environment", "structure"]],
};

function selectedContainerIDs(authoring) {
  const rows = authoring.clientDungeonContent?.containerObjects;
  if (rows === undefined) return [];
  const ids = Array.isArray(rows) ? rows.map(row => row.objectID) : rows.selectedObjectIDs;
  assert.ok(Array.isArray(ids) && ids.every(id => Number.isSafeInteger(id) && id > 0) && new Set(ids).size === ids.length,
    "Invalid retained wormhole container selection");
  return ids;
}

function nativeContext(layout, authoring) {
  const ids = new Set(selectedContainerIDs(authoring));
  const classified = row => ids.has(row.objectID) && Object.hasOwn(row, "objectRole") ? { ...row, objectRole: "container" } : row;
  const objects = layout.objects.map(row => ids.has(row.objectID) ? { ...row, role: "container" } : row);
  for (const id of ids) assert.ok(objects.some(row => row.objectID === id), `Missing native wormhole container ${id}`);
  const projected = { ...layout, objects,
    entityAnchors: layout.entityAnchors.map(classified), guardCommands: layout.guardCommands.map(classified),
    triggers: layout.triggers.map(classified),
    audit: { ...layout.audit, roleCounts: objects.reduce((counts, row) => { counts[row.role] = (counts[row.role] || 0) + 1; return counts; }, {}) } };
  const values = codec.createNativeContext(projected, "room_v1", {
    clientDungeonContent: { containerObjects: [...ids].map(objectID => ({ objectID })) },
  });
  return { projected, values };
}

function collectionIDs(node, layout) {
  assert.ok(definitions[node.id], "Unknown native wormhole collection");
  if (node.id.endsWith(".guardCommands")) return layout.guardCommands.map(row => String(row.objectID));
  if (node.id.endsWith(".triggers")) return layout.triggers.map(row => `${row.kind}:${row.objectID}:${row.entityID || 0}`);
  if (node.id === "population.roomMessages") return layout.rooms.filter(row => row.message).map(row => String(row.roomID));
  if (node.selectedObjectIDs !== undefined) {
    assert.ok(["content.containerObjects", "population.containers"].includes(node.id), "Unexpected wormhole object selection");
    assert.ok(Array.isArray(node.selectedObjectIDs) && node.selectedObjectIDs.every(id => Number.isSafeInteger(id) && id > 0) &&
      new Set(node.selectedObjectIDs).size === node.selectedObjectIDs.length, "Invalid wormhole collection selection");
    return node.selectedObjectIDs.map(String);
  }
  const roles = definitions[node.id][1];
  if (node.id === "room.objects") assert.ok(Number.isSafeInteger(node.roomID) && layout.rooms.some(row => row.roomID === node.roomID),
    "Missing native wormhole room");
  return layout.objects.filter(row => (!roles || roles.includes(row.role)) &&
    (node.id !== "room.objects" || row.roomID === node.roomID)).map(row => String(row.objectID));
}

function rowReference(kind, id, value, values) {
  const native = values.value(kind, id);
  assert.ok(plain(value) && plain(native), "Wormhole native row must be an object");
  const policy = Object.fromEntries(Object.entries(value).filter(([key, item]) =>
    !Object.hasOwn(native, key) || !isDeepStrictEqual(item, native[key])));
  const omit = Object.keys(native).filter(key => !Object.hasOwn(value, key));
  return { [codec.REF]: kind, id, ...(Object.keys(policy).length ? { policy } : {}), ...(omit.length ? { omit } : {}) };
}

function unescapeLiterals(value) {
  if (Array.isArray(value)) return value.map(unescapeLiterals);
  if (!plain(value)) return clone(value);
  if (Object.hasOwn(value, LITERAL)) {
    assert.deepEqual(Object.keys(value), [LITERAL], "Malformed retained wormhole literal");
    return clone(value[LITERAL]);
  }
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, unescapeLiterals(item)]));
}

function encodeWormholeAuthoring(template, _layout, retainedPolicy = null) {
  const old = codec.sourceSnapshot(template);
  // Encode against the source actually represented by the materialized pack.
  // Collections below then bind that authoring to any matching native export.
  const result = codec.encodeDedAuthoring(template, old), owned = new WeakSet();
  const { projected, values } = nativeContext(old, template);
  function collection(parent, key, id, extra = {}, priorParent = null) {
    if (!Object.hasOwn(parent, key)) return;
    const rows = parent[key], kind = definitions[id][0];
    assert.ok(Array.isArray(rows), `Invalid wormhole collection ${id}`);
    const node = { [REF]: "collection", id, ...extra, defaults: {}, overrides: {} };
    const expected = collectionIDs(node, projected);
    const refs = rows.map(row => row[codec.REF] === kind ? row : rowReference(kind, String(row.objectID), row, values));
    assert.deepEqual(refs.map(row => row.id), expected, `Wormhole native ${id} coverage/order differs`);
    const prior = priorParent?.[key];
    if (prior) {
      assert.equal(prior[REF], "collection"); assert.equal(prior.id, id);
      node.defaults = clone(prior.defaults); node.overrides = unescapeLiterals(prior.overrides);
    } else {
      for (const field of defaultFields(id)) if (refs.length && refs.every(row => Object.hasOwn(row.policy || {}, field) &&
        isDeepStrictEqual(row.policy[field], refs[0].policy[field]))) node.defaults[field] = clone(refs[0].policy[field]);
    }
    for (const ref of refs) {
      const { [codec.REF]: _kind, id: objectID, ...override } = ref;
      if (override.policy) {
        for (const [field, value] of Object.entries(node.defaults))
          if (isDeepStrictEqual(override.policy[field], value)) delete override.policy[field];
        if (!Object.keys(override.policy).length) delete override.policy;
      }
      if (Object.keys(override).length) node.overrides[objectID] = override;
      else delete node.overrides[objectID];
    }
    // Dormant overrides are retained without retaining the missing geometry.
    // Re-encoding has an explicit prior policy, never an inferred old snapshot.
    parent[key] = node; owned.add(node);
  }
  const c = result.clientDungeonContent, p = result.populationHints, s = result.siteSceneProfile;
  const pc = retainedPolicy?.clientDungeonContent, pp = retainedPolicy?.populationHints, ps = retainedPolicy?.siteSceneProfile;
  for (const field of ["objects", "controllers", "weatherObjects", "sentryGuns", "spawnAnchorObjects", "guardCommands", "triggers"])
    collection(c, field, `content.${field}`, {}, pc);
  for (const field of ["environmentProps", "miningRocks", "controllers", "weatherObjects", "sentryGuns", "roomMessages", "guardCommands", "triggers"])
    collection(p, field, `population.${field}`, {}, pp);
  if (Array.isArray(c.containerObjects)) collection(c, "containerObjects", "content.containerObjects",
    { selectedObjectIDs: template.clientDungeonContent.containerObjects.map(row => row.objectID) }, pc);
  if (Array.isArray(p.containers)) collection(p, "containers", "population.containers",
    { selectedObjectIDs: template.populationHints.containers.map(row => row.objectID) }, pp);
  collection(s, "structureProfiles", "scene.structureProfiles", {}, ps);
  for (const [current, prior] of [[result.rooms, retainedPolicy?.rooms], [c.rooms, pc?.rooms]])
    for (const row of current) if (row.policy?.objects) collection(row.policy, "objects", "room.objects",
      { roomID: Number(row.id) }, prior?.find(item => item.id === row.id)?.policy);
  function escape(value) {
    if (Array.isArray(value)) return value.map(escape);
    if (!plain(value)) return value;
    if (!owned.has(value) && (Object.hasOwn(value, REF) || Object.hasOwn(value, LITERAL))) return { [LITERAL]: value };
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, escape(item)]));
  }
  return escape(result);
}

function renderWormholeAuthoring(policy, layout) {
  const { projected, values } = nativeContext(layout, policy);
  function expand(value, depth = 0) {
    assert.ok(depth < 128, "Wormhole authoring nesting limit exceeded");
    if (Array.isArray(value)) return value.map(item => expand(item, depth + 1));
    if (!plain(value)) return clone(value);
    if (Object.hasOwn(value, LITERAL)) {
      assert.deepEqual(Object.keys(value), [LITERAL], "Malformed wormhole literal"); return clone(value[LITERAL]);
    }
    if (!Object.hasOwn(value, REF)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, expand(item, depth + 1)]));
    assert.equal(value[REF], "collection");
    assert.ok(Object.keys(value).every(key => [REF, "id", "roomID", "selectedObjectIDs", "defaults", "overrides"].includes(key)),
      "Malformed native wormhole collection");
    assert.ok(plain(value.defaults) && plain(value.overrides), "Invalid wormhole collection authoring");
    assert.ok(Object.keys(value.defaults).every(key => defaultFields(value.id).includes(key)), "Invalid wormhole collection defaults");
    const kind = definitions[value.id]?.[0];
    for (const id of Object.keys(value.overrides)) assert.match(id, kind === "trigger" ? /^[a-z_]+:[1-9]\d*:\d+$/ : /^[1-9]\d*$/,
      "Invalid wormhole object override identity");
    return collectionIDs(value, projected).map(id => {
      const override = expand(value.overrides[id] || {}, depth + 1);
      assert.ok(Object.keys(override).every(key => ["policy", "omit"].includes(key)), "Invalid wormhole row override");
      const native = values.value(kind, id);
      if (override.omit) {
        assert.ok(Array.isArray(override.omit) && override.omit.every(key => typeof key === "string"), "Invalid wormhole native omission");
        for (const key of override.omit) delete native[key];
      }
      return { ...native, ...expand(value.defaults, depth + 1), ...override.policy };
    });
  }
  return codec.renderDedAuthoring(expand(policy), projected);
}

module.exports = { REF, LITERAL, encodeWormholeAuthoring, renderWormholeAuthoring };
