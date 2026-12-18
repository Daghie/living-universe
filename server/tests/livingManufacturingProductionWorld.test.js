"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();

const root = "../src/space/npc/ambientTraffic/";

// The production path with the real policy seams: real territory plan and faction
// access, the real faction stock pool and its custody transfers, the real recipe,
// the real scheduler. Only the planet-side pieces (a pulse's freight flights, the
// public market) are replaced by the pool's own transfer primitives.
function build() {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const industry = require(root + "livingEconomyIndustry");
  const workforce = require(root + "livingEconomyIndustrialWorkforce");
  const stateStore = require(root + "livingEconomyState");
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({
    ledger, catalog, getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw new Error("faction production reached the public market"); },
    commitFactionSource: () => {},
  });
  return { ledger, catalog, industry, workforce, stateStore, supply, pool: ledger.factionResources };
}

function pickFactoryAndSource(env) {
  const { ledger, catalog, industry } = env;
  const bases = ledger.factionAccess.stations("industry");
  const good = catalog.GOODS.find((g) => g.name === "'Arbalest' Cruise Launcher I");
  for (const factory of bases) {
    const source = bases.find((b) => b.factionID === factory.factionID && b.stationID !== factory.stationID);
    const profile = catalog.getFactionIndustryStation(factory);
    if (source && profile && catalog.getProducerCeiling(profile, good) > 0) return { factory, source, good, recipe: industry.getRecipe(good, factory.corporationID) };
  }
  return null;
}

function workerRow(pilotID, station) {
  return {
    pilotID, characterID: pilotID, name: `Worker ${pilotID}`, career: "manufacturer",
    corporationID: station.corporationID, factionID: station.factionID, stationID: station.stationID, skills: {},
    identityStatus: "authoritative", countsAsPopulation: true, employerPolicyGrandfathered: true,
    industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
      schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" },
  };
}

