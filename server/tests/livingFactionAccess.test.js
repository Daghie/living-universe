"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionAccess } = require("../src/space/npc/ambientTraffic/livingFactionAccess");
const { forSpecialty } = require("../src/services/corporation/empireEmployers");
const [systemID, factionID, regionID] = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json").systems[0];

test("pirate shared stock is confined to its own assigned stations",()=>{
  const pirate=require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e=>e.pirate);
  let ownerID=pirate.corporationID;
  const audit={rules:{empireTerritoryRevision:1},corporations:[{corporationID:pirate.corporationID,
    bases:[{stationID:10,systemID:1,kind:"headquarters"}]}]};
  const access=createFactionAccess({readAudit:()=>audit,getWorld:()=>({getSolarSystemByID:()=>null,getStationByID:stationID=>({stationID,ownerID,solarSystemID:1})})});
  assert.equal(access.authorize(pirate,10),true);
  assert.equal(access.authorize(pirate,20),false);
  assert.equal(access.stations("industry").some(b=>b.corporationID===pirate.corporationID),false);
  assert.equal(access.stations("mining").some(b=>b.corporationID===pirate.corporationID),true);
  const base = audit.corporations[0].bases[0];
  base.kind = "patrol";
  assert.equal(access.authorize(pirate,10),true, "existing owned patrol bases still hold finite ship stock");
  assert.equal(access.atStation(10,"industry"),null, "a ship berth is not a factory");
  assert.deepEqual(access.productionStations(),[], "only HQs and selected factories plan production");
  base.systemID = 2;
  assert.equal(access.authorize(pirate,10),false, "the assigned base must match the converted system");
  base.systemID = 1;
  ownerID++;assert.equal(access.authorize(pirate,10),false);
});

// Owner's 3 October 2026 station picks, issue #257 (S2/S3). These are
// independent expected IDs, not copied from the implementation's allow-list.
const piratePicks = [
  [500010, 1000127, 60012568, 30001269, 60012571, 30001269, 60012556, 30001290],
  [500011, 1000138, 60013069, 30001045, 60013060, 30001026, 60013060, 30001026],
  [500012, 1000134, 60014944, 30004708, 60014941, 30004707, 60014945, 30004710],
  [500019, 1000162, 60014326, 30001831, 60014329, 30001833, 60014329, 30001833],
  [500020, 1000135, 60012859, 30004623, 60012862, 30004619, 60012862, 30004619],
];

for (const [faction, corporationID, hq, hqSystem, factory, factorySystem, reserve, reserveSystem] of piratePicks) {
  test(`selected pirate factories and reserve docks are distinct permissions: ${faction}`, () => {
    const employer = require("../src/space/npc/ambientTraffic/factionProductionOwners").getEmployer(corporationID);
    const rows = new Map([[hq, hqSystem], [factory, factorySystem], [reserve, reserveSystem], [99, factorySystem]]
      .map(([stationID, solarSystemID]) => [stationID, { stationID, solarSystemID, corporationID }]));
    const audit = { rules: { empireTerritoryRevision: 1 }, corporations: [{ corporationID,
      bases: [{ stationID: hq, systemID: hqSystem, kind: "headquarters" }] }] };
    const world = { getStationByID: id => rows.get(Number(id)), getSolarSystemByID: id => ({ solarSystemID: id, security: -0.1 }) };
    const access = createFactionAccess({ getWorld: () => world, readAudit: () => audit });
    assert.equal(access.atStation(factory, "industry")?.corporationID, corporationID);
    assert.deepEqual(access.productionStations().filter(s => s.factionID === faction).map(s => s.stationID).sort(),
      [hq, factory].sort());
    assert.equal(access.authorize(employer, reserve), true);
    assert.equal(access.authorizeTransport(employer, factory), true);
    assert.equal(access.authorizeTransport(employer, reserve), true);
    assert.equal(access.atStation(reserve, "industry") !== null, reserve === factory,
      "a reserve-only dock has no production queue");
    assert.equal(access.authorize(employer, 99), false, "ownership alone is not selection");
    assert.equal(access.stations("industry").some(s => s.factionID === faction), false,
      "neither selection nor an HQ enrolls pirates in genesis supplies");
    rows.get(factory).corporationID = 42;
    assert.equal(access.atStation(factory, "industry"), null, "current foreign ownership revokes the factory");
    assert.equal(access.authorizeTransport(employer, factory), false);
    rows.get(factory).corporationID = corporationID;
    rows.get(factory).solarSystemID++;
    assert.equal(access.atStation(factory, "industry"), null, "a converted-system mismatch fails closed");
  });
}

