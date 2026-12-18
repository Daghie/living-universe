"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const stockInputs = require("../src/space/npc/ambientTraffic/livingStockProductionInputs");
const { fixture, employer, NOW } = require("./helpers/factoryFreight");

function offers(f, requirements, batches) {
  const targets = logistics.buildTargets({ ...f, requirements, nowMs: NOW });
  return logistics.buildOpportunities({ ...f, targets, requirements, factoryBatches: batches, nowMs: NOW });
}

test("Loguttur keeps one blaster batch and the next Overdrive bill; only stock above them may leave", () => {
  const f = fixture(); f.credit(10, 34, 4896);
  const batches = [f.batch(10, 100, [[34, 3192]]), f.batch(10, 101, [[34, 468], [35, 6826, 408]])];
  const rows = offers(f, [f.request(30, 34, 1642)], batches);
  assert.equal(rows[0].sourceAvailable, 1236, "4896 - 3192 - 468; the old 1642-unit loan would consume protected input");
  assert.equal(rows[0].destinationNeeded, 1642);
});

test("a ready factory's full next batch cannot be lent through reserves or refinery earmarks", () => {
  const f = fixture(); f.credit(10, 34, 4896);
  const batches = [f.batch(10, 100, [[34, 4896]])];
  f.state.refineEarmarks = [];
  const targets = logistics.buildTargets({ ...f, requirements: [f.request()], nowMs: NOW });
  assert.deepEqual(logistics.buildOpportunities({ ...f, targets, requirements: [f.request()], factoryBatches: batches,
    earmarks: [{ dockStationID: 10, destStationID: 30, typeID: 34, quantity: 4896 }], nowMs: NOW }), []);
});

test("the same batch's existing input request is protected once; another product's bill is additional", () => {
  const f = fixture(); f.credit(10, 34, 200);
  const requests = [f.request(10, 34, 100), f.request(30, 34, 1000)];
  assert.equal(offers(f, requests, [f.batch(10, 99, [[34, 100]])])[0].sourceAvailable, 100);
  assert.equal(offers(f, requests, [f.batch(10, 100, [[34, 30]])])[0].sourceAvailable, 70);
});

test("input coverage counts a partially supplied factory's present materials as protected", () => {
  const f = fixture(), source = f.batch(10, 100, [[34, 100], [35, 20, 0]]), destination = f.batch(30, 101, [[34, 10, 0]]);
  const plan = stockInputs.buildPlan(f.state, { needs: [source, destination], factoryBatches: [source, destination],
    stations: [source.station, destination.station], getStockRow: (_map, stationID, typeID) => ({ quantity: stationID === 10 && typeID === 34 ? 100 : 0 }),
    maxRows: 20, keepTarget: () => 0 }, NOW);
  const row = plan.rows.find(row => row.stationID === 30 && row.typeID === 34);
  assert.equal(row.routableQuantity, 0);
  assert.equal(row.supplyStatus, "blocked_inputs");
});

function competing(crews) {
  const f = fixture(crews);
  f.catalog.PROCUREMENT_INPUT_GOODS = [f.catalog.getGood(35)];
  f.access.stations = () => [{ corporationID: employer.corporationID, stationID: 20 }];
  f.credit(10, 34, 10000); f.credit(10, 35, 10000);
  f.services.requirements = () => [f.request()];
  return f;
}
for (const crews of [1, 3, 4]) test(`${crews} free crews serve available factory inputs before reserve top-ups`, async () => {
  const f = competing(crews);
  assert.equal(await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW), crews);
  const jobs = Object.values(f.state.jobs);
  // Owner, 15 Oct: all usable material work precedes lower classes globally.
  // Previously ceil(half) factory crews and floor(half) reserve crews.
  assert.equal(jobs.filter(job => job.typeID === 34).length, crews);
  assert.equal(jobs.filter(job => job.typeID === 35).length, 0);
});

test("unused factory share spills to reserves when no input route is legal", async () => {
  const f = competing(3);
  f.services.allowsRoute = (_living, _flight, spec) => spec.endpointStationIDs[1] !== 30;
  await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
  assert.equal(Object.values(f.state.jobs).length, 3);
  assert.ok(Object.values(f.state.jobs).every(job => job.typeID === 35));
});