test("inputs are hauled to the worker's station, the job runs there, and its output is credited there once",
  { skip: world.available ? false : world.reason }, async () => {
  const env = build();
  const { ledger, catalog, industry, workforce, stateStore, supply, pool } = env;
  const picked = pickFactoryAndSource(env);
  assert.ok(picked, "an empire has two industry bases");
  const { factory, source, good, recipe } = picked;
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: workerRow(1, factory) };
  state.nextIndustryPilotNumber = 10_000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };

  const items = recipe.materials.map((m) => ({ typeID: m.typeID, quantity: m.quantityPerRun * 4 }));
  pool.credit({ corporationID: source.corporationID, stationID: source.stationID, token: "finite-stock-at-source", items });
  const inputAt = (stationID, typeID) => pool.available(factory.factionID, typeID, stationID);
  const allStations = [catalog.getFactionIndustryStation(factory), catalog.getFactionIndustryStation(source)];
  const priority = [{ corporationID: factory.corporationID, typeID: good.typeID, remainingQuantity: 1,
    demandKind: "replacement", requirementKind: "fitting", demandCreatedAtMs: 1 }];
  const deps = { ...supply, stations: [], allStations, factionScoped: true, priorityRequirements: priority, addEvent: () => {} };
  const t0 = 1_800_000_000_000;

  // 1. The planner chooses the worker's station and asks for the inputs there.
  const coverage = require(root + "livingEconomyDemandCoverage");
  state.replacementDemands.D1 = { demandID: "D1", status: "pending", corporationID: factory.corporationID,
    stationID: source.stationID, requirements: [{ typeID: good.typeID, quantity: 1 }] };
  await coverage.audit(state, new Map(), { getStockRow: supply.getStockRow, getRecipe: industry.getRecipe,
    stations: allStations, factionScoped: true, activeJobs: [], workerIndex: workforce.createWorkerIndex(state) }, t0);
  const plan = state.replacementDemands.D1.requirements[0].supply;
  assert.equal(plan.producerStationID, factory.stationID, "producer is the station with the worker");
  assert.ok(plan.inputRequirements.some((input) => input.missingQuantity > 0));

  // 2. No inputs at the worker's station yet: nothing starts (no stock is invented),
  //    and the stocked station without a worker does not start anything either.
  await industry.process(state, new Map(), deps, t0);
  assert.equal(Object.keys(state.industryJobs).length, 0);
  assert.ok(state.metrics.industryStationsSkippedNoWorker >= 1);

  // 3. Real custody transfer of finite stock to the worker's station.
  const trip = { corporationID: factory.corporationID, stationID: source.stationID,
    destinationStationID: factory.stationID, token: "input-freight", items };
  const before = items.map((item) => [inputAt(source.stationID, item.typeID), inputAt(factory.stationID, item.typeID)]);
  pool.transfer(trip);
  pool.settleTransfer({ ...trip, delivered: true });
  items.forEach((item, i) => {
    assert.equal(inputAt(source.stationID, item.typeID), before[i][0] - item.quantity);
    assert.equal(inputAt(factory.stationID, item.typeID), before[i][1] + item.quantity);
  });

  // 4. The line starts at the worker's station with that worker; inputs are reserved once.
  await industry.process(state, new Map(), deps, t0 + 1000);
  const jobs = Object.values(state.industryJobs);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.stationID, factory.stationID);
  assert.equal(job.pilotID, 1);
  assert.equal(job.status, "running");
  const consumed = new Map(job.inputs.map((input) => [input.typeID, input.quantity]));
  for (const item of items) {
    assert.equal(inputAt(factory.stationID, item.typeID), item.quantity - consumed.get(item.typeID),
      "exactly the job's inputs left the pool");
  }
  const afterReserve = items.map((item) => inputAt(factory.stationID, item.typeID));
  assert.equal(await industry._testing.reserveInputs(state, job, new Map(), deps, t0 + 2000), true);
  items.forEach((item, i) => assert.equal(inputAt(factory.stationID, item.typeID), afterReserve[i], "no double debit"));

  // 5. Completion credits the exact output at the same station, once.
  const outputBefore = inputAt(factory.stationID, good.typeID);
  const sourceOutputBefore = inputAt(source.stationID, good.typeID);
  const done = job.endsAtMs + 1;
  await industry.process(state, new Map(), { ...deps, priorityRequirements: [] }, done);
  assert.equal(job.status, "completed");
  assert.equal(inputAt(factory.stationID, good.typeID), outputBefore + job.productQuantity);
  assert.equal(inputAt(source.stationID, good.typeID), sourceOutputBefore);
  await industry.process(state, new Map(), { ...deps, priorityRequirements: [] }, done + 1000);
  await industry._testing.completeJob(state, job, new Map(), deps, done + 2000);
  assert.equal(inputAt(factory.stationID, good.typeID), outputBefore + job.productQuantity, "output credited once");
  assert.ok(ledger);
});

