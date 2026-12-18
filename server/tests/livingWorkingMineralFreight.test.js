"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const root = "../src/space/npc/ambientTraffic/";
const freight = require(root + "livingFactionLogistics");
const lendable = require(root + "livingLendableStock");
const { stationView } = require("../src/_secondary/mineralReservePolicy");
const { fixture, employer, NOW } = require("./helpers/factoryFreight");

function workingFixture() {
  const f = fixture();
  const bases = [10, 20, 30].map(stationID => ({ stationID, systemID: stationID,
    corporationID: employer.corporationID, factionID: employer.factionID,
    working: { 34: 100 }, quantities: { 34: 1000 } }));
  f.state.mineralReservePolicy = { revision: 2, factions: [{ factionID: employer.factionID, bases }] };
  f.access.materialStations = () => bases;
  f.catalog.PROCUREMENT_INPUT_GOODS = [f.catalog.getGood(34)];
  f.catalog.getTargetQuantity = (station, good) => station.mineralReserveTargets?.[good.typeID] ?? 100;
  f.catalog.getReserveTargetQuantity = (station, good) => station.mineralReservePlacementTargets?.[good.typeID] ?? 1000;
  f.requests = []; f.batches = [];
  f.services.requirements = () => f.requests;
  f.services.factoryBatches = () => f.batches;
  f.services.resolveFit = () => ({ items: [] });
  f.plan = (options = {}) => {
    const targets = freight.buildTargets({ ...f, requirements: f.requests, resolveFit: f.services.resolveFit, nowMs: NOW });
    return { targets, offers: freight.buildOpportunities({ ...f, ...options, targets,
      requirements: f.requests, factoryBatches: f.batches, nowMs: NOW,
      earmarks: Object.values(f.state.refineEarmarks || {}),
      reportFailure: (_stage, _item, error) => { throw error; } }) };
  };
  f.from = (source = 10, destination = 20) => f.plan().offers.filter(row =>
    row.sourceStation.stationID === source && row.destinationStation.stationID === destination && row.good.typeID === 34);
  return f;
}

test("stock above a source's working need is lendable while its strategic placement is empty", () => {
  const f = workingFixture(); f.credit(10, 34, 250);
  const view = stationView({ ...f.state.mineralReservePolicy.factions[0].bases[0], factionResourceAccess: true }, f.state.mineralReservePolicy);
  assert.equal(lendable.keepTarget(view, 34, f.catalog), 100);
  // Owner 3 October decision 5, reaffirmed 15 October: a real factory mineral
  // bill retains its zero floor after policy capture.
  assert.equal(lendable.keepTarget(view, 34, f.catalog, lendable.REQUEST_CLASS.FACTORY), 0);
  assert.equal(f.from()[0].sourceAvailable, 150);
  assert.equal(f.from()[0].destinationNeeded, 100, "delivery serves the working buffer first");
  assert.equal(f.pool.available(employer.factionID, 34, 10), 250, "planning grants and debits nothing");
});

test("a factory bill spends below the working buffer while ordinary resupply cannot", async () => {
  const f = workingFixture(); f.credit(10, 34, 100);
  assert.equal(f.from().length, 0, "ordinary resupply retains the complete working buffer");
  f.requests = [f.request(20, 34, 80)];
  const offer = f.from()[0];
  assert.ok(offer, "the real waiting bill can draw from the same source");
  assert.equal(offer.sourceAvailable, 100);
  assert.equal(offer.destinationNeeded, 80, "buffer stock supplies only the real bill");
  assert.equal(await freight.createFactionLogistics(f.services).plan(f.livingState, NOW), 1);
  const job = Object.values(f.state.jobs)[0];
  assert.equal(job.destinationStationID, 20);
  assert.equal(job.quantity, 5);
  assert.equal(f.pool.available(employer.factionID, 34, 10), 95);
  assert.equal(f.pool.getOperation(employer.corporationID, job.jobID).status, "in-transit");
  f.requests = [];
  assert.equal(f.from().length, 0, "ordinary resupply still cannot spend the remaining buffer");
});

test("ordinary resupply and reserve earmarks cannot take the source factory's working buffer", () => {
  const f = workingFixture(); f.credit(10, 34, 100);
  f.requests = [f.request(20, 34, 80, "reserve")];
  f.state.refineEarmarks = { mark: { dockStationID: 10, destStationID: 20, typeID: 34, quantity: 100 } };
  assert.equal(f.from().length, 0);
  f.credit(10, 34, 25);
  assert.equal(f.from()[0].sourceAvailable, 25);
});

test("working buffer, two selected jobs and their overlapping request are protected once", () => {
  const f = workingFixture(); f.credit(10, 34, 250);
  f.batches = [f.batch(10, 99, [[34, 40]]), f.batch(10, 100, [[34, 30]])];
  f.requests = [f.request(10, 34, 40), f.request(20, 34, 10)];
  assert.equal(f.from()[0].sourceAvailable, 180, "a factory bill protects 70 in source bills, counted once");
  f.requests.pop();
  assert.equal(f.from()[0].sourceAvailable, 80, "ordinary resupply also protects the 100 buffer");
});

