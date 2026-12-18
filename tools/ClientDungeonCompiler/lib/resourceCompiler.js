"use strict";

const fs = require("node:fs");
const path = require("node:path");

const { resolveClientBuild } = require("./clientSdeRoot");

const {
  ASTEROID_CATEGORY_ID,
  CLIENT_BUILD,
  ROOM_GRID_SCALE_METERS,
  buildSourceManifest,
  findDungeonRows,
  findRowsByKeys,
  flattenDungeonObjects,
  normalizeExpectedAsteroidCounts,
  positionArray,
  positionObject,
  requireSourceRoot,
  rotationArray,
  sortNumericObjectEntries,
  subtractPositions,
  toInt,
  toNumber,
} = require("./compiler");

// Shared with the generic dungeon compiler so both families compute
// entry-relative geometry and lossless field copies the same way.
const {
  clone,
  sourcePositionForObject,
  withoutKeys,
} = require("./dungeonCompiler");

const RESOURCE_INDEX_FILES = Object.freeze({
  ore: "oretypesbydungeonid.jsonl",
  hidden_ore: "oretypesbydungeonid.jsonl",
  gas: "gastypesbydungeonid.jsonl",
  ice: "icetypesbydungeonid.jsonl",
});

const EXTRA_REQUIRED_FILES = Object.freeze([
  "dungeonobjectives.jsonl",
  "gastypesbydungeonid.jsonl",
  "icetypesbydungeonid.jsonl",
]);

