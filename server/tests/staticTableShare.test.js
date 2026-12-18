"use strict";

// referenceData and the gameStore cache used to parse the same generated static JSON files
// twice. services/_shared/staticTableShare.js lets whichever reads first publish the parsed
// table for the other. These cases pin who may share, that both orders share, that nothing
// stale is handed back, and that the one table both sides read row by row reads the same.

require("./helpers/testEnv")();

const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const assert = require("node:assert/strict");

const database = require("../src/gameStore");
const ownership = require("../src/gameStore/tableOwnership");
const referenceData = require("../src/services/_shared/referenceData");
const share = require("../src/services/_shared/staticTableShare");
const {
  LARGE_JSON_ARRAY_TABLES,
  readStaticJsonTable,
} = require("../src/services/_shared/staticJsonTableReader");
const scanner = require("../scripts/Ownership/scan-table-access");

const { TABLE } = referenceData;
const dataDir = process.env.EVEJS_GAMESTORE_DATA_DIR;

function writeTable(table, payload) {
  const dir = path.join(dataDir, table);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "data.json"), JSON.stringify(payload));
}

test("only static-tier tables are shared, and no module writes one", () => {
  for (const table of share.SHARED_STATIC_TABLES) {
    const entry = ownership.getTableOwnership(table);
    assert.ok(entry, `${table} is not classified in tableOwnership`);
    assert.equal(entry.tier, ownership.TIERS.STATIC, `${table} is not static-tier`);
    assert.equal(ownership.isRuntimeTable(table), false);
  }
  assert.equal(new Set(share.SHARED_STATIC_TABLES).size, share.SHARED_STATIC_TABLES.length);

  // Raw gameStore writers (no repository is bound to the static tier's domain; rawStoreMutationGuard holds
  // the list of modules that still write raw): none of the tables the scanner resolves is shared.
  const written = new Set();
  for (const report of scanner.scan()) {
    for (const call of report.calls) {
      if (call.table) written.add(call.table);
    }
  }
  const writtenAndShared = [...written].filter((table) => share.isSharedStaticTable(table));
  assert.deepEqual(writtenAndShared, [], "a written table cannot be shared");
});

test("the tables left out of sharing stay out", () => {
  for (const table of ["typeDogma", "dungeonAuthority", "dungeonClientContent", "structureTypes"]) {
    assert.equal(share.isSharedStaticTable(table), false, table);
  }
  assert.equal(share.takeSharedStaticTable("typeDogma", path.join(dataDir, "typeDogma/data.json")), undefined);
});

test("celestials is read row by row in both readers, with the same result as a whole parse", () => {
  assert.equal(LARGE_JSON_ARRAY_TABLES.get("celestials"), "celestials");

  const payload = {
    source: "fixture",
    count: 2,
    celestials: [
      { itemID: 1, itemName: "Sun", position: { x: 0, y: 0, z: 0 } },
      { itemID: 2, itemName: "Planet I", position: { x: 1.5, y: -2, z: 3 } },
    ],
  };
  writeTable("celestials", payload);
  const streamed = readStaticJsonTable("celestials");
  assert.equal(streamed.success, true);
  assert.deepEqual(streamed.data, payload);
  assert.deepEqual(Object.keys(streamed.data), Object.keys(payload));

  // Not the `{ ..., celestials: [objects] }` shape: still the JSON it always was.
  const odd = { celestials: { "1": { itemID: 1 } } };
  writeTable("celestials", odd);
  const fallback = readStaticJsonTable("celestials");
  assert.equal(fallback.success, true);
  assert.deepEqual(fallback.data, odd);

  fs.rmSync(path.join(dataDir, "celestials"), { recursive: true, force: true });
  const missing = readStaticJsonTable("celestials");
  assert.equal(missing.success, false);
  assert.equal(missing.error.code, "ENOENT");
});

test("referenceData reads first: the gameStore cache reuses the same parsed table", () => {
  writeTable("solarSystems", { solarSystems: [{ solarSystemID: 30000142, solarSystemName: "Jita" }] });
  referenceData.clearReferenceCache();

  const fromReference = referenceData.readStaticTable(TABLE.SOLAR_SYSTEMS);
  const fromStore = database.read("solarSystems", "/");
  assert.equal(fromStore.success, true);
  assert.equal(fromStore.data, fromReference);
  assert.equal(
    referenceData.readStaticRows(TABLE.SOLAR_SYSTEMS)[0],
    database.read("solarSystems", "/solarSystems/0").data,
  );
});

test("gameStore reads first: referenceData reuses the same parsed table", () => {
  writeTable("stations", { stations: [{ stationID: 60003760, stationName: "Jita IV - Moon 4" }] });
  referenceData.clearReferenceCache();

  const fromStore = database.read("stations", "/");
  assert.equal(fromStore.success, true);
  const fromReference = referenceData.readStaticTable(TABLE.STATIONS);
  assert.equal(fromReference, fromStore.data);
  assert.equal(fromReference.stations[0].stationName, "Jita IV - Moon 4");
});

test("tables that are not shared keep a copy on each side", () => {
  writeTable("shipTypes", { ships: [{ shipTypeID: 587 }] });
  referenceData.clearReferenceCache();
  const fromReference = referenceData.readStaticTable(TABLE.SHIP_TYPES);
  const fromStore = database.read("shipTypes", "/").data;
  assert.deepEqual(fromReference, fromStore);
  assert.notEqual(fromReference, fromStore);

  // typeDogma is normalized on the referenceData side, so it can never be the stored object.
  writeTable("typeDogma", {
    attributeTypesByID: {},
    effectTypesByID: {},
    typesByTypeID: { "587": { typeID: 587, attributes: { "9": 450 }, effects: [] } },
  });
  referenceData.clearReferenceCache();
  const dogma = referenceData.readStaticTable(TABLE.TYPE_DOGMA);
  const stored = database.read("typeDogma", "/").data;
  assert.notEqual(dogma, stored);
  assert.equal(dogma.typesByTypeID["587"].attributeCount, 1);
});

test("clearReferenceCache drops the shared parse, so the next read sees the file again", () => {
  writeTable("stargates", { stargates: [{ itemID: 1 }] });
  referenceData.clearReferenceCache();
  const first = referenceData.readStaticTable(TABLE.STARGATES);
  assert.equal(database.read("stargates", "/").data, first);

  writeTable("stargates", { stargates: [{ itemID: 1 }, { itemID: 2 }] });
  referenceData.clearReferenceCache([TABLE.STARGATES]);
  const second = referenceData.readStaticTable(TABLE.STARGATES);
  assert.notEqual(second, first);
  assert.equal(second.stargates.length, 2);

  // A full clear does the same for every table it held.
  writeTable("stargates", { stargates: [] });
  referenceData.clearReferenceCache();
  assert.equal(referenceData.readStaticTable(TABLE.STARGATES).stargates.length, 0);
});

test("a missing shared table is the empty fallback and is not published", () => {
  fs.rmSync(path.join(dataDir, "asteroidBelts"), { recursive: true, force: true });
  referenceData.clearReferenceCache();
  assert.deepEqual(referenceData.readStaticTable(TABLE.ASTEROID_BELTS), {});
  assert.equal(
    share.takeSharedStaticTable("asteroidBelts", path.join(dataDir, "asteroidBelts", "data.json")),
    undefined,
  );
});
