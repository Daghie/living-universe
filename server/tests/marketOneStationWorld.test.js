"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
// M2 (world lane): the pick rule on the real station list. Skipped with a reason when the static universe is not linked,
// never a silent pass.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const src = path.join(__dirname, "../src");
const mainStation = require(path.join(src, "_secondary/factionMarkets/mainStation"));

test("M2 real catalog: exactly one main per system, main of a main is itself, same answer on a second resolver", { skip }, () => {
  const worldData = require(path.join(src, "space/worldData"));
  const stations = worldData.getStations();
  assert.ok(stations.length > 1000, `real station list loaded (${stations.length})`);
  const perSystem = new Map();
  for (const station of stations) {
    const id = Number(station.stationID);
    const main = mainStation.mainStationIDOf(id);
    assert.equal(mainStation.mainStationIDOf(main), main, `main of main ${id}`);
    const set = perSystem.get(Number(station.solarSystemID)) || new Set();
    set.add(main);
    perSystem.set(Number(station.solarSystemID), set);
  }
  for (const [system, mains] of perSystem) assert.equal(mains.size, 1, `system ${system} has ${mains.size} mains`);
  const catalog = require(path.join(src, "space/npc/ambientTraffic/livingEconomyCatalog"));
  const second = mainStation.createResolver({
    mainOfSystem: (s) => catalog.getStationForSystem(s)?.stationID || 0,
    systemOf: (id) => worldData.getStationByID(id)?.solarSystemID || 0,
  });
  for (const station of stations.slice(0, 400)) {
    assert.equal(second.mainStationIDOf(station.stationID), mainStation.mainStationIDOf(station.stationID));
  }
  const moves = mainStation.planMoves(stations);
  assert.ok(moves.every((m) => m.from_station_id !== m.to_station_id));
  assert.deepEqual(mainStation.planMoves(stations), moves, "plan is stable");
});


test("M2b catalog systems unchanged: where the catalog has a row, its station IS the main; services only fill the rest", { skip }, () => {
  const worldData = require(path.join(src, "space/worldData"));
  const catalog = require(path.join(src, "space/npc/ambientTraffic/livingEconomyCatalog"));
  let catalogSystems = 0, fallbackSystems = 0;
  const seen = new Set();
  for (const station of worldData.getStations()) {
    const system = Number(station.solarSystemID);
    if (seen.has(system)) continue;
    seen.add(system);
    const row = catalog.getStationForSystem(system);
    if (row) {
      catalogSystems += 1;
      assert.equal(mainStation.mainStationIDForSystem(system), Number(row.stationID), `system ${system}`);
    } else {
      fallbackSystems += 1;
      const picked = mainStation.mainStationIDForSystem(system);
      assert.ok(picked > 0, `system ${system} with NPC stations has a main`);
      assert.equal(picked, mainStation.pickByServices(worldData.getStationsForSystem(system)));
    }
  }
  assert.ok(catalogSystems > 0, "catalog systems were seen");
  assert.ok(catalogSystems + fallbackSystems === seen.size);
});
