"use strict";
// New Eden at system level: the stars, the gates between them, and who is in
// each one right now.
//
// The Universe tab answers "what is the world doing" as a column of numbers.
// This answers the same question as a picture, which is the only form in which
// "the hostiles are all in one corner of Molden Heath" is one glance rather than
// a search. Two halves, and they fail independently on purpose:
//
// The topology is static and comes off `map.json`, built by `build_map.js` from
// CCP's own schematic layout. It has no age, needs no server, and cannot go
// stale short of a new SDE -- so it is the one thing on this panel that does not
// have to publish where it came from or how old it is. A stopped server still
// draws the whole map.
//
// The traffic is the same up-to-25-second game store snapshot every other
// offline reader here uses, and it is labelled with its age for the reason
// bots.js spells out at length: a stale figure presented as a live one is worse
// than no figure. It is deliberately *not* taken from the live bridge. A
// per-system histogram of 5,000 pilots is not something `getStatus()` reports,
// and adding one would mean editing a Living Universe file to serve a picture --
// where the snapshot already holds `currentSystemID` on every flight row and
// costs one indexed scan. Whole feature, zero server changes.
//
// Read-only throughout, like every other reader here.

const fs = require("node:fs");

const { FLIGHTS_GROUP, NPC_TABLE, groupRowPrefix } = require("./gamestoreRows.js");
const {
  HOSTILE_FAMILIES,
  MAX_PERSIST_INTERVAL_MS,
  flightActivity,
  flightPresence,
  loadManifest,
} = require("./bots.js");
const { openReadonly, tableExists } = require("./store.js");

const DEFAULT_MAP = require("node:path").join(__dirname, "map.json");

function asInt(value, fallback = 0) {
  const number = typeof value === "number" ? Math.trunc(value) : parseInt(value, 10);
  return Number.isNaN(number) ? fallback : number;
}

/**
 * The static topology, or null when `map.json` is absent or unusable.
 *
 * Null is a normal answer: the cache is generated and gitignored, so a fresh
 * clone has none until somebody runs `build_map.js`. Every caller reports that
 * as a missing cache with the command to build it, never as a broken panel --
 * the same treatment `names.json` gets.
 *
 * A payload that parses but carries no systems is treated as absent rather than
 * drawn, because an empty map is indistinguishable from a working one that
 * happens to be pointed at nothing.
 */
function loadMap(cachePath = DEFAULT_MAP) {
  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(cachePath, "utf8"));
  } catch (error) {
    return null;
  }
  if (!payload || !Array.isArray(payload.systems) || !payload.systems.length) return null;
  if (!Array.isArray(payload.edges)) return null;
  if (!asInt(payload.width) || !asInt(payload.height)) return null;
  return payload;
}

// The security bands, counted the way core.js's securityBandIndex splits them so
// a region's spine and the star inside it can never disagree about where highsec
// stops. Duplicated as a number rather than imported because that module is an
// ES module the browser loads and this one is CommonJS the server requires.
const HIGHSEC_MINIMUM_SECURITY = 0.45;

function securityBand(security) {
  if (security >= HIGHSEC_MINIMUM_SECURITY) return 0;
  return security > 0 ? 1 : 2;
}

/**
 * The cluster above system level: what each region is made of, and what joins
 * them.
 *
 * Four things the front end cannot cheaply work out for itself, all of them
 * derivable from the systems and the gates `map.json` already carries:
 *
 * - **The security spine** -- how many of a region's systems are high, low and
 *   null. The one fact about a region no label can say, and a route decision at
 *   a glance: "Domain is mostly highsec with a lowsec tail".
 * - **Which region each constellation belongs to**, so a constellation bubble
 *   can be drawn in the colour of the ground it sits on. `map.json` carries the
 *   799 centroids and has never said whose they are.
 * - **Region-to-region links**, weighted by how many gates cross each boundary.
 * - **Constellation-to-constellation links**, the same walk one level down.
 *
 * Computed here rather than in `build_map.js` on purpose. `map.json` is
 * generated, gitignored and built from an SDE most checkouts do not have, so a
 * field added there arrives only for whoever rebuilds -- and a panel whose
 * cluster view silently has no regions because its cache predates the feature is
 * the worst of the two failure modes. This walk is 5,485 systems and 6,989 edges
 * in one pass, it runs once per process because `panel.js` serializes the result
 * and hands out the bytes for the life of the server, and it needs nothing
 * `map.json` has not carried since the first build.
 */
