"use strict";

// "Factories may use a quarter": a source base lends stock above its WHOLE reserve to
// ordinary freight, and above a QUARTER of its reserve to a factory request (a
// production_input row: ordinary stock production or replacement production).
// What the base keeps for its own pilots' spare fits and open requests is never
// lent to either. The rule lives in livingLendableStock so the planners and faction
// freight agree.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionResources } = require("../src/space/npc/ambientTraffic/livingFactionResources");
const { buildTargets, buildOpportunities } = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const lendable = require("../src/space/npc/ambientTraffic/livingLendableStock");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const [mining] = EMPLOYERS;
const nowMs = 100 * 3600000;
const TRIT = 34;
const RESERVE = 200;

function fixture(employer = mining, stationIDs = [10, 20, 30]) {
  const rows = new Map();
  const allowed = (e, stationID) => e.factionID === employer.factionID && stationIDs.includes(stationID);
  const bases = stationIDs.map((stationID) => ({ corporationID: employer.corporationID, stationID }));
  // The real contract (livingFactionAccess): stations("industry") never lists a pirate,
  // because it grants starting stock; productionStations() adds the pirate facilities.
  const access = { active: () => true, authorize: allowed, authorizeTransport: allowed,
    stations: () => (employer.pirate ? [] : bases), productionStations: () => bases };
  const pool = createFactionResources({
    read: id => {
      if (rows.has(id)) return structuredClone(rows.get(id));
      const children = [...rows].filter(([key]) => key.startsWith(`${id}/`));
      return children.length ? Object.fromEntries(children.map(([key, value]) => [key.slice(id.length + 1), structuredClone(value)])) : null;
    },
    write: (id, value) => { rows.set(id, structuredClone(value)); return true; },
    remove: id => rows.delete(id), flush: () => {}, ...access,
  });
  const good = { typeID: TRIT, name: "Tritanium", priceAnchor: 1, volume: 1, shipmentQuantity: 1000, targetQuantity: RESERVE };
  const catalog = { PROCUREMENT_INPUT_GOODS: [good], getTargetQuantity: () => RESERVE,
    getStation: stationID => ({ stationID, systemID: stationID }),
    getFactionIndustryStation: base => ({ ...base, factionResourceAccess: true }), getGood: () => good };
  const routePlanner = {
    buildRouteSpec: (source, destination) => ({ routeID: `${source.stationID}-${destination.stationID}`,
      endpointStationIDs: [source.stationID, destination.stationID], systemIDs: [source.systemID, destination.systemID] }),
    getEstimatedTravelMinutes: () => 5,
  };
  const state = { jobs: {}, metrics: {} };
  const livingState = { actors: {}, flights: {} };
  return { pool, access, catalog, routePlanner, state, livingState, stationIDs };
}
const credit = (f, station, quantity, token) => f.pool.credit({ corporationID: mining.corporationID, stationID: station, token, items: [{ typeID: TRIT, quantity }] });
const request = (station, demandClass, quantity = 60) => ({ corporationID: mining.corporationID, stationID: station, typeID: TRIT,
  remainingQuantity: quantity, demandKind: "production_input", demandClass });
const plan = (f, requirements) => {
  const targets = buildTargets({ ...f, requirements, resolveFit: () => null });
  return { targets, opportunities: buildOpportunities({ ...f, targets, nowMs, earmarks: Object.values(f.state.refineEarmarks || {}) }) };
};
const from = (opportunities, source, destination) =>
  opportunities.filter(row => row.sourceStation.stationID === source && row.destinationStation.stationID === destination);

test("the quarter floor is exact: whole reserve for freight, a quarter for a factory", () => {
  assert.equal(lendable.reserveFloor(200), 200);
  assert.equal(lendable.reserveFloor(200, lendable.REQUEST_CLASS.FACTORY), 50);
  assert.equal(lendable.reserveFloor(201, lendable.REQUEST_CLASS.FACTORY), 51, "rounds up: a base never lends below a quarter");
  assert.equal(lendable.reserveFloor(0, lendable.REQUEST_CLASS.FACTORY), 0);
});

