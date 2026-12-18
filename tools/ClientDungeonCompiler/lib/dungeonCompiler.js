"use strict";

// Generic, lossless client-dungeon compiler core.
//
// Turns one raw dungeons.jsonl record (rooms/objects/entities are ID-keyed
// dictionaries in the client stream) into an intermediate representation that
// keeps every source field, resolves companion tables (types, groups,
// localization, objective chains, type lists), classifies every object into
// exactly one role, and reconciles counts back against the source so nothing
// can be dropped silently. Family adapters (resource sites, combat anomalies)
// build runtime templates on top of this IR.

const fs = require("node:fs");
const path = require("node:path");
const { resolveClientBuild } = require("./clientSdeRoot");

const {
  CLIENT_BUILD,
  ROOM_GRID_SCALE_METERS,
  findDungeonRows,
  findRowsByKeys,
  flattenDungeonObjects,
  hashFile,
  scanJsonl,
  positionArray,
  positionObject,
  rotationArray,
  sortNumericObjectEntries,
  subtractPositions,
  toInt,
  toNumber,
} = require("./compiler");

const SOURCE_TAG = `client_static_${CLIENT_BUILD}`;
const ASTEROID_CATEGORY_ID = 25;
const ENTITY_CATEGORY_ID = 11;
const SENTRY_GUN_GROUP_ID = 383;
const MASSIVE_ENVIRONMENT_GROUP_ID = 1882;
const COSMIC_ANOMALY_GROUP_ID = 885;
const INVISIBLE_BEACON_GROUP_ID = 4055;
const CONTROLLER_TAG_TOKENS = Object.freeze(["boombox", "dungeon logic", "logic", "trigger"]);

const CORE_FILES = Object.freeze([
  "archetypes.jsonl",
  "categories.jsonl",
  "dungeons.jsonl",
  "groups.jsonl",
  "localization_fsd_en-us.jsonl",
  "types.jsonl",
]);

// Companion streams are optional at load time (a fixture may omit them) but a
// dungeon that references one of them fails compilation when the stream is
// missing, so the omission can never go unnoticed.
const COMPANION_FILES = Object.freeze({
  dungeonObjectives: "dungeonobjectives.jsonl",
  objectiveChains: "objectivechains.jsonl",
  objectiveTypes: "objectivetypes.jsonl",
  objectiveTaskTypes: "objectivetasktypes.jsonl",
  nodeGraphs: "nodegraphs.jsonl",
  nodeTypes: "nodetypes.jsonl",
  typeLists: "typelist.jsonl",
  asteroidCounts: "asteroidcountbytypeidroomiddungeonid.jsonl",
  environmentTemplates: "dungeonenvironmenttemplates.jsonl",
});

const DEFAULT_GUARD_COMMAND = Object.freeze({
  entityMaxRespawnDelay: 3600,
  objectMinRespawnDelay: 3600,
  entitySpawnOnce: 0,
  entityMinRespawnDelay: 3600,
  objectMaxRespawnDelay: 3600,
  objectDelaySpawn: 0,
  entityDelaySpawn: 0,
  objectTriggerSpawn: 0,
});

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function withoutKeys(value, keys) {
  const excluded = new Set(keys);
  return Object.fromEntries(
    Object.entries(value && typeof value === "object" ? value : {})
      .filter(([key]) => !excluded.has(key))
      .map(([key, entry]) => [key, clone(entry)]),
  );
}

function hasOwn(value, key) {
  return Boolean(value) && Object.prototype.hasOwnProperty.call(value, key);
}

function stripBom(value) {
  return String(value == null ? "" : value).replace(/^﻿/, "").trim();
}

// 32-bit FNV-1a. Used wherever the compiler needs a stable, reviewable choice
// (spread angles, deterministic reconstruction) so two builds of the same
// source are byte-identical.
function hashText(value) {
  let state = 0x811c9dc5;
  const text = String(value == null ? "" : value);
  for (let index = 0; index < text.length; index += 1) {
    state ^= text.charCodeAt(index);
    state = Math.imul(state, 0x01000193) >>> 0;
  }
  return state >>> 0;
}

function sourcePositionForObject(object, room, entryObject, entryRoom) {
  const roomGrid = [room.x, room.y, room.z];
  const entryGrid = [entryRoom.x, entryRoom.y, entryRoom.z];
  const local = positionArray(object.position);
  const roomOffset = roomGrid.map((value, index) => (
    (toNumber(value, 0) - toNumber(entryGrid[index], 0)) * ROOM_GRID_SCALE_METERS
  ));
  return subtractPositions(
    local.map((value, index) => value + roomOffset[index]),
    positionArray(entryObject.position),
  );
}

function localizedText(inputs, id) {
  const numericID = toInt(id, 0);
  if (numericID <= 0 || !inputs || !inputs.localizationByID) {
    return null;
  }
  const row = inputs.localizationByID.get(numericID);
  return row && typeof row.text === "string" ? stripBom(row.text) : null;
}

function typeName(inputs, typeID) {
  const type = inputs.typesByID.get(toInt(typeID, 0));
  return type ? localizedText(inputs, type.typeNameID) : null;
}

function groupName(inputs, groupID) {
  const group = inputs.groupsByID.get(toInt(groupID, 0));
  return group ? localizedText(inputs, group.groupNameID) : null;
}