function clusterGeography(map) {
  const regions = map.regions || [];
  const constellations = map.constellations || [];
  const regionIndexByID = new Map(regions.map((row, index) => [asInt(row[0]), index]));
  const constellationIndexByID =
    new Map(constellations.map((row, index) => [asInt(row[0]), index]));

  const spines = regions.map(() => [0, 0, 0]);
  // Which region owns each constellation, and which region and constellation
  // each system sits in -- read off the system rows once, so the edge walk below
  // is two array lookups per gate rather than two map lookups.
  const constellationRegion = constellations.map(() => -1);
  const systemRegion = new Array(map.systems.length);
  const systemConstellation = new Array(map.systems.length);

  for (let index = 0; index < map.systems.length; index += 1) {
    const row = map.systems[index];
    const region = regionIndexByID.has(asInt(row[4])) ? regionIndexByID.get(asInt(row[4])) : -1;
    const constellation = constellationIndexByID.has(asInt(row[5]))
      ? constellationIndexByID.get(asInt(row[5])) : -1;
    systemRegion[index] = region;
    systemConstellation[index] = constellation;
    if (region >= 0) spines[region][securityBand(Number(row[3]) || 0)] += 1;
    if (constellation >= 0 && region >= 0) constellationRegion[constellation] = region;
  }

  // One entry per boundary, counted rather than listed: the weight is what makes
  // a pipe between two regions read as a pipe instead of as one more line. Keyed
  // on the sorted pair for the same reason `readJumps` dedupes gate ends -- a
  // boundary drawn twice is a boundary at double weight.
  const regionLinks = new Map();
  const constellationLinks = new Map();
  const bump = (into, left, right) => {
    if (left < 0 || right < 0 || left === right) return;
    const key = left < right ? left * 100000 + right : right * 100000 + left;
    into.set(key, (into.get(key) || 0) + 1);
  };
  for (const [from, to] of map.edges || []) {
    bump(regionLinks, systemRegion[from], systemRegion[to]);
    bump(constellationLinks, systemConstellation[from], systemConstellation[to]);
  }
  const unpack = (into, withWeight) => Array.from(into.entries())
    .map(([key, gates]) => (withWeight
      ? [Math.floor(key / 100000), key % 100000, gates]
      : [Math.floor(key / 100000), key % 100000]))
    .sort((left, right) => left[0] - right[0] || left[1] - right[1]);

  return {
    spines,
    constellationRegion,
    regionLinks: unpack(regionLinks, true),
    constellationLinks: unpack(constellationLinks, false),
  };
}

/**
 * The topology with names attached, ready to draw.
 *
 * Names come from the panel's one `NameBook` rather than from `map.json`, so
 * "Jita" is spelled in exactly one place in this tool. Region names are not in
 * `names.json` under their own IDs -- every system carries its region as a
 * string -- so a region's name is taken from the first member system that
 * resolved one. That is the same value `build_names.js` wrote from
 * `mapRegions.jsonl`, reached from the other end.
 *
 * The result is a few hundred kilobytes and never changes, so `panel.js` builds
 * it once and serves it cached. Hover has to name whatever is under the cursor
 * with no round trip, which is why every name ships up front instead of being
 * fetched per star.
 */
