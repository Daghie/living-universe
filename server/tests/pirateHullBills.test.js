"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const reference = require("./helpers/referenceData");
reference.linkReferenceData();
const skip = reference.requireTables(["itemTypes", "industryBlueprints"]);
const test = require("node:test"), assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const database = require("../src/gameStore");
const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const bills = require("../src/_secondary/factionHullBills.json");
const { createHullBillBuilder, PIRATE_HULL_NAMES } = require("../../tools/build-faction-hull-bills");
test.after(() => database._closeSqliteForTests());
function builder() {
  return createHullBillBuilder({ types: database.read("itemTypes", "/").data.types,
    definitions: database.read("industryBlueprints", "/").data.blueprintDefinitions,
    bills, getGood: catalog.getGood });
}

test("R3 the original 24 reviewed bills remain byte-exact and reproduce from native data", { skip }, () => {
  const existing = Object.fromEntries(Object.entries(bills.entries).filter(([, row]) => !PIRATE_HULL_NAMES.includes(row.name)));
  assert.equal(Object.keys(existing).length, 24);
  assert.equal(createHash("sha256").update(JSON.stringify(existing)).digest("hex"),
    "06d9787f386419002b15279cb1d0ecce1fcfb6cd991d380caa513b080d8dd7f0");
  const build = builder();
  for (const entry of Object.values(existing)) assert.equal(JSON.stringify(build.buildEntry(entry.name)), JSON.stringify(entry), entry.name);
});

for (const name of PIRATE_HULL_NAMES) test(`R3 ${name}: reviewed native-value bill preserves physical NET`, { skip }, () => {
  const build = builder();
  const actual = bills.entries[build.typeID(name)];
  assert.ok(actual, `${name}: saved native-value bill`);
  assert.equal(JSON.stringify(actual), JSON.stringify(build.buildEntry(name)));
  assert.equal(actual.rule, "native-ingredient-value");
  assert.equal(actual.eveValueISK, actual.physicalValueISK + actual.mineralValueISK);
  const net = actual.eveMaterials.filter(row => /NET Resonator$/.test(row.name));
  assert.equal(net.length, 1);
  assert.equal(actual.physicalValueISK, net[0].quantity * net[0].unitValueISK);
  assert.deepEqual(actual.materials.slice(3), [{ typeID: net[0].typeID, typeName: net[0].name,
    quantityPerRun: net[0].quantity }]);
});
