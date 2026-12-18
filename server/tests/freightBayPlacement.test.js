"use strict";
require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkReferenceData();
const test = require("node:test"), assert = require("node:assert/strict");
const skip = reference.available ? false : reference.reason;
const fitted = require("../src/space/npc/governance/fittedShipProfile");
const registry = require("../src/space/npc/governance/npcCatalogRegistry");
const authoring = require("../src/space/npc/governance/doctrineAuthoring");
const planner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");
const { freezeCargo } = require("../src/_secondary/capsuleerRecovery/freightCustody");

function offer(typeID, volume, profile, extra = {}) {
  return { factionLogistics: true, good: { typeID, volume, category: "mineral", shipmentQuantity: 1 },
    sourceStation: { stationID: 10 }, destinationStation: { stationID: 20 },
    routeSpec: { allowedLogisticsClasses: [profile.logisticsClass], riskBand: "highsec", routeClass: "feeder" },
    sourceAvailable: 1e9, destinationNeeded: 1e9, sourceUnitPrice: 1,
    jumps: 1, travelMinutes: 1, score: 1, ...extra };
}
function load(typeID, volume, fp, extra = {}) {
  const profile = { logisticsClass: "feeder", maximumCargoValueISK: 1e12, capacityM3: fp.cargoCapacityM3,
    fittedProfile: fp };
  return planner.chooseForFlight({}, 10, [offer(typeID, volume, profile, extra)], profile);
}
function frozen(candidate) {
  const actor = { actorID: "carrier", role: "hauler", stockReservationID: "finite-fit" };
  const job = { typeID: candidate.good.typeID, quantity: candidate.quantity, cargoBays: candidate.cargoBays };
  freezeCargo(job, { actorIDs: [actor.actorID] }, { [actor.actorID]: actor }, 1);
  return job.carrierCargoByActorID[actor.actorID].items;
}
function accepts(fp, bay, typeID) {
  return bay.kind === "general" || fitted.haulCapacityForTypeM3({ ...fp,
    cargoCapacityM3: 0, fleetHangarM3: 0, holdCapacities: { [bay.key]: bay.capacityM3 } }, typeID) > 0;
}

test("fleet hangar loads first and ordinary cargo takes its remainder", { skip }, () => {
  const fp = { source: "fitted", cargoCapacityM3: 100, fleetHangarM3: 1000, holdCapacities: {} };
  const candidate = load(authoring.itemTypeIDByName("Tritanium"), 1, fp);
  assert.equal(candidate.quantity, 990);
  assert.deepEqual(frozen(candidate), [
    { typeID: candidate.good.typeID, quantity: 900, flagID: 155, hold: "fleetHangar" },
    { typeID: candidate.good.typeID, quantity: 90, flagID: 5, hold: "cargo" },
  ]);
});

test("each bay retains its own 90 percent margin and an indivisible unit never straddles bays", { skip }, () => {
  const fp = { source: "fitted", cargoCapacityM3: 1500, fleetHangarM3: 1600, holdCapacities: {} };
  const candidate = load(authoring.itemTypeIDByName("Tritanium"), 1000, fp);
  assert.equal(candidate.quantity, 2);
  assert.equal(frozen(candidate).reduce((sum, row) => sum + row.quantity, 0), 2);
});

test("a legal ore bay fills first; minerals and packaged hulls receive cargo capacity only", { skip }, () => {
  const fp = { source: "fitted", cargoCapacityM3: 100, fleetHangarM3: 0, holdCapacities: { generalMining: 1000 } };
  const ore = authoring.itemTypeIDByName("Veldspar"), mineral = authoring.itemTypeIDByName("Tritanium");
  const candidate = load(ore, 1, fp);
  assert.equal(candidate.quantity, 990);
  assert.equal(frozen(candidate)[0].flagID, 134);
  assert.equal(frozen(candidate)[0].quantity, 900);
  assert.equal(load(mineral, 1, fp).quantity, 90);
  assert.equal(load(authoring.itemTypeIDByName("Merlin"), 2500, fp), null);
});