test("a base below its reserve lends nothing to ordinary freight, and lends all minerals to a factory (#254/#264 owner: factories may spend strategic stock freely, 3 Oct 2026)", () => {
  const f = fixture();
  credit(f, 10, 150, "hq");           // reserve 200, floor for factories 50
  const ordinary = plan(f, []);
  assert.equal(from(ordinary.opportunities, 10, 20).length, 0, "150 < 200: ordinary freight gets nothing");
  const factory = plan(f, [request(20, "stock")]);
  const rows = from(factory.opportunities, 10, 20);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceAvailable, 150, "strategic minerals have no factory floor");
  assert.equal(rows[0].stockOnly, true);
});

test("an Amarr-like base lends all 80k minerals to a factory and nothing to ordinary freight", () => {
  const f = fixture();
  credit(f, 10, 80, "hq");            // floor 50
  assert.equal(from(plan(f, []).opportunities, 10, 20).length, 0);
  const rows = from(plan(f, [request(20, "stock", 60)]).opportunities, 10, 20);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceAvailable, 80);
});

test("the factory draw is limited to the factory's own lack, and the reserve top-up does not take the reserve floor", () => {
  const f = fixture();
  credit(f, 10, 150, "hq");
  const rows = from(plan(f, [request(20, "stock", 30)]).opportunities, 10, 20);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].destinationNeeded, 30, "the request's 30, not the destination's whole 200 reserve");
});

test("replacement requests stay ranked above stock requests", () => {
  const f = fixture();
  credit(f, 10, 190, "hq");
  const { opportunities } = plan(f, [request(20, "stock", 40), request(30, undefined, 40)]);
  const stock = opportunities.filter(row => row.stockOnly);
  const replacement = opportunities.filter(row => !row.stockOnly && row.priorityDemandClasses[0] === "replacement");
  assert.ok(stock.length > 0 && replacement.length > 0, JSON.stringify(opportunities.map(o=>[o.sourceStation.stationID,o.destinationStation.stationID,o.stockOnly,o.priorityDemandClasses,o.sourceAvailable,o.destinationNeeded])));
  assert.ok(Math.max(...replacement.map(r => r.score)) > Math.max(...stock.map(r => r.score)));
});

test("the source's own pilots' spare fits stay protected from a factory request", () => {
  const f = fixture();
  f.livingState.actors.resident = { actorID: "resident", corporationID: mining.corporationID, homeStationID: 10, stockDrawn: true };
  const resolveFit = () => ({ items: [{ typeID: TRIT, quantity: 10 }] }); // two spares = 20 protected at station 10
  credit(f, 10, 150, "hq");
  const targets = buildTargets({ ...f, requirements: [request(20, "stock")], resolveFit });
  const rows = from(buildOpportunities({ ...f, targets, nowMs }), 10, 20);
  assert.equal(rows[0].sourceAvailable, 150 - 20, "the pilot's two complete spares stay protected");
});

test("ordinary freight for another purpose keeps the full reserve", () => {
  const f = fixture();
  credit(f, 10, 250, "hq");           // 50 above the full reserve
  const rows = from(plan(f, [request(20, "stock")]).opportunities, 10, 20);
  assert.equal(rows[0].sourceAvailable, 250, "a factory request may spend the entire mineral holding");
  const freightOnly = from(plan(f, []).opportunities, 10, 20);
  assert.equal(freightOnly[0].sourceAvailable, 50, "without a factory request only the whole-reserve surplus moves");
});

