"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { assertOutsideSourceStore } = require("../../../server/src/gameStore/storeRoot");
const { CLIENT_COMPATIBILITY_PROFILE } = require("../../../server/src/network/protocolProfile");
const { missingClientSdeRootMessage } = require("./clientSdeRoot");

// The build that compiled content is stamped with. The reviewed target manifests were made
// against 3475087; a maintainer compiling a later client export names that export's build in
// EVEJS_DUNGEON_CLIENT_BUILD so its stamps, source manifest and audit say the truth.
const CLIENT_BUILD = Number.parseInt(process.env.EVEJS_DUNGEON_CLIENT_BUILD || "", 10) || 3475087;
// Keep accepting earlier reviewed content packs and the build this run stamps.
const SUPPORTED_CLIENT_BUILDS = Object.freeze([
  ...new Set([3475087, 3693310, 3698585, CLIENT_COMPATIBILITY_PROFILE.clientBuild, CLIENT_BUILD]),
]);
const ORE_ANOMALY_ARCHETYPE_ID = 27;
const ASTEROID_CATEGORY_ID = 25;
const ROOM_GRID_SCALE_METERS = 31_457_280;

const REQUIRED_FILES = Object.freeze([
  "archetypes.jsonl",
  "asteroidcountbytypeidroomiddungeonid.jsonl",
  "categories.jsonl",
  "dungeons.jsonl",
  "groups.jsonl",
  "localization_fsd_en-us.jsonl",
  "oretypesbydungeonid.jsonl",
  "types.jsonl",
]);

function toInt(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? Math.trunc(numeric) : fallback;
}

function toNumber(value, fallback = 0) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

function roundCoordinate(value) {
  return Math.round(toNumber(value, 0) * 100_000_000) / 100_000_000;
}

function numericKey(record) {
  return toInt(
    record && (
      record._key ??
      record.dungeonID ??
      record.typeID ??
      record.groupID ??
      record.categoryID
    ),
    0,
  );
}

function sortNumericObjectEntries(value) {
  return Object.entries(value && typeof value === "object" ? value : {})
    .sort(([left], [right]) => toInt(left, 0) - toInt(right, 0));
}

function positionArray(value) {
  const source = Array.isArray(value) ? value : [value?.x, value?.y, value?.z];
  return [
    toNumber(source[0], 0),
    toNumber(source[1], 0),
    toNumber(source[2], 0),
  ];
}

function subtractPositions(left, right) {
  const a = positionArray(left);
  const b = positionArray(right);
  return [
    roundCoordinate(a[0] - b[0]),
    roundCoordinate(a[1] - b[1]),
    roundCoordinate(a[2] - b[2]),
  ];
}

function positionObject(value) {
  const [x, y, z] = positionArray(value);
  return { x, y, z };
}

function rotationArray(object) {
  if (![object && object.yaw, object && object.pitch, object && object.roll]
    .some((value) => Number.isFinite(Number(value)))) {
    return null;
  }
  return [
    toNumber(object && object.yaw, 0),
    toNumber(object && object.pitch, 0),
    toNumber(object && object.roll, 0),
  ];
}

async function hashFile(filePath) {
  const hash = crypto.createHash("sha256");
  await new Promise((resolve, reject) => {
    const input = fs.createReadStream(filePath);
    input.on("data", (chunk) => hash.update(chunk));
    input.on("error", reject);
    input.on("end", resolve);
  });
  return hash.digest("hex");
}