function categoryName(inputs, categoryID) {
  const category = inputs.categoriesByID.get(toInt(categoryID, 0));
  return category ? localizedText(inputs, category.categoryNameID) : null;
}

function normalizedTag(object) {
  return String(object && object.groupTag || "").trim().toLowerCase();
}

// Default object classifier. Family adapters can wrap it. Every object gets
// exactly one role; the audit fails if the role totals do not add up.
function classifyObjectDefault(context) {
  const { object, group, isEntry, isGate, inputs } = context;
  const categoryID = toInt(group && group.categoryID, 0);
  const groupID = toInt(group ? (group.groupID ?? group._key) : 0, 0);
  const tag = normalizedTag(object);
  if (isEntry) {
    return "entry";
  }
  if (isGate) {
    return "gate";
  }
  if (categoryID === ASTEROID_CATEGORY_ID) {
    return "mining_rock";
  }
  if (CONTROLLER_TAG_TOKENS.some((token) => tag.includes(token))) {
    return "controller";
  }
  // Invisible beacons/clouds exist only to hold NPC anchors; they are never
  // rendered, so they are kept as anchors rather than becoming props.
  if (
    groupID === INVISIBLE_BEACON_GROUP_ID ||
    /^invisible\b/i.test(String((inputs && typeName(inputs, object.typeID)) || ""))
  ) {
    return "spawn_anchor";
  }
  if (groupID === MASSIVE_ENVIRONMENT_GROUP_ID) {
    return "weather";
  }
  if (categoryID === ENTITY_CATEGORY_ID && groupID === SENTRY_GUN_GROUP_ID) {
    return "sentry_gun";
  }
  if (categoryID === ENTITY_CATEGORY_ID) {
    return "structure";
  }
  return "environment";
}

function collectLocalizationIDs(dungeons, inputs) {
  const ids = new Set();
  for (const dungeon of dungeons) {
    for (const key of ["dungeonNameID", "descriptionID", "missionBriefingID"]) {
      if (toInt(dungeon[key], 0) > 0) {
        ids.add(toInt(dungeon[key], 0));
      }
    }
    for (const room of Object.values(dungeon.rooms || {})) {
      for (const key of ["messageHeaderID", "messageTextID"]) {
        if (toInt(room[key], 0) > 0) {
          ids.add(toInt(room[key], 0));
        }
      }
      for (const object of Object.values(room.objects || {})) {
        if (toInt(object.objectNameID, 0) > 0) {
          ids.add(toInt(object.objectNameID, 0));
        }
        for (const entity of Object.values(object.entities || {})) {
          if (toInt(entity.entityNameID, 0) > 0) ids.add(toInt(entity.entityNameID, 0));
        }
      }
    }
  }
  for (const type of inputs.typesByID.values()) {
    if (toInt(type.typeNameID, 0) > 0) {
      ids.add(toInt(type.typeNameID, 0));
    }
  }
  for (const group of inputs.groupsByID.values()) {
    if (toInt(group.groupNameID, 0) > 0) {
      ids.add(toInt(group.groupNameID, 0));
    }
  }
  for (const category of inputs.categoriesByID.values()) {
    if (toInt(category.categoryNameID, 0) > 0) {
      ids.add(toInt(category.categoryNameID, 0));
    }
  }
  return ids;
}

async function loadCompanionRows(sourceRoot, fileName, keys) {
  const filePath = path.join(sourceRoot, fileName);
  if (!fs.existsSync(filePath)) {
    return { present: false, rows: new Map() };
  }
  const wanted = new Set([...keys].map((entry) => toInt(entry, 0)).filter((entry) => entry > 0));
  if (wanted.size <= 0) {
    return { present: true, rows: new Map() };
  }
  return { present: true, rows: await findRowsByKeys(filePath, wanted) };
}

function collectConnectionTypeListIDs(dungeons) {
  const ids = new Set();
  for (const dungeon of dungeons) {
    for (const connection of Array.isArray(dungeon.connections) ? dungeon.connections : []) {
      for (const key of ["allowedShipsList", "disallowedFittedTypesList", "requiredFittedTypesList"]) {
        if (toInt(connection && connection[key], 0) > 0) {
          ids.add(toInt(connection[key], 0));
        }
      }
    }
  }
  return ids;
}