test("replacement factory inputs survive the bounded opportunity queue ahead of reserve top-ups", () => {
  const f = fixture();
  f.access.stations = f.access.productionStations = () => [10, 20, ...Array.from({ length: 300 }, (_, i) => 1000 + i)]
    .map(stationID => ({ corporationID: mining.corporationID, stationID }));
  f.access.authorizeTransport = () => true;
  f.catalog.getTargetQuantity = station => station.stationID >= 1000 ? 1000000 : RESERVE;
  credit(f, 10, 250, "finite-source");
  const { opportunities } = plan(f, [request(20, "replacement", 30)]);
  const inputs = from(opportunities, 10, 20);
  assert.equal(inputs.length, 1, "hundreds of larger reserve deficits must not hide an installable factory request");
  assert.equal(opportunities[0], inputs[0]);
  assert.ok(opportunities.length <= 256, "the ordinary planning budget remains bounded");
  assert.equal(inputs[0].sourceAvailable, 250);
});

test("derived reserve input rows never duplicate the existing base target", () => {
  const f = fixture();
  const ordinary = plan(f, []);
  const withDerivedRows = plan(f, [request(20, "reserve", RESERVE)]);
  assert.deepEqual([...withDerivedRows.targets], [...ordinary.targets]);
});

test("a pirate reserve input carries its earmark below the floor without lending the dock's own reserve", () => {
  const pirate = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  const f = fixture(pirate);
  f.pool.credit({ corporationID: pirate.corporationID, stationID: 10, token: "finite-refine", items: [{ typeID: TRIT, quantity: 30 }] });
  f.state.refineEarmarks = { a: { dockStationID: 10, destStationID: 20, typeID: TRIT, quantity: 30, atMs: nowMs } };
  assert.equal(from(plan(f, []).opportunities, 10, 20).length, 0, "no derived reserve request opens this dock");
  const p = plan(f, [{ ...request(20, "reserve", RESERVE), corporationID: pirate.corporationID }]);
  const target = p.targets.get(`${pirate.factionID}:20:${TRIT}`);
  assert.equal(target.quantity, RESERVE);
  assert.equal(target.factoryNeed, 0, "a reserve cannot borrow the quarter floor");
  const rows = from(p.opportunities, 10, 20);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sourceAvailable, 30, "only the finite earmarked minerals move");
});

test("a proactive reserve earmark cannot take stock needed by an open source factory request", () => {
  const pirate = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  const f = fixture(pirate);
  f.pool.credit({ corporationID: pirate.corporationID, stationID: 10, token: "finite-refine", items: [{ typeID: TRIT, quantity: 30 }] });
  f.state.refineEarmarks = { a: { dockStationID: 10, destStationID: 20, typeID: TRIT, quantity: 30, atMs: nowMs } };
  const reserve = { ...request(20, "reserve", RESERVE), corporationID: pirate.corporationID };
  const ownJob = { ...request(10, "stock", 40), corporationID: pirate.corporationID };
  assert.equal(from(plan(f, [ownJob, reserve]).opportunities, 10, 20).length, 0,
    "the actual source factory keeps its finite inputs ahead of the proactive top-up");
  assert.equal(from(plan(f, [reserve]).opportunities, 10, 20)[0].sourceAvailable, 30);
});

test("a pirate production base keeps its reserve out of ordinary freight, though stations(industry) omits pirates", () => {
  const pirate = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  const f = fixture(pirate);
  assert.equal(f.access.stations("industry").length, 0, "precondition: the real list leaves pirates out");
  f.pool.credit({ corporationID: pirate.corporationID, stationID: 10, token: "mined", items: [{ typeID: TRIT, quantity: 150 }] });
  const withReserveRow = plan(f, [request(10, "reserve", RESERVE), request(20, "stock", 30)]
    .map(row => ({ ...row, corporationID: pirate.corporationID })));
  const base = withReserveRow.targets.get(`${pirate.factionID}:10:${TRIT}`);
  assert.equal(base.reserveQuantity, RESERVE, "the pirate base has a reserve target of its own");
  assert.equal(base.reserveInputQuantity, RESERVE, "and the derived reserve row is recorded on it, not dropped");
  assert.equal(from(plan(f, []).opportunities, 10, 20).length, 0, "150 < 200: no ordinary freight leaves a pirate base");
  f.pool.credit({ corporationID: pirate.corporationID, stationID: 10, token: "mined-more", items: [{ typeID: TRIT, quantity: 100 }] });
  assert.equal(from(plan(f, []).opportunities, 10, 20)[0].sourceAvailable, 50, "only the stock above the whole reserve moves");
});