test("unused ordinary share spills to factory inputs when reserves need nothing", async () => {
  const f = competing(3); f.credit(20, 35, 1000);
  await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
  assert.equal(Object.values(f.state.jobs).length, 3);
  assert.ok(Object.values(f.state.jobs).every(job => job.typeID === 34));
});

test("replacement factory work retains its rank ahead of the share", async () => {
  const f = competing(3); f.credit(10, 36, 5);
  f.services.requirements = () => [f.request(), f.request(40, 36, 5, "replacement")];
  await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
  const jobs = Object.values(f.state.jobs);
  assert.equal(jobs[0].typeID, 36);
  assert.equal(jobs.filter(job => job.typeID === 34).length, 2);
});

test("busy, returning, retiring and non-hauler wings do not enlarge the free-crew share", async () => {
  const f = competing(1);
  for (const [id, extra] of Object.entries({ busy: { freightJobID: "existing" }, returning: { shipmentEscort: { returning: true } },
    retiring: { retirementOperationID: "retiring" }, moving: { phase: "travelling" }, pickup: { freightReposition: { status: "enroute" } } })) {
    f.livingState.flights[id] = { ...f.livingState.flights["haul-0"], flightID: id, ...extra };
  }
  f.livingState.actors.escort = { actorID: "escort", role: "escort" };
  f.livingState.flights.escort = { ...f.livingState.flights["haul-0"], flightID: "escort", family: "convoy", actorIDs: ["escort"] };
  await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
  assert.equal(Object.values(f.state.jobs).length, 1);
  assert.equal(Object.values(f.state.jobs)[0].typeID, 34);
});

test("the per-round ceiling offers every remaining slot to usable factory work", async () => {
  const f = competing(5); f.services.getMaxJobsPerPulse = () => 2;
  await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
  assert.deepEqual(Object.values(f.state.jobs).map(job => job.typeID), [34, 34]);
});

test("an empty trip to factory inputs gets the share before a local reserve load", async () => {
  const f = competing(1);
  f.services.requirements = () => [f.request(30, 38, 1000)]; f.credit(40, 38, 1000);
  f.routePlanner.chooseRepositionForFlight = (_flight, _stationID, rows) => {
    const offer = rows.find(row => row.sourceStation.stationID === 40);
    return offer ? { ...offer, quantity: 5, repositionRouteSpec: { systemIDs: [10, 40] } } : null;
  };
  let target;
  f.services.startReposition = (_flight, row) => { target = row.good.typeID; return true; };
  assert.equal(await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW), 1);
  assert.equal(target, 38);
  assert.equal(Object.keys(f.state.jobs).length, 0, "an empty pickup trip owns no cargo yet");
});

test("a refused factory pickup or loaded departure spills back to a usable ordinary load", async () => {
  for (const pickup of [false, true]) {
    const f = competing(1);
    if (pickup) {
      f.services.requirements = () => [f.request(30, 38, 1000)]; f.credit(40, 38, 1000);
      f.routePlanner.chooseRepositionForFlight = (_flight, _stationID, rows) => {
        const offer = rows.find(row => row.sourceStation.stationID === 40);
        return offer ? { ...offer, quantity: 5, repositionRouteSpec: { systemIDs: [10, 40] } } : null;
      };
      f.services.startReposition = () => false;
    } else f.services.assignRoute = (_flight, route) => route.endpointStationIDs[1] !== 30;
    assert.equal(await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW), 1);
    assert.equal(Object.values(f.state.jobs)[0].typeID, 35);
  }
});

test("when the factory request is filled its remaining reserve target cannot spend a second input slot", async () => {
  const f = competing(3);
  f.access.stations = () => [20, 30].map(stationID => ({ corporationID: employer.corporationID, stationID }));
  f.catalog.PROCUREMENT_INPUT_GOODS = [f.catalog.getGood(34), f.catalog.getGood(35)];
  f.services.requirements = () => [f.request(30, 34, 5)];
  await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
  const jobs = Object.values(f.state.jobs);
  assert.equal(jobs[0].typeID, 34); assert.equal(jobs[0].destinationStationID, 30);
  assert.equal(jobs[1].destinationStationID, 20, "the second crew follows the normal reserve ranking");
});

