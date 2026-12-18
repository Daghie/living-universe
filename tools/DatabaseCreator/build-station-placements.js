"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createInterface } = require("node:readline");
const { cloneVector, addVectors, normalizeVector, rotateVectorByRotation } =
  require("../../server/src/services/station/stationLocatorTransform");

async function readClientStationFacts(folder) {
  const byID = new Map();
  const lines = createInterface({ input: fs.createReadStream(path.join(folder, "solarsystemcontent.jsonl")),
    crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.trim()) continue;
    const system = JSON.parse(line);
    const walk = (object) => {
      if (!object || typeof object !== "object" || Array.isArray(object)) return;
      for (const [key, station] of Object.entries(object.npcStations || {})) {
        const stationID = Number(key);
        assert.ok(Number.isInteger(stationID) && !byID.has(stationID), `Repeated client station ${key}`);
        assert.equal(station.solarSystemID, system._key, `Client station ${key} is in a different system`);
        byID.set(stationID, station);
      }
      for (const [key, value] of Object.entries(object)) if (key !== "npcStations") walk(value);
    };
    walk(system);
  }
  const source = JSON.parse(fs.readFileSync(path.join(folder, "resources.json"), "utf8")).solarsystemcontent;
  return { byID, source };
}

function applyStationPlacements(stations, profiles, client) {
  assert.equal(client.byID.size, stations.length, "Client and SDE station rosters differ");
  let rotationCount = 0;
  const finiteVector = vector => vector && ["x", "y", "z"].every(axis => Number.isFinite(vector[axis]));
  for (const station of stations) {
    const fact = client.byID.get(station.stationID);
    assert.ok(fact, `Missing client station ${station.stationID}`);
    assert.equal(fact.typeID, station.stationTypeID, `Client station ${station.stationID} has a different type`);
    assert.equal(fact.solarSystemID, station.solarSystemID, `Client station ${station.stationID} has a different system`);
    delete station.dunRotation;
    if (Object.hasOwn(fact, "rotation")) {
      assert.ok(Array.isArray(fact.rotation) && fact.rotation.length === 3 && fact.rotation.every(Number.isFinite),
        `Invalid client rotation for station ${station.stationID}`);
      station.dunRotation = [...fact.rotation];
      rotationCount += 1;
    }
    const profile = profiles.get(station.stationTypeID);
    const locators = (profile?.directionalLocators || []).filter(row => row.category.startsWith("undockPoint"));
    const locator = locators.find(row => row.category === "undockPointSmall")
      || locators.find(row => row.category === "undockPoint") || locators[0];
    assert.ok(locator && finiteVector(locator.position) && finiteVector(locator.direction),
      `Missing client docking locator for station type ${station.stationTypeID}`);
    assert.ok(Math.hypot(locator.direction.x, locator.direction.y, locator.direction.z) > 0,
      `Invalid client docking direction for station type ${station.stationTypeID}`);
    station.dockEntry = cloneVector(locator.position);
    station.dockPosition = addVectors(station.position, rotateVectorByRotation(locator.position, station.dunRotation));
    station.dockOrientation = normalizeVector(rotateVectorByRotation(locator.direction, station.dunRotation));
    station.undockDirection = cloneVector(station.dockOrientation);
    station.undockPosition = cloneVector(station.dockPosition);
  }
  return { stationCount: stations.length, rotationCount };
}

module.exports = { readClientStationFacts, applyStationPlacements };