test("restart and interrupted writes conserve inputs, output and identifiers",
  { skip: world.available ? false : world.reason }, async () => {
  const env = build();
  const { catalog, industry, workforce, stateStore, supply, pool } = env;
  const picked = pickFactoryAndSource(env);
  assert.ok(picked);
  const { factory, good, recipe } = picked;
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: workerRow(1, factory) };
  state.nextIndustryPilotNumber = 10_000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const items = recipe.materials.map((m) => ({ typeID: m.typeID, quantity: m.quantityPerRun * 3 }));
  pool.credit({ corporationID: factory.corporationID, stationID: factory.stationID, token: "stock-at-worker", items });
  const at = (typeID) => pool.available(factory.factionID, typeID, factory.stationID);
  const total = () => items.map((item) => at(item.typeID));
  const station = catalog.getFactionIndustryStation(factory);
  const t0 = 1_800_000_000_000;
  // The isolated store outlives one test in this file, so every expectation below
  // is relative to what the pool held when this test began.
  const preInputs = total();
  const preOutput = at(good.typeID);

  // Fail the output credit once (interrupted write), inputs debited exactly once.
  let failCredit = true;
  const flaky = { ...supply, addEvent: () => {},
    adjustStock: (details) => {
      if (details.deltaQuantity > 0 && failCredit) {
        failCredit = false;
        return { success: false, retryable: true, error: new Error("interrupted") };
      }
      return supply.adjustStock(details);
    },
    adjustStocks: async (details) => {
      const results = [];
      for (const entry of details) results.push(await flaky.adjustStock(entry));
      return results;
    } };
  const candidate = { station, good, recipe, runs: 1, outputQuantity: recipe.productQuantityPerRun, inputs: [] };
  const pilot = state.industryPilots[1];
  const job = industry._testing.createManufacturingJob(state, candidate,
    { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 }, pilot, new Map(), supply.getStockRow, t0);
  assert.ok(job);
  assert.equal(await industry._testing.reserveInputs(state, job, new Map(), flaky, t0), true);
  const afterDebit = total();
  items.forEach((item, i) => assert.equal(afterDebit[i], preInputs[i] - job.inputs.find((x) => x.typeID === item.typeID).quantity));

  // Restart: the persisted job is read back into a new state object; replaying the
  // reservation and the interrupted completion must neither re-debit nor double-credit.
  const restarted = JSON.parse(JSON.stringify(state));
  const restartedJob = restarted.industryJobs[job.jobID];
  assert.equal(await industry._testing.reserveInputs(restarted, restartedJob, new Map(), flaky, t0 + 1), true);
  assert.deepEqual(total(), afterDebit, "reservation replay does not debit again");
  const due = restartedJob.endsAtMs + 1;
  await industry._testing.completeJob(restarted, restartedJob, new Map(), flaky, due);
  assert.equal(at(good.typeID), preOutput, "the interrupted credit left nothing half-written");
  assert.notEqual(restartedJob.status, "completed");
  await industry._testing.completeJob(restarted, restartedJob, new Map(), flaky, due + 1000);
  await industry._testing.completeJob(restarted, restartedJob, new Map(), flaky, due + 2000);
  assert.equal(restartedJob.status, "completed");
  assert.equal(at(good.typeID), preOutput + restartedJob.productQuantity, "credited exactly once after the retry");
  assert.deepEqual(total(), afterDebit, "inputs stayed debited exactly once");

  // Identifiers do not repeat across the restart.
  const nextJobID = industry._testing.makeIndustryJobID(restarted);
  assert.ok(!Object.hasOwn(restarted.industryJobs, nextJobID));
  assert.notEqual(nextJobID, job.jobID);
  const bp = industry._testing.createBlueprintAsset(restarted, { corporationID: factory.corporationID,
    stationID: factory.stationID, blueprintTypeID: recipe.blueprintTypeID, productTypeID: good.typeID,
    original: true }, t0);
  const bp2 = industry._testing.createBlueprintAsset(JSON.parse(JSON.stringify(restarted)), { corporationID: factory.corporationID,
    stationID: factory.stationID, blueprintTypeID: recipe.blueprintTypeID, productTypeID: good.typeID,
    original: true }, t0);
  assert.notEqual(bp.blueprintAssetID, bp2.blueprintAssetID, "a restarted counter does not reissue an existing blueprint id");
  assert.ok(workforce);
});

// ---------------------------------------------------------------------------
// Ordinary stock production pulls its own inputs (livingStockProductionInputs).