test("stockpile offers wait for working needs at every station and for every input", () => {
  const f = workingFixture(); f.credit(10, 34, 500); f.credit(20, 34, 100);
  f.credit(30, 34, 100);
  f.requests = [f.request(30, 35, 1)];
  assert.ok(f.plan().offers.every(row => !row.reserveTopup), "a different mineral's waiting bill blocks top-ups");
  f.credit(30, 35, 1);
  assert.ok(f.plan().offers.some(row => row.reserveTopup), "optional stockpile work resumes after all working needs");
  f.batches = [f.batch(30, 99, [[35, 2]])];
  assert.ok(f.plan().offers.every(row => !row.reserveTopup), "a partly covered selected job also blocks top-ups");
  f.pool.credit({ corporationID: employer.corporationID, stationID: 30, token: "finish-selected-bill",
    items: [{ typeID: 35, quantity: 1 }] });
  assert.ok(f.plan().offers.some(row => row.reserveTopup));
});

test("inbound covers working needs once without releasing protected source stock", () => {
  const f = workingFixture(); f.credit(10, 34, 500); f.credit(20, 34, 100);
  f.state.jobs.arriving = { factionLogistics: true, factionID: employer.factionID,
    destinationStationID: 30, typeID: 34, quantity: 99, status: "in_transit" };
  assert.ok(f.plan().offers.every(row => !row.reserveTopup));
  f.state.jobs.arriving.quantity = 100;
  assert.ok(f.plan().offers.some(row => row.reserveTopup));
  assert.equal(f.pool.available(employer.factionID, 34, 30), 0, "cargo is not local stock before arrival");
});

test("a waiting factory bill receives real freight before any stockpile top-up", async () => {
  const f = workingFixture(); f.credit(10, 34, 500); f.credit(30, 34, 100);
  f.requests = [f.request(20, 34, 80)];
  assert.equal(await freight.createFactionLogistics(f.services).plan(f.livingState, NOW), 1);
  const job = Object.values(f.state.jobs)[0];
  assert.equal(job.destinationStationID, 20);
  assert.equal(job.quantity, 5);
  assert.equal(f.pool.available(employer.factionID, 34, 10), 495);
  assert.equal(f.pool.getOperation(employer.corporationID, job.jobID).status, "in-transit");
});

test("saved jobs and stock reload without a migration or a second delivery", async () => {
  const { createFakePersistenceStore } = require("./helpers/fakePersistenceStore");
  const { createSplitStorage } = require(root + "livingEconomySplitStorage");
  const database = createFakePersistenceStore();
  const storage = createSplitStorage({ database, tableName: "npcRuntimeState",
    normalizeState: raw => raw, buildDefaultState: () => ({}) });
  const f = workingFixture(); f.credit(10, 34, 100); f.credit(30, 34, 100);
  f.requests = [f.request(20, 34, 80)];
  const logistics = freight.createFactionLogistics(f.services);
  assert.equal(await logistics.plan(f.livingState, NOW), 1);
  assert.equal(storage.writeState(f.state, {}, "/livingEconomy").success, true);
  const savedStock = structuredClone([...f.rows]);
  const reloaded = workingFixture();
  Object.assign(reloaded.state, storage.readSnapshot("/livingEconomy").state);
  for (const [id, row] of savedStock) reloaded.rows.set(id, row);
  reloaded.requests = f.requests;
  assert.deepEqual(reloaded.plan().offers, f.plan().offers);
  const job = Object.values(reloaded.state.jobs)[0]; job.status = "delivery_pending";
  const resumed = freight.createFactionLogistics(reloaded.services);
  resumed.reconcile(reloaded.livingState, NOW + 1000);
  resumed.reconcile(reloaded.livingState, NOW + 2000);
  assert.equal(job.status, "delivered");
  assert.equal(reloaded.pool.available(employer.factionID, 34, 20), 5);
  assert.equal(reloaded.pool.available(employer.factionID, 34, 10), 95);
});

test("the stock input planner counts factory buffer stock and earmarks without releasing source bills", () => {
  const f = workingFixture(); f.credit(10, 34, 100);
  f.state.refineEarmarks = { mark: { dockStationID: 10, destStationID: 20, typeID: 34, quantity: 100 } };
  const stations = f.state.mineralReservePolicy.factions[0].bases.map(base =>
    stationView({ ...base, factionResourceAccess: true }, f.state.mineralReservePolicy));
  const need = { station: stations[1], good: { typeID: 99, name: "Waiting product" }, score: 1,
    inputs: [{ typeID: 34, quantity: 20, availableForCandidate: 0 }] };
  const plan = () => require(root + "livingStockProductionInputs").buildPlan(f.state, {
    stations, needs: [need], maxRows: 8, stockMap: new Map(),
    openRequests: lendable.createOpenRequestIndex(f.requests), requestRows: f.requests, factoryBatches: f.batches,
    getStockRow: (_map, stationID, typeID) => ({ quantity: f.pool.available(employer.factionID, typeID, stationID) }),
    keepTarget: (station, typeID) => lendable.keepTarget(station, typeID, f.catalog, lendable.REQUEST_CLASS.FACTORY),
  }, NOW);
  assert.equal(plan().rows[0].routableQuantity, 100);
  f.credit(10, 34, 25);
  assert.equal(plan().rows[0].routableQuantity, 125);
  f.requests = [f.request(10, 34, 60)];
  f.batches = [f.batch(10, 99, [[34, 80]])];
  assert.equal(plan().rows[0].routableQuantity, 45, "125 minus the source's 80-unit bill, with overlap once");
});

