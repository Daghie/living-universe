"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { performance } = require("node:perf_hooks");
const { createFactionAccess } = require("../src/space/npc/ambientTraffic/livingFactionAccess");
const { forSpecialty } = require("../src/services/corporation/empireEmployers");
const [systemID, factionID, regionID] = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json").systems[0];
const recipes = require("../src/space/npc/ambientTraffic/factionProductionRecipes");
const policy = require("../src/services/mining/lowsecResourcePolicy");

test("single-station access does not materialize every unrelated hosting permission", () => {
  const employer = forSpecialty(factionID, "industry");
  let unrelatedReasons = 0;
  const hosting = Array.from({ length: 11000 }, (_, i) => ({
    corporationID: employer.corporationID, stationID: 100 + i, ownerCorporationID: 42,
    get reason() { unrelatedReasons += 1; return "approved"; },
  }));
  const permission = { corporationID: employer.corporationID, stationID: 10,
    ownerCorporationID: 42, reason: "approved" };
  hosting.push(permission);
  const base = { stationID: 10, systemID, kind: "headquarters" };
  const audit = { rules: { empireTerritoryRevision: 1, hosting },
    corporations: [{ corporationID: employer.corporationID, bases: [base] }] };
  const world = {
    getStationByID: stationID => ({ stationID, solarSystemID: systemID, ownerID: 42 }),
    getStationFactionID: () => factionID,
    getSolarSystemByID: () => ({ solarSystemID: systemID, regionID, security: 0.8 }),
  };
  const access = createFactionAccess({ getWorld: () => world, readAudit: () => audit });
  for (let i = 0; i < 10; i += 1) {
    assert.equal(access.atStation(10, "industry").corporationID, employer.corporationID);
    assert.equal(access.authorizeTransport(employer, 10), true);
  }
  assert.equal(unrelatedReasons, 0, "one station must not allocate keys for the whole map");
  permission.reason = " ";
  assert.equal(access.atStation(10, "industry"), null);
  assert.equal(access.authorizeTransport(employer, 10), false);
  permission.reason = "approved";
  assert.equal(access.atStation(10, "industry").corporationID, employer.corporationID);
  audit.rules.hosting = [];
  assert.equal(access.atStation(10, "industry"), null);
  assert.equal(access.authorizeTransport(employer, 10), false);
});

test("station listing reads one territory plan and hosting list per operation", (t) => {
  const employer = forSpecialty(factionID, "mining");
  const bases = Array.from({ length: 200 }, (_, i) => ({ stationID: 100 + i, systemID, kind: "outpost" }));
  const hosting = bases.map(base => ({
    corporationID: employer.corporationID, stationID: base.stationID, ownerCorporationID: 42, reason: "approved",
  }));
  let reads = 0;
  let hostingReads = 0;
  const audit = { rules: { empireTerritoryRevision: 1, get hosting() { hostingReads += 1; return hosting; } },
    corporations: [{ corporationID: employer.corporationID, bases }] };
  const world = {
    getStationByID: stationID => ({ stationID, solarSystemID: systemID, ownerID: 42 }),
    getStationFactionID: () => factionID,
    getSolarSystemByID: () => ({ solarSystemID: systemID, regionID, security: 0.8 }),
  };
  const access = createFactionAccess({ getWorld: () => world, readAudit: () => { reads += 1; return audit; } });
  const start = performance.now();
  const result = access.stations("mining");
  t.diagnostic(`200 hosted stations: ${(performance.now() - start).toFixed(2)} ms; ${reads} plan reads; ${hostingReads} hosting scans`);
  assert.equal(result.length, 200);
  assert.equal(reads, 1);
  assert.equal(hostingReads, 1);
  hosting[0].reason = "";
  assert.equal(access.stations("mining").length, 199);
  access.configure({ corporateTerritories: audit });
  audit.corporations[0].bases = bases.slice(1);
  hosting[0].reason = "approved";
  assert.equal(access.stations("mining").length, 199);
  audit.corporations[0].bases = bases;
  assert.equal(access.stations("mining").length, 200);
  audit.rules.empireTerritoryRevision = null;
  assert.deepEqual(access.stations("mining"), []);
});

test("default advanced recipes stop after the first available catalog entry per family", (t) => {
  let lookups = 0;
  const catalog = { getGood(typeID) {
    lookups += 1;
    return { typeID, name: String(typeID), volume: 10 };
  } };
  const spec = { advancedM3: 100, moonM3: 200 };
  const start = performance.now();
  let result;
  for (let i = 0; i < 1000; i += 1) result = recipes.oreMaterials(spec, catalog);
  t.diagnostic(`1000 default advanced recipes: ${(performance.now() - start).toFixed(2)} ms; ${lookups} catalog lookups`);
  assert.equal(result.length, 2);
  assert.equal(lookups, 2000);
  const advanced = Object.values(policy.FAMILIES).filter(family => family.tier === "advanced").flatMap(family => family.typeIDs);
  const selected = recipes.oreMaterials(spec, catalog, id => id === advanced[1] || id === policy.MOON_TYPE_IDS[1] ? 100 : 0, 2);
  assert.equal(selected[0].typeID, advanced[1]);
  assert.equal(selected[1].typeID, policy.MOON_TYPE_IDS[1]);
  const fallback = recipes.oreMaterials(spec, catalog, () => 0);
  assert.deepEqual(fallback, result);
});