function pirateShelves() {
  const pirate = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e => e.pirate);
  const f = fixture(pirate);
  f.catalog.getGood(TRIT).targetQuantity = 200000;
  f.catalog.getTargetQuantity = () => 500000000;
  f.access.materialStations = () => [10, 20, 30].map(stationID => ({ stationID,
    corporationID: pirate.corporationID, kind: stationID === 10 ? "mining_dropoff" : "headquarters" }));
  const deposit = quantity => f.pool.credit({ corporationID: pirate.corporationID, stationID: 10,
    token: `refined-${quantity}`, items: [{ typeID: TRIT, quantity }] });
  return { f, pirate, deposit };
}

test("every pirate HQ can receive its finite 200k shelf below the unchanged strategic placement target", () => {
  const { f, pirate, deposit } = pirateShelves(); deposit(1000000);
  const { targets, opportunities } = plan(f, []);
  for (const stationID of [20, 30]) {
    const target = targets.get(`${pirate.factionID}:${stationID}:${TRIT}`);
    assert.equal(target.quantity, 500000000, "owner's long-term target is unchanged");
    const rows = from(opportunities, 10, stationID);
    assert.equal(rows.length, 1, `HQ ${stationID} has real freight available`);
    assert.equal(rows[0].destinationNeeded, 200000, "only the short shelf can borrow below the strategic placement");
    assert.equal(rows[0].sourceAvailable, 1000000);
  }
});

test("HQ shelf freight counts inbound once and protects the source's open factory inputs", () => {
  const { f, pirate, deposit } = pirateShelves(); deposit(300000);
  f.state.jobs.pending = { factionLogistics: true, factionID: pirate.factionID, destinationStationID: 20,
    typeID: TRIT, quantity: 150000, status: "in_transit" };
  const own = { ...request(10, "replacement", 250000), corporationID: pirate.corporationID };
  let rows = from(plan(f, [own]).opportunities, 10, 20);
  assert.equal(rows[0].destinationNeeded, 50000); assert.equal(rows[0].sourceAvailable, 50000);
  own.remainingQuantity = 300000;
  assert.equal(from(plan(f, [own]).opportunities, 10, 20).length, 0);
});

test("a satisfied HQ shelf cannot drain another HQ below its shelf for strategic placement", () => {
  const { f, pirate } = pirateShelves();
  f.pool.credit({ corporationID: pirate.corporationID, stationID: 20, token: "existing-shelf",
    items: [{ typeID: TRIT, quantity: 250000 }] });
  const rows = from(plan(f, []).opportunities, 20, 30);
  assert.equal(rows.length, 1); assert.equal(rows[0].sourceAvailable, 50000);
  f.state.jobs.inbound = { factionLogistics: true, factionID: pirate.factionID, destinationStationID: 30,
    typeID: TRIT, quantity: 200000, status: "in_transit" };
  assert.equal(from(plan(f, []).opportunities, 20, 30).length, 0,
    "the strategic top-up keeps its ordinary full-reserve rule once the shelf is met");
});

test("factory-bound freight and refining earmarks also retain the source HQ's 200k shelf", () => {
  const { f, pirate } = pirateShelves();
  f.pool.credit({ corporationID: pirate.corporationID, stationID: 20, token: "refined-hq",
    items: [{ typeID: TRIT, quantity: 250000 }] });
  f.state.refineEarmarks = { native: { dockStationID: 20, destStationID: 10, typeID: TRIT, quantity: 250000, atMs: nowMs } };
  const bill = { ...request(10, "replacement", 100000), corporationID: pirate.corporationID };
  const rows = from(plan(f, [bill]).opportunities, 20, 10);
  assert.equal(rows.length, 1); assert.equal(rows[0].sourceAvailable, 50000,
    "a different factory cannot immediately drain an arrived shelf through either lending path");
  const materials = [{ typeID: TRIT, quantity: 100000 }];
  const reserve = f.pool.reserve({ corporationID: pirate.corporationID, stationID: 20, token: "local-industry",
    items: materials, reason: "NPC industry input reservation local-industry" });
  assert.equal(reserve.success, true);
  assert.equal(f.pool.consume({ corporationID: pirate.corporationID, token: "local-industry" }).success, true);
  assert.equal(f.pool.available(pirate.factionID, TRIT, 20), 150000, "native factory spending remains unrestricted");
});

