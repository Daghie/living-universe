"use strict";
require("./helpers/testEnv")({livingEconomy:true});
const test=require("node:test"),assert=require("node:assert/strict");
const reference=require("./helpers/referenceData").linkReferenceData();
const world=require("./helpers/referenceData").linkWorldData();
const {createFactionResources}=require("../src/space/npc/ambientTraffic/livingFactionResources");
const {EMPLOYERS}=require("../src/services/corporation/empireEmployers");
const passive=require("../src/space/npc/ambientTraffic/livingFactionPassiveSupply");
const catalog=require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
const industry=require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
const stateStore=require("../src/space/npc/ambientTraffic/livingEconomyState");

// Owner decision, 3 October 2026: stop opening salvage and passive PI.
test("disabled material sources stay empty across restart, catch-up and base changes",()=>{
  const untouched = () => { throw Error("disabled source accessed stock"); };
  const ledger={factionResources:{grantOnce:untouched,accrue:untouched},factionAccess:{stations:untouched}};
  for(const nowMs of [100000,160000,100000000]) {
    assert.deepEqual(passive.process({ledger,catalog,nowMs}),{success:true,disabled:true});
  }
});

test("stopping passive supply preserves old balances, grant markers, clocks and receipts",()=>{
  const rows=new Map();
  const opts={read:key=>structuredClone(rows.get(key)),write:(key,value)=>{rows.set(key,structuredClone(value));return true;},
    remove:key=>{rows.delete(key);return true;},flush:()=>{},authorize:()=>true};
  const base={...EMPLOYERS.find(e=>e.specialty==="industry"),stationID:10};
  let pool=createFactionResources(opts);
  pool.grantOnce({...base,nowMs:100000,token: `faction-salvage-start:v1:${base.factionID}`,
    items:[{typeID:1,quantity:5000}],authority:"faction-starting-salvage"});
  pool.accrue({...base,nowMs:100000,source:"planetary:v1",intervalMs:60000,items:[{typeID:2,quantity:10,cap:5000}]});
  pool.accrue({...base,nowMs:160000,source:"planetary:v1",intervalMs:60000,items:[{typeID:2,quantity:10,cap:5000}]});
  const before=structuredClone([...rows]);
  pool=createFactionResources(opts);
  passive.process({ledger:{factionResources:pool,factionAccess:{stations:()=>[{...base,stationID:20}]}},catalog,nowMs:100000000});
  assert.deepEqual([...rows],before);
  assert.equal(pool.available(base.factionID,1,10),5000);
  assert.equal(pool.available(base.factionID,2,10),10);
});

for(const name of ["Small Core Defense Field Extender I","Inertial Stabilizers I","Hammerhead II"]) {
  test(`${name} consumes inputs before producing, without a blueprint copy`,{skip:!world.available},async()=>{
    const good=catalog.getGood(catalog.GOODS.find(g=>g.name===name).typeID);
    // #261 X7: T1 keeps permanent access; T2 (Hammerhead II) needs a finite copy.
    const recipe=industry.getRecipe(good);assert.equal(recipe.permanentAccess,good.factionRecipe?.kind!=="advanced");
    assert.equal(recipe.finiteRuns===true,good.factionRecipe?.kind==="advanced");
    const state=stateStore.buildDefaultState();industry._testing.ensureIndustryState(state);
    const balances=new Map(recipe.materials.map(m=>[m.typeID,m.quantityPerRun*10]));
    const stock=(_map,stationID,typeID)=>({station_id:stationID,type_id:typeID,quantity:balances.get(typeID)||0,price:1});
    const candidate={good,recipe,station:catalog.STATIONS[0],runs:1,outputQuantity:recipe.productQuantityPerRun,inputs:[],demandDriven:true};
    const job=industry._testing.createManufacturingJob(state,candidate,{blueprintAssetID:null,materialEfficiency:0,timeEfficiency:0},
      {pilotID:1,name:"Maker",skills:{}},new Map(),stock,100000);
    assert.ok(job);assert.equal(job.status,"reserving");
    const receipts=new Set();
    const adjustStock=async d=>{if(!receipts.has(d.adjustmentID)){const n=(balances.get(d.good.typeID)||0)+d.deltaQuantity;assert.ok(n>=0);balances.set(d.good.typeID,n);receipts.add(d.adjustmentID);}return {success:true};};
    const deps={getStockRow:stock,adjustStock,addEvent:()=>{}};
    assert.equal(await industry._testing.reserveInputs(state,job,new Map(),deps,100000),true);
    assert.equal(balances.get(good.typeID)||0,0);
    for(const m of recipe.materials)assert.equal(balances.get(m.typeID),m.quantityPerRun*9);
    await industry._testing.completeJob(state,job,new Map(),deps,job.endsAtMs+1);
    await industry._testing.completeJob(state,job,new Map(),deps,job.endsAtMs+2);
    assert.equal(balances.get(good.typeID),recipe.productQuantityPerRun);
  });
}

