"use strict";

// Native slots and retained Homefront authoring. No encounter planner runs here.
const { isDeepStrictEqual } = require("node:util");
const crypto = require("node:crypto");
const REF = "$homefrontNative", LITERAL = "$homefrontLiteral";
const ROOM_POLICY = ["stage", "initialState"], GATE_POLICY = ["destinationRoomID", "destinationRoomKey", "destinationInference", "initialState"];
const EMPIRE_SCOPE = Object.freeze({ version: 1, minSecurity: 0.45,
  factionEmpires: Object.freeze({ 500001: "Caldari", 500002: "Minmatar", 500003: "Amarr", 500004: "Gallente", 500007: "Amarr", 500008: "Amarr" }) });
const plain = v => v !== null && typeof v === "object" && !Array.isArray(v);
const clone = v => structuredClone(v);
const omit = (v, keys) => Object.fromEntries(Object.entries(v).filter(([key]) => !keys.includes(key)));
const xyz = v => { if (!Array.isArray(v) || v.length !== 3 || !v.every(Number.isFinite)) throw new Error("Invalid native Homefront vector");
  return Object.fromEntries(["x", "y", "z"].map((axis, i) => [axis, v[i]])); };
function policySha256(value) {
  const canonical = v => Array.isArray(v) ? v.map(canonical) : plain(v)
    ? Object.fromEntries(Object.keys(v).sort().map(key => [key, canonical(v[key])])) : v;
  return crypto.createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
function empireSystems(facts) {
  if (!plain(facts.systemFactsByID) || !Object.keys(facts.systemFactsByID).length) throw new Error("Missing generated Homefront system facts; run CreateDatabase.bat /force");
  return Object.fromEntries(Object.entries(facts.systemFactsByID).flatMap(([id, row]) => {
    const empire = EMPIRE_SCOPE.factionEmpires[row.factionID] || EMPIRE_SCOPE.factionEmpires[row.regionFactionID];
    return row.security >= EMPIRE_SCOPE.minSecurity && empire ? [[id, empire]] : [];
  }));
}
function empireSystemIDs(facts, scope) {
  if (!["all", "Amarr", "Caldari", "Gallente", "Minmatar"].includes(scope)) throw new Error("Invalid Homefront empire scope");
  return Object.entries(empireSystems(facts)).filter(([, empire]) => scope === "all" || scope === empire).map(([id]) => Number(id));
}
function normalizeRawDungeon(v) {
  if (typeof v === "number") return Object.is(v, -0) ? 0 : v;
  if (Array.isArray(v)) return v.map(normalizeRawDungeon);
  if (!plain(v)) return v;
  if (Object.keys(v).sort().join() === "x,y,z" && Object.values(v).every(Number.isFinite)) return [v.x, v.y, v.z].map(normalizeRawDungeon);
  const result = Object.fromEntries(Object.entries(v).map(([key, child]) => [key, normalizeRawDungeon(child)]));
  if (plain(result.rooms)) for (const [id, room] of Object.entries(result.rooms)) {
    if (!Object.hasOwn(room, "roomID")) room.roomID = Number(id);
  }
  return result;
}

function context(template, facts, historical = false) {
  const c = template.clientDungeonContent, h = template.populationHints.homefront;
  const layout = facts.layoutsByTemplateID?.[`client-dungeon:${template.sourceDungeonID}`];
  if (!layout) throw new Error(`Missing native Homefront layout ${template.sourceDungeonID}`);
  const objects = new Map((historical ? c.objects : layout.objects).map(row => [String(row.objectID), row]));
  const rooms = new Map((historical ? template.rooms : layout.rooms).map(row => [String(row.roomID), row]));
  const gates = new Map((historical ? template.siteSceneProfile.gateProfiles : layout.gates).map(row => [String(row.objectID), row]));
  const anchors = new Map((historical ? c.entityAnchors : layout.entityAnchors).map(row => [row.key, row]));
  const entryRoomKey = historical ? template.entryRoomKey : layout.entryRoom.roomKey;
  const entry = historical ? objects.get(String(c.rawDungeonRecord.entryObjectID)) : layout.entryObject;
  const find = (map, id, label) => { const row = map.get(id); if (!row) throw new Error(`Missing native Homefront ${label} ${id}`); return row; };
  function value(kind, id) {
    if (kind === "object" || kind === "profile") {
      const row = find(objects, id, "object");
      return kind === "object" ? row : { ...omit(row, ["quantity", "count"]), key: `client-object:${row.objectID}`, dunObjectID: row.objectID,
        exact: true, positionOffset: xyz(row.position), sourceRadius: row.radius, dunRotation: row.rotation, label: row.typeName };
    }
    if (kind === "room") return omit(find(rooms, id, "room"), [...ROOM_POLICY, "objects"]);
    if (kind === "gate") return omit(find(gates, id, "gate"), GATE_POLICY);
    if (kind === "anchor") return find(anchors, id, "anchor");
    if (kind === "dogma" || kind === "reward") {
      const rows = historical ? (kind === "dogma" ? h.dogma : h.rewards) : (kind === "dogma" ? facts.dogmaByTypeID : facts.groupRewardsByID);
      if (!rows || !Object.hasOwn(rows, id)) throw new Error(`Missing native Homefront ${kind} ${id}`); return rows[id];
    }
    if (kind === "weather") {
      const effects = facts.componentsByTypeID?.[id]?.appliedProximityEffects;
      if (!effects) throw new Error(`Missing native Homefront weather ${id}`);
      return { typeID: Number(id), ...effects };
    }
    if (kind === "objectPosition") return xyz(find(objects, id, "object").position);
    if (kind === "componentRadius") {
      const radius = facts.componentsByTypeID?.[id]?.appliedProximityEffects?.radius;
      if (!Number.isFinite(radius)) throw new Error(`Missing native Homefront component radius ${id}`); return radius;
    }
    if (kind === "roomOffset") {
      const room = [...rooms.values()].find(row => row.roomKey === id), first = [...rooms.values()].find(row => row.roomKey === entryRoomKey);
      if (!room || !first || !entry) throw new Error(`Missing native Homefront room offset ${id}`);
      return xyz(room.position.map((v, i) => v - first.position[i] - entry.sourcePosition[i]));
    }
    if (kind === "value") {
      const raw = historical ? c.rawDungeonRecord : layout.dungeon;
      if (id === "empireSystems") return historical ? h.empireSystems : empireSystems(facts);
      const values = { clientBuild: historical ? c.clientBuild : layout.clientBuild,
        source: historical ? template.populationHints.source : layout.source,
        sourceSha256: historical ? template.provenance.sourceSha256 : facts.source.resources?.dungeons?.sha256,
        rawDungeonRecord: raw, audit: historical ? c.audit : layout.audit,
        objectives: historical ? c.objectives : layout.objectives,
        unsupportedSemantics: historical ? c.unsupportedSemantics : layout.unsupportedSemantics,
        entryRoomKey, archetypeID: raw.archetypeID, dungeonNameID: raw.dungeonNameID,
        descriptionID: raw.descriptionID, entryObjectTypeID: raw.entryTypeID };
      if (!Object.hasOwn(values, id) || values[id] === undefined) throw new Error(`Missing native Homefront value ${id}`);
      return values[id];
    }
    throw new Error(`Unknown native Homefront reference ${kind}`);
  }
  return { value, objects };
}

function encodeHomefrontAuthoring(template, facts) {
  if (!isDeepStrictEqual(normalizeRawDungeon(template.clientDungeonContent.rawDungeonRecord),
    normalizeRawDungeon(facts.layoutsByTemplateID?.[`client-dungeon:${template.sourceDungeonID}`]?.dungeon)))
    throw new Error("Homefront raw native facts require source review before conversion");
  const prior = context(template, facts, true), next = context(template, facts), result = clone(template), refs = new WeakSet();
  delete result._contentPack; delete result.metadataOnly;
  function reference(kind, id, input) {
    id = String(id); const before = prior.value(kind, id), after = next.value(kind, id), node = { [REF]: kind, id };
    refs.add(node);
    if (plain(input) && plain(before)) {
      const omitted = Object.keys(after).filter(key => !Object.hasOwn(input, key));
      if (omitted.some(key => kind !== "anchor" || key !== "entityName")) throw new Error(`Homefront native ${kind} field omission requires review`);
      if (omitted.length) node.omit = omitted;
      const policy = Object.fromEntries(Object.entries(input).filter(([key, v]) => !Object.hasOwn(before, key) || !isDeepStrictEqual(v, before[key])));
      if (Object.keys(policy).some(key => Object.hasOwn(before, key) || Object.hasOwn(after, key)))
        throw new Error(`Homefront native ${kind} field override requires source review`);
      if (Object.keys(policy).length) node.policy = policy;
    } else if (!isDeepStrictEqual(input, before)) throw new Error(`Unqualified Homefront native scalar difference: ${kind}/${id}`);
    return node;
  }
  const field = (parent, key, kind = "value", id = key) => { if (Object.hasOwn(parent, key)) parent[key] = reference(kind, id, parent[key]); };
  const whole = (parent, key) => {
    if (!isDeepStrictEqual(parent[key], prior.value("value", key))) throw new Error(`Unqualified Homefront native value ${key}`);
    const node = { [REF]: "value", id: key }; refs.add(node); parent[key] = node;
  };
  const rows = (parent, key, kind, id) => { parent[key] = parent[key].map(row => reference(kind, id(row), row)); };
  for (const key of ["archetypeID", "dungeonNameID", "descriptionID", "entryObjectTypeID", "entryRoomKey"]) field(result, key);
  rows(result, "rooms", "room", row => row.roomID); rows(result, "connections", "gate", row => row.objectID);
  const p = result.populationHints, c = result.clientDungeonContent, s = result.siteSceneProfile, h = p.homefront;
  rows(s, "roomProfiles", "room", row => row.roomID); rows(s, "gateProfiles", "gate", row => row.objectID);
  field(c, "clientBuild");
  for (const key of ["rawDungeonRecord", "audit", "objectives", "unsupportedSemantics"]) whole(c, key);
  rows(c, "objects", "object", row => row.objectID); rows(c, "entityAnchors", "anchor", row => row.key);
  rows(p, "environmentProps", "profile", row => row.objectID); field(p, "source");
  for (const key of ["objectives", "rocks", "hackTargets", "salvageTargets"]) rows(h, key, "profile", row => row.objectID);
  rows(h, "anchors", "anchor", row => row.key); field(h, "roomOffset", "roomOffset", h.roomKey);
  // Eligibility is a native SDE projection under the existing versioned rule.
  if (!isDeepStrictEqual(h.empireSystems, empireSystems(facts))) throw new Error("Homefront territory requires review before native conversion");
  whole(h, "empireSystems");
  const rewardIDs = Object.keys(h.rewards).filter(id => isDeepStrictEqual(h.rewards[id], h.reward));
  if (rewardIDs.length !== 1) throw new Error("Homefront primary reward selection is not unique");
  h.reward = reference("reward", rewardIDs[0], h.reward);
  h.rewards = Object.fromEntries(Object.entries(h.rewards).map(([id, row]) => [id, reference("reward", id, row)]));
  h.dogma = Object.fromEntries(Object.entries(h.dogma).map(([id, row]) => [id, reference("dogma", id, row)]));
  if (h.artifactWeather) for (const choice of h.artifactWeather.choices) rows(choice, "tiers", "weather", row => row.typeID);
  if (h.artifactField) {
    const matches = [...prior.objects.values()].filter(row => row.typeID === 77754);
    if (matches.length !== 1) throw new Error("Homefront artifact field identity is not unique");
    field(h.artifactField, "radiusMeters", "componentRadius", 77754);
    field(h.artifactField, "positionOffset", "objectPosition", matches[0].objectID);
  }
  field(result.provenance, "clientBuild"); field(result.provenance, "sourceSha256");
  function escape(v) {
    if (Array.isArray(v)) return v.map(escape);
    if (!plain(v)) return v;
    if (!refs.has(v) && (Object.hasOwn(v, REF) || Object.hasOwn(v, LITERAL))) return { [LITERAL]: v };
    return Object.fromEntries(Object.entries(v).map(([key, child]) => [key, escape(child)]));
  }
  return escape(result);
}

function renderHomefrontAuthoring(policy, facts, { historicalTemplate } = {}) {
  const native = context(historicalTemplate || policy, facts, Boolean(historicalTemplate));
  function render(v, depth = 0) {
    if (depth > 128) throw new Error("Homefront authoring nesting limit exceeded");
    if (Array.isArray(v)) return v.map(child => render(child, depth + 1));
    if (!plain(v)) return clone(v);
    if (Object.hasOwn(v, LITERAL)) {
      if (Object.keys(v).length !== 1) throw new Error("Malformed Homefront literal"); return clone(v[LITERAL]);
    }
    if (!Object.hasOwn(v, REF)) return Object.fromEntries(Object.entries(v).map(([key, child]) => [key, render(child, depth + 1)]));
    if (typeof v[REF] !== "string" || typeof v.id !== "string" || Object.keys(v).some(key => ![REF, "id", "omit", "policy"].includes(key)))
      throw new Error("Malformed Homefront native reference");
    const source = clone(native.value(v[REF], v.id));
    if (v.omit !== undefined) {
      if (v[REF] !== "anchor" || !Array.isArray(v.omit) || v.omit.length !== 1 || v.omit[0] !== "entityName")
        throw new Error("Invalid Homefront native omission");
      delete source.entityName;
    }
    if (v.policy === undefined) return source;
    if (!plain(source) || !plain(v.policy) || Object.keys(v.policy).some(key => Object.hasOwn(source, key)))
      throw new Error("Homefront policy overrides a native field");
    return { ...source, ...render(v.policy, depth + 1) };
  }
  return render(policy);
}

module.exports = { REF, LITERAL, EMPIRE_SCOPE, policySha256, empireSystems, empireSystemIDs, encodeHomefrontAuthoring, renderHomefrontAuthoring };