test("the Tritanium shelf allowance reaches only pirate HQs and selected reserve-kind docks", () => {
  const { shelfFor } = require("../src/_secondary/pirateHeadquartersFreight");
  const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS;
  for (const employer of employers) {
    for (const kind of ["headquarters", "reserve", "factory", "mining_dropoff", "industry"]) {
      for (const selected of [false, true]) {
        const base = { kind, pirateReserveDock: selected };
        const expected = employer.pirate && (kind === "headquarters" || kind === "reserve" && selected) ? 200000 : 0;
        assert.equal(shelfFor(base, employer, TRIT), expected, `${employer.corporationID}:${kind}:${selected}`);
        assert.equal(shelfFor(base, employer, String(TRIT)), expected);
        assert.equal(shelfFor(base, employer, 35), 0, "other minerals keep their ordinary lending rule");
      }
    }
  }
});

function selectedReserveShelves(corporationID, dockID, headquarters = false) {
  const pirate = require("../src/space/npc/ambientTraffic/factionProductionOwners").getEmployer(corporationID);
  const f = fixture(pirate, [10, dockID]);
  const bases = [
    { corporationID, stationID: 10, kind: "mining_dropoff" },
    { corporationID, stationID: dockID, kind: headquarters ? "headquarters" : "reserve", pirateReserveDock: true },
  ];
  f.access.authorizeTransport = (employer, stationID) => employer.factionID === pirate.factionID &&
    bases.some(base => base.stationID === stationID);
  f.access.materialStations = () => bases;
  f.catalog.getFactionReserveStation = f.catalog.getFactionIndustryStation;
  f.catalog.getGood(TRIT).targetQuantity = 200000;
  f.catalog.getTargetQuantity = () => 500000000;
  f.pool.credit({ corporationID, stationID: 10, token: "finite-refined-source", items: [{ typeID: TRIT, quantity: 1000000 }] });
  return { f, pirate, bases };
}

for (const [corporationID, dockID] of [[1000127, 60012556], [1000134, 60014945]]) {
  test(`selected reserve ${dockID} gets the HQ-equivalent 200k offer without opening strategic top-ups`, () => {
    const { f, pirate } = selectedReserveShelves(corporationID, dockID);
    const hq = selectedReserveShelves(corporationID, dockID, true).f;
    const result = plan(f, []), control = plan(hq, []);
    const target = result.targets.get(`${pirate.factionID}:${dockID}:${TRIT}`);
    assert.equal(target.quantity, 500000000, "the long-term placement amount is unchanged");
    const rows = from(result.opportunities, 10, dockID);
    assert.equal(rows.length, 1, "finite stock below strategic placement can serve the selected dock");
    assert.equal(rows[0].destinationNeeded, 200000);
    assert.equal(rows[0].sourceAvailable, 1000000);
    assert.deepEqual(rows, from(control.opportunities, 10, dockID), "HQ amounts, rank, cargo and class are identical");
    f.state.jobs.pending = { factionLogistics: true, factionID: pirate.factionID, destinationStationID: dockID,
      typeID: TRIT, quantity: 150000, status: "in_transit" };
    assert.equal(from(plan(f, []).opportunities, 10, dockID)[0].destinationNeeded, 50000,
      "inbound cargo covers the existing shelf once");
    f.state.jobs.pending.quantity = 200000;
    assert.equal(from(plan(f, []).opportunities, 10, dockID).length, 0,
      "a covered shelf cannot borrow the remainder of its strategic target");
  });
}

