"use strict";

const test = require("node:test"), assert = require("node:assert/strict");
const { createMiningDestinationAccess } = require("../src/_secondary/miningDestinationAccess");
const { createFactionAccess } = require("../src/space/npc/ambientTraffic/livingFactionAccess");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const [systemID, factionID, regionID] = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json").systems[0];
const company = owners.EMPLOYERS.find(row => row.factionID === factionID && row.specialty === "mining");

function hosted() {
  const station = { stationID: 10, corporationID: 42, factionID, systemID };
  let stationReads = 0;
  const world = {
    getStations() { throw Error("delivery authorization must not list the world"); },
    getStationByID(stationID) { stationReads++; return stationID === 10
      ? { stationID, corporationID: station.corporationID, solarSystemID: systemID } : null; },
    getStationFactionID: () => station.factionID,
    getSolarSystemByID: () => ({ solarSystemID: systemID, regionID, security: 0.8 }),
  };
  const grant = { corporationID: company.corporationID, stationID: 10,
    ownerCorporationID: 42, reason: "Authorized hosted mining base" };
  const base = { stationID: 10, systemID, kind: "outpost", specialty: "mining" };
  const audit = { rules: { empireTerritoryRevision: 1, hosting: [grant] },
    corporations: [{ corporationID: company.corporationID, bases: [base] }] };
  const access = createFactionAccess({ getWorld: () => world, readAudit: () => audit });
  const destination = createMiningDestinationAccess({ employer: owners.getEmployer, access: () => access });
  return { station, grant, base, audit, destination, stationReads: () => stationReads };
}

test("a hosted destination uses current base and hosting authority, including revocation and replacement", () => {
  const f = hosted();
  assert.equal(f.destination.allows(f.station, company.corporationID), true);
  f.grant.reason = "";
  assert.equal(f.destination.allows(f.station, company.corporationID), false);
  f.grant.reason = "Authorized hosted mining base";
  assert.equal(f.destination.allows(f.station, company.corporationID), true);
  f.audit.corporations[0].bases = [];
  assert.equal(f.destination.allows(f.station, company.corporationID), false);
  f.audit.corporations[0].bases = [f.base];
  assert.equal(f.destination.allows(f.station, company.corporationID), true);
  f.station.corporationID = 43;
  assert.equal(f.destination.allows(f.station, company.corporationID), false, "hosting is for the current physical owner");
  f.station.corporationID = 42;
  f.station.factionID = factionID === 500001 ? 500002 : 500001;
  assert.equal(f.destination.allows(f.station, company.corporationID), false);
});

test("same-faction identity alone and a base for another specialty cannot authorize delivery", () => {
  const f = hosted();
  assert.equal(f.destination.allows({ ...f.station, stationID: 11 }, company.corporationID), false);
  f.base.specialty = "industry";
  assert.equal(f.destination.allows(f.station, company.corporationID), false);
  assert.equal(f.destination.allows(f.station, 999999), false);
  const industry = owners.EMPLOYERS.find(row => row.factionID === factionID && row.specialty === "industry");
  assert.equal(f.destination.allows(f.station, industry.corporationID), false);
});

test("owned destinations keep the legacy and pirate answer without any new authority lookup", () => {
  const destination = createMiningDestinationAccess({
    employer() { throw Error("owned delivery must not resolve another employer"); },
    access() { throw Error("owned delivery must not read base authority"); },
  });
  for (const corporationID of [1000009, ...owners.EMPLOYERS.filter(row => row.pirate).map(row => row.corporationID)]) {
    assert.equal(destination.allows({ corporationID, stationID: 10 }, corporationID), true);
  }
});

test("a pirate cannot acquire a hosted exception even if a supplied authority would allow it", () => {
  const pirate = owners.EMPLOYERS.find(row => row.pirate);
  const destination = createMiningDestinationAccess({ employer: owners.getEmployer,
    access() { throw Error("pirates retain physical ownership"); } });
  assert.equal(destination.allows({ stationID: 10, corporationID: 42, factionID: pirate.factionID }, pirate.corporationID), false);
});

test("repeated hosted answers each query one station and never build a world listing", () => {
  const f = hosted();
  for (let i = 0; i < 1000; i++) assert.equal(f.destination.allows(f.station, company.corporationID), true);
  assert.equal(f.stationReads(), 1000);
  f.grant.reason = "";
  assert.equal(f.destination.allows(f.station, company.corporationID), false, "no permission answer survives the next call");
  assert.equal(f.stationReads(), 1001);
});
