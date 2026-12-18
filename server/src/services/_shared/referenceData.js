"use strict";

const pinnedAttributeBounds = require("../../common/dogmaAttributeBounds");

const {
  toFiniteNumber,
  toInt,
} = require("../../common/numbers");

const path = require("path");

const log = require(path.join(__dirname, "../../utils/logger"));
const {
  readStaticJsonTable,
  staticJsonTablePath,
} = require(path.join(__dirname, "staticJsonTableReader"));
const {
  forgetSharedStaticTable,
  isSharedStaticTable,
  offerSharedStaticTable,
  takeSharedStaticTable,
} = require(path.join(__dirname, "staticTableShare"));

const TABLE = Object.freeze({
  ITEM_TYPES: "itemTypes",
  CLIENT_TYPE_LISTS: "clientTypeLists",
  CLIENT_SHIP_LINK_COMPONENTS: "clientShipLinkComponents",
  CLIENT_MICRO_JUMP_COMPONENTS: "clientMicroJumpComponents",
  CLIENT_TOW_COMPONENTS: "clientTowComponents",
  CLIENT_JUMP_BRIDGE_COMPONENTS: "clientJumpBridgeComponents",
  CLIENT_PVP_FILAMENTS: "clientPvpFilaments",
  ACADEMY_SHIP_AUTHORITY: "academyShipAuthority",
  CLIENT_ENTITY_STANDINGS: "clientEntityStandings",
  MAP_TAGS_AUTHORITY: "mapTagsAuthority",
  FIGHTER_ABILITIES: "fighterAbilities",
  DYNAMIC_ITEM_ATTRIBUTES: "dynamicItemAttributes",
  TYPE_DOGMA: "typeDogma",
  SHIP_TYPES: "shipTypes",
  SHIP_SKIN_COMPONENT_AUTHORITY: "shipSkinComponentAuthority",
  SHIP_SKIN_SEQUENCING_AUTHORITY: "shipSkinSequencingAuthority",
  SHIP_SKIN_MARKET_AUTHORITY: "shipSkinMarketAuthority",
  SHIP_SKIN_COMPONENT_LISTING_AUTHORITY: "shipSkinComponentListingAuthority",
  SHIP_SKIN_STORE_AUTHORITY: "shipSkinStoreAuthority",
  SHIP_DOGMA_ATTRIBUTES: "shipDogmaAttributes",
  SKILL_TYPES: "skillTypes",
  SOVEREIGNTY_STATIC: "sovereigntyStatic",
  PLANET_SCHEMATICS: "planetSchematics",
  CHARACTER_CREATION_RACES: "characterCreationRaces",
  CHARACTER_CREATION_BLOODLINES: "characterCreationBloodlines",
  CHARACTER_CREATION_SCHOOLS: "characterCreationSchools",
  SOLAR_SYSTEMS: "solarSystems",
  STATIONS: "stations",
  STATION_TYPES: "stationTypes",
  STARGATE_TYPES: "stargateTypes",
  CELESTIALS: "celestials",
  MOON_MINING_POINTS: "moonMiningPoints",
  CERTIFICATES: "certificates",
  NPC_OWNER_DIRECTORY: "npcOwnerDirectory",
  WRECK_GRAPHIC_PROFILES: "wreckGraphicProfiles",
  MAP_NAMES: "mapNames",
  ASTEROID_BELTS: "asteroidBelts",
  ASTEROID_FIELD_STYLES: "asteroidFieldStyles",
  STARGATES: "stargates",
  MOVEMENT_ATTRIBUTES: "movementAttributes",
  EXPLORATION_AUTHORITY: "explorationAuthority",
  EXPLORATION_WORMHOLE_STATIC: "explorationWormholeStatic",
  DUNGEON_AUTHORITY: "dungeonAuthority",
  DUNGEON_CLIENT_CONTENT: "dungeonClientContent",
  AGENT_AUTHORITY: "agentAuthority",
  MISSION_AUTHORITY: "missionAuthority",
  NPC_STANDINGS_AUTHORITY: "npcStandingsAuthority",
  STATION_STANDINGS_RESTRICTIONS: "stationStandingsRestrictions",
});