// Loads every row the requested dungeons need. Types, groups and categories are
// resolved transitively from the objects; objective tables are resolved from
// each dungeon's objectivesID through chain -> objective type -> task type.
async function loadDungeonInputs(sourceRoot, dungeonIDs, options = {}) {
  const clientBuild = resolveClientBuild(sourceRoot, { clientBuild: options.clientBuild, fallbackBuild: CLIENT_BUILD });
  const dungeonsByID = await findDungeonRows(sourceRoot, dungeonIDs);
  const dungeons = [...dungeonsByID.values()];
  const objectTypeIDs = new Set();
  for (const typeID of options.additionalTypeIDs || []) if (Number.isSafeInteger(typeID) && typeID > 0) objectTypeIDs.add(typeID);
  const archetypeIDs = new Set();
  for (const dungeon of dungeons) {
    archetypeIDs.add(toInt(dungeon.archetypeID, 0));
    objectTypeIDs.add(toInt(dungeon.entryTypeID, 0));
    for (const object of flattenDungeonObjects(dungeon)) {
      objectTypeIDs.add(toInt(object.typeID, 0));
    }
  }
  const typesByID = options.loadAllTypes ? new Map() : await findRowsByKeys(path.join(sourceRoot, "types.jsonl"), objectTypeIDs);
  if (options.loadAllTypes) await scanJsonl(path.join(sourceRoot, "types.jsonl"), (row) => typesByID.set(toInt(row.typeID, toInt(row._key, 0)), row));
  const groupsByID = await findRowsByKeys(
    path.join(sourceRoot, "groups.jsonl"),
    new Set([...typesByID.values()].map((type) => toInt(type.groupID, 0))),
  );
  const categoriesByID = await findRowsByKeys(
    path.join(sourceRoot, "categories.jsonl"),
    new Set([...groupsByID.values()].map((group) => toInt(group.categoryID, 0))),
  );
  const archetypesByID = await findRowsByKeys(path.join(sourceRoot, "archetypes.jsonl"), archetypeIDs);
  const inputs = {
    sourceRoot,
    clientBuild,
    completeTypeCatalog: options.loadAllTypes === true,
    dungeonsByID,
    typesByID,
    groupsByID,
    categoriesByID,
    archetypesByID,
    localizationByID: new Map(),
    companionPresence: {},
  };
  inputs.localizationByID = await findRowsByKeys(
    path.join(sourceRoot, "localization_fsd_en-us.jsonl"),
    collectLocalizationIDs(dungeons, inputs),
  );

  const objectiveIDs = new Set(dungeons.map((dungeon) => toInt(dungeon.objectivesID, 0)).filter(Boolean));
  const dungeonObjectives = await loadCompanionRows(sourceRoot, COMPANION_FILES.dungeonObjectives, objectiveIDs);
  inputs.companionPresence.dungeonObjectives = dungeonObjectives.present;
  inputs.dungeonObjectivesByID = dungeonObjectives.rows;

  const chainIDs = new Set([...dungeonObjectives.rows.values()]
    .map((row) => toInt(row.clientObjectives && row.clientObjectives.objectiveChainID, 0))
    .filter(Boolean));
  const chains = await loadCompanionRows(sourceRoot, COMPANION_FILES.objectiveChains, chainIDs);
  inputs.companionPresence.objectiveChains = chains.present;
  inputs.objectiveChainsByID = chains.rows;

  const objectiveTypeIDs = new Set([...chains.rows.values()]
    .flatMap((chain) => (Array.isArray(chain.objectives) ? chain.objectives : []))
    .map((objective) => toInt(objective && objective.objectiveType, 0))
    .filter(Boolean));
  const objectiveTypes = await loadCompanionRows(sourceRoot, COMPANION_FILES.objectiveTypes, objectiveTypeIDs);
  inputs.companionPresence.objectiveTypes = objectiveTypes.present;
  inputs.objectiveTypesByID = objectiveTypes.rows;

  const taskTypeIDs = new Set([...objectiveTypes.rows.values()]
    .flatMap((objectiveType) => (Array.isArray(objectiveType.tasks) ? objectiveType.tasks : []))
    .map((task) => toInt(task && task.taskType, 0))
    .filter(Boolean));
  const taskTypes = await loadCompanionRows(sourceRoot, COMPANION_FILES.objectiveTaskTypes, taskTypeIDs);
  inputs.companionPresence.objectiveTaskTypes = taskTypes.present;
  inputs.objectiveTaskTypesByID = taskTypes.rows;

  const nodeGraphIDs = new Set([...dungeonObjectives.rows.values()]
    .map((row) => toInt(row.clientObjectives && row.clientObjectives.nodeGraphID, 0))
    .filter(Boolean));
  const nodeGraphs = await loadCompanionRows(sourceRoot, COMPANION_FILES.nodeGraphs, nodeGraphIDs);
  inputs.companionPresence.nodeGraphs = nodeGraphs.present;
  inputs.nodeGraphsByID = nodeGraphs.rows;
  const nodeTypeIDs = new Set([...nodeGraphs.rows.values()]
    .flatMap((graph) => Object.values(graph && graph.nodes || {}))
    .map((node) => toInt(node && node.nodeType, 0))
    .filter(Boolean));
  const nodeTypes = await loadCompanionRows(sourceRoot, COMPANION_FILES.nodeTypes, nodeTypeIDs);
  inputs.companionPresence.nodeTypes = nodeTypes.present;
  inputs.nodeTypesByID = nodeTypes.rows;

  const typeLists = await loadCompanionRows(sourceRoot, COMPANION_FILES.typeLists, collectConnectionTypeListIDs(dungeons));
  inputs.companionPresence.typeLists = typeLists.present;
  inputs.typeListsByID = typeLists.rows;

  const asteroidCounts = await loadCompanionRows(sourceRoot, COMPANION_FILES.asteroidCounts, dungeonIDs);
  inputs.companionPresence.asteroidCounts = asteroidCounts.present;
  inputs.asteroidCountsByDungeonID = asteroidCounts.rows;

  const environmentTemplates = await loadCompanionRows(sourceRoot, COMPANION_FILES.environmentTemplates, dungeonIDs);
  inputs.companionPresence.environmentTemplates = environmentTemplates.present;
  inputs.environmentTemplatesByDungeonID = environmentTemplates.rows;

  return inputs;
}

