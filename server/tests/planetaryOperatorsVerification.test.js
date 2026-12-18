"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const catalogModule = require("../src/_secondary/planetaryOperators/catalog");
const { DIRECT_INPUTS, recipeNeeds } = require("../src/_secondary/planetaryOperators/reserves");
const { selectPlanets, assignLanes } = require("../src/_secondary/planetaryOperators/selection");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { HOUR_MS } = require("../src/_secondary/planetaryOperators/accrual");
const catalog = catalogModule.defaultCatalog();
const WATER = catalog.byName("Water"), NANITES = catalog.byName("Nanites");
const employer = EMPLOYERS[0], factionID = employer.factionID;
// Read only generated static JSON. No world database or mutable table is opened.
const referenceRoot = path.resolve(__dirname, "../../_local/gameStore/data");
const missing = ["itemTypes", "planetSchematics", "industryBlueprints"].filter(table =>
  !fs.existsSync(path.join(referenceRoot, table, "data.json")));
const referenceSkip = missing.length ? `PI reference data unavailable: ${missing.join(", ")}` : false;
let reference;
function references() {
  if (!reference) reference = Object.fromEntries(["itemTypes", "planetSchematics", "industryBlueprints"].map(table =>
    [table, JSON.parse(fs.readFileSync(path.join(referenceRoot, table, "data.json"), "utf8"))]));
  return reference;
}
const canonical = rows => rows.map(({ typeID, quantity }) => [Number(typeID), Number(quantity)]).sort((a, b) => a[0] - b[0]);

test("all 83 named PI goods and all 68 schematics match target-build reference data", { skip: referenceSkip }, () => {
  const data = references(), items = new Map(data.itemTypes.types.map(row => [row.typeID, row]));
  assert.equal(data.planetSchematics.source.buildNumber, 3724492); // target build of the 261126.2 port (was 3396210)
  let checked = 0;
  for (const product of catalog.products.values()) {
    assert.equal(items.get(product.typeID)?.name, product.name);
    assert.equal(items.get(product.typeID)?.volume, product.volume, product.name);
    if (!product.tier) continue;
    const schematic = data.planetSchematics.schematics.find(row => row.outputs.some(out => out.typeID === product.typeID));
    assert.ok(schematic, product.name);
    assert.deepEqual(canonical(product.inputs), canonical(schematic.inputs), product.name);
    assert.deepEqual(canonical(schematic.outputs), [[product.typeID, product.output]], product.name);
    checked++;
  }
  assert.equal(catalog.products.size, 83);
  assert.equal(checked, 68);
});

test("direct reserve inputs cover all twelve PI goods of the six native consuming recipes", { skip: referenceSkip }, () => {
  const data = references(), items = new Map(data.itemTypes.types.map(row => [row.typeID, row]));
  const consumers = ["Armor Command Burst I", "Mining Foreman Burst I", "Skirmish Command Burst I",
    "Nanite Repair Paste", "Structure Construction Parts", "Standup Reprocessing Facility I"];
  const expected = [];
  for (const name of consumers) {
    const blueprint = data.industryBlueprints.blueprintDefinitions.find(row => row.productName === name && row.activities?.manufacturing?.products?.length);
    assert.ok(blueprint, name);
    for (const input of blueprint.activities.manufacturing.materials) {
      if (catalog.product(input.typeID)) expected.push({ product: name, input: items.get(input.typeID).name, perRun: input.quantity });
    }
  }
  const sorted = rows => rows.map(row => JSON.stringify(row)).sort();
  assert.deepEqual(sorted(DIRECT_INPUTS), sorted(expected));
  assert.equal(new Set(DIRECT_INPUTS.map(row => row.input)).size, 12);
});

test("every supported planet type has its reference name and shattered planets remain excluded", { skip: referenceSkip }, () => {
  const items = new Map(references().itemTypes.types.map(row => [row.typeID, row]));
  for (const type of catalog.planetTypes.values()) {
    assert.equal(items.get(type.typeID)?.groupName, "Planet");
    assert.equal(type.name, items.get(type.typeID).name.replace(/^Planet \((.*)\)$/, "$1"));
    for (const id of type.species) assert.equal(catalog.product(id)?.name, items.get(id)?.name);
  }
  const shattered = [...items.values()].find(row => row.name === "Planet (Shattered)");
  assert.ok(shattered);
  assert.equal(catalog.planetType(shattered.typeID), null);
});

function store() {
  const rows = new Map();
  const copy = value => value == null ? value : structuredClone(value);
  return createFactionResources({
    read: id => {
      if (rows.has(id)) return copy(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(id + "/"));
      return children.length ? Object.fromEntries(children.map(([key, row]) => [key.slice(id.length + 1), copy(row)])) : null;
    },
    write: (id, row) => { rows.set(id, copy(row)); return true; },
    remove: id => { rows.delete(id); return true; }, flush() {}, authorize: () => true,
  });
}
function spec(product = WATER, lane = 0) {
  return { factionID, planetID: 4001, lane, planetTypeID: 11, systemID: 3001, berthStationID: 77,
    typeID: product.typeID, operatorKey: `allocation:${factionID}:shuttle:0`, staffed: true, capUnits: 1000 };
}
const rates = { unitsPerHour: 6000, p0Cost: WATER.p0Cost, capUnits: 1000, maxWindowMs: 30 * 24 * HOUR_MS, staffed: true };
function pickup(quantity, token = "pickup") {
  return { corporationID: employer.corporationID, token, planetID: 4001, stationID: 77,
    destinationStationID: 20, items: [{ typeID: WATER.typeID, quantity }], nowMs: HOUR_MS };
}

