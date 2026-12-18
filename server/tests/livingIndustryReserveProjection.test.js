"use strict";

require("./helpers/testEnv")({ testWorld: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const inspector = require("../src/space/npc/ambientTraffic/livingEconomyInspector");

const NOW = 1_790_938_200_000;

function project(stations, balances = []) {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  return inspector.getIndustryProjection({
    state: {},
    // This is the runtime's overlay contract: getStation still reads the raw
    // catalog, while STATIONS carries the authorized planning profiles.
    catalog: Object.create(catalog, { STATIONS: { value: stations } }),
    factionStock: { state: "available", balances },
  }, { factionID: stations[0].factionID, nowMs: NOW });
}

function base(stationID, corporationID, factionID) {
  return require("../src/space/npc/ambientTraffic/livingEconomyCatalog")
    .getFactionIndustryStation({ stationID, corporationID, factionID });
}

test("working shortages and long-term stockpile gaps have separate native projection fields", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const original = base(60012859, 1000135, 500020);
  const policy = { revision: 2, factions: [{ factionID: 500020, bases: [{ stationID: original.stationID,
    working: { 34: 100 }, quantities: { 34: 1000 } }] }] };
  const station = require("../src/_secondary/mineralReservePolicy").stationView(original, policy);
  const projection = project([station], [{ factionID: 500020, stationID: station.stationID, typeID: 34, available: 25 }]);
  const row = projection.detail.materials.find(row => row.typeID === 34);
  assert.equal(row.target, 100);
  assert.equal(row.workingShortage, 75);
  assert.equal(row.stockpileTarget, 1000);
  assert.equal(row.stockpileGap, 975);
});

test("Serpentis stock reports the shared reserves at both HQs, including unheld ore", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const stations = [base(60012859, 1000135, 500020), base(60013993, 1000157, 500020)];
  const before = structuredClone(stations);
  const projection = project(stations);
  const tritanium = projection.detail.materials.find(row => row.typeID === 34);
  const bistot = projection.detail.materials.find(row => row.typeID === 1223);
  assert.equal(tritanium.target, 400_000);
  assert.deepEqual(tritanium.stationRows.map(row => [row.stationID, row.target, row.available]),
    [[60012859, 200_000, 0], [60013993, 200_000, 0]]);
  assert.deepEqual(bistot.stationRows.map(row => [row.stationID, row.target, row.available]),
    [[60012859, 2_900, 0], [60013993, 2_000, 0]]);
  assert.equal(bistot.quantity, 0);
  const summary = projection.factions.find(row => row.factionID === 500020).materials;
  assert.ok(summary.targetUnits > 400_000);
  assert.equal(summary.fillPercent, 0);
  assert.deepEqual(stations, before, "a read does not mutate the authorized profiles");
});

test("every pirate and an empire overlay use reserve targets while products keep ordinary demand", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const lendable = require("../src/space/npc/ambientTraffic/livingLendableStock");
  const rows = [
    [60012568, 1000127, 500010], [60013069, 1000138, 500011],
    [60014944, 1000134, 500012], [60014326, 1000162, 500019],
    [60012859, 1000135, 500020], [60000880, 98190102, 500001],
  ];
  for (const ids of rows) {
    const station = base(...ids);
    const projection = project([station]);
    // rareOreStockTargets reserves Bistot for pirate bases. Empire reserves
    // instead cover the basic ore shelves and their admitted advanced inputs.
    const typeIDs = ids[2] === 500001 ? [34, 37, 1224, 1230] : [34, 37, 1223, 1230];
    for (const typeID of typeIDs) {
      const target = lendable.keepTarget(station, typeID, catalog);
      const material = projection.detail.materials.find(row => row.typeID === typeID);
      assert.ok(target > 0, `fixture ${ids[2]}:${typeID} has a reserve`);
      assert.equal(material.target, target, `${ids[2]}:${typeID} matches the freight reserve`);
    }
    for (const row of projection.detail.products) {
      assert.equal(row.target, catalog.getTargetQuantity(station, catalog.getGood(row.typeID)));
    }
  }
});