test("a selected reserve source protects its shelf, source bills and spare fits on HQ, factory and earmark paths", () => {
  const { f, pirate, bases } = selectedReserveShelves(1000127, 60012556);
  // Reverse the source/destination roles: the selected reserve now lends.
  assert.equal(f.pool.reserve({ corporationID: pirate.corporationID, stationID: 10, token: "remove-fixture-source",
    items: [{ typeID: TRIT, quantity: 1000000 }] }).success, true);
  assert.equal(f.pool.credit({ corporationID: pirate.corporationID, stationID: 60012556, token: "finite-reserve-source",
    items: [{ typeID: TRIT, quantity: 300000 }] }).success, true);
  bases[0].kind = "headquarters";
  f.livingState.actors.resident = { actorID: "resident", corporationID: pirate.corporationID,
    homeStationID: 60012556, stockDrawn: true };
  const own = { ...request(60012556, "replacement", 30000), corporationID: pirate.corporationID, outputTypeID: 99 };
  const bill = { ...request(10, "replacement", 100000), corporationID: pirate.corporationID };
  f.state.refineEarmarks = { native: { dockStationID: 60012556, destStationID: 10, typeID: TRIT, quantity: 300000, atMs: nowMs } };
  const batches = [
    { station: bases[1], good: { typeID: 99 }, inputs: [{ typeID: TRIT, quantity: 30000 }] },
    { station: bases[1], good: { typeID: 100 }, inputs: [{ typeID: TRIT, quantity: 20000 }] },
  ];
  for (const requirements of [[own], [own, bill]]) for (const factoryBatches of [[], batches]) {
    const targets = buildTargets({ ...f, requirements, resolveFit: () => ({ items: [{ typeID: TRIT, quantity: 10000 }] }) });
    const rows = from(buildOpportunities({ ...f, targets, requirements, factoryBatches, nowMs,
      earmarks: Object.values(f.state.refineEarmarks) }), 60012556, 10);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sourceAvailable, factoryBatches.length ? 30000 : 50000,
      "keep the shelf, source bill, spare fits and #306 batches, counting the overlapping bill once");
  }
  const material = [{ typeID: TRIT, quantity: 100000 }];
  assert.equal(f.pool.reserve({ corporationID: pirate.corporationID, stationID: 60012556,
    token: "local-dock-use", items: material }).success, true);
  assert.equal(f.pool.consume({ corporationID: pirate.corporationID, token: "local-dock-use" }).success, true);
  assert.equal(f.pool.available(pirate.factionID, TRIT, 60012556), 200000, "the shelf does not prohibit local spending");
  assert.equal(from(plan(f, [bill]).opportunities, 60012556, 10).length, 0,
    "factory freight and its earmark cannot lend away the reserve source's last 200k");
});

function workingReserveShelf(corporationID = 1000127, dockID = 60012556) {
  const result = selectedReserveShelves(corporationID, dockID), { f, pirate, bases } = result;
  for (const base of bases) base.factionID = pirate.factionID;
  f.catalog.getTargetQuantity = (station, good) => station.mineralReserveTargets[good.typeID];
  f.catalog.getReserveTargetQuantity = () => 500000000;
  f.state.mineralReservePolicy = { revision: 2, factions: [{ factionID: pirate.factionID,
    bases: bases.map(base => ({ ...base, working: { [TRIT]: base.stationID === dockID ? 200000 : 10000000 },
      quantities: { [TRIT]: 500000000 } })) }] };
  return result;
}