const ROW_KEY = Object.freeze({
  [TABLE.ITEM_TYPES]: "types",
  [TABLE.CLIENT_TYPE_LISTS]: "typeLists",
  [TABLE.CLIENT_SHIP_LINK_COMPONENTS]: "types",
  [TABLE.CLIENT_MICRO_JUMP_COMPONENTS]: "types",
  [TABLE.CLIENT_TOW_COMPONENTS]: "types",
  [TABLE.CLIENT_JUMP_BRIDGE_COMPONENTS]: "types",
  [TABLE.ACADEMY_SHIP_AUTHORITY]: "offers",
  [TABLE.CLIENT_ENTITY_STANDINGS]: "types",
  [TABLE.SHIP_TYPES]: "ships",
  [TABLE.SKILL_TYPES]: "skills",
  [TABLE.CERTIFICATES]: "certificates",
  [TABLE.CHARACTER_CREATION_RACES]: "races",
  [TABLE.CHARACTER_CREATION_BLOODLINES]: "bloodlines",
  [TABLE.CHARACTER_CREATION_SCHOOLS]: "schools",
  [TABLE.SOLAR_SYSTEMS]: "solarSystems",
  [TABLE.STATIONS]: "stations",
  [TABLE.STATION_TYPES]: "stationTypes",
  [TABLE.STARGATE_TYPES]: "stargateTypes",
  [TABLE.CELESTIALS]: "celestials",
  [TABLE.MOON_MINING_POINTS]: "points",
  [TABLE.ASTEROID_BELTS]: "belts",
  [TABLE.ASTEROID_FIELD_STYLES]: "fieldStyles",
  [TABLE.STARGATES]: "stargates",
  [TABLE.PLANET_SCHEMATICS]: "schematics",
  [TABLE.MOVEMENT_ATTRIBUTES]: "attributes",
  [TABLE.EXPLORATION_WORMHOLE_STATIC]: "systems",
});

const cache = new Map();

function localName(value, fallback = "") {
  if (typeof value === "string") {
    return value;
  }
  if (value && typeof value === "object") {
    if (typeof value.en === "string") {
      return value.en;
    }
    const first = Object.values(value).find((candidate) => typeof candidate === "string");
    if (first) {
      return first;
    }
  }
  return fallback;
}

function nullableDogmaInt(row, key) {
  return row && row[key] != null ? toInt(row[key], 0) : null;
}

function normalizeDogmaModifier(row) {
  const record = {};
  if (row && row.domain != null) {
    record.domain = String(row.domain);
  }
  if (row && row.modifiedAttributeID != null) {
    record.modifiedAttributeID = toInt(row.modifiedAttributeID, 0);
  }
  if (row && row.operation != null) {
    record.operation = toInt(row.operation, 0);
  }
  if (row && row.modifyingAttributeID != null) {
    record.modifyingAttributeID = toInt(row.modifyingAttributeID, 0);
  }
  if (row && row.func != null) {
    record.func = String(row.func);
  }
  if (row && row.groupID != null) {
    record.groupID = toInt(row.groupID, 0);
  }
  if (row && row.skillTypeID != null) {
    record.skillTypeID = toInt(row.skillTypeID, 0);
  }
  if (row && row.effectID != null) {
    record.effectID = toInt(row.effectID, 0);
  }
  return record;
}

function normalizeDogmaAttributeType(row) {
  if (!row || typeof row !== "object") {
    return null;
  }
  const attributeID = toInt(row.attributeID ?? row._key, 0);
  if (attributeID <= 0) {
    return null;
  }
  return {
    attributeID,
    attributeName: localName(row.attributeName ?? row.displayName, row.name || ""),
    description: localName(row.description),
    iconID: row.iconID == null ? null : toInt(row.iconID, 0),
    defaultValue: toFiniteNumber(row.defaultValue, 0),
    published: row.published === true,
    displayName: localName(row.displayName),
    unitID: row.unitID == null ? null : toInt(row.unitID, 0),
    stackable: row.stackable === true,
    highIsGood: row.highIsGood === true,
    categoryID: toInt(row.categoryID ?? row.attributeCategoryID, 0),
    name: row.name || "",
    dataType: toInt(row.dataType, 0),
    displayWhenZero: row.displayWhenZero === true,
    maxAttributeID: row.maxAttributeID == null
      ? (pinnedAttributeBounds.maximum[attributeID] ?? null) : toInt(row.maxAttributeID, 0),
    minAttributeID: row.minAttributeID == null ? (pinnedAttributeBounds.minimum[attributeID] ?? null) : toInt(row.minAttributeID, 0),
    chargeRechargeTimeID: row.chargeRechargeTimeID == null ? null : toInt(row.chargeRechargeTimeID, 0),
  };
}