test("advanced equipment requires refined outputs of both former ore families (#254/#264 owner: refine all ore, including advanced and moon ore, 3 Oct 2026)",
  {skip:reference.available?false:reference.reason},()=>{
  const good=catalog.GOODS.find(g=>g.name==="Hammerhead II");
  const recipe=industry.getRecipe(good);
  assert.ok(recipe.materials.length >= 2);
  assert.ok(recipe.materials.every(m=>catalog.getGood(m.typeID).category!=="ore"&&m.quantityPerRun>0));
  assert.ok(recipe.materials.some(m=>catalog.getGood(m.typeID).category==="moon_material"));
  assert.equal(recipe.factionRecipe,"advanced");
});

test("every current traffic doctrine has a complete manufacturing path",
  {skip:reference.available?false:reference.reason},()=>{
  const doctrines=[...require("../src/space/npc/governance/trafficDoctrineCatalog").TRAFFIC_DOCTRINES,
    ...require("../src/space/npc/governance/regionalTrafficDoctrineCatalog").REGIONAL_TRAFFIC_DOCTRINES];
  // A floor, not a count: it only proves both catalogs loaded, so a require
  // that quietly returned nothing cannot pass the loop below by skipping it.
  assert.ok(doctrines.length>150,`only ${doctrines.length} doctrines loaded`);
  for(const d of doctrines) for(const id of [d.shipTypeID,...(d.modules||[]).map(m=>m.typeID),
    ...(d.charges||[]).map(m=>m.typeID),...(d.droneBay||[]).map(m=>m.typeID)]) {
    const good=catalog.getGood(id);
    assert.ok(good,`${d.doctrineID}: unregistered product ${id}`);
    const recipe=industry.getRecipe(good);
    assert.ok(recipe,`${d.doctrineID}: no recipe for ${good.name}`);
    for(const input of recipe.materials)assert.ok(catalog.getGood(input.typeID),`${good.name}: unknown input ${input.typeID}`);
  }
});

test("pirate advanced recipes consume minerals without empire expedition access",()=>{
  const good=catalog.GOODS.find(g=>g.name==="Hammerhead II");
  const pirate=require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(e=>e.pirate);
  const recipe=require("../src/space/npc/ambientTraffic/factionProductionRecipes").recipe(good,catalog,undefined,1,pirate.corporationID);
  assert.equal(recipe.factionRecipe,"funded-advanced");
  // #261 X7 (owner, 2 Oct 2026): advanced products build only from finite copies.
  assert.equal(recipe.permanentAccess,false);
  assert.equal(recipe.finiteRuns,true);
  assert.deepEqual(recipe.materials.map(m=>m.typeName),["Tritanium","Pyerite","Mexallon"]);
  assert.ok(recipe.materials.every(m=>m.quantityPerRun>0));
});

test("all nine factions receive zero free manufacturing materials",()=>{
  const rows=new Map();
  const pool=createFactionResources({read:key=>structuredClone(rows.get(key)),write:(key,value)=>{rows.set(key,structuredClone(value));return true;},
    remove:key=>{rows.delete(key);return true;},flush:()=>{},authorize:()=>true});
  const owners=require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS;
  const ids=new Set(owners.map(e=>e.factionID));assert.equal(ids.size,9);
  const ledger={factionResources:pool,factionAccess:{stations:()=>owners.map(e=>({...e,stationID:10}))}};
  for(const nowMs of [100000,160000,100000000]) passive.process({ledger,catalog,nowMs});
  for(const id of ids) for(const good of catalog.TRADE_GOODS) assert.equal(pool.available(id,good.typeID),0);
  assert.equal(rows.size,0,"no material credit, accrual clock or receipt was created");
});
