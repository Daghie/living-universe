"use strict";

// Only immutable reference data crosses this boundary. The universe, economy,
// stock ledger and crash receipts are always reopened from the real game store.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const v8 = require("node:v8");

function fixturePath() {
  assert.equal(process.env.EVEJS_TEST_STORE_ISOLATED, "1");
  return path.join(process.env.EVEJS_TEST_STORE_ROOT, "retirement-reference.bin");
}

function worldView(real, data) {
  const view = { ...real };
  for (const [method, field] of [
    ["getSolarSystems", "solarSystems"], ["getStations", "stations"],
  ]) view[method] = () => [...data[field]];
  for (const [method, field] of [
    ["getSolarSystemByID", "solarSystemsById"],
    ["getStationByID", "stationsById"],
    ["getStationTypeByID", "stationTypesById"],
    ["getStargateTypeByID", "stargateTypesById"],
    ["getAsteroidBeltByID", "asteroidBeltsById"],
    ["getStargateByID", "stargatesById"],
    ["getMovementAttributesForType", "movementByTypeId"],
  ]) view[method] = id => data[field].get(Number(id)) || null;
  for (const [method, field] of [
    ["getStationsForSystem", "stationsBySystem"],
    ["getAsteroidBeltsForSystem", "asteroidBeltsBySystem"],
    ["getStargatesForSystem", "stargatesBySystem"],
  ]) view[method] = id => [...(data[field].get(Number(id)) || [])];
  view.getStationsForOwner = id => {
    const ownerID = Number(id) || 0;
    return ownerID ? data.stations.filter(row =>
      Number(row.corporationID || row.ownerID || 0) === ownerID) : [];
  };
  // Scene/celestial/structure calls retain their production implementation.
  // If this fixture starts using one, it gets real data, never an empty stub.
  return view;
}

function install() {
  const prepared = v8.deserialize(fs.readFileSync(fixturePath()));
  const worldPath = require.resolve("../../src/space/worldData");
  const real = require(worldPath);
  require.cache[worldPath].exports = worldView(real, prepared.world);
  const catalog = require("../../src/space/npc/governance/packageDoctrineCatalog");
  const ambientTraffic = require("../../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  // The preparation process runs the real catalog generators once. Actual
  // deployment fit validation still runs in every worker through npcData.
  const { packageRows, ambientTrafficRows } = prepared;
  prepared.packageDoctrines.forEach(Object.freeze);
  Object.freeze(prepared.packageDoctrines);
  for (const tableRows of [...Object.values(packageRows), ...Object.values(ambientTrafficRows)]) {
    tableRows.forEach(Object.freeze);
    Object.freeze(tableRows);
  }
  catalog.getPackageDoctrines = () => prepared.packageDoctrines;
  catalog.getPackageProfileRows = () => packageRows.npcProfiles;
  catalog.getPackageLoadoutRows = () => packageRows.npcLoadouts;
  catalog.getPackageGeneratedRows = table => packageRows[table] || [];
  ambientTraffic.getAmbientTrafficGeneratedRows = table => ambientTrafficRows[table] || [];
}

function prepare() {
  require("../helpers/testEnv")();
  const linked = require("../helpers/referenceData").linkWorldData();
  assert.equal(linked.available, true, linked.reason);
  const real = require("../../src/space/worldData");
  const loaded = real.ensureLoaded();
  const fields = [
    "solarSystems", "stations", "solarSystemsById", "stationsById",
    "stationTypesById", "stargateTypesById", "asteroidBeltsById",
    "stargatesById", "movementByTypeId", "stationsBySystem",
    "asteroidBeltsBySystem", "stargatesBySystem",
  ];
  const world = Object.fromEntries(fields.map(field => [field, loaded[field]]));
  const catalog = require("../../src/space/npc/governance/packageDoctrineCatalog");
  const packageDoctrines = catalog.getPackageDoctrines();
  const packageRows = Object.fromEntries(
    ["npcProfiles", "npcLoadouts", "npcSpawnGroups"].map(table =>
      [table, catalog.getPackageGeneratedRows(table)]),
  );
  const ambientTraffic = require("../../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const ambientTrafficRows = Object.fromEntries(
    ["npcProfiles", "npcLoadouts", "npcLootTables", "npcSpawnGroups"].map(table =>
      [table, ambientTraffic.getAmbientTrafficGeneratedRows(table)]),
  );
  const reference = { world, packageDoctrines, packageRows, ambientTrafficRows };
  fs.writeFileSync(fixturePath(), v8.serialize(reference));
  const decoded = v8.deserialize(fs.readFileSync(fixturePath()));
  assert.deepEqual(decoded, reference,
    "prepared reference data changed during serialization");
  const view = worldView(real, decoded.world);
  assert.deepEqual(view.getSolarSystems(), real.getSolarSystems());
  assert.deepEqual(view.getStations(), real.getStations());
  for (const [method, field] of [
    ["getSolarSystemByID", "solarSystemsById"], ["getStationByID", "stationsById"],
    ["getStationTypeByID", "stationTypesById"], ["getStargateTypeByID", "stargateTypesById"],
    ["getAsteroidBeltByID", "asteroidBeltsById"], ["getStargateByID", "stargatesById"],
    ["getMovementAttributesForType", "movementByTypeId"],
  ]) {
    for (const id of [...world[field].keys(), 0, -1, "missing"]) {
      assert.deepEqual(view[method](String(id)), real[method](String(id)), method);
    }
  }
  for (const id of [...world.solarSystemsById.keys(), 0, "missing"]) {
    for (const method of ["getStationsForSystem", "getAsteroidBeltsForSystem",
      "getStargatesForSystem"]) {
      assert.deepEqual(view[method](String(id)), real[method](String(id)), method);
    }
  }
  const owners = new Set(world.stations.map(row => row.corporationID || row.ownerID || 0));
  for (const id of [...owners, 0, "missing"]) {
    assert.deepEqual(view.getStationsForOwner(id), real.getStationsForOwner(id));
  }
  fs.chmodSync(fixturePath(), 0o444);
  process.stdout.write(`RESULT=${JSON.stringify({ prepared: true })}\n`);
}

if (require.main === module) prepare();
module.exports = { install };