// The current SDE models the Warp Core Stabilizer benefit as a one-shot active
// effect, but the legacy client used by this shard only exposes the module as
// passive. Keep the override name-scoped: the effect GUID is shared by modules
// such as Assault Damage Controls that must remain activatable.
const EFFECT_CATEGORY_OVERRIDES_BY_NAME = new Map([
  ["warpcorestabilizeractive", 4],
]);

function resolveEffectCategoryID(row) {
  const stockCategoryID = toInt(row && row.effectCategoryID, 0);
  const override = EFFECT_CATEGORY_OVERRIDES_BY_NAME.get(
    String(row && row.name || "").trim().toLowerCase(),
  );
  return override === undefined ? stockCategoryID : override;
}

function normalizeDogmaEffectType(row) {
  if (!row || typeof row !== "object") {
    return null;
  }
  const effectID = toInt(row.effectID ?? row._key, 0);
  if (effectID <= 0) {
    return null;
  }
  return {
    effectID,
    name: row.name || "",
    displayName: localName(row.displayName),
    description: localName(row.description),
    guid: row.guid || "",
    effectCategoryID: resolveEffectCategoryID(row),
    iconID: nullableDogmaInt(row, "iconID"),
    dischargeAttributeID: nullableDogmaInt(row, "dischargeAttributeID"),
    durationAttributeID: nullableDogmaInt(row, "durationAttributeID"),
    distribution: nullableDogmaInt(row, "distribution"),
    rangeAttributeID: nullableDogmaInt(row, "rangeAttributeID"),
    falloffAttributeID: nullableDogmaInt(row, "falloffAttributeID"),
    trackingSpeedAttributeID: nullableDogmaInt(row, "trackingSpeedAttributeID"),
    resistanceAttributeID: nullableDogmaInt(row, "resistanceAttributeID"),
    fittingUsageChanceAttributeID: nullableDogmaInt(row, "fittingUsageChanceAttributeID"),
    npcUsageChanceAttributeID: nullableDogmaInt(row, "npcUsageChanceAttributeID"),
    npcActivationChanceAttributeID: nullableDogmaInt(row, "npcActivationChanceAttributeID"),
    published: row.published === true,
    isOffensive: row.isOffensive === true,
    isAssistance: row.isAssistance === true,
    isWarpSafe: row.isWarpSafe === true,
    disallowAutoRepeat: row.disallowAutoRepeat === true,
    electronicChance: row.electronicChance === true,
    propulsionChance: row.propulsionChance === true,
    rangeChance: row.rangeChance === true,
    modifierInfo: (Array.isArray(row.modifierInfo) ? row.modifierInfo : [])
      .map(normalizeDogmaModifier),
  };
}

function normalizeDogmaAttributeValue(value) {
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : value;
}

function normalizeTypeDogmaRecord(rawRecord, fallbackTypeID) {
  if (!rawRecord || typeof rawRecord !== "object") {
    return null;
  }

  const typeID = toInt(rawRecord.typeID ?? rawRecord._key ?? fallbackTypeID, 0);
  if (typeID <= 0) {
    return null;
  }

  // This runs once per type in the whole dogma table, which is tens of thousands
  // of records with a few dozen attributes each -- so the intermediate arrays are
  // the cost rather than the work. Object.entries() built a two-element array per
  // attribute, .map().filter() built two arrays per effect list, and
  // Object.keys().length built one more array per record only to read its length.
  // The loops below write the same keys and the same coercions and allocate none
  // of that.
  const attributes = {};
  let attributeCount = 0;
  const rawAttributes = rawRecord.attributes;
  if (rawAttributes && typeof rawAttributes === "object") {
    const attributeKeys = Object.keys(rawAttributes);
    for (let index = 0; index < attributeKeys.length; index += 1) {
      const attributeID = attributeKeys[index];
      const numericAttributeID = toInt(attributeID, 0);
      if (numericAttributeID > 0) {
        const key = String(numericAttributeID);
        // Counted on first write rather than by Object.keys(attributes).length at
        // the end, which allocated a whole key array per record to read one
        // number. Two raw keys can normalize to one -- "7" and "07" -- and the
        // count has to stay the size of the object, not the number of writes.
        if (!Object.hasOwn(attributes, key)) {
          attributeCount += 1;
        }
        attributes[key] = normalizeDogmaAttributeValue(rawAttributes[attributeID]);
      }
    }
  } else if (Array.isArray(rawRecord.dogmaAttributes)) {
    for (const entry of rawRecord.dogmaAttributes) {
      const attributeID = toInt(entry && entry.attributeID, 0);
      if (attributeID > 0) {
        const key = String(attributeID);
        if (!Object.hasOwn(attributes, key)) {
          attributeCount += 1;
        }
        attributes[key] = normalizeDogmaAttributeValue(entry.value);
      }
    }
  }

  const normalizedEffects = [];
  if (Array.isArray(rawRecord.effects)) {
    for (const effectID of rawRecord.effects) {
      const numericEffectID = toInt(effectID, 0);
      if (numericEffectID > 0) {
        normalizedEffects.push(numericEffectID);
      }
    }
  } else if (Array.isArray(rawRecord.dogmaEffects)) {
    for (const entry of rawRecord.dogmaEffects) {
      const numericEffectID = toInt(entry && entry.effectID, 0);
      if (numericEffectID > 0) {
        normalizedEffects.push(numericEffectID);
      }
    }
  }

  return {
    ...rawRecord,
    typeID,
    typeName: rawRecord.typeName || rawRecord.name || "",
    attributeCount,
    effectCount: normalizedEffects.length,
    attributes,
    effects: normalizedEffects,
  };
}

