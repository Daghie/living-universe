"use strict";
require("./helpers/isolatedGameStore");

// #528: the owner's first open of the Industry window freezes the client. The server answers
// every Industry call fast, so the suspect is the client building a blueprint filter for each
// of the region's NPC stations out of the categories and groups stock 261115.2 sends in
// facilityManager GetFacilities (npcStationIndustryFilters). A diagnostic switch leaves those
// lists out of the reply so one A/B login shows whether they cause the freeze. Off by default:
// the stock reply is unchanged unless the switch is set.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const src = path.join(__dirname, "..", "src");
const config = require(path.join(src, "config"));
const worldData = require(path.join(src, "space", "worldData"));
const staticData = require(path.join(src, "services", "industry", "industryStaticData"));
const filters = require(path.join(src, "services", "industry", "npcStationIndustryFilters"));
const KEY = "industryDiagnosticOmitNpcStationFilters";

const HIGH_SEC_STATION = 60099001;
const LOW_SEC_STATION = 60099002;
const HIGH_SEC_SYSTEM = 30099001;
const LOW_SEC_SYSTEM = 30099002;
const SECURITY = new Map([[HIGH_SEC_SYSTEM, 0.9], [LOW_SEC_SYSTEM, 0.3]]);

function profile(facilityID, solarSystemID) {
  return {
    facilityID, typeID: 1529, ownerID: 1000035, solarSystemID, regionID: 10000002,
    supportsFactory: true, supportsLaboratory: true,
  };
}

const originalSystemByID = worldData.getSolarSystemByID;
test.after(() => { worldData.getSolarSystemByID = originalSystemByID; });

test.before(() => {
  // A static DatabaseCreator table: seeded as a file in the scratch store, never written at runtime.
  const tableDir = path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, "industryFacilities");
  fs.mkdirSync(tableDir, { recursive: true });
  fs.writeFileSync(path.join(tableDir, "data.json"), JSON.stringify({
    npcFacilityProfiles: [profile(HIGH_SEC_STATION, HIGH_SEC_SYSTEM), profile(LOW_SEC_STATION, LOW_SEC_SYSTEM)],
  }));
  worldData.getSolarSystemByID = (id) =>
    (SECURITY.has(Number(id)) ? { solarSystemID: Number(id), security: SECURITY.get(Number(id)) } : originalSystemByID(id));
  staticData.clearIndustryStaticCaches();
});

function activities(facilityID, omit) {
  const previous = config[KEY];
  config[KEY] = omit;
  try {
    const payload = staticData.getFacilityPayloadByID(facilityID);
    assert.ok(payload && payload.activities, `facility ${facilityID} payload built`);
    return payload.activities;
  } finally {
    config[KEY] = previous;
  }
}

test("the switch is off by default, in the schema and in the shipped config", () => {
  const entry = require(path.join(src, "config", "schema")).find((definition) => definition.key === KEY);
  assert.ok(entry, `${KEY} is a known setting`);
  assert.equal(entry.defaultValue, false);
  assert.equal(entry.envType, "boolean");
  assert.equal(config[KEY], false);
  const shipped = JSON.parse(fs.readFileSync(path.join(__dirname, "..", "..", "config", "xeve.json"), "utf8"));
  assert.equal(shipped.xEve[KEY], false);
});

test("switch off: NPC stations send the stock 261115.2 categories and groups", () => {
  const high = activities(HIGH_SEC_STATION, false);
  assert.deepEqual(high[1][3], [...filters.MANUFACTURING_CATEGORY_IDS]);
  assert.deepEqual(high[1][4], [...filters.MANUFACTURING_SHIP_GROUP_IDS]);
  assert.deepEqual(high[8][3], [...filters.INVENTION_CATEGORY_IDS]);
  assert.deepEqual(high[8][4], []);
  for (const unfiltered of [3, 4, 5]) {
    assert.deepEqual(high[unfiltered][3], [], `activity ${unfiltered} has no category filter`);
    assert.deepEqual(high[unfiltered][4], [], `activity ${unfiltered} has no group filter`);
  }
  const low = activities(LOW_SEC_STATION, false);
  assert.deepEqual(low[1][4], [...filters.MANUFACTURING_SHIP_GROUP_IDS, ...filters.LOW_SECURITY_CAPITAL_GROUP_IDS]);
});

test("switch on: every NPC station activity goes out with empty category and group lists", () => {
  for (const facilityID of [HIGH_SEC_STATION, LOW_SEC_STATION]) {
    const omitted = activities(facilityID, true);
    const stock = activities(facilityID, false);
    assert.deepEqual(Object.keys(omitted), Object.keys(stock), "same activities offered");
    for (const activityID of Object.keys(stock)) {
      assert.deepEqual(omitted[activityID][3], [], `facility ${facilityID} activity ${activityID} categories`);
      assert.deepEqual(omitted[activityID][4], [], `facility ${facilityID} activity ${activityID} groups`);
      for (const slot of [0, 1, 2, 5]) {
        assert.deepEqual(omitted[activityID][slot], stock[activityID][slot],
          `facility ${facilityID} activity ${activityID} slot ${slot} unchanged`);
      }
    }
  }
});