function describeMap(map, book) {
  if (!map) return null;

  const regionNames = new Map();
  const systems = map.systems.map((row) => {
    const systemID = asInt(row[0]);
    const named = book ? book.system(systemID) : null;
    const regionID = asInt(row[4]);
    if (regionID && named && named.region && !regionNames.has(regionID)) {
      regionNames.set(regionID, named.region);
    }
    // [systemID, x, y, security, regionID, constellationID, name, factionID]. The name goes in
    // the slot it has always had; factionID follows it, because moving the name would move
    // app/map.js's MS_NAME and every reader of it for a field only the Author tab consults.
    return [row[0], row[1], row[2], row[3], row[4], row[5], named ? named.name : null, asInt(row[6])];
  });

  const cluster = clusterGeography(map);

  return {
    sdeBuild: asInt(map.sdeBuild),
    generatedAtMs: asInt(map.generatedAtMs),
    width: asInt(map.width),
    height: asInt(map.height),
    systems,
    edges: map.edges,
    // [regionID, x, y, systemCount, name, highsec, lowsec, nullsec]. The three
    // counts are appended rather than inserted: every existing reader indexes
    // this row by position, and the name has been field 4 since the first build.
    regions: (map.regions || []).map((row, index) => [
      row[0], row[1], row[2], row[3], regionNames.get(asInt(row[0])) || null,
      cluster.spines[index][0], cluster.spines[index][1], cluster.spines[index][2],
    ]),
    // [constellationID, x, y, systemCount, regionIndex]. -1 for a constellation
    // whose systems name a region this build has no centroid for, which is a
    // bubble drawn in the neutral colour rather than one left off the map.
    constellations: (map.constellations || []).map((row, index) => [
      row[0], row[1], row[2], row[3], cluster.constellationRegion[index],
    ]),
    // [regionIndexA, regionIndexB, gates] and [constellationIndexA, indexB],
    // both indexing into the arrays above rather than carrying IDs -- the same
    // bargain `edges` strikes, and most of why this stays small.
    regionLinks: cluster.regionLinks,
    constellationLinks: cluster.constellationLinks,
    counts: map.counts || {},
    namesLoaded: Boolean(book && book.loaded),
  };
}

// One scan of the flight rows for the six fields a per-system tally needs.
//
// The same shape and the same guards as universe.js's FLIGHT_TALLY_SQL, and
// narrower: pushing field selection into SQLite is what keeps a whole-cluster
// read to roughly the cost of one system read. json_valid guards every extract
// because json_extract raises on a malformed row rather than returning null, and
// one corrupt record would otherwise take the whole query with it and read as an
// empty cluster.
const SYSTEM_TALLY_SQL =
  "SELECT " +
  "json_extract(json, '$.currentSystemID') AS systemID, " +
  "json_extract(json, '$.family') AS family, " +
  "json_extract(json, '$.phase') AS phase, " +
  "json_extract(json, '$.materialized') AS materialized, " +
  // The camps band asks bots.js's own flightActivity rather than testing
  // `roamingPhase` here, so these three are the fields that answer feeds on: a
  // camp is a roaming group that has stopped on a gate *and is not already in
  // an encounter*, and an encounter outranks a camp there.
  "json_extract(json, '$.encounterID') AS encounterID, " +
  "json_extract(json, '$.roamingGroupID') AS roamingGroupID, " +
  "json_extract(json, '$.roamingPhase') AS roamingPhase, " +
  "json_array_length(json, '$.actorIDs') AS pilotCount " +
  `FROM "${NPC_TABLE}" WHERE key LIKE ? AND json_valid(json)`;

/**
 * Pilots per system, as the game store last saw them.
 *
 * Four numbers per system, kept apart because they answer different questions:
 * how many pilots are there, how many of them are real hulls you could warp to,
 * how many are hostile, and how many gate camps are sitting there. Docked pilots
 * are counted in `pilots` and excluded from `hostiles`, matching universe.js --
 * a rat asleep in a station is not a thing on the map that will shoot you.
 *
 * `camps` counts *flights*, not pilots, and is the one band here that does. A
 * camp is a gang holding a gate; two of them in one system is the number that
 * changes a route, where "fourteen pilots camping" is the same fact said in a
 * unit nobody plans in.
 *
 * Returns `{}` for systems with nobody in them rather than a zero for all 5,485,
 * because the overlay only draws where there is something to draw and the empty
 * entries would be most of the payload.
 */