function readTargetManifest(manifestPath) {
  const resolved = path.resolve(String(manifestPath || ""));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Resource target manifest does not exist: ${resolved}`);
  }
  const manifest = JSON.parse(fs.readFileSync(resolved, "utf8"));
  if (manifest.schema !== "evejs.client-resource-dungeon-target-manifest.v1") {
    throw new Error(`Unsupported resource target manifest schema: ${manifest.schema || "missing"}`);
  }
  const targets = Array.isArray(manifest.targets) ? manifest.targets : [];
  if (targets.length <= 0) {
    throw new Error("Resource target manifest contains no targets");
  }
  const ids = targets.map((target) => toInt(target.sourceDungeonID, 0));
  if (ids.some((id) => id <= 0) || new Set(ids).size !== ids.length) {
    throw new Error("Resource target manifest contains invalid or duplicate dungeon IDs");
  }
  return { manifest, manifestPath: resolved, targets };
}

// A dungeon object is a controller when its group tag says it drives the
// dungeon rather than decorates it. The plain "dungeon" token is too broad on
// its own: client dungeons tag their scenery "Cosmetic Dungeon Dressing",
// which is decoration, not logic. `cosmeticDressingIsEnvironment` lets a
// manifest opt into reading those as scenery.
//
// Both resource manifests set it. It stays a manifest flag rather than the
// default because it changes compiled output, and a pack version is immutable:
// the ore sites kept the old classification until evejs.ore-anomalies 1.1.0
// could carry the new one.
function isControllerGroupTag(groupTag, cosmeticDressingIsEnvironment) {
  const normalizedTag = String(groupTag || "").trim().toLowerCase();
  if (cosmeticDressingIsEnvironment && /cosmetic|dressing/.test(normalizedTag)) {
    return false;
  }
  return ["boombox", "dungeon", "logic", "trigger"].some((token) => normalizedTag.includes(token));
}

function buildResourceObject({ object, type, group, room, entryObject, entryRoom, resourceTypes, gateObjectIDs, cosmeticDressingIsEnvironment }) {
  const objectID = toInt(object.objectID, 0);
  const typeID = toInt(object.typeID, 0);
  const categoryID = toInt(group && group.categoryID, 0);
  const isController = isControllerGroupTag(object.groupTag, cosmeticDressingIsEnvironment);
  const role = objectID === toInt(entryObject.objectID, 0)
    ? "entry"
    : gateObjectIDs.has(objectID)
      ? "gate"
      : resourceTypes.has(typeID)
        ? "mining_rock"
        : isController
          ? "controller"
          : "environment";
  const normalizedPosition = sourcePositionForObject(object, room, entryObject, entryRoom);
  return {
    objectID,
    roomID: toInt(object.roomID, toInt(room.roomID, 0)),
    typeID,
    groupID: toInt(type && type.groupID, 0),
    categoryID,
    groupTag: String(object.groupTag || ""),
    order: toInt(object.order, 0),
    role,
    radius: Number.isFinite(Number(object.radius)) ? Number(object.radius) : null,
    objectNameID: Object.prototype.hasOwnProperty.call(object, "objectNameID")
      ? toInt(object.objectNameID, 0) || null
      : null,
    localName: Object.prototype.hasOwnProperty.call(object, "localName")
      ? String(object.localName || "")
      : null,
    notes: Object.prototype.hasOwnProperty.call(object, "notes") ? clone(object.notes) : null,
    sourcePosition: positionArray(object.position),
    position: normalizedPosition,
    rotation: rotationArray(object),
    guardCommand: object.guardCommand && typeof object.guardCommand === "object"
      ? clone(object.guardCommand)
      : null,
    entities: object.entities && typeof object.entities === "object"
      ? clone(object.entities)
      : null,
    sourceFields: clone(object),
  };
}

function buildMiningRock(object, clientBuild = CLIENT_BUILD) {
  return {
    key: `client-object:${object.objectID}`,
    source: `client_static_${clientBuild}`,
    exact: true,
    objectID: object.objectID,
    dunObjectID: object.objectID,
    roomID: object.roomID,
    roomKey: `room:${object.roomID}`,
    typeID: object.typeID,
    groupTag: object.groupTag,
    order: object.order,
    count: 1,
    quantity: Number.isFinite(Number(object.radius)) ? Number(object.radius) : 0,
    sourcePosition: object.sourcePosition,
    positionOffset: positionObject(object.position),
    dunRotation: object.rotation,
  };
}

function buildEnvironmentProp(object, clientBuild = CLIENT_BUILD) {
  return {
    key: `client-object:${object.objectID}`,
    source: `client_static_${clientBuild}`,
    exact: true,
    objectID: object.objectID,
    dunObjectID: object.objectID,
    roomID: object.roomID,
    roomKey: `room:${object.roomID}`,
    typeID: object.typeID,
    groupTag: object.groupTag,
    order: object.order,
    sourceRadius: object.radius,
    sourcePosition: object.sourcePosition,
    positionOffset: positionObject(object.position),
    dunRotation: object.rotation,
    suppressSlimName: true,
    suppressSlimGraphicID: true,
  };
}

function flattenEntityAnchors(objects, clientBuild = CLIENT_BUILD) {
  const anchors = [];
  for (const object of objects) {
    for (const [entityKey, entity] of sortNumericObjectEntries(object.entities)) {
      anchors.push({
        key: `client-entity:${object.objectID}:${entityKey}`,
        source: `client_static_${clientBuild}`,
        exactAnchor: true,
        objectID: object.objectID,
        roomID: object.roomID,
        roomKey: `room:${object.roomID}`,
        sourcePosition: object.sourcePosition,
        positionOffset: positionObject(object.position),
        entityKey: toInt(entityKey, 0),
        entityID: toInt(entity && entity.entityID, toInt(entityKey, 0)),
        npcGroupingID: toInt(entity && entity.npcGroupingID, 0) || null,
        entityNameID: toInt(entity && entity.entityNameID, 0) || null,
        triggerSpawn: Boolean(entity && entity.triggerSpawn),
        sourceFields: clone(entity),
      });
    }
  }
  return anchors;
}

function countByRoomAndType(rocks) {
  const counts = {};
  for (const rock of rocks) {
    counts[String(rock.roomID)] ||= {};
    const typeKey = String(rock.typeID);
    counts[String(rock.roomID)][typeKey] = toInt(counts[String(rock.roomID)][typeKey], 0) + 1;
  }
  return Object.fromEntries(sortNumericObjectEntries(counts).map(([roomID, byType]) => [
    roomID,
    Object.fromEntries(sortNumericObjectEntries(byType)),
  ]));
}

function buildGateProfiles(dungeon, objectsByID, roomIDs, entryRoomID, clientBuild = CLIENT_BUILD) {
  return (Array.isArray(dungeon.connections) ? dungeon.connections : []).map((connection, index) => {
    const objectID = toInt(connection.fromObjectID, 0);
    const gate = objectsByID.get(objectID);
    if (!gate) {
      throw new Error(`Dungeon ${dungeon.dungeonID || dungeon._key} gate object ${objectID} was not found`);
    }
    const sourceIndex = roomIDs.indexOf(gate.roomID);
    const destinationRoomID = roomIDs[Math.min(roomIDs.length - 1, sourceIndex + 1)];
    return {
      gateKey: `client-gate:${objectID}`,
      source: `client_static_${clientBuild}`,
      exact: true,
      objectID,
      dunObjectID: objectID,
      roomID: gate.roomID,
      roomKey: `room:${gate.roomID}`,
      destinationRoomID,
      destinationRoomKey: `room:${destinationRoomID}`,
      // As dungeonCompiler does: the entry room's gate starts open. A gate in
      // a room with no encounter plan has nothing else that would unlock it.
      initialState: toInt(gate.roomID, 0) === entryRoomID ? "unlocked" : "locked",
      typeID: gate.typeID,
      groupTag: gate.groupTag,
      allowedShipsList: toInt(connection.allowedShipsList, 0) || null,
      positionOffset: positionObject(gate.position),
      sourcePosition: gate.sourcePosition,
      dunRotation: gate.rotation,
      sourceConnectionIndex: index,
      sourceFields: clone(connection),
    };
  });
}

function exactFieldAudit(source, retained, label, errors) {
  if (JSON.stringify(source) !== JSON.stringify(retained)) {
    errors.push(`${label} source fields were not retained exactly`);
  }
}

function compileResourceDungeon(target, inputs, options = {}) {
  const clientBuild = options.clientBuild ?? CLIENT_BUILD;
  const cosmeticDressingIsEnvironment = options.cosmeticDressingIsEnvironment === true;
  const dungeonID = toInt(target.sourceDungeonID, 0);
  const dungeon = inputs.dungeonsByID.get(dungeonID);
  if (!dungeon) throw new Error(`Missing dungeon ${dungeonID}`);
  if (toInt(dungeon.archetypeID, 0) !== toInt(target.archetypeID, 0)) {
    throw new Error(`Dungeon ${dungeonID} archetype changed from manifest`);
  }
  const sourceObjects = flattenDungeonObjects(dungeon);
  const entryObject = sourceObjects.find((object) => toInt(object.objectID, 0) === toInt(dungeon.entryObjectID, 0));
  if (!entryObject) throw new Error(`Dungeon ${dungeonID} has no valid entry object`);
  const entryRoom = dungeon.rooms && dungeon.rooms[String(entryObject.roomID)];
  if (!entryRoom) throw new Error(`Dungeon ${dungeonID} has no valid entry room`);
  const resourceTypeIDs = [...new Set(Object.values(target.resourceTypeIDs || {})
    .flatMap((entries) => Array.isArray(entries) ? entries : [])
    .map((id) => toInt(id, 0))
    .filter(Boolean))];
  const resourceTypes = new Set(resourceTypeIDs.map((id) => toInt(id, 0)));
  const gateObjectIDs = new Set((Array.isArray(dungeon.connections) ? dungeon.connections : [])
    .map((connection) => toInt(connection.fromObjectID, 0)));
  const objectsByRoom = new Map();
  const compiledObjects = sourceObjects.map((object) => {
    const type = inputs.typesByID.get(toInt(object.typeID, 0));
    const group = type && inputs.groupsByID.get(toInt(type.groupID, 0));
    const room = dungeon.rooms && dungeon.rooms[String(object.roomID)];
    if (!type || !group || !room) throw new Error(`Dungeon ${dungeonID} object ${object.objectID} lacks type/group/room data`);
    const compiled = buildResourceObject({ object, type, group, room, entryObject, entryRoom, resourceTypes, gateObjectIDs, cosmeticDressingIsEnvironment });
    objectsByRoom.set(compiled.roomID, [...(objectsByRoom.get(compiled.roomID) || []), compiled]);
    return compiled;
  });
  const objectsByID = new Map(compiledObjects.map((object) => [object.objectID, object]));
  const roomIDs = sortNumericObjectEntries(dungeon.rooms).map(([roomKey, room]) => toInt(room.roomID, toInt(roomKey, 0)));
  const rooms = sortNumericObjectEntries(dungeon.rooms).map(([roomKey, room]) => {
    const roomID = toInt(room.roomID, toInt(roomKey, 0));
    const grid = [toNumber(room.x, 0), toNumber(room.y, 0), toNumber(room.z, 0)];
    return {
      roomKey: `room:${roomID}`,
      roomID,
      label: String(room.roomName || room.shortName || `Room ${roomID}`).replace(/^\uFEFF/, ""),
      shortName: String(room.shortName || ""),
      grid,
      position: grid.map((value) => value * ROOM_GRID_SCALE_METERS),
      stage: roomID === toInt(entryObject.roomID, 0) ? "entry" : "room",
      initialState: roomID === toInt(entryObject.roomID, 0) ? "active" : "pending",
      source: `client_static_${clientBuild}`,
      sourceFields: withoutKeys(room, ["objects"]),
      objects: objectsByRoom.get(roomID) || [],
    };
  });
  const miningRocks = compiledObjects.filter((object) => object.role === "mining_rock").map(object => buildMiningRock(object, clientBuild));
  const environmentProps = compiledObjects.filter((object) => object.role === "environment").map(object => buildEnvironmentProp(object, clientBuild));
  const controllers = compiledObjects.filter((object) => object.role === "controller");
  const entityAnchors = flattenEntityAnchors(compiledObjects, clientBuild);
  const guardCommands = compiledObjects.filter((object) => object.guardCommand).map((object) => ({
    objectID: object.objectID,
    roomID: object.roomID,
    sourceFields: clone(object.guardCommand),
  }));
  const triggers = [
    ...entityAnchors.filter((anchor) => anchor.triggerSpawn).map((anchor) => ({
      kind: "entity_trigger_spawn",
      objectID: anchor.objectID,
      entityID: anchor.entityID,
      sourceFields: clone(anchor.sourceFields),
    })),
    ...guardCommands.filter((command) => command.sourceFields.objectTriggerSpawn).map((command) => ({
      kind: "guard_object_trigger_spawn",
      objectID: command.objectID,
      sourceFields: clone(command.sourceFields),
    })),
  ];
  const gateProfiles = buildGateProfiles(dungeon, objectsByID, roomIDs, toInt(entryObject.roomID, 0), clientBuild);
  const composition = {
    oreTypeIDs: target.resourceFamily === "ore" || target.resourceFamily === "hidden_ore" ? [...resourceTypes].sort((a, b) => a - b) : [],
    gasTypeIDs: target.resourceFamily === "gas" ? [...resourceTypes].sort((a, b) => a - b) : [],
    iceTypeIDs: target.resourceFamily === "ice" ? [...resourceTypes].sort((a, b) => a - b) : [],
    hasAnyResources: miningRocks.length > 0,
  };
  const objectiveID = toInt(dungeon.objectivesID, 0);
  const dungeonObjective = objectiveID > 0 ? inputs.objectivesByID.get(objectiveID) || null : null;
  const runtimeFamily = target.resourceFamily === "hidden_ore" ? "ore" : target.resourceFamily;
  const template = {
    templateID: String(target.templateID),
    source: "client",
    sourcePriority: 100,
    mergeExistingRegardlessOfPriority: true,
    siteFamily: runtimeFamily,
    resourceFamily: target.resourceFamily,
    resourceYieldKind: runtimeFamily,
    siteKind: target.siteKind,
    siteOrigin: "client_dungeon",
    sourceDungeonID: dungeonID,
    resolvedName: String(target.resolvedName || `Client Dungeon ${dungeonID}`),
    archetypeID: toInt(dungeon.archetypeID, 0),
    dungeonNameID: toInt(dungeon.dungeonNameID, 0),
    difficulty: Math.max(1, toInt(dungeon.difficulty, 1)),
    entryObjectTypeID: toInt(dungeon.entryTypeID, toInt(entryObject.typeID, 0)),
    entryRoomKey: `room:${entryObject.roomID}`,
    rooms: rooms.map(({ objects, sourceFields, ...room }) => room),
    connections: clone(Array.isArray(dungeon.connections) ? dungeon.connections : []),
    resourceComposition: composition,
    populationHints: {
      source: `client_static_${clientBuild}`,
      exactClientContent: true,
      siteFamily: runtimeFamily,
      resourceFamily: target.resourceFamily,
      resourceYieldKind: runtimeFamily,
      siteKind: target.siteKind,
      safeFromNpc: entityAnchors.length <= 0,
      miningRocks,
      environmentProps,
      controllers,
      entityAnchors,
      guardCommands,
      triggers,
      resources: composition,
      exactContentCaps: {
        miningRocks: miningRocks.length,
        environmentProps: environmentProps.length,
      },
      completion: { objectiveMode: "deplete_all_mining_rocks" },
    },
    siteSceneProfile: {
      source: `client_static_${clientBuild}`,
      exactClientContent: true,
      roomProfiles: rooms.map(({ objects, sourceFields, ...room }) => room),
      gateProfiles,
      structureProfiles: [],
    },
    clientDungeonContent: {
      source: `client_static_${clientBuild}`,
      clientBuild,
      dungeonID,
      entryObjectID: toInt(dungeon.entryObjectID, 0),
      entryObject: objectsByID.get(toInt(dungeon.entryObjectID, 0)),
      useDefaultSpaceMusic: toInt(dungeon.useDefaultSpaceMusic, 0),
      rawDungeonRecord: clone(dungeon),
      sourceDungeonFields: withoutKeys(dungeon, ["rooms"]),
      rooms,
      connections: clone(Array.isArray(dungeon.connections) ? dungeon.connections : []),
      dungeonObjective: dungeonObjective ? clone(dungeonObjective) : null,
      objects: compiledObjects,
      controllers,
      entityAnchors,
      guardCommands,
      triggers,
    },
    provenance: {
      kind: "client_static",
      clientBuild,
      geometry: "exact",
      resourceObjects: "exact",
      quantities: "exact_dunRadius",
      sourceFields: "lossless",
    },
  };
  const errors = [];
  if (compiledObjects.length !== toInt(target.objectCount, -1)) errors.push("object count differs from manifest");
  if (rooms.length !== toInt(target.roomCount, -1)) errors.push("room count differs from manifest");
  if (gateProfiles.length !== toInt(target.connectionCount, -1)) errors.push("connection count differs from manifest");
  if (entityAnchors.length !== toInt(target.embeddedEntityAnchorCount, -1)) errors.push("entity-anchor count differs from manifest");
  if (guardCommands.length !== toInt(target.guardedObjectCount, -1)) errors.push("guard-command count differs from manifest");
  const expectedCounts = normalizeExpectedAsteroidCounts(inputs.asteroidCountsByDungeonID.get(dungeonID));
  if (JSON.stringify(countByRoomAndType(miningRocks)) !== JSON.stringify(expectedCounts)) errors.push("resource counts differ from client aggregate");
  if (miningRocks.some((rock) => !Number.isFinite(rock.quantity) || rock.quantity < 0)) errors.push("resource object has an invalid quantity");
  if (miningRocks.some((rock) => !resourceTypes.has(rock.typeID))) errors.push("resource object type is outside manifest resource index");
  if ([...resourceTypes].some((typeID) => !miningRocks.some((rock) => rock.typeID === typeID))) errors.push("manifest resource type is absent from resource objects");
  if (objectiveID > 0 && !dungeonObjective) errors.push(`objective ${objectiveID} was not retained`);
  exactFieldAudit(withoutKeys(dungeon, ["rooms"]), template.clientDungeonContent.sourceDungeonFields, "dungeon", errors);
  exactFieldAudit(dungeon, template.clientDungeonContent.rawDungeonRecord, "raw dungeon record", errors);
  for (const object of sourceObjects) {
    exactFieldAudit(object, objectsByID.get(toInt(object.objectID, 0)).sourceFields, `object ${object.objectID}`, errors);
  }
  const roleCount = miningRocks.length + environmentProps.length + controllers.length + gateProfiles.length + 1;
  if (roleCount !== compiledObjects.length) errors.push("object role counts do not reconcile");
  const audit = {
    valid: errors.length === 0,
    errors,
    sourceObjectCount: compiledObjects.length,
    roomCount: rooms.length,
    miningRockCount: miningRocks.length,
    environmentPropCount: environmentProps.length,
    controllerCount: controllers.length,
    gateCount: gateProfiles.length,
    entityAnchorCount: entityAnchors.length,
    guardCommandCount: guardCommands.length,
    triggerCount: triggers.length,
    authoredQuantity: miningRocks.reduce((sum, rock) => sum + rock.quantity, 0),
    resourceCountsByRoomAndType: countByRoomAndType(miningRocks),
  };
  if (!audit.valid) throw new Error(`Dungeon ${dungeonID} failed compile audit: ${errors.join("; ")}`);
  template.clientDungeonContent.audit = audit;
  return template;
}

async function loadInputs(sourceRoot, targets) {
  const dungeonIDs = targets.map((target) => toInt(target.sourceDungeonID, 0));
  const dungeonsByID = await findDungeonRows(sourceRoot, dungeonIDs);
  const asteroidCountsByDungeonID = await findRowsByKeys(path.join(sourceRoot, "asteroidcountbytypeidroomiddungeonid.jsonl"), dungeonIDs);
  const objectTypeIDs = new Set([...dungeonsByID.values()].flatMap(flattenDungeonObjects).map((object) => toInt(object.typeID, 0)));
  const typesByID = await findRowsByKeys(path.join(sourceRoot, "types.jsonl"), objectTypeIDs);
  const groupsByID = await findRowsByKeys(path.join(sourceRoot, "groups.jsonl"), new Set([...typesByID.values()].map((type) => toInt(type.groupID, 0))));
  const objectiveIDs = new Set([...dungeonsByID.values()].map((dungeon) => toInt(dungeon.objectivesID, 0)).filter(Boolean));
  const objectivesByID = await findRowsByKeys(path.join(sourceRoot, "dungeonobjectives.jsonl"), objectiveIDs);
  return { dungeonsByID, asteroidCountsByDungeonID, typesByID, groupsByID, objectivesByID };
}

async function compileResourcePack(options = {}) {
  const sourceRoot = requireSourceRoot(options.sourceRoot);
  for (const fileName of EXTRA_REQUIRED_FILES) {
    if (!fs.existsSync(path.join(sourceRoot, fileName))) throw new Error(`Required client SDE stream is missing: ${fileName}`);
  }
  const { manifest, manifestPath, targets } = readTargetManifest(options.manifestPath);
  const clientBuild = resolveClientBuild(sourceRoot, { manifestBuild: manifest.source?.clientBuild,
    clientBuild: options.clientBuild, fallbackBuild: CLIENT_BUILD });
  const inputs = await loadInputs(sourceRoot, targets);
  const templatesByID = {};
  const auditsByTemplateID = {};
  const compileOptions = {
    clientBuild,
    cosmeticDressingIsEnvironment: Boolean(manifest.authorityPolicy && manifest.authorityPolicy.cosmeticDressingIsEnvironment),
  };
  for (const target of targets) {
    const template = compileResourceDungeon(target, inputs, compileOptions);
    templatesByID[template.templateID] = template;
    auditsByTemplateID[template.templateID] = template.clientDungeonContent.audit;
  }
  const audits = Object.values(auditsByTemplateID);
  const sum = (key) => audits.reduce((total, audit) => total + toInt(audit[key], 0), 0);
  const source = await buildSourceManifest(sourceRoot, { ...options, clientBuild });
  for (const fileName of EXTRA_REQUIRED_FILES) {
    const filePath = path.join(sourceRoot, fileName);
    source.files[fileName] = { bytes: fs.statSync(filePath).size, sha256: options.hashInputs === false ? null : await require("./compiler").hashFile(filePath) };
  }
  return {
    version: 1,
    schema: "evejs.dungeon-client-content.v1",
    source,
    targetManifest: {
      schema: manifest.schema,
      sourcePath: path.relative(path.dirname(path.dirname(__dirname)), manifestPath).replace(/\\/g, "/"),
      targetCount: targets.length,
      clientBuild,
    },
    counts: {
      templateCount: targets.length,
      sourceObjectCount: sum("sourceObjectCount"),
      roomCount: sum("roomCount"),
      miningRockCount: sum("miningRockCount"),
      environmentPropCount: sum("environmentPropCount"),
      controllerCount: sum("controllerCount"),
      gateCount: sum("gateCount"),
      entityAnchorCount: sum("entityAnchorCount"),
      guardCommandCount: sum("guardCommandCount"),
      triggerCount: sum("triggerCount"),
      authoredQuantity: sum("authoredQuantity"),
    },
    auditsByTemplateID,
    templatesByID,
  };
}

const COUNT_KEYS = Object.freeze([
  "sourceObjectCount", "roomCount", "miningRockCount", "environmentPropCount", "controllerCount",
  "gateCount", "entityAnchorCount", "guardCommandCount", "triggerCount", "authoredQuantity",
]);

function summedCounts(overlay) {
  const audits = Object.values(overlay.auditsByTemplateID || {});
  const counts = { templateCount: Object.keys(overlay.templatesByID || {}).length };
  for (const key of COUNT_KEYS) {
    const total = audits.reduce((sum, audit) => sum + Number((audit && audit[key]) || 0), 0);
    counts[key] = key === "authoredQuantity" ? Math.round(total * 100000) / 100000 : total;
  }
  return counts;
}

function selectBaseResourceTemplates(pack) {
  const entries = Object.entries(pack.templatesByID).filter(([, template]) =>
    ["ice", "hidden_ore"].includes(template.populationHints?.resourceFamily));
  if (entries.length === 0) throw new Error("The compiled client records contain no base ice or hidden belts");
  const overlay = {
    ...pack,
    templatesByID: Object.fromEntries(entries),
    auditsByTemplateID: Object.fromEntries(entries.map(([id]) => [id, pack.auditsByTemplateID[id]])),
  };
  overlay.counts = summedCounts(overlay);
  return overlay;
}

module.exports = { buildGateProfiles, compileResourcePack, readTargetManifest, selectBaseResourceTemplates };