test("one failed factory output leaves another output completed and exact receipts survive restart", {
  skip: world.available ? false : world.reason,
}, async () => {
  const env=build(), {catalog,industry,stateStore,supply,pool}=env;
  const {factory,good,recipe}=pickFactoryAndSource(env);
  const state=stateStore.buildDefaultState();
  state.createdAtMs=1_800_000_100_000;
  industry._testing.ensureIndustryState(state);
  state.industryPilots={1:workerRow(1,factory),2:workerRow(2,factory)};
  state.manufacturerIdentityBridge={authoritative:true};
  const t0=1_800_000_000_000, station=catalog.getFactionIndustryStation(factory);
  pool.credit({corporationID:factory.corporationID,stationID:factory.stationID,token:"isolated-output-inputs",
    items:recipe.materials.map(m=>({typeID:m.typeID,quantity:m.quantityPerRun*10}))});
  const candidate={station,good,recipe,runs:1,outputQuantity:recipe.productQuantityPerRun,inputs:[]};
  const make=pilot=>industry._testing.createManufacturingJob(state,candidate,
    {blueprintAssetID:null,materialEfficiency:0,timeEfficiency:0},pilot,new Map(),supply.getStockRow,t0);
  const goodJob=make(state.industryPilots[1]), badJob=make(state.industryPilots[2]);
  assert.ok(goodJob&&badJob);
  for(const job of [goodJob,badJob])assert.equal(await industry._testing.reserveInputs(state,job,new Map(),supply,t0),true);
  const at=typeID=>pool.available(factory.factionID,typeID,factory.stationID);
  const inputs=recipe.materials.map(m=>at(m.typeID)), before=at(good.typeID), warnings=[];
  let fail=true;
  const deps={...supply,reportFailure:(...row)=>warnings.push(row),addEvent:()=>{},
    adjustStocks:async rows=>{
      const results=[];
      for(const row of rows){
        if(fail&&row.sourceRecords[0].id===badJob.jobID)throw Error("factory output unavailable");
        results.push(await supply.adjustStock(row));
      }
      return results;
    }};
  const due=Math.max(goodJob.endsAtMs,badJob.endsAtMs)+1;
  await industry._testing.processDueCompletions(state,new Map(),deps,due);
  assert.equal(goodJob.status,"completed");assert.equal(badJob.status,"output_pending");
  assert.equal(at(good.typeID),before+goodJob.productQuantity,"the committed line in the interrupted batch replays once");
  assert.deepEqual(recipe.materials.map(m=>at(m.typeID)),inputs);
  assert.equal(warnings.length,1);assert.equal(warnings[0][1].jobID,badJob.jobID);
  const restarted=JSON.parse(JSON.stringify(state));fail=false;
  await industry._testing.processDueCompletions(restarted,new Map(),deps,due+30001);
  await industry._testing.processDueCompletions(restarted,new Map(),deps,due+60002);
  assert.equal(restarted.industryJobs[badJob.jobID].status,"completed");
  assert.equal(at(good.typeID),before+goodJob.productQuantity+badJob.productQuantity);
  assert.deepEqual(recipe.materials.map(m=>at(m.typeID)),inputs);
  assert.equal(new Set(Object.keys(restarted.industryJobs)).size,2);
});

// The isolated store outlives one test in this file, so each stock test takes its
// own pair of bases, counted from the end of the list; the earlier tests use the front.
function pickRoutedPair(env, skip = 0) {
  const { ledger, catalog } = env;
  const routePlanner = require(root + "livingEconomyRoutePlanner");
  const bases = [...ledger.factionAccess.stations("industry")].reverse();
  let seen = 0;
  for (const factory of bases) {
    for (const source of bases) {
      if (source.factionID !== factory.factionID || source.stationID === factory.stationID) continue;
      const a = catalog.getStation(source.stationID);
      const b = catalog.getStation(factory.stationID);
      if (a && b && catalog.getFactionIndustryStation(factory) && routePlanner.buildRouteSpec(a, b, factory.factionID)) {
        if (seen === skip) return { factory, source, routePlanner };
        seen += 1;
        break;
      }
    }
  }
  return null;
}

async function stockPlan(env, state, stations, nowMs) {
  const { industry, workforce, supply } = env;
  const workerIndex = workforce.createWorkerIndex(state);
  const { needs } = await industry.collectStockInputNeeds(state, new Map(), supply.getStockRow, stations, nowMs, {
    workerIndex, maxProductsPerStation: 2, priorityRequirements: [] });
  const stockInputs = require(root + "livingStockProductionInputs");
  return { needs, plan: stockInputs.buildPlan(state, { needs, stations, stockMap: new Map(), getStockRow: supply.getStockRow, maxRows: 24 }, nowMs) };
}