test("a refused remote factory pickup spills to a legal remote reserve pickup", async () => {
  const f = fixture(1);
  f.catalog.PROCUREMENT_INPUT_GOODS = [f.catalog.getGood(35)];
  f.access.stations = () => [{ corporationID: employer.corporationID, stationID: 20 }];
  f.credit(40, 35, 1000); f.credit(40, 38, 1000);
  f.services.requirements = () => [f.request(30, 38, 1000)];
  f.routePlanner.chooseRepositionForFlight = (_flight, _stationID, rows) => {
    const offer = rows.find(row => row.sourceStation.stationID === 40);
    return offer ? { ...offer, quantity: 5, repositionRouteSpec: { systemIDs: [10, 40] } } : null;
  };
  f.services.startReposition = (_flight, row) => row.good.typeID === 35;
  assert.equal(await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW), 1);
  assert.equal(Object.keys(f.state.jobs).length, 0, "the fallback is still an empty pickup");
});

test("saved jobs and stock retain their identities when a fresh coordinator rebuilds the share", async () => {
  const f = competing(3); f.services.getMaxJobsPerPulse = () => 1;
  let coordinator = logistics.createFactionLogistics(f.services);
  await coordinator.plan(f.livingState, NOW);
  const savedJobs = JSON.parse(JSON.stringify(f.state.jobs));
  const savedFlights = JSON.parse(JSON.stringify(f.livingState.flights));
  const balances = structuredClone(f.pool.listBalances());
  Object.assign(f.state, { jobs: savedJobs }); f.livingState.flights = savedFlights;
  coordinator = logistics.createFactionLogistics(f.services);
  coordinator.reconcile(f.livingState, NOW + 1);
  assert.deepEqual(f.state.jobs, savedJobs);
  assert.deepEqual(f.pool.listBalances(), balances);
  await coordinator.plan(f.livingState, NOW + 60000);
  assert.equal(Object.keys(f.state.jobs).length, 2);
  assert.ok(Object.keys(savedJobs).every(id => f.state.jobs[id].jobID === id));
});

test("each faction has its own rounded share; crews already approaching a pickup use normal ranking", () => {
  const { createFactoryInputFreightShare } = require("../src/_secondary/factoryInputFreightShare");
  const flights = [1, 1, 1, 2].map((id, i) => ({ flightID: `crew-${i}`, homeCorporationID: id, family: "hauler", phase: "docked" }));
  const share = createFactoryInputFreightShare({ flights, employerOf: id => ({ factionID: id }), hasCarrier: () => true, limit: 100 });
  const factory = { stockOnly: true, factoryInputNeeded: 10 }, reserve = { reserveTopup: true };
  const choose = rows => rows[0], offers = [reserve, factory];
  const selected = flights.map(flight => { const row = share.choose(flight, offers, choose); share.assigned(flight, row); return row; });
  assert.deepEqual(selected, [factory, factory, reserve, factory]);
  const fresh = createFactoryInputFreightShare({ flights, employerOf: id => ({ factionID: id }), hasCarrier: () => true, limit: 100 });
  assert.equal(fresh.choose({ ...flights[0], freightReposition: { status: "enroute" } }, offers, choose), reserve);
});

function resupplyCompetition(crews) {
  const f = competing(crews); f.credit(10, 36, 1000); f.credit(40, 36, 9);
  f.services.requirements = () => [f.request(), { corporationID: employer.corporationID,
    stationID: 40, typeID: 36, remainingQuantity: 10, demandKind: "replacement", demandClass: "replacement" }];
  return f;
}

test("ordinary resupply enters before reserves while an uncovered factory bill keeps dispatch precedence", async () => {
  const f = resupplyCompetition(2);
  const rows = offers(f, f.services.requirements(), []);
  const resupply = rows.findIndex(row => row.good.typeID === 36);
  const reserve = rows.findIndex(row => row.good.typeID === 35);
  assert.ok(resupply >= 0 && reserve >= 0);
  assert.equal(rows[resupply].deliveryClass, "resupply");
  assert.equal(rows[reserve].deliveryClass, "reserve");
  assert.ok(resupply < reserve, "#290 list admission still puts spare-fit resupply before reserves");
  assert.equal(await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW), 2);
  // Owner, 15 Oct: the old [34, 36] split becomes two material trips.
  assert.deepEqual(Object.values(f.state.jobs).map(job => job.typeID), [34, 34]);
});