for (const [corporationID, dockID] of [[1000127, 60012556], [1000134, 60014945]]) {
  test(`selected reserve ${dockID} may borrow only its missing shelf below working supply (owner, 22 Oct 2026)`, () => {
    const { f, pirate } = workingReserveShelf(corporationID, dockID);
    const first = plan(f, []), rows = from(first.opportunities, 10, dockID);
    assert.equal(first.targets.get(`${pirate.factionID}:10:${TRIT}`).workingReserve, true);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sourceAvailable, 200000, "the exception offers only the finite shelf gap");
    assert.equal(rows[0].destinationNeeded, 200000);
    assert.equal(rows[0].factoryInputNeeded, 0, "a shelf does not become a factory bill");
    assert.equal(rows[0].deliveryClass, "resupply");
    assert.equal(f.pool.available(pirate.factionID, TRIT, 10), 1000000, "planning cannot debit the source");
    for (const status of ["reserving", "in_transit", "delivery_pending", "return_pending", "returned_held", "return_release_pending"]) {
      f.state.jobs.pending = { factionLogistics: true, factionID: pirate.factionID, destinationStationID: dockID,
        typeID: TRIT, quantity: 200000, status };
      assert.equal(from(plan(f, []).opportunities, 10, dockID).length, 0, `${status} cargo covers the shelf once`);
    }
    f.state.jobs.pending.status = "in_transit";
    f.state.jobs.pending.quantity = 75000;
    const partial = from(plan(f, []).opportunities, 10, dockID);
    assert.equal(partial.length, 1);
    assert.equal(partial[0].sourceAvailable, 125000);
    assert.equal(partial[0].destinationNeeded, 125000);
    const targets = buildTargets({ ...f, requirements: [], forPurchase: true, resolveFit: () => null });
    assert.equal(targets.get(`${pirate.factionID}:${dockID}:${TRIT}`).headquartersShelf, undefined,
      "the exception does not authorize buying a shelf");
  });
}

test("below-working reserve shelf freight keeps source HQ/reserve shelves, bills, spare fits and custody", () => {
  for (const kind of ["headquarters", "reserve"]) {
    const { f, pirate, bases } = workingReserveShelf();
    Object.assign(bases[0], { kind, pirateReserveDock: true });
    // 650k is already in another owner's custody; only 350k is ready.
    assert.equal(f.pool.reserve({ corporationID: pirate.corporationID, stationID: 10, token: "existing-custody",
      items: [{ typeID: TRIT, quantity: 650000 }] }).success, true);
    f.livingState.actors.resident = { actorID: "resident", corporationID: pirate.corporationID,
      homeStationID: 10, stockDrawn: true };
    const own = { ...request(10, "replacement", 30000), corporationID: pirate.corporationID, outputTypeID: 99 };
    const selected = [
      { station: bases[0], good: { typeID: 99 }, inputs: [{ typeID: TRIT, quantity: 30000 }] },
      { station: bases[0], good: { typeID: 100 }, inputs: [{ typeID: TRIT, quantity: 20000 }] },
    ];
    const factoryBatches = require("../src/_secondary/factoryBatchProtection").createFactoryBatchProtection({
      employerOf: require("../src/space/npc/ambientTraffic/factionProductionOwners").getEmployer,
    }).pending(selected, [{ stationID: 10, corporationID: pirate.corporationID, productTypeID: 101,
      status: "reserving", inputs: [{ typeID: TRIT, quantity: 10000 }, { typeID: 35, quantity: 50 }],
      reservedInputTypeIDs: [35] }]);
    const targets = buildTargets({ ...f, requirements: [own],
      resolveFit: () => ({ items: [{ typeID: TRIT, quantity: 10000 }] }) });
    const offers = () => from(buildOpportunities({ ...f, targets, requirements: [own], factoryBatches, nowMs }), 10, 60012556);
    const rows = offers();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].sourceAvailable, 70000,
      "350k ready - 200k shelf - 30k request - 20k second batch - 10k unconsumed installed bill - 20k spares");
    const transfer = { corporationID: pirate.corporationID, stationID: 10, destinationStationID: 60012556,
      token: `protected-shelf-${kind}`, items: [{ typeID: TRIT, quantity: rows[0].sourceAvailable }] };
    assert.equal(f.pool.transfer(transfer).success, true);
    assert.equal(f.pool.available(pirate.factionID, TRIT, 10), 280000, "all source obligations remain ready");
    assert.equal(offers().length, 0, "live custody excludes the first parcel from a second offer");
    assert.equal(f.pool.settleTransfer({ ...transfer, delivered: true }).success, true);
    assert.equal(f.pool.settleTransfer({ ...transfer, delivered: true }).success, true);
    assert.equal(f.pool.available(pirate.factionID, TRIT, 60012556), 70000, "settlement retries cannot create stock");
    own.remainingQuantity = 100000;
    const protectedTargets = buildTargets({ ...f, requirements: [own], resolveFit: () => null });
    assert.equal(from(buildOpportunities({ ...f, targets: protectedTargets, requirements: [own],
      factoryBatches, nowMs }), 10, 60012556).length, 0, "source bills can refuse the entire loan");
  }
});