test("an ordinary stock request is raised, hauled to the worker, then the line starts and its output is credited once there",
  { skip: world.available ? false : world.reason }, async () => {
  const env = build();
  const { ledger, catalog, industry, stateStore, supply, pool } = env;
  const logistics = require(root + "livingFactionLogistics");
  const pair = pickRoutedPair(env);
  assert.ok(pair, "an empire has two industry bases joined by a route");
  const { factory, source, routePlanner } = pair;
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: workerRow(1, factory) };
  state.nextIndustryPilotNumber = 10_000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const allStations = ledger.factionAccess.stations("industry")
    .filter((b) => b.factionID === factory.factionID).map((b) => catalog.getFactionIndustryStation(b)).filter(Boolean);
  const t0 = 1_800_000_000_000;

  // Source copies are already held: this test isolates hauling assembly inputs.
  // Missing source copies now start copying before datacores arrive (#270),
  // covered separately by livingEconomyIndustryStarts.test.js. Keep the empty
  // materials/datacores and the zero-job assertion below.
  const heldSources = require("./helpers/industrySourceCopies")(state, factory, state.industryPilots[1], t0);
  assert.ok(heldSources > 0, "the faction already holds qualifying invention source copies");

  // 1. Nothing is demanded and no assembly inputs are stocked: the worker's station asks, and the
  //    request has no finite source, so it is blocked (visible, not forced).
  const empty = await stockPlan(env, state, allStations, t0);
  assert.ok(empty.plan.rows.length > 0);
  assert.ok(empty.plan.rows.every((r) => r.stationID === factory.stationID && r.demandClass === "stock"));
  assert.ok(empty.plan.rows.every((r) => r.supplyStatus === "blocked_inputs"));
  await industry.process(state, new Map(), { ...supply, stations: allStations, allStations, factionScoped: true, priorityRequirements: [], addEvent: () => {} }, t0);
  assert.equal(Object.keys(state.industryJobs).length, 0, "no inputs, no line, and nothing invented");

  // 2. Finite stock appears elsewhere in the faction. The same request now awaits freight,
  //    and the faction freight planner has a stock-ranked opportunity from source to worker.
  const product = empty.plan.rows[0].outputTypeID;
  const productRows = empty.plan.rows.filter((r) => r.outputTypeID === product);
  const provision = [...new Set(empty.plan.rows.map((r) => r.typeID))].map((typeID) => ({ typeID, quantity: 500_000_000 }));
  pool.credit({ corporationID: source.corporationID, stationID: source.stationID, token: "stock-source", items: provision });
  const routed = await stockPlan(env, state, allStations, t0 + 1000);
  assert.ok(routed.plan.rows.every((r) => r.supplyStatus === "awaiting_inputs"));
  const targets = logistics.buildTargets({ state, livingState: { actors: {} }, pool, access: ledger.factionAccess, catalog, requirements: routed.plan.rows });
  const opportunities = logistics.buildOpportunities({ targets, pool, access: ledger.factionAccess, catalog, routePlanner, nowMs: t0 + 1000 });
  const wanted = opportunities.filter((o) => o.destinationStation.stationID === factory.stationID && o.sourceStation.stationID === source.stationID &&
    productRows.some((r) => r.typeID === o.good.typeID));
  assert.ok(wanted.length > 0, "freight would haul the missing input from the source to the worker's station");

  // 3. Real custody transfer of exactly the product's requirement, as a freight job does.
  const items = productRows.map((r) => ({ typeID: r.typeID, quantity: r.remainingQuantity }));
  const before = items.map((i) => [pool.available(factory.factionID, i.typeID, source.stationID), pool.available(factory.factionID, i.typeID, factory.stationID)]);
  const trip = { corporationID: factory.corporationID, stationID: source.stationID, destinationStationID: factory.stationID, token: "stock-input-freight", items };
  pool.transfer(trip);
  pool.settleTransfer({ ...trip, delivered: true });
  pool.settleTransfer({ ...trip, delivered: true });
  items.forEach((i, k) => {
    assert.equal(pool.available(factory.factionID, i.typeID, source.stationID), before[k][0] - i.quantity);
    assert.equal(pool.available(factory.factionID, i.typeID, factory.stationID), before[k][1] + i.quantity, "delivered once");
  });

  // 4. The candidate is now viable: an ordinary (non-demand) line starts at the worker's station.
  const outputBefore = pool.available(factory.factionID, product, factory.stationID);
  const deps = { ...supply, stations: allStations, allStations, factionScoped: true, priorityRequirements: [], addEvent: () => {} };
  await industry.process(state, new Map(), deps, t0 + 2000);
  const jobs = Object.values(state.industryJobs).filter((j) => j.productTypeID === product);
  assert.equal(jobs.length, 1);
  const [job] = jobs;
  assert.equal(job.stationID, factory.stationID);
  assert.equal(job.pilotID, 1);
  assert.equal(job.status, "running");

  // 5. Completion credits the exact output at the same station, once.
  const done = job.endsAtMs + 1;
  await industry.process(state, new Map(), { ...deps }, done);
  await industry.process(state, new Map(), { ...deps }, done + 1000);
  assert.equal(job.status, "completed");
  assert.equal(pool.available(factory.factionID, product, factory.stationID), outputBefore + job.productQuantity);
  assert.equal(pool.available(factory.factionID, product, source.stationID), 0);
  assert.ok(catalog);
});