function requireSourceRoot(sourceRoot) {
  if (!sourceRoot) {
    throw new Error(missingClientSdeRootMessage());
  }
  const resolvedRoot = path.resolve(String(sourceRoot));
  if (!fs.existsSync(resolvedRoot)) {
    throw new Error(`Client SDE root does not exist: ${resolvedRoot}`);
  }
  for (const fileName of REQUIRED_FILES) {
    const filePath = path.join(resolvedRoot, fileName);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Required client SDE stream is missing: ${filePath}`);
    }
  }
  return resolvedRoot;
}

async function scanJsonl(filePath, visitor) {
  const input = fs.createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber += 1;
    if (!line.trim()) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      throw new Error(`${filePath}:${lineNumber}: ${error.message}`);
    }
    await visitor(record, lineNumber);
  }
}

async function findRowsByKeys(filePath, keys) {
  const wanted = new Set([...keys].map((entry) => toInt(entry, 0)));
  const found = new Map();
  const input = fs.createReadStream(filePath, { encoding: "utf8" });
  const lines = readline.createInterface({ input, crlfDelay: Infinity });
  let lineNumber = 0;
  for await (const line of lines) {
    lineNumber += 1;
    if (!line.trim()) {
      continue;
    }
    const keyMatch = line.match(/"_key"\s*:\s*(-?\d+)/);
    const lineKey = keyMatch ? toInt(keyMatch[1], 0) : null;
    if (lineKey === null || !wanted.has(lineKey)) {
      continue;
    }
    let record;
    try {
      record = JSON.parse(line);
    } catch (error) {
      throw new Error(`${filePath}:${lineNumber}: requested row ${lineKey}: ${error.message}`);
    }
    const key = numericKey(record);
    if (wanted.has(key)) {
      found.set(key, record);
    }
  }
  return found;
}

async function findDungeonRows(sourceRoot, dungeonIDs) {
  const wanted = new Set(dungeonIDs.map((entry) => toInt(entry, 0)));
  const found = new Map();
  await scanJsonl(path.join(sourceRoot, "dungeons.jsonl"), (record) => {
    const dungeonID = toInt(record && (record._key ?? record.dungeonID), 0);
    if (wanted.has(dungeonID)) {
      found.set(dungeonID, record);
    }
  });
  for (const dungeonID of wanted) {
    if (!found.has(dungeonID)) {
      throw new Error(`Dungeon ${dungeonID} was not found in dungeons.jsonl`);
    }
  }
  return found;
}

function flattenDungeonObjects(dungeon) {
  const rows = [];
  for (const [roomIDText, room] of sortNumericObjectEntries(dungeon && dungeon.rooms)) {
    const roomID = toInt(room && room.roomID, toInt(roomIDText, 0));
    for (const [, object] of sortNumericObjectEntries(room && room.objects)) {
      rows.push({
        ...object,
        roomID: toInt(object && object.roomID, roomID),
      });
    }
  }
  return rows;
}

function buildRoomRecord(roomIDText, room, entryObject, objectsByRoom) {
  const roomID = toInt(room && room.roomID, toInt(roomIDText, 0));
  const grid = [
    toNumber(room && room.x, 0),
    toNumber(room && room.y, 0),
    toNumber(room && room.z, 0),
  ];
  return {
    roomKey: `room:${roomID}`,
    roomID,
    label: String(room && (room.roomName || room.shortName) || `Room ${roomID}`)
      .replace(/^\uFEFF/, ""),
    shortName: String(room && room.shortName || ""),
    grid,
    position: grid.map((value) => value * ROOM_GRID_SCALE_METERS),
    initialState: toInt(entryObject && entryObject.roomID, 0) === roomID ? "active" : "pending",
    source: "client_static_3475087",
    objects: objectsByRoom.get(roomID) || [],
  };
}

function buildClientObject(object, type, group, entryObject, roomGrid, entryRoomGrid) {
  const sourcePosition = positionArray(object && object.position);
  const roomOriginOffset = [0, 1, 2].map((index) => (
    (toNumber(roomGrid[index], 0) - toNumber(entryRoomGrid[index], 0)) * ROOM_GRID_SCALE_METERS
  ));
  const normalizedPosition = subtractPositions(
    [0, 1, 2].map((index) => roomOriginOffset[index] + sourcePosition[index]),
    positionArray(entryObject && entryObject.position),
  );
  const categoryID = toInt(group && group.categoryID, 0);
  const rotation = rotationArray(object);
  const role = toInt(object && object.objectID, 0) === toInt(entryObject && entryObject.objectID, 0)
    ? "entry"
    : categoryID === ASTEROID_CATEGORY_ID
      ? "mining_rock"
      : String(object && object.groupTag || "").trim().toLowerCase() === "boombox"
        ? "controller"
        : "environment";
  return {
    objectID: toInt(object && object.objectID, 0),
    roomID: toInt(object && object.roomID, 0),
    typeID: toInt(object && object.typeID, 0),
    groupID: toInt(type && type.groupID, 0),
    categoryID,
    groupTag: String(object && object.groupTag || ""),
    order: toInt(object && object.order, 0),
    role,
    radius: Number.isFinite(Number(object && object.radius))
      ? Number(object.radius)
      : null,
    sourcePosition,
    position: normalizedPosition,
    rotation,
    guardCommand: object && object.guardCommand && typeof object.guardCommand === "object"
      ? object.guardCommand
      : null,
  };
}

function buildMiningRock(object) {
  return {
    key: `client-object:${object.objectID}`,
    source: "client_static_3475087",
    exact: true,
    objectID: object.objectID,
    dunObjectID: object.objectID,
    roomID: object.roomID,
    roomKey: `room:${object.roomID}`,
    typeID: object.typeID,
    groupTag: object.groupTag,
    order: object.order,
    count: 1,
    quantity: toInt(object.radius, 0),
    sourcePosition: object.sourcePosition,
    positionOffset: positionObject(object.position),
    dunRotation: object.rotation,
  };
}

function buildEnvironmentProp(object) {
  return {
    key: `client-object:${object.objectID}`,
    source: "client_static_3475087",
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

function countAsteroidsByRoomAndType(rocks) {
  const result = {};
  for (const rock of rocks) {
    const roomKey = String(rock.roomID);
    const typeKey = String(rock.typeID);
    result[roomKey] ||= {};
    result[roomKey][typeKey] = toInt(result[roomKey][typeKey], 0) + 1;
  }
  return Object.fromEntries(sortNumericObjectEntries(result).map(([roomID, byType]) => [
    roomID,
    Object.fromEntries(sortNumericObjectEntries(byType)),
  ]));
}

function normalizeExpectedAsteroidCounts(record) {
  return Object.fromEntries(
    sortNumericObjectEntries(record)
      .filter(([key, value]) => key !== "_key" && value && typeof value === "object")
      .map(([roomID, byType]) => [roomID, Object.fromEntries(sortNumericObjectEntries(byType))]),
  );
}

function auditCompiledTemplate(template, expectedAsteroidCounts, expectedOreTypes) {
  const content = template && template.clientDungeonContent || {};
  const objects = Array.isArray(content.objects) ? content.objects : [];
  const rocks = Array.isArray(template && template.populationHints && template.populationHints.miningRocks)
    ? template.populationHints.miningRocks
    : [];
  const environmentProps = Array.isArray(template && template.populationHints && template.populationHints.environmentProps)
    ? template.populationHints.environmentProps
    : [];
  const controllers = Array.isArray(content.controllers) ? content.controllers : [];
  const actualCounts = countAsteroidsByRoomAndType(rocks);
  const actualOreTypes = [...new Set(rocks.map((rock) => toInt(rock.typeID, 0)))].sort((a, b) => a - b);
  const expectedTypes = [...new Set((expectedOreTypes || []).map((entry) => toInt(entry, 0)))].sort((a, b) => a - b);
  const errors = [];
  if (JSON.stringify(actualCounts) !== JSON.stringify(expectedAsteroidCounts)) {
    errors.push("compiled asteroid counts do not match asteroidcountbytypeidroomiddungeonid.jsonl");
  }
  if (JSON.stringify(actualOreTypes) !== JSON.stringify(expectedTypes)) {
    errors.push("compiled ore types do not match oretypesbydungeonid.jsonl");
  }
  if (objects.length !== rocks.length + environmentProps.length + controllers.length + 1) {
    errors.push("compiled object role counts do not reconcile to the source object count");
  }
  if (rocks.some((rock) => toInt(rock.quantity, 0) <= 0)) {
    errors.push("one or more mineable rocks has no positive authored quantity");
  }
  return {
    valid: errors.length === 0,
    errors,
    sourceObjectCount: objects.length,
    miningRockCount: rocks.length,
    environmentPropCount: environmentProps.length,
    controllerCount: controllers.length,
    authoredQuantity: rocks.reduce((sum, rock) => sum + toInt(rock.quantity, 0), 0),
    asteroidCountsByRoomAndType: actualCounts,
    oreTypeIDs: actualOreTypes,
  };
}

async function buildSourceManifest(sourceRoot, options = {}) {
  const files = {};
  for (const fileName of REQUIRED_FILES) {
    const filePath = path.join(sourceRoot, fileName);
    const stat = fs.statSync(filePath);
    files[fileName] = {
      bytes: stat.size,
      sha256: options.hashInputs === false ? null : await hashFile(filePath),
    };
  }
  return {
    provider: "Installed EVE client",
    clientBuild: toInt(options.clientBuild, CLIENT_BUILD),
    files,
  };
}

async function loadCompilationInputs(sourceRoot, dungeonIDs) {
  const dungeonsByID = await findDungeonRows(sourceRoot, dungeonIDs);
  const asteroidCountsByDungeonID = await findRowsByKeys(
    path.join(sourceRoot, "asteroidcountbytypeidroomiddungeonid.jsonl"),
    dungeonIDs,
  );
  const oreTypesByDungeonID = await findRowsByKeys(
    path.join(sourceRoot, "oretypesbydungeonid.jsonl"),
    dungeonIDs,
  );
  const objectTypeIDs = new Set();
  const archetypeIDs = new Set();
  const localizationIDs = new Set();
  for (const dungeon of dungeonsByID.values()) {
    archetypeIDs.add(toInt(dungeon && dungeon.archetypeID, 0));
    localizationIDs.add(toInt(dungeon && dungeon.dungeonNameID, 0));
    for (const object of flattenDungeonObjects(dungeon)) {
      objectTypeIDs.add(toInt(object && object.typeID, 0));
    }
  }
  const typesByID = await findRowsByKeys(path.join(sourceRoot, "types.jsonl"), objectTypeIDs);
  const groupIDs = new Set([...typesByID.values()].map((type) => toInt(type && type.groupID, 0)));
  const groupsByID = await findRowsByKeys(path.join(sourceRoot, "groups.jsonl"), groupIDs);
  const categoryIDs = new Set([...groupsByID.values()].map((group) => toInt(group && group.categoryID, 0)));
  const categoriesByID = await findRowsByKeys(path.join(sourceRoot, "categories.jsonl"), categoryIDs);
  const archetypesByID = await findRowsByKeys(path.join(sourceRoot, "archetypes.jsonl"), archetypeIDs);
  const localizationByID = await findRowsByKeys(
    path.join(sourceRoot, "localization_fsd_en-us.jsonl"),
    localizationIDs,
  );
  return {
    dungeonsByID,
    asteroidCountsByDungeonID,
    oreTypesByDungeonID,
    typesByID,
    groupsByID,
    categoriesByID,
    archetypesByID,
    localizationByID,
  };
}

function compileOreDungeon(dungeonID, inputs) {
  const dungeon = inputs.dungeonsByID.get(dungeonID);
  if (!dungeon) {
    throw new Error(`Missing dungeon input for ${dungeonID}`);
  }
  if (toInt(dungeon.archetypeID, 0) !== ORE_ANOMALY_ARCHETYPE_ID) {
    throw new Error(`Dungeon ${dungeonID} is not an ore anomaly (archetype ${ORE_ANOMALY_ARCHETYPE_ID})`);
  }
  const sourceObjects = flattenDungeonObjects(dungeon);
  const entryObject = sourceObjects.find((object) => (
    toInt(object && object.objectID, 0) === toInt(dungeon && dungeon.entryObjectID, 0)
  ));
  if (!entryObject) {
    throw new Error(`Dungeon ${dungeonID} entry object ${dungeon.entryObjectID} was not found`);
  }
  const entryRoom = dungeon.rooms && dungeon.rooms[String(entryObject.roomID)];
  if (!entryRoom) {
    throw new Error(`Dungeon ${dungeonID} entry room ${entryObject.roomID} was not found`);
  }
  const entryRoomGrid = [entryRoom.x, entryRoom.y, entryRoom.z];
  const objectsByRoom = new Map();
  const compiledObjects = sourceObjects.map((object) => {
    const typeID = toInt(object && object.typeID, 0);
    const type = inputs.typesByID.get(typeID);
    if (!type) {
      throw new Error(`Dungeon ${dungeonID} object ${object.objectID} type ${typeID} has no type row`);
    }
    const groupID = toInt(type && type.groupID, 0);
    const group = inputs.groupsByID.get(groupID);
    if (!group) {
      throw new Error(`Dungeon ${dungeonID} object ${object.objectID} group ${groupID} has no group row`);
    }
    const room = dungeon.rooms && dungeon.rooms[String(object.roomID)];
    if (!room) {
      throw new Error(`Dungeon ${dungeonID} object ${object.objectID} room ${object.roomID} has no room row`);
    }
    const compiled = buildClientObject(
      object,
      type,
      group,
      entryObject,
      [room.x, room.y, room.z],
      entryRoomGrid,
    );
    if (!objectsByRoom.has(compiled.roomID)) {
      objectsByRoom.set(compiled.roomID, []);
    }
    objectsByRoom.get(compiled.roomID).push(compiled);
    return compiled;
  });
  const miningRocks = compiledObjects.filter((object) => object.role === "mining_rock").map(buildMiningRock);
  const environmentProps = compiledObjects.filter((object) => object.role === "environment").map(buildEnvironmentProp);
  const controllers = compiledObjects.filter((object) => object.role === "controller");
  const rooms = sortNumericObjectEntries(dungeon.rooms)
    .map(([roomID, room]) => buildRoomRecord(roomID, room, entryObject, objectsByRoom));
  const nameRecord = inputs.localizationByID.get(toInt(dungeon.dungeonNameID, 0));
  const resolvedName = String(nameRecord && nameRecord.text || `Client Dungeon ${dungeonID}`);
  const oreTypesRow = inputs.oreTypesByDungeonID.get(dungeonID);
  const oreTypeIDs = Array.isArray(oreTypesRow && oreTypesRow.value)
    ? oreTypesRow.value.map((entry) => toInt(entry, 0)).filter(Boolean).sort((a, b) => a - b)
    : [...new Set(miningRocks.map((rock) => rock.typeID))].sort((a, b) => a - b);
  const entryCompiled = compiledObjects.find((object) => object.role === "entry");
  const template = {
    templateID: `client-dungeon:${dungeonID}`,
    source: "client",
    sourcePriority: 100,
    siteFamily: "ore",
    siteKind: "anomaly",
    siteOrigin: "client_dungeon",
    sourceDungeonID: dungeonID,
    resolvedName,
    archetypeID: toInt(dungeon.archetypeID, 0),
    dungeonNameID: toInt(dungeon.dungeonNameID, 0),
    difficulty: Math.max(1, toInt(dungeon.difficulty, 1)),
    entryObjectTypeID: toInt(dungeon.entryTypeID, toInt(entryObject.typeID, 0)),
    entryRoomKey: `room:${entryObject.roomID}`,
    rooms: rooms.map((room) => ({
      roomKey: room.roomKey,
      roomID: room.roomID,
      label: room.label,
      shortName: room.shortName,
      grid: room.grid,
      position: room.position,
      stage: room.initialState === "active" ? "entry" : "room",
      initialState: room.initialState,
      source: room.source,
    })),
    resourceComposition: {
      oreTypeIDs,
      gasTypeIDs: [],
      iceTypeIDs: [],
      hasAnyResources: miningRocks.length > 0,
    },
    populationHints: {
      source: "client_static_3475087",
      siteFamily: "ore",
      siteKind: "anomaly",
      safeFromNpc: true,
      miningRocks,
      environmentProps,
      controllers,
      resources: {
        oreTypeIDs,
        gasTypeIDs: [],
        iceTypeIDs: [],
      },
      exactContentCaps: {
        environmentProps: environmentProps.length,
      },
      completion: {
        objectiveMode: "deplete_all_mining_rocks",
      },
    },
    siteSceneProfile: {
      source: "client_static_3475087",
      roomProfiles: rooms.map((room) => ({
        roomKey: room.roomKey,
        roomID: room.roomID,
        label: room.label,
        source: room.source,
        position: room.position,
        initialState: room.initialState,
      })),
      gateProfiles: [],
      structureProfiles: [],
    },
    clientDungeonContent: {
      source: "client_static_3475087",
      clientBuild: CLIENT_BUILD,
      dungeonID,
      entryObjectID: toInt(dungeon.entryObjectID, 0),
      entryObject: entryCompiled,
      useDefaultSpaceMusic: toInt(dungeon.useDefaultSpaceMusic, 0),
      rooms,
      objects: compiledObjects,
      controllers,
    },
    provenance: {
      kind: "client_static",
      clientBuild: CLIENT_BUILD,
      geometry: "exact",
      resourceObjects: "exact",
      quantities: "exact_dunRadius",
    },
  };
  const expectedCounts = normalizeExpectedAsteroidCounts(
    inputs.asteroidCountsByDungeonID.get(dungeonID),
  );
  const audit = auditCompiledTemplate(template, expectedCounts, oreTypeIDs);
  if (!audit.valid) {
    throw new Error(`Dungeon ${dungeonID} failed compile audit: ${audit.errors.join("; ")}`);
  }
  template.clientDungeonContent.audit = audit;
  return template;
}

async function compileOrePack(options = {}) {
  const sourceRoot = requireSourceRoot(options.sourceRoot);
  const dungeonIDs = [...new Set((options.dungeonIDs || [12982])
    .map((entry) => toInt(entry, 0))
    .filter((entry) => entry > 0))]
    .sort((a, b) => a - b);
  if (dungeonIDs.length <= 0) {
    throw new Error("At least one dungeon ID is required");
  }
  const inputs = await loadCompilationInputs(sourceRoot, dungeonIDs);
  const templatesByID = {};
  const auditsByTemplateID = {};
  for (const dungeonID of dungeonIDs) {
    const template = compileOreDungeon(dungeonID, inputs);
    templatesByID[template.templateID] = template;
    auditsByTemplateID[template.templateID] = template.clientDungeonContent.audit;
  }
  return {
    version: 1,
    schema: "evejs.dungeon-client-content.v1",
    source: await buildSourceManifest(sourceRoot, options),
    counts: {
      templateCount: Object.keys(templatesByID).length,
      sourceObjectCount: Object.values(auditsByTemplateID)
        .reduce((sum, audit) => sum + toInt(audit.sourceObjectCount, 0), 0),
      miningRockCount: Object.values(auditsByTemplateID)
        .reduce((sum, audit) => sum + toInt(audit.miningRockCount, 0), 0),
      environmentPropCount: Object.values(auditsByTemplateID)
        .reduce((sum, audit) => sum + toInt(audit.environmentPropCount, 0), 0),
      controllerCount: Object.values(auditsByTemplateID)
        .reduce((sum, audit) => sum + toInt(audit.controllerCount, 0), 0),
      authoredQuantity: Object.values(auditsByTemplateID)
        .reduce((sum, audit) => sum + toInt(audit.authoredQuantity, 0), 0),
    },
    auditsByTemplateID,
    templatesByID,
  };
}

function auditPack(pack) {
  const errors = [];
  if (!pack || pack.schema !== "evejs.dungeon-client-content.v1") {
    errors.push("unsupported or missing client-content schema");
  }
  if (!SUPPORTED_CLIENT_BUILDS.includes(toInt(pack && pack.source && pack.source.clientBuild, 0))) {
    errors.push(`expected client build ${SUPPORTED_CLIENT_BUILDS.join(" or ")}`);
  }
  const templates = Object.values(pack && pack.templatesByID || {});
  if (templates.length !== toInt(pack && pack.counts && pack.counts.templateCount, -1)) {
    errors.push("template count does not match pack counts");
  }
  for (const template of templates) {
    const storedAudit = template && template.clientDungeonContent && template.clientDungeonContent.audit;
    if (!storedAudit || storedAudit.valid !== true) {
      errors.push(`${template && template.templateID || "unknown"} has no valid compile audit`);
    }
  }
  return {
    valid: errors.length === 0,
    errors,
    counts: pack && pack.counts || {},
  };
}

async function installPack() {
  throw new Error("Direct dungeon table installation is retired. Stop EveJS and regenerate base tables with tools\\DatabaseCreator\\CreateDatabase.bat /force (Docker: maintenance refresh-static-data --force). For optional compiled encounters, build an immutable content pack and install it with tools/ContentPacks/index.js; do not copy overlays into generated tables.");
}

async function writeJson(filePath, value) {
  const resolved = assertOutsideSourceStore(filePath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  fs.writeFileSync(resolved, `${JSON.stringify(value, null, 2)}\n`, "utf8");
  return resolved;
}

async function writeFixture(options = {}) {
  const sourceRoot = requireSourceRoot(options.sourceRoot);
  const dungeonIDs = [...new Set((options.dungeonIDs || [12982]).map((entry) => toInt(entry, 0)))];
  const inputs = await loadCompilationInputs(sourceRoot, dungeonIDs);
  const outputRoot = path.resolve(options.outputRoot);
  fs.mkdirSync(outputRoot, { recursive: true });
  const rowsByFile = {
    "dungeons.jsonl": [...inputs.dungeonsByID.values()],
    "asteroidcountbytypeidroomiddungeonid.jsonl": [...inputs.asteroidCountsByDungeonID.values()],
    "oretypesbydungeonid.jsonl": [...inputs.oreTypesByDungeonID.values()],
    "types.jsonl": [...inputs.typesByID.values()],
    "groups.jsonl": [...inputs.groupsByID.values()],
    "categories.jsonl": [...inputs.categoriesByID.values()],
    "archetypes.jsonl": [...inputs.archetypesByID.values()],
    "localization_fsd_en-us.jsonl": [...inputs.localizationByID.values()],
  };
  for (const fileName of REQUIRED_FILES) {
    const rows = rowsByFile[fileName] || [];
    const body = rows
      .sort((left, right) => numericKey(left) - numericKey(right))
      .map((row) => JSON.stringify(row))
      .join("\n");
    fs.writeFileSync(path.join(outputRoot, fileName), body ? `${body}\n` : "", "utf8");
  }
  const manifest = {
    version: 1,
    sourceClientBuild: CLIENT_BUILD,
    dungeonIDs,
    sourceRootFiles: await buildSourceManifest(sourceRoot, options),
    fixtureFiles: await buildSourceManifest(outputRoot, options),
  };
  await writeJson(path.join(outputRoot, "fixture-manifest.json"), manifest);
  return manifest;
}

module.exports = {
  ASTEROID_CATEGORY_ID,
  CLIENT_BUILD,
  ORE_ANOMALY_ARCHETYPE_ID,
  REQUIRED_FILES,
  ROOM_GRID_SCALE_METERS,
  auditPack,
  buildSourceManifest,
  compileOrePack,
  findDungeonRows,
  findRowsByKeys,
  flattenDungeonObjects,
  hashFile,
  installPack,
  normalizeExpectedAsteroidCounts,
  positionArray,
  positionObject,
  requireSourceRoot,
  rotationArray,
  scanJsonl,
  sortNumericObjectEntries,
  subtractPositions,
  toInt,
  toNumber,
  writeFixture,
  writeJson,
};
