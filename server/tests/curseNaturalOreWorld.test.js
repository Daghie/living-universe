"use strict";
// Curse's three natural ordinary-ore slots per system are replaced by the Curse population;
// every other region keeps the natural rule unchanged.
const isolation = require("./helpers/testEnv")({ universeSiteCountDefault: 0, universeSiteCountsByFamily: { ore: 3 } });
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const world = reference.linkWorldData();
const skip = !world.available && world.reason;

test("Curse plans no natural ordinary ore; Delve, Venal, Stain and Fountain keep their three", { skip }, () => {
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(isolation.storeRoot, "ore-packs");
  require("../src/contentPacks/contentPackManager").installContentPack(
    path.join(__dirname, "../../content-packs/evejs-ore-anomalies-1.3.1.json"), { engineVersion: "0.12.9" });
  const universe = require("../src/services/dungeon/dungeonUniverseRuntime");
  const worldData = require("../src/space/worldData");
  const plan = id => universe._testing.resolveSystemSitePlan(Number(id), { families: ["ore"] });
  const systems = worldData.getSolarSystems();
  const curse = systems.filter(s => Number(s.regionID) === 10000012);
  assert.equal(curse.length, 50);
  assert.deepEqual(curse.filter(s => plan(s.solarSystemID).length > 0).map(s => s.solarSystemID), [], "no natural ore in Curse");
  for (const regionID of [10000015, 10000060, 10000022, 10000058]) {
    const planned = systems.filter(s => Number(s.regionID) === regionID && plan(s.solarSystemID).length > 0);
    assert.ok(planned.length > 0, `region ${regionID} still plans natural ore`);
    assert.ok(planned.every(s => plan(s.solarSystemID)[0].count === 3));
  }
});