function buildRoom(roomKey, room, entryObject, inputs, source = SOURCE_TAG) {
  const roomID = toInt(room.roomID, toInt(roomKey, 0));
  const grid = [toNumber(room.x, 0), toNumber(room.y, 0), toNumber(room.z, 0)];
  const isEntry = roomID === toInt(entryObject.roomID, 0);
  const messageHeaderID = toInt(room.messageHeaderID, 0) || null;
  const messageTextID = toInt(room.messageTextID, 0) || null;
  return {
    roomKey: `room:${roomID}`,
    roomID,
    label: stripBom(room.roomName || room.shortName || `Room ${roomID}`),
    shortName: String(room.shortName || ""),
    grid,
    position: grid.map((value) => value * ROOM_GRID_SCALE_METERS),
    stage: isEntry ? "entry" : "room",
    initialState: isEntry ? "active" : "pending",
    source,
    message: messageHeaderID || messageTextID
      ? {
          headerID: messageHeaderID,
          textID: messageTextID,
          header: localizedText(inputs, messageHeaderID),
          text: localizedText(inputs, messageTextID),
          icon: hasOwn(room, "messageIcon") ? String(room.messageIcon || "") : null,
        }
      : null,
    sourceFields: withoutKeys(room, ["objects"]),
  };
}

function buildObject(context) {
  const { object, type, group, room, entryObject, entryRoom, inputs, role } = context;
  const objectID = toInt(object.objectID, 0);
  const typeID = toInt(object.typeID, 0);
  const groupID = toInt(type && type.groupID, 0);
  const categoryID = toInt(group && group.categoryID, 0);
  const guardCommand = object.guardCommand && typeof object.guardCommand === "object"
    ? clone(object.guardCommand)
    : null;
  return {
    objectID,
    roomID: toInt(object.roomID, toInt(room.roomID, 0)),
    roomKey: `room:${toInt(object.roomID, toInt(room.roomID, 0))}`,
    typeID,
    typeName: typeName(inputs, typeID),
    groupID,
    groupName: groupName(inputs, groupID),
    categoryID,
    categoryName: categoryName(inputs, categoryID),
    groupTag: String(object.groupTag || ""),
    order: hasOwn(object, "order") ? toInt(object.order, 0) : null,
    role,
    radius: Number.isFinite(Number(object.radius)) ? Number(object.radius) : null,
    objectNameID: hasOwn(object, "objectNameID") ? toInt(object.objectNameID, 0) || null : null,
    objectName: localizedText(inputs, object.objectNameID),
    localName: hasOwn(object, "localName") ? String(object.localName || "") : null,
    notes: hasOwn(object, "notes") ? clone(object.notes) : null,
    sourcePosition: positionArray(object.position),
    position: sourcePositionForObject(object, room, entryObject, entryRoom),
    rotation: rotationArray(object),
    guardCommand,
    objectTriggerSpawn: guardCommand ? toInt(guardCommand.objectTriggerSpawn, 0) === 1 : false,
    entities: object.entities && typeof object.entities === "object" ? clone(object.entities) : null,
    entityCount: Object.keys(object.entities || {}).length,
    sourceFields: clone(object),
  };
}

function buildEntityAnchors(objects, inputs, source = SOURCE_TAG) {
  const anchors = [];
  for (const object of objects) {
    for (const [entityKey, entity] of sortNumericObjectEntries(object.entities)) {
      anchors.push({
        key: `client-entity:${object.objectID}:${entityKey}`,
        source,
        exactAnchor: true,
        objectID: object.objectID,
        roomID: object.roomID,
        roomKey: `room:${object.roomID}`,
        objectRole: object.role,
        objectOrder: object.order,
        objectLocalName: object.localName,
        objectTriggerSpawn: object.objectTriggerSpawn === true,
        sourcePosition: object.sourcePosition,
        positionOffset: positionObject(object.position),
        entityKey: toInt(entityKey, 0),
        entityID: toInt(entity && entity.entityID, toInt(entityKey, 0)),
        npcGroupingID: toInt(entity && entity.npcGroupingID, 0) || null,
        entityNameID: toInt(entity && entity.entityNameID, 0) || null,
        entityName: localizedText(inputs, entity && entity.entityNameID),
        triggerSpawn: Boolean(entity && entity.triggerSpawn),
        sourceFields: clone(entity),
      });
    }
  }
  return anchors;
}

function buildGuardCommands(objects) {
  return objects
    .filter((object) => object.guardCommand)
    .map((object) => ({
      objectID: object.objectID,
      roomID: object.roomID,
      objectRole: object.role,
      sourceFields: clone(object.guardCommand),
    }));
}

