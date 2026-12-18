"use strict";

// b26 L5: GET /market/station and GET /player/market/station, mounted by server.js with one hook.
// The reader and its cost rules are marketBrowser.js; this half builds it once from the bridge's
// seams, names stations, items and (debug only) owners, and narrows the player answer to a fixed
// list of fields, so no owner, age, source or ID can reach the player page.

const path = require("path");
const { createMarketBrowser } = require(path.join(__dirname, "marketBrowser"));

let browser = null;

const toPositiveInt = (value) => {
  const number = Math.trunc(Number(value));
  return Number.isSafeInteger(number) && number > 0 ? number : 0;
};

// Same switch as the market orders reader: the operator Monitor may send debug data unless
// EVEJS_LU_MONITOR_MARKET_DEBUG says otherwise.
function debugAllowed() {
  const raw = String(process.env.EVEJS_LU_MONITOR_MARKET_DEBUG || "").trim().toLowerCase();
  return !["0", "false", "off", "no"].includes(raw);
}

function describeStationWith(seams) {
  return (stationID) => {
    const world = seams.worldData;
    const row = world && typeof world.getStationByID === "function" ? world.getStationByID(stationID) : null;
    if (!row) return null;
    const systemID = toPositiveInt(row.solarSystemID);
    const system = systemID && typeof world.getSolarSystemByID === "function" ? world.getSolarSystemByID(systemID) : null;
    const security = system && Number.isFinite(Number(system.security)) ? Number(system.security) : null;
    return { stationName: row.stationName ? String(row.stationName) : null, systemID,
      systemName: system && system.solarSystemName ? String(system.solarSystemName) : null, security,
      regionID: toPositiveInt(row.regionID) || toPositiveInt(system && system.regionID) };
  };
}

// #531 M3: the regions "All regions" asks about: every K-space region (below the wormhole range),
// listed once from the static map.
const WORMHOLE_REGION_MIN = 11_000_000;
let kspaceRegions = null;
function listRegionsWith(seams) {
  return () => {
    if (kspaceRegions) return kspaceRegions;
    const world = seams.worldData;
    const systems = world && typeof world.getSolarSystems === "function" ? world.getSolarSystems() || [] : [];
    const ids = new Set();
    for (const system of systems) {
      const regionID = toPositiveInt(system && system.regionID);
      if (regionID && regionID < WORMHOLE_REGION_MIN) ids.add(regionID);
    }
    if (ids.size) kspaceRegions = [...ids].sort((left, right) => left - right);
    return kspaceRegions || [];
  };
}

function browserFor(seams) {
  if (browser) return browser;
  // A client, or the module that exports it: take whichever has call().
  const seam = seams.marketDaemon || null;
  const daemon = seam && typeof seam.call === "function" ? seam
    : (seam && seam.marketDaemonClient && typeof seam.marketDaemonClient.call === "function" ? seam.marketDaemonClient : null);
  browser = createMarketBrowser({
    daemon,
    describeStation: describeStationWith(seams),
    typeName(typeID) {
      const record = seams.itemTypes && typeof seams.itemTypes.resolveItemByTypeID === "function"
        ? seams.itemTypes.resolveItemByTypeID(typeID) : null;
      return record && record.name ? String(record.name) : null;
    },
    // #531 polish: base price and packaged-or-plain volume for the item header card.
    typeFacts(typeID) {
      const record = seams.itemTypes && typeof seams.itemTypes.resolveItemByTypeID === "function"
        ? seams.itemTypes.resolveItemByTypeID(typeID) : null;
      if (!record) return null;
      const volume = Number.isFinite(Number(record.packagedVolume)) && Number(record.packagedVolume) > 0
        ? Number(record.packagedVolume) : Number(record.volume);
      return { basePrice: Number(record.basePrice), volume };
    },
    ownerName(ownerID) {
      const corporations = seams.corporations;
      const owner = corporations && typeof corporations.getOwnerLookupRecord === "function"
        ? corporations.getOwnerLookupRecord(ownerID) : null;
      if (owner && owner.ownerName) return String(owner.ownerName);
      const directory = seams.pilotDirectory;
      const pilot = directory && typeof directory.getPilotRecord === "function" ? directory.getPilotRecord(ownerID) : null;
      return pilot && pilot.characterName ? String(pilot.characterName) : null;
    },
    allowDebug: debugAllowed(),
    listRegions: listRegionsWith(seams),
    // #531 M4: read per call, so the switch applies without a Monitor restart.
    historyEnabled: () => Boolean(seams.config && seams.config.luMonitorMarketHistoryEnabled === true),
  });
  return browser;
}

const PLAYER_STATION_FIELDS = Object.freeze(["ok", "running", "needsStation", "reason", "serverTime",
  "stationID", "stationName", "systemID", "systemName", "security", "regionID", "truncated", "rowLimit",
  "counts", "ageMs", "cacheMs", "nextAfterTypeID", "afterTypeID", "searched"]);
const PLAYER_STATION_ROW_FIELDS = Object.freeze(["side", "typeID", "typeName", "price", "volumeLeft",
  "volumeEntered", "minVolume", "range", "npcShop", "seeded", "expiresAtMs"]);

// #531 M2: one item's book in one region; rows add where each order is.
const PLAYER_TYPE_FIELDS = Object.freeze(["ok", "running", "needsPick", "reason", "serverTime", "typeID", "typeName",
  "regionID", "counts", "ageMs", "cacheMs", "basePrice", "volume", "truncated", "rowLimit", "partial"]);
