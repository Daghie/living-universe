"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { buildTargets, buildOpportunities } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const [employer] = require("../src/services/corporation/empireEmployers").EMPLOYERS;
const SALVAGE = 25606, TRIT = 34, SCRAP = 15331, NOW = 100 * 3600000;

function fixture() {
  const rows = new Map(), bases = [10, 20, 30].map(stationID => ({ corporationID: employer.corporationID,
    factionID: employer.factionID, stationID }));
  const allowed = (e, stationID) => e.factionID === employer.factionID && bases.some(b => b.stationID === stationID);
  const access = { active: () => true, authorize: allowed, authorizeTransport: allowed,
    stations: () => bases, productionStations: () => bases };
  const pool = createFactionResources({
    read(id) {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    }, write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush() {}, ...access,
  });
  const good = { typeID: SALVAGE, name: "Contaminated Nanite Compound", category: "salvage", priceAnchor: 5,
    volume: 1, targetQuantity: 2500, shipmentQuantity: 500 };
  const goods = new Map([[SALVAGE, good], [TRIT, { ...good, typeID: TRIT, name: "Tritanium", category: "mineral" }],
    [SCRAP, { ...good, typeID: SCRAP, name: "Metal Scraps", category: "scrap" }]]);
  const catalog = { CATEGORY: { SALVAGE: "salvage" }, PROCUREMENT_INPUT_GOODS: [good], getGood: id => goods.get(id),
    getTargetQuantity: (station, g) => station.mineralReserveTargets?.[g.typeID] ?? g.targetQuantity,
    getReserveTargetQuantity: (station, g) => station.mineralReservePlacementTargets?.[g.typeID] ?? g.targetQuantity,
    getStation: stationID => ({ stationID, systemID: stationID }),
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }) };
  const routePlanner = { buildRouteSpec: (source, destination) => ({ routeID: `${source.stationID}-${destination.stationID}`,
    endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }),
    getEstimatedTravelMinutes: () => 5 };
  const f = { pool, access, catalog, routePlanner, state: { jobs: {}, metrics: {} }, livingState: { actors: {}, flights: {} }, good, goods };
  const key = (station, typeID = SALVAGE) => `${employer.factionID}:${station}:${typeID}`;
  const credit = (stationID, quantity, typeID = SALVAGE) => assert.equal(pool.credit({ corporationID: employer.corporationID,
    stationID, token: `fixture:${stationID}:${typeID}:${quantity}`, items: [{ typeID, quantity }] }).success, true);
  const request = (stationID, demandClass = "stock", quantity = 60) => ({ corporationID: employer.corporationID,
    stationID, typeID: SALVAGE, remainingQuantity: quantity, demandKind: "production_input", demandClass });
  const plan = (requirements = [], options = {}) => {
    const targets = buildTargets({ ...f, requirements, resolveFit: () => null, nowMs: NOW, ...options });
    return { targets, offers: buildOpportunities({ ...f, targets, requirements, nowMs: NOW,
      reportFailure: (_stage, _item, error) => { throw error; } }) };
  };
  const from = (p, source = 10, destination = 20, typeID = SALVAGE) => p.offers.filter(r => r.good.typeID === typeID &&
    r.sourceStation.stationID === source && r.destinationStation.stationID === destination);
  const policy = (working = { [SALVAGE]: 2500 }, quantities = working) => {
    f.state.mineralReservePolicy = { revision: 2, factions: [{ factionID: employer.factionID,
      bases: [{ ...bases[1], working, quantities }] }] };
  };
  return { ...f, key, credit, request, plan, from, policy };
}

test("R1 no-request salvage creates neither a destination shelf nor a freight offer", () => {
  const f = fixture(); f.credit(10, 5000); const p = f.plan();
  assert.equal(p.targets.has(f.key(20)), false); assert.deepEqual(f.from(p), []);
});
test("R2 salvage working-buffer policy creates neither a destination shelf nor a freight offer", () => {
  const f = fixture(); f.credit(10, 5000); f.policy(); const p = f.plan();
  assert.equal(p.targets.has(f.key(20)), false); assert.deepEqual(f.from(p), []);
});
test("R3 a salvage factory bill carries only its sixty requested units", () => {
  const f = fixture(); f.credit(10, 5000); const offers = f.from(f.plan([f.request(20)]));
  assert.equal(offers.length, 1); assert.equal(offers[0].factoryInputNeeded, 60); assert.equal(offers[0].destinationNeeded, 60);
});
test("R4 a source keeps its own sixty-unit bill and lends the remaining forty salvage", () => {
  const f = fixture(); f.credit(10, 100); const offers = f.from(f.plan([f.request(10), f.request(20)]));
  assert.equal(offers.length, 1); assert.equal(offers[0].sourceAvailable, 40);
});
test("R5 a small salvage deposit at a station without a factory can supply a factory bill", () => {
  const f = fixture(); f.credit(30, 500); assert.equal(f.from(f.plan([f.request(20)]), 30).length, 1);
});

test("G1 replacement and stock salvage bills remain factory deliveries; stockOnly stays exact", () => {
  for (const demandClass of ["replacement", "stock"]) {
    const f = fixture(); f.credit(10, 5000); const offers = f.from(f.plan([f.request(20, demandClass)]));
    assert.equal(offers.length, 1); assert.equal(offers[0].deliveryClass, "factory");
    assert.equal(offers[0].stockOnly, demandClass === "stock");
  }
});
test("G2 Tritanium keeps its working buffer and Metal Scraps keep their ordinary shelf", () => {
  const f = fixture(); f.catalog.PROCUREMENT_INPUT_GOODS.push(f.goods.get(TRIT), f.goods.get(SCRAP));
  f.policy({ [TRIT]: 100 }, { [TRIT]: 1000 }); const p = f.plan();
  assert.equal(p.targets.get(f.key(20, TRIT)).reserveQuantity, 100);
  assert.equal(p.targets.get(f.key(20, SCRAP)).reserveQuantity, 2500);
});
test("G3 faction purchase targets still include salvage", () => {
  const f = fixture(); assert.equal(f.plan([], { forPurchase: true }).targets.get(f.key(20)).reserveQuantity, 2500);
});
test("G4 catalogs without CATEGORY and uncategorized goods retain their reserve rows", () => {
  const f = fixture(); delete f.catalog.CATEGORY; delete f.good.category;
  assert.equal(f.plan().targets.get(f.key(20)).reserveQuantity, 2500);
});
test("G5 the real catalog includes 32 procurement and 41 distinct trade salvage goods", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const procurement = catalog.PROCUREMENT_INPUT_GOODS.filter(g => g.category === catalog.CATEGORY.SALVAGE);
  const trade = catalog.TRADE_GOODS.filter(g => g.category === catalog.CATEGORY.SALVAGE);
  assert.equal(procurement.length, 32); assert.equal(trade.length, 41);
  assert.equal(new Set(trade.map(g => g.typeID)).size, 41);
  for (const good of procurement) assert.equal(catalog.getGood(good.typeID).category, catalog.CATEGORY.SALVAGE);
});