test("every catalogue hauler sizes exactly the quantity frozen into legal physical bays", { skip }, () => {
  const store = require("../src/services/inventory/itemStore");
  const goods = ["Veldspar", "Tritanium", "Merlin", "Antimatter Charge S", "Mechanical Parts",
    "Fullerite-C50", "Water", "Astrahus", "Helium Isotopes"].map(name => [name,
      store.getInventoryItemUnitVolume({ typeID: authoring.itemTypeIDByName(name), singleton: 0 })]);
  const rows = [], failures = [];
  for (const catalog of registry.listAllDoctrines()) for (const doctrine of catalog.doctrines) {
    if (!doctrine.logisticsProfile && doctrine.role !== "hauler") continue;
    const fp = fitted.resolveFittedProfile({ shipTypeID: doctrine.shipTypeID, modules: doctrine.modules,
      pilotSkills: doctrine.pilotSkills });
    assert.equal(fp.source, "fitted", doctrine.doctrineID);
    for (const [name, volume] of goods) {
      const typeID = authoring.itemTypeIDByName(name), candidate = load(typeID, volume, fp);
      const expected = fitted.maximumUnitsForTypeM3(fp, typeID, volume, { fillFraction: 0.9 });
      const placed = candidate ? frozen(candidate) : [];
      const bays = fitted.listHaulHolds(fp);
      rows.push({ catalog: catalog.key, doctrineID: doctrine.doctrineID, hull: fp.typeName, good: name,
        holds: bays.map(bay => ({ key: bay.key, flagID: bay.definition?.flagID || (bay.key === "fleetHangar" ? 155 : 5),
          capacityM3: bay.capacityM3, accepts: accepts(fp, bay, typeID) })),
        sized: candidate?.quantity || 0, expected, placed });
      if ((candidate?.quantity || 0) !== expected) failures.push(`${doctrine.doctrineID}/${name}: sized ${candidate?.quantity}, expected ${expected}`);
      if (placed.reduce((sum, row) => sum + row.quantity, 0) !== expected) failures.push(`${doctrine.doctrineID}/${name}: placed quantity differs`);
      for (const row of placed) {
        const bay = bays.find(bay => (bay.definition?.flagID || (bay.key === "fleetHangar" ? 155 : 5)) === row.flagID);
        if (!bay || !accepts(fp, bay, typeID) || row.quantity * volume > bay.capacityM3 * 0.9 + 1e-7)
          failures.push(`${doctrine.doctrineID}/${name}: illegal or overfilled flag ${row.flagID}`);
      }
    }
  }
  if (process.env.FREIGHT_BAY_REPORT) require("node:fs").writeFileSync(process.env.FREIGHT_BAY_REPORT, JSON.stringify(rows, null, 2));
  assert.ok(rows.length > 250, "all hauling catalogue fits are covered");
  assert.deepEqual(failures, []);
});

test("ship maintenance bays require assembled ships and add no packaged freight capacity", { skip }, () => {
  const rules = require("../src/services/ship/shipMaintenanceBayRules");
  const host = { typeID: authoring.itemTypeIDByName("Bowhead") };
  const ship = { typeID: authoring.itemTypeIDByName("Merlin"), categoryID: 6, singleton: 0 };
  assert.equal(rules.validateShipMaintenanceBayContents(host, ship).success, false);
  assert.equal(rules.validateShipMaintenanceBayContents(host, { ...ship, singleton: 1 }).success, true);
});

test("returning a two-bay load strips the whole shipment and preserves unrelated cargo", () => {
  const freight = require("../src/_secondary/capsuleerRecovery/freightCustody");
  const saved = { cargo: [
    { typeID: 34, quantity: 900, flagID: 155, freightJobID: "split", cargoPurpose: "living_economy_manifest" },
    { typeID: 34, quantity: 90, flagID: 5, freightJobID: "split", cargoPurpose: "living_economy_manifest" },
    { typeID: 34, quantity: 10, flagID: 5, freightJobID: "another", cargoPurpose: "living_economy_manifest" },
    { typeID: 34, quantity: 20, flagID: 27, moduleID: 123 },
  ] };
  const unrelated = structuredClone(saved.cargo.slice(2));
  freight.stripReturnedCargo(saved, [{ typeID: 34, quantity: 900, flagID: 155 },
    { typeID: 34, quantity: 90, flagID: 5 }], "split");
  assert.deepEqual(saved.cargo, unrelated);
});
