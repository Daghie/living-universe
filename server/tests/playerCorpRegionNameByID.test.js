"use strict";

require("./helpers/testEnv")();

// Region names for regional sales (S-7): eve.js's solar system rows carry no
// regionName, its station rows do. "region <id>" must never show where a
// station of the region is known.

const test = require("node:test");
const assert = require("node:assert/strict");

const { regionNameByIDOf } = require("../src/_secondary/playerCorporations/wiring");

const REGION = 90000001;
const OTHER_REGION = 90000002;
const SYSTEM = 90000011;
const STATION = 90000021;
const LONE_SYSTEM = 90000012;

// The shape eve.js's world data has: systems without regionName, stations with it.
function engineOf() {
  const stations = {
    [STATION]: { stationID: STATION, stationName: "Test Station", solarSystemID: SYSTEM, regionID: REGION, regionName: "Test Region" },
  };
  const systems = {
    [SYSTEM]: { solarSystemID: SYSTEM, solarSystemName: "Test System", regionID: REGION, constellationID: 90000031 },
    [LONE_SYSTEM]: { solarSystemID: LONE_SYSTEM, solarSystemName: "Empty System", regionID: OTHER_REGION, constellationID: 90000032 },
  };
  return {
    worldData: {
      getStationByID: (id) => stations[id] || null,
      getSolarSystemByID: (id) => systems[id] || null,
      getStationsForSystem: (id) => Object.values(stations).filter((station) => station.solarSystemID === id),
    },
  };
}

test("a region's name comes from a station of it, as eve.js's system rows have none", () => {
  const engine = engineOf();
  assert.equal(regionNameByIDOf(engine, REGION, { stationID: STATION, solarSystemID: SYSTEM }), "Test Region");
});

test("by its solar system alone: from a station in that system", () => {
  const engine = engineOf();
  assert.equal(regionNameByIDOf(engine, REGION, { solarSystemID: SYSTEM }), "Test Region");
  assert.equal(regionNameByIDOf(engine, REGION, SYSTEM), "Test Region", "a bare number is a solarSystemID");
});

test("a name found once is kept for the region", () => {
  const engine = engineOf();
  regionNameByIDOf(engine, REGION, { stationID: STATION });
  assert.equal(regionNameByIDOf(engine, REGION, {}), "Test Region");
});

test("no station of the region known: 'region <id>', and another region's station never names it", () => {
  const engine = engineOf();
  assert.equal(regionNameByIDOf(engine, OTHER_REGION, { solarSystemID: LONE_SYSTEM }), `region ${OTHER_REGION}`);
  assert.equal(regionNameByIDOf(engine, OTHER_REGION, { stationID: STATION }), `region ${OTHER_REGION}`, "the station is in another region");
});
