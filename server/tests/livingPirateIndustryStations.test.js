"use strict";

require("./helpers/testEnv")({ testWorld: true });
const reference = require("./helpers/referenceData").linkWorldData();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateIndustryStations, policy } = require("../src/space/npc/ambientTraffic/livingPirateIndustryStations");
const { createFactionAccess } = require("../src/space/npc/ambientTraffic/livingFactionAccess");

test("selection validation refuses foreign employers, ownership and converted addresses with a named log", () => {
  const row = { stationID: 60012862, systemID: 30004619, corporationID: 1000135 };
  const cases = [
    [{ ...row, corporationID: 1000138 }, {}, "OWNER_NOT_A_FACTION_EMPLOYER"],
    [{ ...row, stationID: "60012862" }, {}, "INVALID_STATION_SELECTION_ID"],
    [row, { getStationByID: () => null }, "CONVERTED_STATION_MISSING"],
    [row, { getStationByID: () => ({ stationID: row.stationID, corporationID: 42 }) }, "STATION_NOT_OWNED_BY_SELECTED_EMPLOYER"],
    [row, { getStationByID: () => ({ stationID: row.stationID, corporationID: row.corporationID, solarSystemID: 1 }) }, "CONVERTED_SYSTEM_MISMATCH"],
    [row, { getSolarSystemByID: () => null }, "CONVERTED_SYSTEM_MISMATCH"],
  ];
  for (const [selection, overrides, reason] of cases) {
    const logs = [];
    const world = { getStationByID: () => ({ ...row, solarSystemID: row.systemID }),
      getSolarSystemByID: id => ({ solarSystemID: id }), ...overrides };
    const registry = createPirateIndustryStations({ world, warn: line => logs.push(line),
      selections: { revision: 1, factions: [{ factionID: 500020, extraFactories: [selection], reserveDocks: [] }] } });
    assert.deepEqual(registry.list(), []);
    assert.equal(registry.denied[0].reason, reason);
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes(`station ${selection.stationID}`) && logs[0].includes(reason));
  }
});

test("single selected-facility reads never enumerate unrelated stations or hosting permissions", () => {
  let tableReads = 0, stationReads = 0, permissionReads = 0;
  const rows = policy.factions.flatMap(f => [...f.extraFactories, ...f.reserveDocks]);
  const byID = new Map(rows.map(s => [s.stationID, { ...s, solarSystemID: s.systemID }]));
  const world = { getStationByID: id => { stationReads++; return byID.get(Number(id)); },
    getSolarSystemByID: id => ({ solarSystemID: id }), getStations: () => { tableReads++; throw Error("unrelated station enumeration"); } };
  const audit = { rules: { empireTerritoryRevision: 1, hosting: Array.from({ length: 11000 }, () => ({
    get reason() { permissionReads++; return "unrelated"; },
  })) }, corporations: [] };
  const access = createFactionAccess({ getWorld: () => world, readAudit: () => audit });
  for (let i = 0; i < 100; i++) assert.equal(access.atStation(60012862, "industry").corporationID, 1000135);
  assert.equal(tableReads, 0);
  assert.equal(permissionReads, 0);
  assert.ok(stationReads <= rows.length + 200, `targeted reads only: ${stationReads}`);
  byID.get(60012862).corporationID = 42;
  assert.equal(access.atStation(60012862, "industry"), null, "in-place ownership revocation is visible");
});

test("all five factions load selected material shelves without adding stock or factory queues at reserve-only docks", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const world = require("../src/space/worldData");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const lendable = require("../src/space/npc/ambientTraffic/livingLendableStock");
  const warnings = [];
  const registry = createPirateIndustryStations({ world, warn: line => warnings.push(line) });
  assert.deepEqual(warnings, []);
  assert.equal(registry.list().length, 7);
  const audit = { rules: { empireTerritoryRevision: 1 }, corporations: [] };
  const access = createFactionAccess({ getWorld: () => world, readAudit: () => audit, selectedStations: registry });
  const supply = require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
    ledger: { factionAccess: access, factionResources: { available: () => 0 } }, catalog,
  });
  const before = JSON.stringify(audit);
  const profiles = supply.stations();
  const projection = supply.projectionCatalog();
  for (const faction of policy.factions) {
    const factory = profiles.find(s => s.stationID === faction.extraFactories[0].stationID);
    const dock = profiles.find(s => s.stationID === faction.reserveDocks[0].stationID);
    assert.ok(Object.keys(factory.production).length > 0);
    assert.equal(factory.seedBaseStock, false);
    assert.equal(dock.seedBaseStock, false);
    assert.equal(catalog.getInitialQuantity(factory, catalog.getGood(34)), 0);
    assert.equal(catalog.getInitialQuantity(dock, catalog.getGood(34)), 0);
    assert.equal(lendable.keepTarget(dock, 34, catalog), 200000, "reuse the existing shared rule");
    assert.equal(lendable.keepTarget(dock, 1223, catalog), 2000, "the dock's actual 50% refinery yield sets its Bistot shelf");
    if (factory.stationID !== dock.stationID) {
      assert.deepEqual(dock.production, {});
      for (const good of catalog.GOODS.filter(g => !catalog.PROCUREMENT_INPUT_GOODS.includes(g))) {
        assert.equal(catalog.getTargetQuantity(dock, good), 0, "no finished-product shelf at a reserve-only dock");
      }
    }
    const inspection = projection.STATIONS.filter(s => s.factionID === faction.factionID && s.industryEligibilityReason);
    assert.ok(inspection.some(s => s.industryEligibilityReason === "NOT_SELECTED_FOR_INDUSTRY"));
    for (const station of inspection.filter(s => s.industryEligibilityReason === "NOT_SELECTED_FOR_INDUSTRY")) {
      assert.deepEqual(station.production, {});
      assert.deepEqual(station.demand, {});
      assert.notEqual(station.factionResourceAccess, true);
    }
  }
  assert.equal(JSON.stringify(audit), before, "loading the selection does not reshape an upgraded world's HQ plan");
  assert.deepEqual(access.stations("industry"), [], "no salvage or planetary grant enrollment");
});