test("the below-working shelf exception excludes HQs, empire bases, factory selections and other goods", () => {
  for (const [pirate, kind, selected, typeID] of [
    [true, "headquarters", true, TRIT], [true, "reserve", false, TRIT],
    [true, "factory", true, TRIT], [false, "reserve", true, TRIT],
    [false, "headquarters", true, TRIT], [true, "reserve", true, 35],
  ]) {
    const { f, bases } = workingReserveShelf(pirate ? 1000127 : mining.corporationID);
    Object.assign(bases[1], { kind, pirateReserveDock: selected });
    if (typeID !== TRIT) {
      f.catalog.PROCUREMENT_INPUT_GOODS[0].typeID = typeID;
      for (const base of f.state.mineralReservePolicy.factions[0].bases) {
        base.working[typeID] = base.working[TRIT];
        base.quantities[typeID] = base.quantities[TRIT];
      }
      assert.equal(f.pool.credit({ corporationID: bases[0].corporationID, stationID: 10,
        token: "other-mineral", items: [{ typeID, quantity: 1000000 }] }).success, true);
    }
    assert.equal(from(plan(f, []).opportunities, 10, bases[1].stationID).length, 0,
      `${pirate}:${kind}:${selected}:${typeID} keeps the source working buffer`);
  }
  const { f } = workingReserveShelf();
  f.access.authorizeTransport = (_employer, stationID) => stationID !== 10;
  assert.equal(from(plan(f, []).opportunities, 10, 60012556).length, 0, "source access is still required");
  f.access.authorizeTransport = () => true;
  f.routePlanner.buildRouteSpec = () => null;
  assert.equal(from(plan(f, []).opportunities, 10, 60012556).length, 0, "a legal physical route is still required");
  f.routePlanner.buildRouteSpec = () => ({ systemIDs: [10, 60012556] });
  const targets = buildTargets({ ...f, requirements: [], resolveFit: () => null });
  assert.equal(from(buildOpportunities({ ...f, targets, nowMs, canHaulRoute: () => false }), 10, 60012556).length, 0,
    "the live hauler route permission can refuse the loan");
});

test("ordinary spare stock covers part of the reserve shelf before any below-working offers", () => {
  const { f, pirate, bases } = workingReserveShelf();
  f.stationIDs.push(30);
  const base = { stationID: 30, corporationID: pirate.corporationID, factionID: pirate.factionID, kind: "mining_dropoff" };
  bases.push(base);
  const policyBases = f.state.mineralReservePolicy.factions[0].bases;
  policyBases[0].working[TRIT] = 950000; // 50k ordinary surplus at the first source.
  policyBases.push({ ...base, working: { [TRIT]: 10000000 }, quantities: { [TRIT]: 500000000 } });
  assert.equal(f.pool.credit({ corporationID: pirate.corporationID, stationID: 30,
    token: "second-below-working-source", items: [{ typeID: TRIT, quantity: 1000000 }] }).success, true);
  const offers = plan(f, []).opportunities.filter(row => row.destinationStation.stationID === 60012556);
  assert.equal(offers.length, 1);
  assert.equal(offers[0].sourceStation.stationID, 10);
  assert.equal(offers[0].sourceAvailable, 200000, "50k ordinary surplus plus only 150k below the working buffer");
  assert.equal(offers[0].destinationNeeded, 200000);
  assert.equal(f.pool.available(pirate.factionID, TRIT, 30), 1000000, "the second source has no duplicate offer");
});
