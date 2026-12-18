"use strict";

const {
  toFiniteNumber,
} = require("../../common/numbers");

const path = require("path");

const log = require(path.join(__dirname, "../../utils/logger"));
const database = require(path.join(__dirname, "../../gameStore"));
const structureLocatorGeometry = require(path.join(
  __dirname,
  "../structure/structureLocatorGeometry",
));

const STATION_GRAPHIC_LOCATORS_TABLE = "stationGraphicLocators";

const GENERIC_UNDOCK_CATEGORY = "undockPoint";

let cachedLocatorProfiles = null;
let locatorLoadFailureLogged = false;

function toPositiveInt(value, fallback = 0) {
  const numeric = Math.trunc(Number(value) || 0);
  return numeric > 0 ? numeric : fallback;
}

const { DEFAULT_FORWARD, cloneVector, addVectors, scaleVector, magnitude, normalizeVector,
  normalizeRotation, rotateVectorByRotation } = require("./stationLocatorTransform");

function normalizeLocator(locator = {}) {
  return {
    category: String(locator.category || "").trim(),
    name: String(locator.name || "").trim(),
    position: cloneVector(locator.position),
    direction: normalizeVector(locator.direction, DEFAULT_FORWARD),
  };
}

function normalizeLocatorProfile(profile = {}) {
  const locators = Array.isArray(profile.directionalLocators)
    ? profile.directionalLocators.map((locator) => normalizeLocator(locator))
    : [];
  return {
    stationTypeID: toPositiveInt(profile.stationTypeID, 0),
    typeName: String(profile.typeName || "").trim(),
    graphicLocationID: toPositiveInt(profile.graphicLocationID, 0) || null,
    hasUndockLocators: profile.hasUndockLocators === true,
    directionalLocators: locators,
    locatorCategories: [...new Set(
      locators
        .map((locator) => locator.category)
        .filter((category) => category.length > 0),
    )],
  };
}

function loadLocatorProfiles() {
  if (cachedLocatorProfiles) {
    return cachedLocatorProfiles;
  }

  const byTypeID = new Map();
  try {
    const readResult = database.read(STATION_GRAPHIC_LOCATORS_TABLE, "/");
    if (!readResult.success) {
      throw new Error(readResult.errorMsg || "TABLE_READ_FAILED");
    }

    const payload =
      readResult.data && typeof readResult.data === "object"
        ? readResult.data
        : null;
    const rows = Array.isArray(payload && payload.locators)
      ? payload.locators
      : [];
    for (const row of rows) {
      const profile = normalizeLocatorProfile(row);
      if (profile.stationTypeID > 0) {
        byTypeID.set(profile.stationTypeID, profile);
      }
    }
  } catch (error) {
    if (!locatorLoadFailureLogged) {
      locatorLoadFailureLogged = true;
      log.warn(
        `[StationLocatorGeometry] Failed to load ${STATION_GRAPHIC_LOCATORS_TABLE}: ${error.message}`,
      );
    }
  }

  cachedLocatorProfiles = {
    byTypeID,
  };
  return cachedLocatorProfiles;
}

function getStationLocatorProfile(stationTypeID) {
  return loadLocatorProfiles().byTypeID.get(toPositiveInt(stationTypeID, 0)) || null;
}

function getLocatorCandidates(profile, shipTypeID) {
  if (!profile || !Array.isArray(profile.directionalLocators)) {
    return [];
  }

  const locators = profile.directionalLocators.filter((locator) =>
    String(locator.category || "").startsWith("undockPoint"),
  );
  if (locators.length === 0) {
    return [];
  }

  const requestedCategory = structureLocatorGeometry.getUndockCategoryByShipType(shipTypeID);
  const exactMatches = locators.filter(
    (locator) => locator.category === requestedCategory,
  );
  if (exactMatches.length > 0) {
    return exactMatches;
  }

  const genericMatches = locators.filter(
    (locator) => locator.category === GENERIC_UNDOCK_CATEGORY,
  );
  if (genericMatches.length > 0) {
    return genericMatches;
  }

  return locators;
}

