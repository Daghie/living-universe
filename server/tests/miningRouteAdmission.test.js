"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { allowsRoute } = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");

test("empire miners reject another system before station and hosting lookups", () => {
  let expensiveReads = 0;
  const plan = {
    present: true,
    corporation: () => ({ corporationID: 10, factionID: 500003 }),
    base: () => ({ stationID: 100, systemID: 1, operatingSystemIDs: [1] }),
    empireCorporation: () => true,
    hosts: () => { expensiveReads++; return true; },
  };
  const world = { getSolarSystems: () => [],
    getStationByID: () => { expensiveReads++; return null; } };
  for (let systemID = 2; systemID <= 2000; systemID++) {
    assert.equal(allowsRoute({}, { homeCorporationID: 10, operationalBaseStationID: 100 },
      { kind: "duty", systemID }, world, plan), false);
  }
  assert.equal(expensiveReads, 0);
});