function normalizeTypeDogmaPayload(payload) {
  const normalizedAttributeTypes = {};
  for (const [attributeID, row] of Object.entries(payload.attributeTypesByID || {})) {
    const record = normalizeDogmaAttributeType(row);
    if (record) {
      normalizedAttributeTypes[String(record.attributeID || attributeID)] = record;
    }
  }

  const normalizedEffectTypes = {};
  for (const [effectID, row] of Object.entries(payload.effectTypesByID || {})) {
    const record = normalizeDogmaEffectType(row);
    if (record) {
      normalizedEffectTypes[String(record.effectID || effectID)] = record;
    }
  }

  // **The per-type half is built on first read, not here.** The two dictionaries above are a few
  // thousand rows between them; `typesByTypeID` is tens of thousands of records with a few dozen
  // attributes each, and normalizing it was measured on 2026-09-07 at ~230 ms of the ~350 ms this
  // function costs, garbage collection included.
  //
  // That mattered because of who asks. `liveFittingState.js` resolves about fifty attribute IDs by
  // name at module scope, which needs `attributeTypesByID` and nothing else -- and it is on the
  // require path of roughly twenty test files, of the doctrine catalogs, and of the server's own
  // boot. Every one of them paid the full type table to read a name index. Deferring it makes a
  // caller that never looks up a type's dogma pay for the half it uses.
  //
  // The laziness is invisible: both accessors overwrite themselves with the built value on first
  // read, so the second read is an ordinary property lookup and a caller that mutates what it gets
  // back -- a test installing a fixture, say -- mutates the cached object as it always did.
  let normalizedTypes = null;
  let totalAttributes = 0;
  let totalEffects = 0;

  // **Only these two pieces of the raw payload may outlive this function's return, and the raw
  // type table is dropped the moment the normalized one exists.** The closures below used to
  // capture `payload` itself, so the 26,724 parsed raw records stayed reachable from the cache
  // for the life of the process next to the 26,724 normalized ones built from them (the
  // `...rawRecord` spread copies fields, not the record). Holding the table in a local that is
  // nulled after the build, and the counts in another, lets the raw records go to the collector.
  let rawTypes = payload.typesByTypeID;
  const rawCounts = payload.counts;

  function buildNormalizedTypes() {
    if (normalizedTypes) {
      return normalizedTypes;
    }
    const built = {};
    for (const [typeID, row] of Object.entries(rawTypes || {})) {
      const record = normalizeTypeDogmaRecord(row, typeID);
      if (!record) {
        continue;
      }
      built[String(record.typeID)] = record;
      totalAttributes += record.attributeCount;
      totalEffects += record.effectCount;
    }
    normalizedTypes = built;
    rawTypes = null;
    return normalizedTypes;
  }

  const normalized = {
    ...payload,
    attributeTypesByID: normalizedAttributeTypes,
    effectTypesByID: normalizedEffectTypes,
  };

  // Both are `enumerable`, so spreading or `Object.keys`-ing the payload behaves exactly as it did
  // when these were plain properties -- at the cost of building the types, which is the honest
  // answer for a caller that asked for everything.
  const defineLazy = (key, build) => {
    Object.defineProperty(normalized, key, {
      enumerable: true,
      configurable: true,
      get() {
        const value = build();
        Object.defineProperty(normalized, key, {
          value,
          enumerable: true,
          configurable: true,
          writable: true,
        });
        return value;
      },
    });
  };

  defineLazy("typesByTypeID", buildNormalizedTypes);
  defineLazy("counts", () => {
    // The totals are a by-product of the type loop, so reading the counts builds the types. That
    // is the whole cost this defers, and asking for a count of them is asking for them.
    const types = buildNormalizedTypes();
    return {
      ...(rawCounts || {}),
      types: Object.keys(types).length,
      attributeTypes: Object.keys(normalizedAttributeTypes).length,
      effectTypes: Object.keys(normalizedEffectTypes).length,
      totalAttributes,
      totalEffects,
    };
  });

  return normalized;
}