function tallySystems(connection) {
  const bySystem = new Map();
  const rows = connection.prepare(SYSTEM_TALLY_SQL).all(groupRowPrefix(FLIGHTS_GROUP) + "%");

  for (const row of rows) {
    const systemID = asInt(row.systemID);
    if (!systemID) continue;
    const pilots = Math.max(asInt(row.pilotCount), 0);
    if (!pilots) continue;

    // SQLite hands booleans back as 1/0. flightPresence wants the shape the
    // runtime writes, so rebuild only the fields it reads.
    const presence = flightPresence({
      phase: row.phase || "",
      materialized: row.materialized === 1 || row.materialized === true,
    });
    const entry = bySystem.get(systemID) ||
      { pilots: 0, materialized: 0, hostiles: 0, camps: 0 };
    entry.pilots += pilots;
    if (presence === "physical") entry.materialized += pilots;
    if (presence !== "docked" && HOSTILE_FAMILIES.includes(row.family || "")) {
      entry.hostiles += pilots;
    }
    // A docked flight cannot be holding a gate, whatever its row still says.
    if (presence !== "docked" && flightActivity({
      family: row.family || "",
      encounterID: row.encounterID || null,
      roamingGroupID: row.roamingGroupID || null,
      roamingPhase: row.roamingPhase || "",
    }) === "gate_camp") {
      entry.camps += 1;
    }
    bySystem.set(systemID, entry);
  }

  const traffic = {};
  let busiest = null;
  for (const [systemID, entry] of bySystem) {
    traffic[systemID] = [entry.pilots, entry.materialized, entry.hostiles, entry.camps];
    if (!busiest || entry.pilots > busiest.pilots) {
      busiest = { systemID, pilots: entry.pilots };
    }
  }
  return { traffic, busiest, systemsWithTraffic: bySystem.size };
}

/**
 * The traffic overlay. Never raises.
 *
 * Every failure mode is a message and an empty overlay, so the map keeps
 * drawing: the topology is the thing the tab is for, and the pilots on it are an
 * enrichment. The three cases a caller has to tell apart -- no game store, no
 * Living Universe table, population never written -- each get their own wording
 * rather than a shared "unavailable", because they call for different things
 * from whoever is reading.
 */
function readTraffic(dbPath, { nowMs = null } = {}) {
  nowMs = nowMs != null ? Math.trunc(nowMs) : Date.now();
  const envelope = {
    nowMs,
    available: false,
    message: null,
    updatedAtMs: 0,
    ageMs: null,
    stale: false,
    traffic: {},
    busiest: null,
    systemsWithTraffic: 0,
  };

  if (!fs.existsSync(dbPath) || !fs.statSync(dbPath).isFile()) {
    envelope.message = `No game store at ${dbPath}`;
    return envelope;
  }

  let connection;
  try {
    connection = openReadonly(dbPath);
  } catch (error) {
    envelope.message = `Could not open the game store read-only: ${error.message}`;
    return envelope;
  }

  try {
    if (!tableExists(connection, NPC_TABLE)) {
      envelope.message =
        `This game store has no ${NPC_TABLE} table, so there is no ambient ` +
        "population to draw on the map. Either Living Universe is not installed " +
        "in this tree, or livingUniverseEnabled is off.";
      return envelope;
    }
    const manifest = loadManifest(connection);
    if (manifest === null) {
      envelope.message =
        "The population has never been written to this game store, so the map " +
        "has stars and no pilots. Start the server, or run /population status " +
        "in game to see whether Living Universe is running.";
      return envelope;
    }
    envelope.updatedAtMs = asInt(manifest.snapshotUpdatedAtMs);
    envelope.ageMs = envelope.updatedAtMs ? Math.max(0, nowMs - envelope.updatedAtMs) : null;
    envelope.stale = envelope.ageMs !== null && envelope.ageMs > MAX_PERSIST_INTERVAL_MS * 2;
    Object.assign(envelope, tallySystems(connection));
    envelope.available = true;
    return envelope;
  } catch (error) {
    envelope.message = `Read failed: ${error.message}`;
    return envelope;
  } finally {
    connection.close();
  }
}

module.exports = {
  DEFAULT_MAP,
  SYSTEM_TALLY_SQL,
  clusterGeography,
  describeMap,
  loadMap,
  readTraffic,
  tallySystems,
};