function hashString(value) {
  const source = String(value || "");
  let hash = 2166136261;
  for (let index = 0; index < source.length; index += 1) {
    hash ^= source.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function selectLocator(candidates, options = {}) {
  if (!Array.isArray(candidates) || candidates.length === 0) {
    return null;
  }

  const selectionStrategy = String(options.selectionStrategy || "first").trim().toLowerCase();
  if (selectionStrategy === "random") {
    const randomValue =
      typeof options.random === "function" ? options.random() : Math.random();
    const randomIndex = Math.max(
      0,
      Math.min(
        candidates.length - 1,
        Math.floor(toFiniteNumber(randomValue, 0) * candidates.length),
      ),
    );
    return candidates[randomIndex];
  }

  if (selectionStrategy === "hash") {
    const key = options.selectionKey == null
      ? ""
      : String(options.selectionKey);
    const index = candidates.length > 0
      ? hashString(key) % candidates.length
      : 0;
    return candidates[index];
  }

  return candidates[0];
}

function buildStationLocatorTransform(station, _profile) {
  if (!station) {
    return null;
  }

  if (!Array.isArray(station.dunRotation) && !(station && station.dockPosition)) {
    return null;
  }

  const rotation = normalizeRotation(station.dunRotation);

  return {
    source: Array.isArray(station.dunRotation) ? "dunRotation" : "identityFallback",
    dunRotation: rotation,
    rotate(vector) {
      return rotateVectorByRotation(vector, rotation);
    },
  };
}

function buildStoredFallbackGeometry(station, options = {}) {
  const direction = normalizeVector(
    station && (station.dockOrientation || station.undockDirection),
    DEFAULT_FORWARD,
  );
  const basePosition = cloneVector(
    station && (station.dockPosition || station.undockPosition || station.position),
    station && station.position,
  );
  const extraUndockDistance = Math.max(
    0,
    toFiniteNumber(options.extraUndockDistance, 0),
  );

  return {
    source: "stored",
    profile: getStationLocatorProfile(station && station.stationTypeID),
    shipUndockCategory: structureLocatorGeometry.getUndockCategoryByShipType(
      options.shipTypeID,
    ),
    locatorCategory: null,
    locatorName: null,
    dockPosition: basePosition,
    dockOrientation: direction,
    undockDirection: direction,
    undockPosition: addVectors(
      basePosition,
      scaleVector(direction, extraUndockDistance),
    ),
    dunRotation: normalizeRotation(station && station.dunRotation),
  };
}

function buildStationDockingGeometry(station, options = {}) {
  const profile = getStationLocatorProfile(station && station.stationTypeID);
  const candidates = getLocatorCandidates(profile, options.shipTypeID);
  const locator = selectLocator(candidates, options);
  const transform = buildStationLocatorTransform(station, profile);

  if (
    !locator ||
    !transform
  ) {
    return {
      ...buildStoredFallbackGeometry(station, options),
      profile,
    };
  }

  const worldDirection = normalizeVector(
    transform.rotate(locator.direction),
    station && (station.dockOrientation || station.undockDirection || DEFAULT_FORWARD),
  );
  const worldPosition = addVectors(
    cloneVector(station && station.position),
    transform.rotate(locator.position),
  );
  const extraUndockDistance = Math.max(
    0,
    toFiniteNumber(options.extraUndockDistance, 0),
  );

  return {
    source: "authored",
    profile,
    shipUndockCategory: structureLocatorGeometry.getUndockCategoryByShipType(
      options.shipTypeID,
    ),
    locatorCategory: locator.category,
    locatorName: locator.name,
    dockPosition: worldPosition,
    dockOrientation: worldDirection,
    undockDirection: worldDirection,
    undockPosition: addVectors(
      worldPosition,
      scaleVector(worldDirection, extraUndockDistance),
    ),
    dunRotation: transform.dunRotation,
    placementSource: transform.source,
  };
}

function getStationDockPosition(station, options = {}) {
  return buildStationDockingGeometry(station, {
    ...options,
    selectionStrategy: options.selectionStrategy || "hash",
  }).dockPosition;
}

function buildStationUndockSpawnState(station, options = {}) {
  const geometry = buildStationDockingGeometry(station, {
    ...options,
    selectionStrategy: options.selectionStrategy || "random",
  });
  return {
    direction: geometry.undockDirection,
    position: geometry.undockPosition,
    source: geometry.source,
    locatorCategory: geometry.locatorCategory,
    locatorName: geometry.locatorName,
  };
}

function clearStationLocatorGeometryCache() {
  cachedLocatorProfiles = null;
  locatorLoadFailureLogged = false;
}

module.exports = {
  getStationLocatorProfile,
  buildStationDockingGeometry,
  getStationDockPosition,
  buildStationUndockSpawnState,
  clearStationLocatorGeometryCache,
  _testing: {
    cloneVector,
    addVectors,
    scaleVector,
    magnitude,
    normalizeVector,
    normalizeRotation,
    rotateVectorByRotation,
    buildStoredFallbackGeometry,
    getLocatorCandidates,
    selectLocator,
  },
};