test("faction access requires a real assigned base, current hosting and audited territory", () => {
  const employer = forSpecialty(factionID, "mining");
  let ownerID = 42;
  const world = { getStationByID: stationID => stationID === 10 ? { stationID, solarSystemID: systemID, ownerID } : null,
    getStationFactionID: () => factionID,
    getSolarSystemByID: () => ({ solarSystemID: systemID, regionID, security: 0.8 }) };
  const audit = { rules: { empireTerritoryRevision: 1, hosting: [{ corporationID: employer.corporationID,
    stationID: 10, ownerCorporationID: ownerID, reason: "approved hosted base" }] },
    corporations: [{ corporationID: employer.corporationID, bases: [{ stationID: 10, systemID, kind: "outpost" }] }] };
  const access = createFactionAccess({ getWorld: () => world, readAudit: () => audit });
  assert.equal(access.authorize(employer, 10), true);
  assert.equal(access.authorize(employer, 11), false);
  assert.equal(access.authorize(forSpecialty(factionID, "industry"), 10), false);
  ownerID = 43; assert.equal(access.authorize(employer, 10), false);
  ownerID = 42; audit.rules.hosting[0].reason = "";
  assert.equal(access.authorize(employer, 10), false);
  audit.rules.hosting[0].reason = "approved hosted base";
  world.getSolarSystemByID = () => ({ solarSystemID: systemID, regionID: -1 });
  assert.equal(access.authorize(employer, 10), false);
});

test("HQ serves every sister corporation; outposts serve only their function", () => {
  const miner = forSpecialty(factionID, "mining"), industry = forSpecialty(factionID, "industry");
  const foreign = forSpecialty(factionID === 500001 ? 500002 : 500001, "mining");
  const world = {
    getStationByID: stationID => ({ stationID, solarSystemID: systemID, ownerID: 42 }),
    getStationFactionID: () => factionID,
    getSolarSystemByID: () => ({ solarSystemID: systemID, regionID, security: 0.8 }),
  };
  const base = { stationID: 10, systemID, kind: "outpost", specialty: "mining" };
  const audit = { rules: { empireTerritoryRevision: 1, hosting: [{ corporationID: miner.corporationID,
    stationID: 10, ownerCorporationID: 42, reason: "Same-faction access" }] },
    corporations: [{ corporationID: miner.corporationID, bases: [base] }] };
  const access = createFactionAccess({ getWorld: () => world, readAudit: () => audit });
  assert.equal(access.authorize(miner, 10), true);
  assert.equal(access.authorize(industry, 10), false);
  assert.equal(access.authorize(foreign, 10), false);
  assert.equal(access.stations("industry").length, 0);
  base.kind = "headquarters";
  assert.equal(access.authorize(industry, 10), true);
  assert.equal(access.atStation(10, "industry").corporationID, industry.corporationID);
  assert.deepEqual(access.stations("industry").map(b => b.stationID), [10]);
  assert.equal(access.authorize(foreign, 10), false);
  const arrival = require("../src/space/npc/ambientTraffic/livingEmpireMiningBase").arrivalStation;
  audit.corporations[0].corporationID = industry.corporationID;
  audit.rules.hosting[0].corporationID = industry.corporationID;
  const catalog = { getStation: stationID => ({ stationID, systemID }) };
  const flight = { homeCorporationID: miner.corporationID, empireTerritoryRevision: 1,
    homeStationID: 20, operationalBaseStationID: 20, currentSystemID: systemID };
  assert.equal(arrival(catalog, flight, 10, access).stationID, 10, "a sister HQ accepts mining deliveries away from home");
  base.kind = "outpost"; base.specialty = "industry";
  assert.equal(arrival(catalog, flight, 10, access), null, "an industrial outpost cannot receive a miner's dropoff");
  base.kind = "headquarters";
  world.getStationFactionID = () => foreign.factionID;
  assert.equal(access.authorize(miner, 10), false);
  world.getStationFactionID = () => factionID;
  world.getSolarSystemByID = () => ({ solarSystemID: systemID, regionID, security: 0.4 });
  assert.equal(access.authorize(miner, 10), false);
});