test("a restart with a request in flight neither duplicates rows or freight nor double-counts the cargo",
  { skip: world.available ? false : world.reason }, async () => {
  const env = build();
  const { ledger, catalog, industry, stateStore, supply, pool } = env;
  const pair = pickRoutedPair(env, 1);
  assert.ok(pair);
  const { factory, source } = pair;
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = { 1: workerRow(1, factory) };
  state.nextIndustryPilotNumber = 10_000;
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  const allStations = ledger.factionAccess.stations("industry")
    .filter((b) => b.factionID === factory.factionID).map((b) => catalog.getFactionIndustryStation(b)).filter(Boolean);
  const t0 = 1_800_000_000_000;
  const first = await stockPlan(env, state, allStations, t0);
  const row = first.plan.rows[0];
  const provision = [{ typeID: row.typeID, quantity: 500_000_000 }];
  pool.credit({ corporationID: source.corporationID, stationID: source.stationID, token: "stock-source-2", items: provision });
  const total = () => pool.available(factory.factionID, row.typeID, source.stationID) + pool.available(factory.factionID, row.typeID, factory.stationID);
  const initial = total();

  // The freight lane has reserved the cargo: it is in custody and a job records it.
  const trip = { corporationID: factory.corporationID, stationID: source.stationID, destinationStationID: factory.stationID,
    token: "LEF-restart", items: [{ typeID: row.typeID, quantity: row.missingQuantity }] };
  assert.equal(pool.transfer(trip).status, "in-transit");
  state.jobs["LEF-restart"] = { jobID: "LEF-restart", factionLogistics: true, status: "in_transit", destinationStationID: factory.stationID,
    sourceStationID: source.stationID, typeID: row.typeID, quantity: row.missingQuantity };
  const beforeRestart = await stockPlan(env, state, allStations, t0 + 1000);
  const mine = beforeRestart.plan.rows.find((r) => r.demandID === row.demandID);
  assert.equal(mine.inboundQuantity, row.missingQuantity);

  // Restart: only the persisted state comes back; the pool's custody rows are the ledger's own.
  const restartedState = JSON.parse(JSON.stringify(state));
  const afterRestart = await stockPlan(env, restartedState, allStations, t0 + 2000);
  assert.deepEqual(afterRestart.plan.rows.map((r) => [r.demandID, r.remainingQuantity, r.inboundQuantity]),
    beforeRestart.plan.rows.map((r) => [r.demandID, r.remainingQuantity, r.inboundQuantity]), "the same rows, no duplicates");
  assert.equal(Object.keys(restartedState.jobs).length, 1, "no second freight job appears from replaying the plan");
  // Cargo in flight is neither at the source nor the destination, and arrives once.
  assert.equal(total(), initial - row.missingQuantity);
  pool.settleTransfer({ ...trip, delivered: true });
  pool.settleTransfer({ ...trip, delivered: true });
  assert.equal(total(), initial, "conserved: nothing lost, nothing counted twice");
});