test("a held material joins its target once and observed foreign berths add no reserve", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const station = base(60012859, 1000135, 500020);
  const projection = project([station], [
    { factionID: 500020, stationID: 60012859, typeID: 34, available: 123 },
    { factionID: 500020, stationID: 6999, typeID: 34, available: 5 },
  ]);
  const row = projection.detail.materials.find(row => row.typeID === 34);
  assert.equal(row.target, 200_000);
  assert.equal(row.quantity, 128);
  assert.deepEqual(row.stationRows.map(row => [row.stationID, row.target, row.available]),
    [[60012859, 200_000, 123], [6999, 0, 5]]);
});

test("#578: stationRows:false leaves the per-station rows out of materials and products and changes nothing else", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const stations = [base(60012859, 1000135, 500020), base(60013993, 1000157, 500020)];
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const deps = { state: {}, catalog: Object.create(catalog, { STATIONS: { value: stations } }),
    factionStock: { state: "available", balances: [] } };
  const full = inspector.getIndustryProjection(deps, { factionID: 500020, nowMs: NOW });
  const slim = inspector.getIndustryProjection(deps, { factionID: 500020, nowMs: NOW, stationRows: false });
  assert.ok(full.detail.materials.some(row => Array.isArray(row.stationRows) && row.stationRows.length), "the default keeps them");
  for (const kind of ["materials", "products"]) assert.ok(slim.detail[kind].every(row => !("stationRows" in row)), kind);
  const strip = rows => rows.map(({ stationRows, ...rest }) => rest);
  const expected = structuredClone(full);
  expected.detail.materials = strip(expected.detail.materials);
  expected.detail.products = strip(expected.detail.products);
  // The selection's own timing and heap figures differ run to run.
  for (const answer of [slim, expected]) { delete answer.work.timingMs; delete answer.work.memoryBytes; }
  assert.deepEqual(JSON.parse(JSON.stringify(slim)), JSON.parse(JSON.stringify(expected)), "every other field is identical");
  const again = inspector.getIndustryProjection(deps, { factionID: 500020, nowMs: NOW });
  assert.deepEqual(again.detail.materials, full.detail.materials, "the full rows are untouched by the slim read");
});

test("replacement needs belong to the pilot's employer, with complete totals ahead of display limits", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const mining = 98190301, factory = 98190302;
  const station = { ...catalog.STATIONS.find(row => row.factionID === 500003), corporationID: factory };
  const actors = ["a", "b"].map(actorID => ({ actorID, corporationID: mining, factionID: 500003,
    shipTypeID: 602, stockDrawn: false, awaitingStockShipTypeID: 602, losses: 1, homeStationID: station.stationID }));
  const demands = Object.fromEntries(actors.map((actor, i) => [actor.actorID, { ...actor,
    demandID: actor.actorID, status: "pending", stationID: station.stationID, createdAtMs: NOW - (10 - i) * 1000,
    shipName: "Military Cargo label", requirements: [{ typeID: 602, quantity: 1,
      supply: { blockingReason: "NO_ELIGIBLE_PRODUCER" } }], requestedUnits: 329 }]));
  const index = inspector.buildFactionIndustryIndex({ state: { replacementDemands: demands },
    catalog: Object.create(catalog, { STATIONS: { value: [station] } }),
    factionStock: { state: "available", balances: [], custody: [] }, replacementSource: { actors } }, { nowMs: NOW });
  const projected = inspector.selectFactionIndustry(index, { factionID: 500003, corporationID: mining, activeLimit: 1, nowMs: NOW });
  assert.equal(projected.detail.replacementNeeds.waitingDestroyed, 2);
  assert.equal(projected.detail.replacementNeeds.destroyedRows.length, 1);
  assert.equal(projected.detail.replacementNeeds.destroyedRows[0].actorID, "a", "oldest active pilot first");
  assert.equal(projected.detail.replacementNeeds.destroyedRows[0].shipName, "Kestrel");
  assert.equal(projected.factions.find(row => row.factionID === 500003).corporations.find(row => row.corporationID === mining).replacementNeeds.waitingDestroyed, 2);
  assert.equal(projected.factions.find(row => row.factionID === 500003).corporations.find(row => row.corporationID === factory).replacementNeeds.waitingDestroyed, 0);
  for (const row of projected.factions.filter(row => row.factionID !== 500003)) assert.equal(row.replacementNeeds.waitingDestroyed, 0);
});