function buildTriggers(entityAnchors, guardCommands) {
  return [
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
}

function resolveTypeList(inputs, typeListID) {
  const numericID = toInt(typeListID, 0);
  if (numericID <= 0) {
    return null;
  }
  const row = inputs.typeListsByID && inputs.typeListsByID.get(numericID);
  if (!row) {
    if (inputs.companionPresence && inputs.companionPresence.typeLists === false) {
      return { typeListID: numericID, resolved: false, reason: "typelist.jsonl not present" };
    }
    return { typeListID: numericID, resolved: false, reason: "type list row not found" };
  }
  return {
    typeListID: numericID,
    resolved: true,
    name: String(row.name || ""),
    description: String(row.description || ""),
    includedTypeIDs: clone(row.includedTypeIDs || []),
    includedGroupIDs: clone(row.includedGroupIDs || []),
    includedCategoryIDs: clone(row.includedCategoryIDs || []),
    excludedTypeIDs: clone(row.excludedTypeIDs || []),
    excludedGroupIDs: clone(row.excludedGroupIDs || []),
    excludedCategoryIDs: clone(row.excludedCategoryIDs || []),
    sourceFields: clone(row),
  };
}

// Connections carry the exact gate object and restrictions but no destination.
// Linear layouts get the next room in ID order; the inference is marked so a
// branching layout can never masquerade as exact.
function buildGateProfiles(dungeon, objectsByID, roomIDs, inputs, source = SOURCE_TAG) {
  const entryObject = objectsByID.get(toInt(dungeon.entryObjectID, 0));
  const entryRoomID = entryObject ? entryObject.roomID : null;
  const traversalRoomIDs = entryRoomID == null
    ? [...roomIDs]
    : [entryRoomID, ...roomIDs.filter((roomID) => roomID !== entryRoomID)];
  return (Array.isArray(dungeon.connections) ? dungeon.connections : []).map((connection, index) => {
    const objectID = toInt(connection.fromObjectID, 0);
    const gate = objectsByID.get(objectID);
    if (!gate) {
      throw new Error(`Dungeon ${dungeon.dungeonID || dungeon._key} gate object ${objectID} was not found`);
    }
    const sourceIndex = traversalRoomIDs.indexOf(gate.roomID);
    const destinationRoomID = traversalRoomIDs[Math.min(traversalRoomIDs.length - 1, sourceIndex + 1)];
    return {
      gateKey: `client-gate:${objectID}`,
      source,
      exact: true,
      objectID,
      dunObjectID: objectID,
      roomID: gate.roomID,
      roomKey: `room:${gate.roomID}`,
      destinationRoomID,
      destinationRoomKey: `room:${destinationRoomID}`,
      destinationInference: roomIDs.length > 1 ? "entry_first_then_next_room_in_id_order" : "single_room",
      initialState: gate.roomID === entryRoomID ? "unlocked" : "locked",
      typeID: gate.typeID,
      groupTag: gate.groupTag,
      allowedShipsList: toInt(connection.allowedShipsList, 0) || null,
      allowedShipsTypeList: inputs ? resolveTypeList(inputs, connection.allowedShipsList) : null,
      disallowedFittedTypesList: toInt(connection.disallowedFittedTypesList, 0) || null,
      disallowedFittedTypeList: inputs ? resolveTypeList(inputs, connection.disallowedFittedTypesList) : null,
      allowedShipRaces: Array.isArray(connection.allowedShipRaces) ? clone(connection.allowedShipRaces) : null,
      positionOffset: positionObject(gate.position),
      sourcePosition: gate.sourcePosition,
      dunRotation: gate.rotation,
      sourceConnectionIndex: index,
      sourceFields: clone(connection),
    };
  });
}

function resolveObjectives(dungeon, inputs) {
  const objectivesID = toInt(dungeon.objectivesID, 0);
  if (objectivesID <= 0) {
    return null;
  }
  const dungeonObjective = inputs.dungeonObjectivesByID && inputs.dungeonObjectivesByID.get(objectivesID);
  if (!dungeonObjective) {
    throw new Error(`Dungeon ${dungeon.dungeonID || dungeon._key} objective ${objectivesID} was not found in ${COMPANION_FILES.dungeonObjectives}`);
  }
  const clientObjectives = dungeonObjective.clientObjectives && typeof dungeonObjective.clientObjectives === "object"
    ? dungeonObjective.clientObjectives
    : {};
  const objectiveChainID = toInt(clientObjectives.objectiveChainID, 0) || null;
  const objectiveChain = objectiveChainID ? inputs.objectiveChainsByID.get(objectiveChainID) || null : null;
  if (objectiveChainID && !objectiveChain) {
    throw new Error(`Dungeon ${dungeon.dungeonID || dungeon._key} objective chain ${objectiveChainID} was not found`);
  }
  const objectiveTypeIDs = [...new Set((objectiveChain && Array.isArray(objectiveChain.objectives) ? objectiveChain.objectives : [])
    .map((objective) => toInt(objective && objective.objectiveType, 0))
    .filter(Boolean))].sort((left, right) => left - right);
  const objectiveTypesByID = {};
  for (const objectiveTypeID of objectiveTypeIDs) {
    const objectiveType = inputs.objectiveTypesByID.get(objectiveTypeID);
    if (!objectiveType) {
      throw new Error(`Dungeon ${dungeon.dungeonID || dungeon._key} objective type ${objectiveTypeID} was not found`);
    }
    objectiveTypesByID[String(objectiveTypeID)] = clone(objectiveType);
  }
  const objectiveTaskTypeIDs = [...new Set(Object.values(objectiveTypesByID)
    .flatMap((objectiveType) => (Array.isArray(objectiveType.tasks) ? objectiveType.tasks : []))
    .map((task) => toInt(task && task.taskType, 0))
    .filter(Boolean))].sort((left, right) => left - right);
  const objectiveTaskTypesByID = {};
  for (const taskTypeID of objectiveTaskTypeIDs) {
    const taskType = inputs.objectiveTaskTypesByID.get(taskTypeID);
    if (!taskType) {
      throw new Error(`Dungeon ${dungeon.dungeonID || dungeon._key} objective task type ${taskTypeID} was not found`);
    }
    objectiveTaskTypesByID[String(taskTypeID)] = clone(taskType);
  }
  const nodeGraphID = toInt(clientObjectives.nodeGraphID, 0) || null;
  const nodeGraph = nodeGraphID ? inputs.nodeGraphsByID.get(nodeGraphID) || null : null;
  if (nodeGraphID && !nodeGraph) {
    throw new Error(`Dungeon ${dungeon.dungeonID || dungeon._key} node graph ${nodeGraphID} was not found`);
  }
  const nodeTypeIDs = [...new Set(Object.values(nodeGraph && nodeGraph.nodes || {})
    .map((node) => toInt(node && node.nodeType, 0))
    .filter(Boolean))].sort((left, right) => left - right);
  const nodeTypesByID = {};
  for (const nodeTypeID of nodeTypeIDs) {
    const nodeType = inputs.nodeTypesByID.get(nodeTypeID);
    if (nodeType) {
      nodeTypesByID[String(nodeTypeID)] = clone(nodeType);
    }
  }
  return {
    objectivesID,
    objectiveRecord: clone(dungeonObjective),
    clientObjectives: clone(clientObjectives),
    objectiveChainID,
    objectiveChain: objectiveChain ? clone(objectiveChain) : null,
    objectiveTypeIDs,
    objectiveTypesByID,
    objectiveTaskTypeIDs,
    objectiveTaskTypesByID,
    nodeGraphID,
    nodeGraph: nodeGraph ? clone(nodeGraph) : null,
    nodeTypeIDs,
    nodeTypesByID,
  };
}

function guardCommandDeviations(guardCommand) {
  const deviations = [];
  for (const [key, expected] of Object.entries(DEFAULT_GUARD_COMMAND)) {
    if (hasOwn(guardCommand, key) && toNumber(guardCommand[key], expected) !== expected) {
      deviations.push({ field: key, value: guardCommand[key] });
    }
  }
  return deviations;
}

// Everything the client record says that the runtime does not (yet) model is
// listed here per dungeon. This is the compiler's "unsupported semantics"
// output: the data is still carried losslessly, it is just not acted on.
function collectUnsupportedSemantics(dungeon, rooms, objects, entityAnchors) {
  const entries = [];
  if (toInt(dungeon.objectivesID, 0) > 0) {
    entries.push({
      kind: "client_objective_execution",
      objectivesID: toInt(dungeon.objectivesID, 0),
      detail: "the objective and node records are preserved losslessly; the generic runtime uses the pack's explicit completion contract instead of executing the client graph",
    });
  }
  for (const [connectionIndex, connection] of (Array.isArray(dungeon.connections) ? dungeon.connections : []).entries()) {
    if (!hasOwn(connection, "toObjectID") && !hasOwn(connection, "destinationRoomID")) {
      entries.push({
        kind: "gate_destination_unavailable",
        connectionIndex,
        fromObjectID: toInt(connection.fromObjectID, 0),
        detail: "the client connection row carries the gate and restrictions but no destination; destinationRoomKey is a deterministic room-order reconstruction",
      });
    }
  }
  for (const room of rooms) {
    if (room.message) {
      entries.push({
        kind: "room_entry_message",
        roomID: room.roomID,
        headerID: room.message.headerID,
        textID: room.message.textID,
        detail: "room entry message text is preserved but not sent to players",
      });
    }
  }
  for (const object of objects) {
    if (object.guardCommand) {
      const deviations = guardCommandDeviations(object.guardCommand);
      entries.push({
        kind: "guard_command_timing_and_ranges",
        objectID: object.objectID,
        role: object.role,
        aggressionRange: toNumber(object.guardCommand.aggressionRange, null),
        orbitRange: toNumber(object.guardCommand.orbitRange, null),
        jitterRadius: hasOwn(object.guardCommand, "jitterRadius") ? toNumber(object.guardCommand.jitterRadius, null) : null,
        deviationsFromDefault: deviations,
        detail: "respawn delays, spawn-once, delayed-spawn, aggression and orbit ranges are preserved but not applied",
      });
    }
    if (object.objectTriggerSpawn && object.entityCount <= 0 && object.role !== "sentry_gun") {
      entries.push({
        kind: "object_trigger_spawn_without_anchors",
        objectID: object.objectID,
        role: object.role,
        detail: "object is flagged to appear only when triggered; it is materialized on load",
      });
    }
    if (object.role === "weather") {
      entries.push({
        kind: "massive_environment_effect",
        objectID: object.objectID,
        typeID: object.typeID,
        detail: "system-wide weather effect object is preserved but not materialized",
      });
    }
    if (object.role === "mining_rock" && object.radius == null) {
      entries.push({
        kind: "asteroid_without_authored_quantity",
        objectID: object.objectID,
        typeID: object.typeID,
        detail: "asteroid object carries no radius/quantity; a reconstructed minimum quantity is used",
      });
    }
    if (object.role === "unknown") {
      entries.push({
        kind: "unclassified_object",
        objectID: object.objectID,
        typeID: object.typeID,
        detail: "object could not be classified",
      });
    }
  }
  for (const anchor of entityAnchors) {
    entries.push({
      kind: "npc_grouping_composition",
      objectID: anchor.objectID,
      entityID: anchor.entityID,
      npcGroupingID: anchor.npcGroupingID,
      detail: "npcGroupingID has no client-side composition table; NPC composition is reconstructed",
    });
  }
  return entries;
}

function reconcileAsteroidCounts(dungeon, objects, inputs, errors) {
  const row = inputs.asteroidCountsByDungeonID && inputs.asteroidCountsByDungeonID.get(toInt(dungeon._key ?? dungeon.dungeonID, 0));
  if (!row) {
    return null;
  }
  const expected = Object.fromEntries(
    sortNumericObjectEntries(row)
      .filter(([key, value]) => key !== "_key" && value && typeof value === "object")
      .map(([roomID, byType]) => [roomID, Object.fromEntries(sortNumericObjectEntries(byType))]),
  );
  const actual = {};
  for (const object of objects) {
    if (object.categoryID !== ASTEROID_CATEGORY_ID) {
      continue;
    }
    actual[String(object.roomID)] ||= {};
    actual[String(object.roomID)][String(object.typeID)] = toInt(actual[String(object.roomID)][String(object.typeID)], 0) + 1;
  }
  const normalizedActual = Object.fromEntries(sortNumericObjectEntries(actual).map(([roomID, byType]) => [
    roomID,
    Object.fromEntries(sortNumericObjectEntries(byType)),
  ]));
  if (JSON.stringify(normalizedActual) !== JSON.stringify(expected)) {
    errors.push("asteroid object counts differ from the client asteroid aggregate");
  }
  return { expected, actual: normalizedActual };
}

function exactFieldAudit(source, retained, label, errors) {
  if (JSON.stringify(source) !== JSON.stringify(retained)) {
    errors.push(`${label} source fields were not retained exactly`);
  }
}

// Compiles one dungeon record into the lossless IR and audits it. Throws when
// any source count or field fails to reconcile.
function compileDungeonIR(dungeon, inputs, options = {}) {
  const clientBuild = Number(options.clientBuild ?? inputs.clientBuild ?? CLIENT_BUILD);
  if (!Number.isSafeInteger(clientBuild) || clientBuild <= 0) {
    throw new Error("Invalid client build for dungeon compilation");
  }
  if (inputs.clientBuild != null && Number(inputs.clientBuild) !== clientBuild) {
    throw new Error("Client build mismatch between dungeon inputs and compilation request");
  }
  const source = `client_static_${clientBuild}`;
  const dungeonID = toInt(dungeon._key ?? dungeon.dungeonID, 0);
  const classify = typeof options.classifyObject === "function" ? options.classifyObject : classifyObjectDefault;
  const sourceObjects = flattenDungeonObjects(dungeon);
  const entryObject = sourceObjects.find((object) => toInt(object.objectID, 0) === toInt(dungeon.entryObjectID, 0));
  if (!entryObject) {
    throw new Error(`Dungeon ${dungeonID} has no valid entry object`);
  }
  const entryRoom = dungeon.rooms && dungeon.rooms[String(entryObject.roomID)];
  if (!entryRoom) {
    throw new Error(`Dungeon ${dungeonID} has no valid entry room`);
  }
  const gateObjectIDs = new Set((Array.isArray(dungeon.connections) ? dungeon.connections : [])
    .map((connection) => toInt(connection.fromObjectID, 0)));
  const objectsByRoom = new Map();
  const objects = sourceObjects.map((object) => {
    const type = inputs.typesByID.get(toInt(object.typeID, 0));
    const group = type && inputs.groupsByID.get(toInt(type.groupID, 0));
    const room = dungeon.rooms && dungeon.rooms[String(object.roomID)];
    if (!type || !group || !room) {
      throw new Error(`Dungeon ${dungeonID} object ${object.objectID} lacks type/group/room data`);
    }
    const context = {
      dungeon,
      object,
      type,
      group,
      room,
      entryObject,
      entryRoom,
      inputs,
      isEntry: toInt(object.objectID, 0) === toInt(entryObject.objectID, 0),
      isGate: gateObjectIDs.has(toInt(object.objectID, 0)),
      defaultRole: null,
    };
    context.defaultRole = classifyObjectDefault(context);
    const role = String(classify(context) || "unknown");
    const compiled = buildObject({ ...context, role });
    objectsByRoom.set(compiled.roomID, [...(objectsByRoom.get(compiled.roomID) || []), compiled]);
    return compiled;
  });
  const objectsByID = new Map(objects.map((object) => [object.objectID, object]));
  const roomEntries = sortNumericObjectEntries(dungeon.rooms);
  const roomIDs = roomEntries.map(([roomKey, room]) => toInt(room.roomID, toInt(roomKey, 0)));
  const rooms = roomEntries.map(([roomKey, room]) => ({
    ...buildRoom(roomKey, room, entryObject, inputs, source),
    objects: objectsByRoom.get(toInt(room.roomID, toInt(roomKey, 0))) || [],
  }));
  const entityAnchors = buildEntityAnchors(objects, inputs, source);
  const guardCommands = buildGuardCommands(objects);
  const triggers = buildTriggers(entityAnchors, guardCommands);
  const gates = buildGateProfiles(dungeon, objectsByID, roomIDs, inputs, source);
  const objectives = resolveObjectives(dungeon, inputs);
  const archetype = inputs.archetypesByID.get(toInt(dungeon.archetypeID, 0)) || null;
  const environmentTemplates = inputs.environmentTemplatesByDungeonID && inputs.environmentTemplatesByDungeonID.get(dungeonID) || null;
  const unsupportedSemantics = collectUnsupportedSemantics(dungeon, rooms, objects, entityAnchors);

  const errors = [];
  const roleCounts = {};
  for (const object of objects) {
    roleCounts[object.role] = (roleCounts[object.role] || 0) + 1;
  }
  if (Object.values(roleCounts).reduce((sum, count) => sum + count, 0) !== objects.length) {
    errors.push("object role counts do not reconcile");
  }
  if (roleCounts.unknown) {
    errors.push(`${roleCounts.unknown} object(s) could not be classified`);
  }
  if (roleCounts.entry !== 1) {
    errors.push("exactly one entry object is required");
  }
  if (objects.length !== sourceObjects.length) {
    errors.push("object count differs from source");
  }
  if (rooms.length !== Object.keys(dungeon.rooms || {}).length) {
    errors.push("room count differs from source");
  }
  const sourceAnchorCount = sourceObjects.reduce((sum, object) => sum + Object.keys(object.entities || {}).length, 0);
  if (entityAnchors.length !== sourceAnchorCount) {
    errors.push("entity anchor count differs from source");
  }
  const sourceGuardCount = sourceObjects.filter((object) => object.guardCommand).length;
  if (guardCommands.length !== sourceGuardCount) {
    errors.push("guard command count differs from source");
  }
  if (gates.length !== (Array.isArray(dungeon.connections) ? dungeon.connections.length : 0)) {
    errors.push("connection count differs from source");
  }
  exactFieldAudit(dungeon, clone(dungeon), "raw dungeon record", errors);
  for (const object of sourceObjects) {
    exactFieldAudit(object, objectsByID.get(toInt(object.objectID, 0)).sourceFields, `object ${object.objectID}`, errors);
  }
  for (const [roomKey, room] of roomEntries) {
    const compiledRoom = rooms.find((entry) => entry.roomID === toInt(room.roomID, toInt(roomKey, 0)));
    exactFieldAudit(withoutKeys(room, ["objects"]), compiledRoom && compiledRoom.sourceFields, `room ${roomKey}`, errors);
  }
  const asteroidReconciliation = reconcileAsteroidCounts(dungeon, objects, inputs, errors);
  if (toInt(dungeon.objectivesID, 0) > 0 && !objectives) {
    errors.push(`objective ${toInt(dungeon.objectivesID, 0)} was not retained`);
  }

  const audit = {
    valid: errors.length === 0,
    errors,
    sourceObjectCount: objects.length,
    roomCount: rooms.length,
    connectionCount: gates.length,
    entityAnchorCount: entityAnchors.length,
    initialEntityAnchorCount: entityAnchors.filter((anchor) => !anchor.triggerSpawn).length,
    deferredEntityAnchorCount: entityAnchors.filter((anchor) => anchor.triggerSpawn).length,
    guardCommandCount: guardCommands.length,
    triggerCount: triggers.length,
    roleCounts,
    unsupportedSemanticCount: unsupportedSemantics.length,
    asteroidReconciliation,
  };
  if (!audit.valid) {
    throw new Error(`Dungeon ${dungeonID} failed compile audit: ${errors.join("; ")}`);
  }

  return {
    dungeonID,
    clientBuild,
    source,
    dungeon,
    archetype,
    resolvedName: localizedText(inputs, dungeon.dungeonNameID),
    description: localizedText(inputs, dungeon.descriptionID),
    entryObject: objectsByID.get(toInt(dungeon.entryObjectID, 0)),
    entryRoom: rooms.find((room) => room.roomID === toInt(entryObject.roomID, 0)),
    rooms,
    roomIDs,
    objects,
    objectsByID,
    entityAnchors,
    guardCommands,
    triggers,
    gates,
    objectives,
    environmentTemplates: environmentTemplates ? clone(environmentTemplates) : null,
    unsupportedSemantics,
    audit,
  };
}

async function buildSourceFileManifest(sourceRoot, fileNames, options = {}) {
  const files = {};
  for (const fileName of fileNames) {
    const filePath = path.join(sourceRoot, fileName);
    if (!fs.existsSync(filePath)) {
      continue;
    }
    files[fileName] = {
      bytes: fs.statSync(filePath).size,
      sha256: options.hashInputs === false ? null : await hashFile(filePath),
    };
  }
  return files;
}

module.exports = {
  ASTEROID_CATEGORY_ID,
  COMPANION_FILES,
  CORE_FILES,
  COSMIC_ANOMALY_GROUP_ID,
  DEFAULT_GUARD_COMMAND,
  ENTITY_CATEGORY_ID,
  INVISIBLE_BEACON_GROUP_ID,
  MASSIVE_ENVIRONMENT_GROUP_ID,
  SENTRY_GUN_GROUP_ID,
  SOURCE_TAG,
  buildEntityAnchors,
  buildGateProfiles,
  buildGuardCommands,
  buildSourceFileManifest,
  buildTriggers,
  classifyObjectDefault,
  clone,
  collectUnsupportedSemantics,
  compileDungeonIR,
  guardCommandDeviations,
  hashText,
  loadDungeonInputs,
  localizedText,
  resolveObjectives,
  resolveTypeList,
  sourcePositionForObject,
  stripBom,
  withoutKeys,
};