function normalizePayload(tableName, payload) {
  if (!payload || typeof payload !== "object") {
    return {};
  }

  if (tableName === TABLE.TYPE_DOGMA) {
    return normalizeTypeDogmaPayload(payload);
  }

  return payload;
}

// The game store preloads the static tables from the same data dir. When it is
// already loaded in this process, read its parsed copy instead of parsing the
// file a second time (celestials alone is about 250 MB). Without a loaded game
// store (tools, unit tests) the file is read as before. clearReferenceCache is
// the signal that a table may have changed on disk, so a cleared table is read
// from its file from then on.
const GAME_STORE_MODULE_PATH = require.resolve(path.join(__dirname, "../../gameStore"));
const tablesClearedSinceLoad = new Set();
let allTablesClearedSinceLoad = false;

function readStaticTableFromLoadedGameStore(tableName) {
  if (allTablesClearedSinceLoad || tablesClearedSinceLoad.has(tableName)) {
    return null;
  }
  const loaded = require.cache[GAME_STORE_MODULE_PATH];
  const store = loaded && loaded.exports;
  if (
    !store ||
    typeof store.read !== "function" ||
    typeof store.tableExists !== "function" ||
    !store.tableExists(tableName)
  ) {
    return null;
  }
  const result = store.read(tableName, "/");
  return result && result.success && result.data && typeof result.data === "object"
    ? { success: true, data: result.data }
    : null;
}

// The data.json this table is read from, for the tables staticTableShare.js lets the gameStore
// cache and this one hold a single parsed copy of; null for every other table.
function sharedTablePath(tableName) {
  return isSharedStaticTable(tableName) ? staticJsonTablePath(tableName) : null;
}

function readStaticTable(tableName) {
  if (cache.has(tableName)) {
    return cache.get(tableName);
  }

  // The gameStore cache may have parsed this file already (it preloads every table at boot).
  const sharedPath = sharedTablePath(tableName);
  const shared = takeSharedStaticTable(tableName, sharedPath);
  if (shared !== undefined) {
    cache.set(tableName, shared);
    return shared;
  }

  const result = readStaticTableFromLoadedGameStore(tableName) || readStaticJsonTable(tableName);
  if (!result.success && result.error && result.error.code === "ENOENT") {
    log.info(
      `[ReferenceData] Static table ${tableName} not available; using empty fallback`,
    );
    const fallback = {};
    cache.set(tableName, fallback);
    return fallback;
  }

  if (!result.success) {
    log.warn(
      `[ReferenceData] Failed to load table ${tableName}: ` +
        `${result.error && result.error.message || "READ_ERROR"}`,
    );
    const fallback = {};
    cache.set(tableName, fallback);
    return fallback;
  }

  const payload = normalizePayload(tableName, result.data);
  cache.set(tableName, payload);
  offerSharedStaticTable(tableName, sharedPath, payload);
  return payload;
}

function readStaticRows(tableName) {
  const payload = readStaticTable(tableName);
  const rowKey = ROW_KEY[tableName];
  if (!rowKey) {
    return [];
  }

  const rows = payload[rowKey];
  if (Array.isArray(rows)) {
    return rows;
  }
  if (rows && typeof rows === "object") {
    return Object.entries(rows).map(([key, value]) => (
      value && typeof value === "object"
        ? { _key: key, ...value }
        : { _key: key, value }
    ));
  }
  return [];
}

function clearReferenceCache(tableNames = null) {
  // A cleared table is read from disk again, so the shared parse of it must go too or the next
  // read would be handed it back.
  if (!tableNames) {
    for (const tableName of cache.keys()) {
      forgetSharedStaticTable(tableName, sharedTablePath(tableName));
    }
    cache.clear();
    allTablesClearedSinceLoad = true;
    return;
  }

  const targets = Array.isArray(tableNames) ? tableNames : [tableNames];
  for (const tableName of targets) {
    forgetSharedStaticTable(tableName, sharedTablePath(tableName));
    cache.delete(tableName);
    tablesClearedSinceLoad.add(tableName);
  }
}

module.exports = {
  TABLE,
  readStaticTable,
  readStaticRows,
  clearReferenceCache,
};
