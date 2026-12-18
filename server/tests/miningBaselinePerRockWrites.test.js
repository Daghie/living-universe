"use strict";

// b23 D1.1: seeding a belt's baseline rows used to write the whole
// /systems/<id>/entities map. A write at that path marks every 32-rock row of
// the system dirty, so the next flush re-serialised the whole system on the game
// thread (about 2 MB and 250 ms at 5,700 rocks in the b22 bundle-end run).
// Seeding now writes one path per seeded rock: the flush re-serialises only the
// rows those rocks fall in (plus the system record row when it needs a marker).

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const reference = require("./helpers/referenceData").linkReferenceData();
const database = require("../src/gameStore");
const ledger = require("../src/utils/mainThreadBlockLedger");
const fixture = require("./helpers/miningRowFixture");
const mining = require("../src/services/mining/miningRuntimeState");

const T = "miningRuntimeState";
test.after(() => database._closeSqliteForTests());

function seedBigSystem(systemID) {
  // 4 belts x 500 rocks: 64 rock rows of 32, the shape of a busy played system.
  assert.equal(database.write(T, `/systems/${systemID}`, fixture.system(systemID, 4, 500, 2)).success, true);
  assert.equal(database.flushTableSync(T).success, true);
  ledger.takeTelemetryWindow();
}

function rowsReserialised() {
  assert.equal(database.flushTableSync(T).success, true);
  const row = ledger.takeTelemetryWindow().rows.find(entry => entry.table === T);
  return row ? row.serializedRows : 0;
}

test("seeding one generated ice rock re-serialises one rock row, not the whole system", () => {
  const systemID = 30002001;
  seedBigSystem(systemID);
  const newRockID = 9_100_000_000_001;
  const result = mining.ensurePersistedGeneratedResourceBaselines(systemID, [{
    solarSystemID: systemID, family: "ice", siteID: 777001,
    members: [{ entityID: newRockID, visualTypeID: 16264, yieldTypeID: 16264, unitVolume: 1000,
      originalQuantity: 50, originalRadius: 900 }],
  }], { nowMs: 1_800_000_000_000 });
  assert.equal(result.success, true);
  assert.equal(result.data.seededCount, 1);
  assert.equal(result.data.persistedCount, 2001);
  const rows = rowsReserialised();
  assert.ok(rows >= 1 && rows <= 2, `re-serialised ${rows} rows (whole system is 65)`);

  const entities = database.read(T, `/systems/${systemID}/entities`).data;
  assert.equal(Object.keys(entities).length, 2001);
  assert.equal(entities[String(newRockID)].remainingQuantity, 50);
  const firstRock = String(fixture.BELT_BASE);
  assert.equal(entities[firstRock].remainingQuantity, 400, "unrelated saved rocks are untouched");
});

test("an existing (depleted) generated rock wins and writes nothing", () => {
  const systemID = 30002002;
  seedBigSystem(systemID);
  const existingID = fixture.BELT_BASE + 3;
  assert.equal(database.write(T, `/systems/${systemID}/entities/${existingID}/remainingQuantity`, 0).success, true);
  assert.equal(database.flushTableSync(T).success, true);
  ledger.takeTelemetryWindow();
  const result = mining.ensurePersistedGeneratedResourceBaselines(systemID, [{
    solarSystemID: systemID, family: "ice", siteID: 777002,
    members: [{ entityID: existingID, yieldTypeID: 16264, originalQuantity: 50 }],
  }]);
  assert.equal(result.data.seededCount, 0);
  assert.equal(rowsReserialised(), 0);
  assert.equal(database.read(T, `/systems/${systemID}/entities/${existingID}`).data.remainingQuantity, 0);
});

test("seeding one asteroid belt rock re-serialises one rock row, not the whole system",
  { skip: reference.available ? false : reference.reason }, t => {
    const systemID = 30002003;
    seedBigSystem(systemID);
    const newRockID = 9_200_000_000_001;
    t.mock.method(require("../src/space/asteroids"), "buildSystemAsteroidEntities", () => ({
      success: true,
      data: { beltIDs: [40_291_748], entities: [{ itemID: newRockID, typeID: 1230, kind: "asteroid",
        beltID: 40_291_748, radius: 800, position: { x: 0, y: 0, z: 0 } }] },
    }));
    const result = mining.ensurePersistedAsteroidBaselines(systemID, { beltIDs: [40_291_748] });
    assert.equal(result.success, true);
    assert.equal(result.data.seededCount, 1, "the reference data resolves a Veldspar rock");
    assert.equal(result.data.persistedCount, 2001);
    const rows = rowsReserialised();
    assert.ok(rows >= 1 && rows <= 2, `re-serialised ${rows} rows (whole system is 65)`);
    assert.ok(database.read(T, `/systems/${systemID}/entities/${newRockID}`).data);
  });
