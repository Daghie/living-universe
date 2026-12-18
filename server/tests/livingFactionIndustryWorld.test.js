"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();

test("only the four empires start advanced manufacturing at authorized factories",{skip:!world.available},async()=>{
  const universe=require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const population=universe.plan.buildPopulationPlan(1000,1700000000000);
  const ledger=require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog=require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const industry=require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
  const state=require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const supply=require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({ledger,catalog,
    getStockRow:()=>({quantity:0,price:1}),adjustStock:()=>{throw Error("PUBLIC_MARKET_USED");},commitFactionSource:()=>{}});
  // Deliberate change (pirate facilities): the planning view now also lists each
  // pirate corporation's OWN headquarters as a production facility, so the view
  // holds empire industry bases and owned pirate facilities. This test is still
  // about the four empires' advanced manufacturing, so it selects them.
  const view=supply.stations().filter(s=>s.factionResourceAccess);
  assert.ok(view.filter(s=>s.pirateFacility).every(s=>
    require("../src/space/npc/ambientTraffic/factionProductionOwners").getEmployer(s.corporationID)?.pirate));
  // #257 S2/S3 and 3 Oct selection also add pirate reserve-only docks; those
  // are not empire factories and must stay outside this four-empire assertion.
  const byFaction=new Map(view.filter(s=>!s.pirateFacility&&!s.pirateReserveDock).map(s=>[s.factionID,s]));
  assert.equal(byFaction.size,4);
  const good=catalog.GOODS.find(g=>g.name==="Damage Control II");
  const factories=[...byFaction.values()];
  const copies=[];
  for(const station of factories){
    const recipe=industry.getRecipe(good,station.corporationID);
    // #261 X7: supply one earned T2 run, never permanent T2 permission.
    assert.equal(recipe.finiteRuns,true);
    ledger.factionResources.credit({corporationID:station.corporationID,stationID:station.stationID,token:"advanced-fixture",
      items:recipe.materials.map(m=>({typeID:m.typeID,quantity:m.quantityPerRun*20}))});
    copies.push(industry._testing.createBlueprintAsset(state,{corporationID:station.corporationID,
      stationID:station.stationID,blueprintTypeID:recipe.blueprintTypeID,productTypeID:good.typeID,
      original:false,runsRemaining:1,materialEfficiency:0,timeEfficiency:0},1));
  }
  const priorities=factories.map(s=>({corporationID:s.corporationID,stationID:s.stationID,typeID:good.typeID,remainingQuantity:1}));
  const deps={...supply,stations:[],allStations:factories,factionScoped:true,priorityRequirements:priorities,addEvent:()=>{}};
  for(let i=0;i<12;i++)await industry.process(state,new Map(),deps,1700001000000+i*1000);
  const jobs=Object.values(state.industryJobs).filter(j=>j.productTypeID===good.typeID);
  assert.equal(new Set(jobs.map(j=>j.corporationID)).size,4);
  assert.equal(jobs.length,4);
  assert.ok(jobs.every(j=>j.status==="running"&&j.blueprintRunsCommitted===true&&j.runs===1));
  assert.deepEqual(new Set(jobs.map(j=>j.blueprintAssetID)),new Set(copies.map(c=>c.blueprintAssetID)));
  assert.equal(Object.keys(state.industryBlueprints).length,4);
  assert.ok(copies.every(c=>c.original===false&&c.runsRemaining===0&&jobs.some(j=>j.jobID===c.inUseByJobID)));
  const last=Math.max(...jobs.map(j=>j.endsAtMs))+1;
  await industry.process(state,new Map(),{...deps,priorityRequirements:[]},last);
  for(const station of factories)assert.equal(ledger.factionResources.available(station.factionID,good.typeID),1);
  assert.equal(Object.keys(state.industryBlueprints).length,0,"the four exhausted copies are released");
});