test("one free crew offers factory inputs before ordinary resupply, loaded or at a remote pickup", async () => {
  for (const localFactory of [true, false]) {
    const f = resupplyCompetition(1);
    const factory = localFactory ? f.request() : f.request(30, 38, 1000);
    const resupply = f.services.requirements()[1];
    f.services.requirements = () => [factory, resupply];
    let pickup;
    if (!localFactory) {
      f.credit(40, 38, 1000);
      f.routePlanner.chooseRepositionForFlight = (_flight, _stationID, rows) => {
        const row = rows.find(offer => offer.good.typeID === 38);
        return row ? { ...row, quantity: 5, repositionRouteSpec: { systemIDs: [10, 40] } } : null;
      };
      f.services.startReposition = (_flight, row) => { pickup = row.good.typeID; return true; };
    }
    assert.equal(await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW), 1);
    if (localFactory) assert.equal(Object.values(f.state.jobs)[0].typeID, 34);
    else {
      assert.equal(pickup, 38);
      assert.equal(Object.keys(f.state.jobs).length, 0, "the factory pickup starts empty");
    }
  }
});

test("grounded pilots keep first choice without spending the factory-input share", async () => {
  const f = competing(3); f.credit(10, 36, 5);
  f.services.requirements = () => [f.request(), { corporationID: employer.corporationID,
    stationID: 40, typeID: 36, remainingQuantity: 5, demandKind: "replacement", demandClass: "grounded" }];
  assert.equal(await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW), 3);
  assert.deepEqual(Object.values(f.state.jobs).map(job => job.typeID), [36, 34, 34]);
});

test("unusable factory offers spill to ordinary resupply before reserves", async () => {
  for (const refusal of ["route", "departure"]) {
    const f = resupplyCompetition(1);
    if (refusal === "route") f.services.allowsRoute = (_living, _flight, spec) => spec.endpointStationIDs[1] !== 30;
    else f.services.assignRoute = (_flight, spec) => spec.endpointStationIDs[1] !== 30;
    assert.equal(await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW), 1);
    assert.equal(Object.values(f.state.jobs)[0].typeID, 36);
  }
});

test("the share preserves higher-ranked factory and unclassified work and includes headquarters resupply", () => {
  const { createFactoryInputFreightShare } = require("../src/_secondary/factoryInputFreightShare");
  const flight = { homeCorporationID: 1, family: "hauler", phase: "docked" };
  const factory = { stockOnly: true, factoryInputNeeded: 10, deliveryClass: "factory" };
  for (const deliveryClass of ["grounded", "factory", undefined, "resupply"]) {
    for (const wrap of [row => row, row => ({ candidate: row }), row => ({ reposition: row })]) {
      const share = createFactoryInputFreightShare({ flights: [flight], employerOf: () => ({ factionID: 1 }),
        hasCarrier: () => true, limit: 1 });
      const normal = { deliveryClass, headquartersShelfNeed: deliveryClass === "resupply" ? 10 : 0 };
      const selected = share.choose(flight, [normal, factory], rows => wrap(rows[0]));
      assert.deepEqual(selected, wrap(deliveryClass === "resupply" ? factory : normal));
    }
  }
});

test("a faction starting later rounds its share from the assignment slots still available", () => {
  const { createFactoryInputFreightShare } = require("../src/_secondary/factoryInputFreightShare");
  const flights = [1, 2, 2, 2].map((id, i) => ({ flightID: `crew-${i}`, homeCorporationID: id, family: "hauler", phase: "docked" }));
  let slots = 3;
  const share = createFactoryInputFreightShare({ flights, employerOf: id => ({ factionID: id }), hasCarrier: () => true,
    limit: 3, remainingSlots: () => slots });
  const factory = { stockOnly: true, factoryInputNeeded: 10 }, reserve = { reserveTopup: true };
  const selected = flights.slice(0, 3).map(flight => {
    const row = share.choose(flight, [reserve, factory], rows => rows[0]); share.assigned(flight, row); slots--; return row;
  });
  assert.deepEqual(selected, [factory, factory, reserve]);
});