test("a lane cannot change the cargo's product while a pickup is still out", () => {
  const pool = store(), { laneID } = pool.planetary.upsertLane(spec(), 0);
  pool.planetary.accrue(laneID, HOUR_MS, rates);
  const job = pickup(40);
  pool.haulPlanetary(job);
  pool.planetary.upsertLane(spec(NANITES), HOUR_MS);
  assert.equal(pool.planetary.getLane(laneID).typeID, WATER.typeID);
  pool.cancelTransfer(job);
  pool.cancelTransfer(job);
  const row = pool.planetary.getLane(laneID);
  assert.equal(row.typeID, WATER.typeID);
  // Owner decision (4 Oct 2026): the cancelled cargo is unloaded at the pickup station.
  assert.equal(row.available, 0);
  assert.equal(pool.available(factionID, WATER.typeID, 77), 40);
  assert.equal(row.inTransit, 0);
  assert.equal(pool.available(factionID, NANITES.typeID), 0);
});

test("partial carrier returns settle each original lane only up to its debit and unload at the pickup station", () => {
  const pool = store(), lanes = [0, 1].map(lane => pool.planetary.upsertLane(spec(WATER, lane), 0).laneID);
  for (const id of lanes) pool.planetary.accrue(id, HOUR_MS, rates);
  const job = pickup(80);
  pool.haulPlanetary(job);
  const portion = (id, quantity) => ({ ...job, originalItems: job.items, portionID: id,
    items: [{ typeID: WATER.typeID, quantity }], disposition: "returned", arrivedStationID: 77, nowMs: HOUR_MS });
  for (const [id, quantity] of [["a", 30], ["b", 50]]) {
    pool.settleTransferPortion(portion(id, quantity));
    pool.releaseTransferPortion({ ...portion(id, quantity), nowMs: 2 * HOUR_MS });
  }
  // Owner decision (4 Oct 2026): returned cargo never goes back onto the planet.
  assert.deepEqual(lanes.map(id => pool.planetary.getLane(id).available), [0, 0]);
  assert.deepEqual(lanes.map(id => pool.planetary.getLane(id).inTransit), [0, 0]);
  assert.deepEqual(lanes.map(id => pool.planetary.getLane(id).undelivered), [40, 40]);
  assert.equal(pool.available(factionID, WATER.typeID, 77), 80);
});

test("retired lanes keep the return address until delivery or loss settles their cargo", () => {
  for (const delivered of [true, false]) {
    const pool = store(), { laneID } = pool.planetary.upsertLane(spec(), 0);
    pool.planetary.accrue(laneID, HOUR_MS, rates);
    pool.haulPlanetary(pickup(40));
    pool.planetary.retireLane(laneID, HOUR_MS);
    assert.equal(pool.planetary.getLane(laneID)?.inTransit, 40);
    pool.settleTransfer({ ...pickup(40), delivered, nowMs: 2 * HOUR_MS });
    assert.equal(pool.planetary.getLane(laneID), null);
    assert.equal(pool.available(factionID, WATER.typeID, 20), delivered ? 40 : 0);
  }
});

test("planet selection uses territory before a nearby planet offering more of the same resources", () => {
  const needs = new Map([[WATER.typeID, 10], [catalog.byName("Reactive Metals").typeID, 10]]);
  const picked = selectPlanets({ catalog, needs, maxPlanets: 10, candidates: [
    { planetID: 1, typeID: 11 }, { planetID: 2, typeID: 2015 },
    { planetID: 3, typeID: 13, outsideTerritory: true, jumps: 1 },
  ] });
  assert.deepEqual(picked.planets.map(row => row.planetID), [1, 2]);
});

test("covering every resource still adds enough territory planets for every needed product's lane", () => {
  const inputs = ["Broadcast Node", "Integrity Response Drones", "Nano-Factory", "Organic Mortar Applicators",
    "Recursive Computing Module", "Self-Harmonizing Power Core", "Sterile Conduits", "Wetware Mainframe",
    "Synthetic Synapses", "Nanites", "Data Chips", "Gel-Matrix Biopaste"].map(input => ({ input, perRun: 1 }));
  const needs = recipeNeeds(catalog, { directInputs: inputs });
  const candidates = [11, 12, 13, 2014, 2015, 2016, 2017, 2063].map((typeID, i) => ({ planetID: i + 1, typeID }));
  const picked = selectPlanets({ catalog, candidates, needs, maxPlanets: 10, lanesPerPlanet: 2 });
  assert.deepEqual(picked.missingNames, []);
  const assigned = assignLanes({ catalog, planets: picked.planets, needs, lanesPerPlanet: 2 });
  assert.deepEqual(assigned.blocked, []);
  assert.equal(new Set(assigned.lanes.map(row => row.typeID)).size, 12);
});