test("real recipes manufacture distant mining supplies for a defence outpost", { skip: world.available ? false : world.reason }, async () => {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(400, 1_700_000_000_000);
  const ledger = require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const bases = specialty => ledger.factionAccess.stations(specialty);
  const miner = bases("mining")[0];
  assert.ok(miner);
  const factory = bases("industry").find(b => b.factionID === miner.factionID && b.stationID !== miner.stationID);
  const defence = bases("defence").find(b => b.factionID === miner.factionID && b.stationID !== factory?.stationID);
  assert.ok(factory); assert.ok(defence);
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
  const state = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  const good = catalog.GOODS.find(g => g.category === catalog.CATEGORY.AMMO &&
    catalog.getProducerCeiling(catalog.getFactionIndustryStation(factory), g) > 0 && industry.getRecipe(g)?.materials.every(m=>["Tritanium","Pyerite","Mexallon"].includes(catalog.getGood(m.typeID)?.name)));
  assert.ok(good);
  const recipe = industry.getRecipe(good);
  assert.ok(recipe?.materials.length);
  const items = recipe.materials.map(m => ({ typeID: m.typeID, quantity: m.quantityPerRun }));
  const pool = ledger.factionResources;
  let checkpoints = 0;
  const supply = require("../src/space/npc/ambientTraffic/livingFactionEconomy").createFactionEconomy({
    ledger, catalog, getStockRow: () => ({ quantity: 0, price: 1 }),
    adjustStock: () => { throw new Error("faction production reached the public market"); },
    commitFactionSource: () => { checkpoints++; },
  });
  const station = supply.stations().find(s => s.stationID === factory.stationID);
  assert.ok(station, "an authorized industrial outpost participates even outside the market hubs");
  assert.ok(catalog.getProducerCeiling(station, good) > 0);
  const refinery = require("../src/space/npc/ambientTraffic/livingEconomyReprocessing");
  const reprocessing = require("../src/services/reprocessing");
  const oreItems = [];
  for (const input of items) {
    const ore = catalog.TRADE_GOODS.find(g => g.category === catalog.CATEGORY.ORE &&
      reprocessing.getTypeMaterials(g.typeID).some(m => m.materialTypeID === input.typeID && m.quantity > 0));
    assert.ok(ore, `a real ore supplies ${input.typeID}`);
    const profile = reprocessing.getReprocessingProfile(ore.typeID);
    const material = reprocessing.getTypeMaterials(ore.typeID).find(m => m.materialTypeID === input.typeID);
    oreItems.push({ typeID: ore.typeID, quantity: profile.portionSize * Math.ceil(input.quantity / (material.quantity * 0.5)) });
  }
  pool.credit({ corporationID: miner.corporationID, stationID: miner.stationID, token: "mined-ore", items: oreItems });
  assert.equal(supply.getStockRow(new Map(), factory.stationID, oreItems[0].typeID).quantity, 0);
  const oreTrip = { corporationID: factory.corporationID, stationID: miner.stationID,
    destinationStationID: factory.stationID, token: "ore-trip", items: oreItems };
  pool.transfer(oreTrip);
  pool.settleTransfer({ ...oreTrip, delivered: true });
  state.replacementDemands.fixture = { demandID: "fixture", status: "pending", corporationID: defence.corporationID,
    stationID: defence.stationID, requirements: [{ typeID: good.typeID, quantity: recipe.productQuantityPerRun,
      supply: { inputRequirements: items.map(i => ({ typeID: i.typeID, requiredQuantity: i.quantity, regionalAvailableQuantity: 0 })) } }] };
  const refineryDependencies = { ...supply, stations: [station], factionScoped: true, reprocessing,
    resolveEfficiency: () => 0.5, getStation: () => station, maxRunsPerPulse: 8 };
  const runs = await refinery.planRuns(state, new Map(), refineryDependencies, 1);
  assert.ok(runs.length > 0);
  await refinery.settleRuns(state, new Map(), refineryDependencies, 2);
  await refinery.settleRuns(state, new Map(), refineryDependencies, 3);
  assert.ok(runs.every(r => r.status === "settled"));
  const before = new Map(items.map(i => [i.typeID, pool.available(miner.factionID, i.typeID)]));
  for (const item of items) assert.ok(before.get(item.typeID) >= item.quantity);
  const blueprint = industry._testing.createBlueprintAsset(state, { corporationID: factory.corporationID,
    stationID: factory.stationID, blueprintTypeID: recipe.blueprintTypeID, productTypeID: good.typeID,
    original: false, runsRemaining: 1, materialEfficiency: 0, timeEfficiency: 0 }, 1);
  const pilot = { pilotID: 1, name: "Fixture manufacturer", skills: {} };
  state.industryPilots[1] = pilot;
  const candidate = { station, good, recipe, runs: 1, outputQuantity: recipe.productQuantityPerRun };
  const stockMap = new Map();
  const job = industry._testing.createManufacturingJob(state, candidate, blueprint, pilot, stockMap, supply.getStockRow, 1);
  assert.ok(job);
  const dependencies = { ...supply, addEvent: () => {} };
  assert.equal(await industry._testing.reserveInputs(state, job, stockMap, dependencies, 1), true);
  for (const item of items) assert.equal(pool.available(miner.factionID, item.typeID), before.get(item.typeID) - item.quantity);
  assert.equal(await industry._testing.completeJob(state, job, stockMap, dependencies, job.endsAtMs + 1), true);
  const issued = { corporationID: defence.corporationID, stationID: defence.stationID, token: "defence-ammunition",
    items: [{ typeID: good.typeID, quantity: job.productQuantity }] };
  assert.throws(() => pool.reserve(issued), /STOCK_UNAVAILABLE/);
  const productTrip = { ...issued, stationID: factory.stationID, destinationStationID: defence.stationID, token: "product-trip" };
  pool.transfer(productTrip);
  pool.settleTransfer({ ...productTrip, delivered: true });
  assert.equal(pool.reserve(issued).success, true);
  assert.equal(pool.issue(issued).success, true);
  assert.equal(pool.available(miner.factionID, good.typeID), 0);
  assert.ok(checkpoints >= 2);
});