const PLAYER_TYPE_ROW_FIELDS = Object.freeze([...PLAYER_STATION_ROW_FIELDS, "stationID", "stationName", "systemID",
  "systemName", "security"]);

function pick(source, fields) {
  const picked = {};
  for (const field of fields) if (source && source[field] !== undefined) picked[field] = source[field];
  return picked;
}

/** The player answer: listed fields only, whatever the reader returned. */
function playerStationAnswer(answer = {}) {
  return { ...pick(answer, PLAYER_STATION_FIELDS), debug: false,
    sells: (answer.sells || []).map((row) => pick(row, PLAYER_STATION_ROW_FIELDS)),
    buys: (answer.buys || []).map((row) => pick(row, PLAYER_STATION_ROW_FIELDS)) };
}

// #531 polish item 5: the player pulse is built from field lists too, so a field added to the
// operator answer later cannot reach the player page.
const PLAYER_PULSE_FIELDS = Object.freeze(["ok", "running", "needsPick", "reason", "serverTime", "regionID", "ageMs",
  "cacheMs", "itemsTraded", "spreads", "stocked"]);
const PLAYER_PULSE_SPREAD_FIELDS = Object.freeze(["typeID", "typeName", "bestSell", "bestBuy", "spreadPercent",
  "sellQuantity", "buyQuantity"]);
const PLAYER_PULSE_STOCK_FIELDS = Object.freeze(["typeID", "typeName", "bestSell", "sellQuantity", "value"]);

/** The player pulse: listed fields only. */
function playerPulseAnswer(answer = {}) {
  const picked = pick(answer, PLAYER_PULSE_FIELDS);
  if (Array.isArray(answer.spreads)) picked.spreads = answer.spreads.map((row) => pick(row, PLAYER_PULSE_SPREAD_FIELDS));
  if (Array.isArray(answer.stocked)) picked.stocked = answer.stocked.map((row) => pick(row, PLAYER_PULSE_STOCK_FIELDS));
  return picked;
}

// #531 M3: the all-regions answer carries no owner data at all; the player gets the same fields.
const PLAYER_ALL_REGIONS_FIELDS = Object.freeze(["ok", "running", "needsPick", "reason", "serverTime", "typeID", "typeName",
  "ageMs", "cacheMs", "regionsAsked", "truncated", "best", "rows"]);

/** The player item book: listed fields only. */
function playerTypeAnswer(answer = {}) {
  return { ...pick(answer, PLAYER_TYPE_FIELDS), debug: false,
    sells: (answer.sells || []).map((row) => pick(row, PLAYER_TYPE_ROW_FIELDS)),
    buys: (answer.buys || []).map((row) => pick(row, PLAYER_TYPE_ROW_FIELDS)) };
}

// Monitor UI v1: the region's traded items, compact rows; the Monitor process filters and pages them.
const PLAYER_ITEMS_FIELDS = Object.freeze(["ok", "running", "needsPick", "reason", "serverTime", "regionID", "ageMs",
  "cacheMs", "rows"]);

async function answer(seams, route, url) {
  const query = new URL(String(url || "/"), "http://localhost").searchParams;
  const reader = browserFor(seams);
  if (route === "/player/market/items") return pick(await reader.itemsInRegion({ regionID: query.get("regionID") }), PLAYER_ITEMS_FIELDS);
  if (route === "/player/market/pulse") return playerPulseAnswer(await reader.pulse({ regionID: query.get("regionID") }));
  if (route === "/market/pulse") return reader.pulse({ regionID: query.get("regionID") });
  if (route === "/market/history" || route === "/player/market/history") {
    // No owner data in a daily history; both routes answer the same fields.
    return reader.history({ typeID: query.get("typeID") });
  }
  if (route === "/market/type/regions" || route === "/player/market/type/regions") {
    return pick(await reader.byTypeAllRegions({ typeID: query.get("typeID") }), PLAYER_ALL_REGIONS_FIELDS);
  }
  if (route === "/player/market/type") {
    // regionID=0 is the Market's "New Eden": every region at once.
    return playerTypeAnswer(await reader.byType({ typeID: query.get("typeID"), regionID: query.get("regionID"),
      everywhere: query.get("regionID") === "0", debug: false }, { allowDebug: false }));
  }
  if (route === "/market/type") {
    return reader.byType({ typeID: query.get("typeID"), regionID: query.get("regionID"), debug: query.get("debug") === "1" });
  }
  if (route === "/player/market/station") {
    return playerStationAnswer(await reader.byStation({ stationID: query.get("stationID"), debug: false,
      afterTypeID: query.get("afterTypeID"), typeIDs: query.get("typeIDs") || "" },
      { allowDebug: false }));
  }
  return reader.byStation({ stationID: query.get("stationID"), debug: query.get("debug") === "1",
    afterTypeID: query.get("afterTypeID"), typeIDs: query.get("typeIDs") || "" });
}

module.exports = { answer, playerStationAnswer, playerTypeAnswer, PLAYER_STATION_FIELDS, PLAYER_STATION_ROW_FIELDS,
  PLAYER_TYPE_FIELDS, PLAYER_TYPE_ROW_FIELDS, PLAYER_ALL_REGIONS_FIELDS, PLAYER_PULSE_FIELDS, PLAYER_PULSE_SPREAD_FIELDS,
  PLAYER_PULSE_STOCK_FIELDS, playerPulseAnswer, PLAYER_ITEMS_FIELDS,
  resetForTest() { browser = null; kspaceRegions = null; } };
