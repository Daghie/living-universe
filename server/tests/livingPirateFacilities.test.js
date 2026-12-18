"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const world = require("./helpers/referenceData").linkWorldData();
const assert = require("node:assert/strict");

const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const workforce = require(root + "livingEconomyIndustrialWorkforce");
const stateStore = require(root + "livingEconomyState");
const { createFactionAccess } = require(root + "livingFactionAccess");
const { EMPLOYERS } = require(root + "factionProductionOwners");

function station(offset, overrides = {}) {
  return {
    stationID: 61_000_000 + offset, systemID: 30_000_000 + offset, corporationID: 1_000_001, factionID: 500001,
    raceID: 1, regionID: 10000002, hubTier: "local", security: 0.9, demand: {},
    production: { [catalog.CATEGORY.COMBAT_MODULE]: 1 }, seedBaseStock: false, factionResourceAccess: true, ...overrides,
  };
}

test("pirate facilities: an owned headquarters, never a borrowed one, and never free stock", () => {
  const pirate = EMPLOYERS.find((e) => e.pirate);
  let ownerID = pirate.corporationID;
  const audit = { rules: { empireTerritoryRevision: 1 }, corporations: [{ corporationID: pirate.corporationID,
    bases: [{ stationID: 10, systemID: 1, kind: "headquarters" }, { stationID: 11, systemID: 1, kind: "outpost" }] }] };
  const access = createFactionAccess({ readAudit: () => audit,
    selectedStations: { at: () => null, list: () => [], denied: [] }, getWorld: () => ({
    getSolarSystemByID: () => null,
    getStationByID: (stationID) => ({ stationID, ownerID, solarSystemID: 1 }) }) });
  const granted = access.productionStations().filter((b) => b.corporationID === pirate.corporationID);
  assert.deepEqual(granted.map((b) => [b.stationID, b.pirateFacility]), [[10, true]]);
  assert.equal(access.pirateFacilities().denied.length, 0);
  assert.equal(access.atStation(10, "industry")?.corporationID, pirate.corporationID);
  // Pirates stay out of stations("industry"): that list grants starting stock.
  assert.equal(access.stations("industry").some((b) => b.corporationID === pirate.corporationID), false);
  // The employer stops owning the station: no cross-corporation use is granted.
  ownerID += 1;
  assert.equal(access.productionStations().some((b) => b.corporationID === pirate.corporationID), false);
  const { granted: none, denied } = access.pirateFacilities();
  assert.equal(none.length, 0);
  assert.deepEqual(denied.map((d) => [d.stationID, d.corporationID, d.reason]),
    [[10, pirate.corporationID, "STATION_NOT_OWNED_BY_EMPLOYER"]]);
  assert.equal(access.atStation(10, "industry"), null);
});

test("a pirate facility gets no per-station default workforce in the legacy seed path", () => {
  const facility = station(3, { pirateFacility: true, corporationID: 1000135, factionID: 500020 });
  const state = stateStore.buildDefaultState();
  state.industryPilots = {};
  state.nextIndustryPilotNumber = 1;
  const before = Object.keys(state.industryPilots).length;
  workforce.seed(state, 1_800_000_000_000, [facility]);
  // Only the ten-per-faction floor may be filled (seedIndex >= 10000); the 2-3
  // default workers every ordinary station gets are never conjured at a facility.
  const rows = Object.values(state.industryPilots).filter((p) => Number(p.stationID) === facility.stationID);
  assert.ok(rows.length <= 10);
  assert.ok(rows.every((p) => Number(p.seedIndex) >= 10_000));
  assert.equal(before, 0);
});

test("the planning view lists each pirate corporation's own headquarters as a facility",
  { skip: world.available ? false : world.reason }, () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({
    ledger, catalog, getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw new Error("faction production reached the public market"); },
    commitFactionSource: () => {},
  });
  const owners = require(root + "factionProductionOwners");
  const { granted, denied } = ledger.factionAccess.pirateFacilities();
  assert.ok(granted.length > 0, "at least one pirate headquarters is an authorized facility");
  const worldData = require("../src/space/worldData");
  for (const facility of granted) {
    const employer = owners.getEmployer(facility.corporationID);
    assert.equal(employer?.pirate, true);
    const row = worldData.getStationByID(facility.stationID);
    assert.equal(Number(row.corporationID || row.ownerID), facility.corporationID, "owned by the employer");
    const planned = catalog.getFactionIndustryStation(facility);
    assert.ok(Object.keys(planned.production).length > 0, "a production profile exists");
  }
  const view = supply.stations().filter((s) => s.pirateFacility);
  assert.deepEqual(view.map((s) => s.stationID).sort(), granted.map((s) => s.stationID).sort());
  // No pirate facility appears in the list that hands out starting salvage and PI.
  assert.equal(ledger.factionAccess.stations("industry").some((b) => owners.getEmployer(b.corporationID)?.pirate), false);
  assert.equal(denied.length, 0, "the shipped territory plan has no unowned pirate headquarters");
});


test("factory refining refuses a pirate ore outpost that the owner did not select", () => {
  const pirate = EMPLOYERS.find(e => e.pirate);
  const audit = { rules: { empireTerritoryRevision: 1 }, corporations: [{ corporationID: pirate.corporationID,
    bases: [{ stationID: 10, systemID: 1, kind: "headquarters" }, { stationID: 11, systemID: 1, kind: "outpost" },
      { stationID: 12, systemID: 1, kind: "outpost" }] }] };
  const access = createFactionAccess({ readAudit: () => audit,
    selectedStations: { at: () => null, list: () => [], denied: [] }, getWorld: () => ({
    getSolarSystemByID: () => null,
    getStationByID: id => ({ stationID: id, ownerID: id === 12 ? 999 : pirate.corporationID, solarSystemID: 1 }) }) });
  const originals = [{ stationID: 10, corporationID: pirate.corporationID, pirateFacility: true },
    { stationID: 20, corporationID: 1000001, production: { empire: true } }];
  const view = require("../src/_secondary/pirateFactoryMaterials").materialStations({ factionAccess: access },
    { getStation: id => ({ stationID: id }) }, originals);
  // #257 S2/S3 and the owner's 3 Oct station list: an owned outpost is no
  // longer a material/reserve base unless it is one of the explicit selections.
  assert.deepEqual(view.map(s => s.stationID).sort((a, b) => a - b), [10, 20]);
  assert.equal(view.find(s => s.stationID === 11), undefined);
  assert.deepEqual(view.find(s => s.stationID === 20), originals[1]);
  assert.deepEqual(access.productionStations().map(s => s.stationID), [10], "unselected outposts cannot manufacture");
});