test("planning counts a faction pool once and never borrows another faction's stock or jobs", { skip: world.available ? false : world.reason }, async () => {
  const root = "../src/space/npc/ambientTraffic/";
  const catalog = require(root + "livingEconomyCatalog");
  const industry = require(root + "livingEconomyIndustry");
  const coverage = require(root + "livingEconomyDemandCoverage");
  const procurement = require(root + "livingEconomyProcurement");
  const employers = require("../src/services/corporation/empireEmployers");
  const first = employers.EMPLOYERS.find(e => e.specialty === "industry");
  const other = employers.EMPLOYERS.find(e => e.specialty === "industry" && e.factionID !== first.factionID);
  const profile = catalog.getFactionIndustryStation({ ...catalog.STATIONS.find(s => s.factionID === first.factionID), ...first });
  const good = catalog.GOODS.find(g => g.category === catalog.CATEGORY.AMMO && catalog.getProducerCeiling(profile, g) > 0 && industry.getRecipe(g));
  const stations = [first, first, other].map((employer, index) => ({
    ...catalog.getFactionIndustryStation({ ...catalog.STATIONS.filter(s => s.factionID === employer.factionID)[index], ...employer }),
    corporationID: employer.corporationID, factionID: employer.factionID, factionResourceAccess: true,
  }));
  assert.ok(stations.every(s => s.stationID));
  const state = require(root + "livingEconomyState").buildDefaultState();
  const getStockRow = (_map, stationID, typeID, corporationID) => ({ quantity:
    (corporationID || stations.find(s => s.stationID === stationID)?.corporationID) === other.corporationID
      ? 100000000 : typeID === good.typeID ? (stationID === stations[0].stationID ? 6 : 0) : 100000000 });
  state.replacementDemands.local = { demandID: "local", corporationID: first.corporationID,
    stationID: stations[0].stationID, status: "pending", requirements: [{ typeID: good.typeID, quantity: 10 }] };
  const foreignJob = { corporationID: other.corporationID, productTypeID: good.typeID, activity: "copying", status: "running" };
  const audited = await coverage.audit(state, new Map(), { getStockRow, getRecipe: industry.getRecipe,
    stations, factionScoped: true, activeJobs: [foreignJob] }, 1);
  assert.equal(audited.audited, 1);
  const supply = state.replacementDemands.local.requirements[0].supply;
  assert.equal(supply.regionalQuantity, 6);
  assert.equal(supply.activePipelineJobs, 0);
  assert.ok(stations.slice(0, 2).some(s => s.stationID === supply.producerStationID));
  const candidates = await industry._testing.buildCandidates(state, new Map(), getStockRow, 1_700_000_000_000, {
    factionScoped: true, stations: [], allStations: stations,
    priorityRequirements: [{ corporationID: first.corporationID, typeID: good.typeID, remainingQuantity: 10 }],
  });
  const emergency = candidates.filter(c => c.good.typeID === good.typeID && c.demandDriven);
  assert.equal(emergency.length, 1);
  assert.equal(emergency[0].station.corporationID, first.corporationID);
  assert.equal(emergency[0].priorityDemandUnits, 4);
  const mineral = catalog.PROCUREMENT_INPUT_GOODS.find(g => catalog.isMineralGood(g));
  const options = { stations: stations.slice(0, 2), priorityRequirements: [{ stationID: stations[0].stationID,
    corporationID: first.corporationID, typeID: mineral.typeID, remainingQuantity: 200000000 }] };
  const orders = procurement._testing.buildCandidates(new Map(), getStockRow, options).filter(c => c.good.typeID === mineral.typeID);
  assert.equal(orders.length, 1);
  assert.equal(orders[0].corporationID, first.corporationID);
  assert.deepEqual(await industry._testing.buildCandidates(state, new Map(), getStockRow, 1, {
    factionScoped: true, stations: [], allStations: [], priorityRequirements: options.priorityRequirements,
  }), []);
  assert.deepEqual(procurement._testing.buildCandidates(new Map(), getStockRow, { stations: [] }), []);
});