test("reserve input rows separate working gaps from optional stockpile gaps and reuse inbound", () => {
  const f = workingFixture(); f.credit(10, 34, 500); f.credit(20, 34, 100);
  const build = () => {
    const plan = { rows: [], factoryBatches: [] };
    require("../src/_secondary/mineralReserveInputs").addReserveInputs(plan, f.state.mineralReservePolicy, {
      employer: () => employer, available: f.pool.available, nowMs: NOW,
      requirements: [f.request(30, 34, 20)], inboundQuantity: () => 0,
    });
    return plan;
  };
  const working = build();
  assert.equal(working.rows.length, 1);
  assert.equal(working.rows[0].reservePurpose, "working");
  assert.equal(working.rows[0].missingQuantity, 100, "the separate bill is not added to the buffer gap twice");
  assert.equal(working.workingShortfallsByScope.get(`faction:${employer.factionID}`).get(34), 100);
  assert.equal(working.reserveShortfallsByScope, undefined);
  f.credit(30, 34, 120);
  const stocked = build();
  assert.equal(stocked.rows.length, 3);
  assert.ok(stocked.rows.every(row => row.reservePurpose === "stockpile"));
  assert.equal(stocked.workingShortfallsByScope, undefined);
});

test("working coverage checks cached addresses once and does not enumerate unrelated stock", () => {
  const f = workingFixture();
  const unrelated = new Map(Array.from({ length: 11_000 }, (_, i) => [`unrelated:${i}`, 1000]));
  unrelated[Symbol.iterator] = () => { throw Error("whole stock scan"); };
  const seen = [];
  const result = require("../src/_secondary/workingMineralStock").buildWorkingNeeds(f.state.mineralReservePolicy, {
    employer: () => employer, requirements: [f.request(10, 34, 40)],
    factoryBatches: [f.batch(10, 99, [[34, 40]]), f.batch(10, 100, [[34, 30]])],
    available: (factionID, typeID, stationID) => { seen.push(`${factionID}:${stationID}:${typeID}`); return unrelated.get(`${factionID}:${stationID}:${typeID}`) || 0; },
  });
  assert.equal(seen.length, 3);
  assert.equal(new Set(seen).size, 3);
  assert.equal(result.byAddress.get(`${employer.factionID}:10:34`).quantity, 170);
});

test("one faction's missing working buffer leaves a fully supplied faction's top-ups available", () => {
  const { buildWorkingNeeds } = require("../src/_secondary/workingMineralStock");
  const policy = { factions: [500001, 500002].map(factionID => ({ factionID,
    bases: [{ stationID: factionID, working: { 34: 100 } }] })) };
  const result = buildWorkingNeeds(policy, { employer: () => null,
    available: factionID => factionID === 500001 ? 100 : 99 });
  assert.equal(result.uncoveredFactions.has(500001), false);
  assert.equal(result.uncoveredFactions.has(500002), true);
});

test("native refining serves working mineral gaps before strategic gaps within its existing run cap", async () => {
  const f = workingFixture(); f.credit(10, 1230, 1000); f.credit(10, 1228, 1000);
  const state = require(root + "livingEconomyState").buildDefaultState();
  const gaps = (typeID, stationID) => {
    const result = new Map([[typeID, 1]]);
    result.stationShortfalls = new Map([[typeID, new Map([[stationID, 1]])]]);
    return new Map([[`faction:${employer.factionID}`, result]]);
  };
  const runs = await require(root + "livingEconomyReprocessing").planRuns(state, new Map(), {
    factionScoped: true, refineAll: true, maxRunsPerPulse: 1,
    stations: [{ stationID: 10, corporationID: employer.corporationID }],
    getStockRow: (_map, stationID, typeID) => ({ quantity: f.pool.available(employer.factionID, typeID, stationID) }),
    getStation: stationID => ({ stationID }), resolveEfficiency: () => 1,
    reprocessing: {
      getReprocessingProfile: typeID => [1230, 1228].includes(typeID) ? { portionSize: 100 } : null,
      getTypeMaterials: typeID => typeID === 1230 ? [{ materialTypeID: 34, quantity: 415 }]
        : typeID === 1228 ? [{ materialTypeID: 34, quantity: 346 }, { materialTypeID: 35, quantity: 173 }] : [],
    },
    workingShortfallsByScope: gaps(35, 20), reserveShortfallsByScope: gaps(34, 30),
    reportFailure: (_stage, _item, error) => { throw error; },
  }, NOW);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].oreTypeID, 1228);
  assert.ok(runs[0].earmarks.some(mark => mark.stationID === 20 && mark.typeID === 35 && mark.quantity === 1));
});
