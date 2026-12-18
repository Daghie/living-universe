"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict"), crypto = require("node:crypto");
const referenceData = require("./helpers/referenceData");
// NET names need static item data in both lanes. linkWorldData returns before
// linking any data when the world lane is off; it is not the static-data guard.
const reference = referenceData.linkReferenceData();
const world = referenceData.linkWorldData();
const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root+"livingEconomyCatalog");
const industry = require(root+"livingEconomyIndustry");
const owners = require(root+"factionProductionOwners");
const source = require("../src/_secondary/pirateAdvancedBills.json");
const baseline = require("./fixtures/pirateBillEmpireBaseline.json");
const legacyRecipes = require("./fixtures/pirateOriginalLegacyRecipes.json").recipes;
const hullBills = require("../src/_secondary/factionHullBills.json");
// #338: catalog anchors now follow build costs; the saved bills are history.
// Provenance uses the anchor each bill stored, frozen to the pre-#338 catalog.
const frozen = require("./fixtures/pirateBillLegacyAnchors.json");
const BILLS_SHA256 = "443b4721a12412389ddef217f4d1547a83f69657abad423807b997116f7c78cf";
const goodNamed = name => catalog.GOODS.find(g=>g.name===name);
const employer = factionID => owners.EMPLOYERS.find(e=>e.factionID===factionID);
// Keep the old capped-bill corpus and its hashes intact. Exactly 17 reviewed
// hulls now use permanent recipes; their obsolete advanced entries remain saved.
const legacyGood = good => legacyRecipes[good.typeID]
  ? { ...good, factionRecipe: legacyRecipes[good.typeID] } : good;
function legacyBaselineRecipe(good, corporationID) {
  const current = industry.getRecipe(good, corporationID);
  if (legacyRecipes[good.typeID]) {
    assert.equal(good.factionRecipe.kind, "materials", good.name);
    assert.deepEqual(current.materials, hullBills.entries[good.typeID].materials, good.name);
  }
  if (current.permanentAccess) {
    assert.equal(current.blueprintTypeID, good.typeID, good.name + ": existing blueprint identity retained");
    assert.equal(current.finiteRuns === true, false, good.name);
  }
  // Addendum 3 changes only the 17 hull recipes. Hash every field directly;
  // permanent blueprint identities and all other recipes remain unchanged.
  return industry.getRecipe(legacyGood(good), corporationID);
}

for (const [factionID,name] of [[500010,"Gila"],[500011,"Khizriel"],[500012,"Cruor"],
  [500019,"Phantasm"],[500020,"Vigilant"],[500012,"Conflagration M"]]) {
  test(`${name}: retained advanced bill subtracts the physical part and respects the old bill`,
    {skip:reference.available?false:reference.reason},()=>{
    const good=legacyGood(goodNamed(name)), recipe=industry.getRecipe(good,employer(factionID).corporationID);
    const entry=source.entries[good.typeID];
    assert.equal(entry.status,"ready");
    const fullValue=entry.eveMaterials.reduce((n,m)=>n+m.quantity*m.unitValueISK,0)*entry.outputPerRun/entry.eveOutputPerRun;
    assert.equal(entry.eveValueISK,fullValue);
    const physical=require(root+"livingExoticMaterials").industry.finiteRecipe({materials:[]},good).materials;
    const partValue=physical.reduce((sum,input)=>sum+input.quantityPerRun*source.prices[input.typeID].valueISK,0);
    assert.equal(entry.factionPartValueISK,partValue);
    assert.equal(entry.mineralValueISK,Math.max(0,fullValue-partValue));
    const oldValue=entry.legacyPriceAnchorISK*good.factionRecipe.output*0.82;
    assert.equal(entry.legacyValueISK,oldValue);
    assert.deepEqual(entry.legacyMaterials,good.factionRecipe.fundedMaterials);
    assert.deepEqual(recipe.materials.slice(0,3),entry.mineralValueISK>=oldValue?
      good.factionRecipe.fundedMaterials:[0.6,0.25,0.15].map((share,index)=>({
      typeID:[34,35,36][index],typeName:["Tritanium","Pyerite","Mexallon"][index],
      quantityPerRun:Math.ceil(entry.mineralValueISK*share/[4.25,21,76][index])})));
    const parts=recipe.materials.slice(3);
    assert.deepEqual(parts,physical);
    assert.equal(recipe.timePerRunSeconds,good.factionRecipe.seconds);
    assert.equal(recipe.productQuantityPerRun,good.factionRecipe.output);
    assert.equal(recipe.permanentAccess,false);
    assert.equal(recipe.finiteRuns,true);
    if(name==="Khizriel") {
      assert.deepEqual(good.factionRecipe.fundedMaterials.map(m=>m.quantityPerRun),[52094118,4392858,728290]);
      assert.deepEqual(recipe.materials.map(m=>m.quantityPerRun),[12719436,1072572,177822,100]);
      assert.equal(entry.eveValueISK,140096000);
    }
    if(name==="Conflagration M") {
      assert.deepEqual(good.factionRecipe.fundedMaterials.map(m=>m.quantityPerRun),[37044706,3123810,517895]);
      assert.deepEqual(recipe.materials.map(m=>m.quantityPerRun),[9839436,829715,137558]);
      assert.equal(entry.eveValueISK,69696000);
      assert.equal(recipe.productQuantityPerRun,1000);
    }
  });
}

test("all 750 retained original pirate advanced bills are at most their old bills, including formerly dearer items",
  {skip:reference.available?false:reference.reason},()=>{
  const products=baseline.advancedTypeIDs.map(typeID=>{
    const good=legacyGood(catalog.getGood(typeID));
    assert.equal(good?.factionRecipe?.kind,"advanced",`original advanced product ${typeID}`);
    return good;
  });
  const factions=[...new Set(owners.EMPLOYERS.filter(e=>e.pirate).map(e=>e.factionID))].map(employer);
  assert.equal(products.length,150);assert.equal(factions.length,5);
  let rows=0,lower=0,capped=0;
  for(const faction of factions)for(const good of products) {
    const recipe=industry.getRecipe(good,faction.corporationID),entry=source.entries[good.typeID];
    assert.equal(entry.status,"ready");
    assert.equal(entry.rule,entry.mineralValueISK<entry.legacyValueISK?"recipe-value":"legacy-cap");
    assert.deepEqual(recipe.materials.slice(0,3),entry.materials);
    assert.deepEqual(entry.legacyMaterials,good.factionRecipe.fundedMaterials);
    const recomputedOld=[0.6,0.25,0.15].map((share,index)=>Math.max(1,
      Math.ceil(entry.legacyPriceAnchorISK*good.factionRecipe.output*0.82*share/source.prices[[34,35,36][index]].valueISK)));
    assert.deepEqual(entry.legacyMaterials.map(m=>m.quantityPerRun),recomputedOld,"old bill remains reproducible");
    for(const old of good.factionRecipe.fundedMaterials) {
      const fresh=recipe.materials.find(m=>m.typeID===old.typeID);
      assert.ok(fresh.quantityPerRun<=old.quantityPerRun,`${faction.factionID} ${good.name} mineral ${old.typeID}`);
    }
    assert.deepEqual(recipe.materials.slice(3),require(root+"livingExoticMaterials").industry
      .finiteRecipe({materials:[]},good).materials);
    if(entry.rule==="legacy-cap") {
      assert.deepEqual(recipe.materials.slice(0,3),good.factionRecipe.fundedMaterials);capped++;
    } else lower++;
    rows++;
  }
  assert.equal(rows,750);
  assert.equal(lower+capped,750);
  assert.ok(lower>0);assert.ok(capped>0);
  const rig=goodNamed("Large Hyperspatial Velocity Optimizer II");
  const rigEntry=source.entries[rig.typeID];
  assert.equal(rigEntry.rule,"legacy-cap");
  assert.equal(rigEntry.materials[0].quantityPerRun,28942);
  assert.deepEqual(industry.getRecipe(rig,employer(500011).corporationID).materials,rig.factionRecipe.fundedMaterials);
});

test("an unresolved physical NET part blocks an advanced recipe instead of granting a mineral-only build",()=>{
  const good=legacyGood(goodNamed("Khizriel")),exotic=require(root+"livingExoticMaterials");
  const previousCatalog=exotic.getCatalog();
  exotic._testing.install({catalog:{pirateHull:()=>({factionID:500011,netPerHull:100}),
    pirate:()=>({ingredientTypeID:0})}});
  try {
    const corporationID=employer(500011).corporationID;
    assert.equal(industry.getRecipe(good,corporationID).exoticBlocked,"OWN_INGREDIENT_UNRESOLVED");
    assert.equal(industry._testing.buildCandidate({},new Map(),()=>{
      assert.fail("a blocked recipe must not read or debit stock");
    },{corporationID},good,100000,{priorityDemandUnits:1}),null);
  } finally { exotic._testing.install({catalog:previousCatalog}); }
});

test("empire recipes retain the complete old baseline outside exactly the 17 hull recipes",
  {skip:world.available?false:world.reason},()=>{
    // Keep every original hash and its complete original corpus. Additive
    // recipes have independent coverage; they must not re-bless old bills.
    const products=baseline.productTypeIDs.map(typeID=>{
      const good=catalog.getGood(typeID);
      assert.ok(good?.factionRecipe,`baseline product ${typeID} must remain registered`);
      return good;
    });
    for(const row of baseline.rows) {
      const recipes=products.map(g=>legacyBaselineRecipe(g,row.corporationID));
      assert.equal(recipes.length,row.recipeCount);
      assert.equal(crypto.createHash("sha256").update(JSON.stringify(recipes)).digest("hex"),row.sha256,
        `faction ${row.factionID}: all remaining fields retain ${baseline.sourceHead}`);
    }
});

test("an advanced item absent from the saved EVE recipes keeps its original real-service bill",()=>{
  // A future registered advanced item without a native EVE recipe. All current
  // Registered products have recipes; no real missing case may be fabricated in code.
  const good={...goodNamed("Hammerhead II"),typeID:987654321,name:"Missing EVE recipe fixture"};
  const recipe=industry.getRecipe(good,employer(500012).corporationID);
  assert.deepEqual(recipe.materials,good.factionRecipe.fundedMaterials);
  const fallback=require("../src/_secondary/pirateAdvancedBills").createPirateAdvancedBills({
    source:{entries:{[good.typeID]:{status:"fallback",reason:"EVE_VALUE_UNUSABLE"}}}});
  assert.deepEqual(fallback.materials(good),good.factionRecipe.fundedMaterials);
});

test("a saved open Khizriel request keeps its output and refreshes only its input estimate",
  {skip:world.available?false:world.reason},async()=>{
    const store=require(root+"livingEconomyState"),state=store.buildDefaultState();
    const good=goodNamed("Khizriel"),owner=employer(500011);
    const station=catalog.getFactionIndustryStation({stationID:60013060,
      corporationID:owner.corporationID,factionID:owner.factionID});
    assert.ok(station);
    assert.ok(catalog.getProducerCeiling(station,good)>0);
    const request={demandID:"LER-00000001",status:"pending",corporationID:owner.corporationID,
      stationID:station.stationID,createdAtMs:100000,requirements:[{typeID:good.typeID,quantity:1,
        supply:{inputRequirements:legacyGood(good).factionRecipe.fundedMaterials.map(m=>({typeID:m.typeID,requiredQuantity:m.quantityPerRun}))}}]};
    state.replacementDemands[request.demandID]=request;state.nextReplacementDemandNumber=2;
    assert.equal(store.writeState(state,{durable:true}).success,true);
    const reloaded=store.readState();
    const result=await require(root+"livingEconomyDemandCoverage").audit(reloaded,new Map(),{
      stations:[station],getStockRow:()=>({quantity:0,price:1}),getRecipe:industry.getRecipe,activeJobs:[]},100001);
    assert.equal(result.audited,1);
    const saved=reloaded.replacementDemands[request.demandID];
    assert.equal(saved.status,"pending");assert.equal(saved.requirements[0].quantity,1);
    assert.equal(saved.requirements[0].supply.inputRequirements.find(i=>i.typeID===34).requiredQuantity,12719436);
    assert.equal(Object.keys(reloaded.industryJobs).length,0,"an audit installs and charges no job");
});

test("saved partial reservations and running jobs finish on their frozen old bill exactly once",
  {skip:world.available?false:world.reason},async()=>{
    const store=require(root+"livingEconomyState");
    const good=goodNamed("Khizriel"),owner=employer(500011);
    const current=industry.getRecipe(good,owner.corporationID);
    const oldRecipe={...industry.getRecipe(legacyGood(good),owner.corporationID),
      materials:[...legacyGood(good).factionRecipe.fundedMaterials,...current.materials.slice(3)]};
    for(const phase of ["reserving","running"]) {
      const state=store.buildDefaultState();industry._testing.ensureIndustryState(state);
      const initial=new Map(oldRecipe.materials.map(m=>[m.typeID,m.quantityPerRun*3]));
      const balances=new Map(initial),receipts=new Set();
      const stock=(_map,stationID,typeID)=>({station_id:stationID,type_id:typeID,quantity:balances.get(typeID)||0,price:1});
      const deps={getStockRow:stock,adjustStock:async d=>{
        if(!receipts.has(d.adjustmentID)) {
          const next=(balances.get(d.good.typeID)||0)+d.deltaQuantity;
          assert.ok(next>=0);balances.set(d.good.typeID,next);receipts.add(d.adjustmentID);
        }
        return {success:true};
      },addEvent:()=>{}};
      const candidate={good,recipe:oldRecipe,station:{...catalog.STATIONS[0],corporationID:owner.corporationID},
        runs:1,outputQuantity:1,inputs:[],demandDriven:true};
      const job=industry._testing.createManufacturingJob(state,candidate,
        {blueprintAssetID:null,materialEfficiency:0,timeEfficiency:0},{pilotID:1,name:"Saved maker",skills:{}},new Map(),stock,100000);
      assert.ok(job);
      if(phase==="running") assert.equal(await industry._testing.reserveInputs(state,job,new Map(),deps,100000),true);
      else {
        // The first debit already committed before a partial reservation save.
        balances.set(34,initial.get(34)-52094118);job.reservedInputTypeIDs=[34];
      }
      assert.equal(store.writeState(state,{durable:true}).success,true);
      const reloaded=store.readState(),saved=reloaded.industryJobs[job.jobID];
      assert.equal(saved.status,phase);
      assert.deepEqual(saved.inputs,job.inputs);
      assert.equal(saved.blueprintTypeID,good.typeID,"saved old jobs retain their legacy blueprint identity");
      assert.equal(saved.inputs.find(i=>i.typeID===34).quantity,52094118);
      assert.equal(industry.getRecipe(good,owner.corporationID).materials[0].quantityPerRun,12719436);
      if(phase==="reserving") assert.equal(await industry._testing.reserveInputs(reloaded,saved,new Map(),deps,100001),true);
      assert.equal(await industry._testing.completeJob(reloaded,saved,new Map(),deps,saved.endsAtMs+1),true);
      await industry._testing.completeJob(reloaded,saved,new Map(),deps,saved.endsAtMs+2);
      for(const m of oldRecipe.materials)assert.equal(balances.get(m.typeID),initial.get(m.typeID)-m.quantityPerRun);
      assert.equal(balances.get(good.typeID),1);
    }
});


test("all 42 named phase-6 T2 additions have capped native bills for each pirate faction",
  {skip:reference.available?false:reference.reason},()=>{
  const added=baseline.phase6.advancedNames.map(name=>{
    const good=goodNamed(name);
    assert.ok(good,name);
    assert.equal(good.factionRecipe?.kind,"advanced",name);
    return good;
  });
  assert.equal(added.length,42,"17 hulls and 25 fit items, per the owner-approved phase-6 plan");
  assert.equal(new Set(added.map(good=>good.typeID)).size,42);
  const products=catalog.GOODS.filter(good=>good.factionRecipe?.kind==="advanced");
  const expected=[...baseline.advancedTypeIDs,...added.map(good=>good.typeID)].sort((a,b)=>a-b);
  assert.equal(expected.length,192,"the original 150 plus 42 named additions");
  assert.equal(Object.keys(legacyRecipes).length,17,"exactly the reviewed pirate hulls changed paths");
  const droneAdditions=[[2175,"Infiltrator II"],[2205,"Acolyte II"],[2466,"Hornet II"],
    [21638,"Vespa II"],[21640,"Valkyrie II"],
    // b30.4 order 23: the deep-core strip miner is a faction advanced good with the capped funded fallback, like the drones
    [24305,"Modulated Deep Core Strip Miner II"]].map(([typeID,name])=>{
    const good=catalog.getGood(typeID);
    assert.equal(good?.name,name);
    assert.equal(good.factionRecipe?.kind,"advanced",name);
    return typeID;
  });
  assert.deepEqual(products.map(good=>good.typeID).sort((a,b)=>a-b),
    [...expected.filter(typeID=>!legacyRecipes[typeID]),...droneAdditions].sort((a,b)=>a-b));
  assert.deepEqual(Object.keys(source.entries).map(Number).sort((a,b)=>a-b),expected,
    "every original or added product has exactly one saved bill");
  const factions=[...new Set(owners.EMPLOYERS.filter(owner=>owner.pirate).map(owner=>owner.factionID))].map(employer);
  assert.equal(factions.length,5);
  for(const faction of factions)for(const typeID of droneAdditions){
    const good=catalog.getGood(typeID),recipe=industry.getRecipe(good,faction.corporationID);
    assert.deepEqual(recipe.materials,good.factionRecipe.fundedMaterials,good.name+": capped funded fallback");
    assert.ok(recipe.materials.every(material=>material.quantityPerRun>0),good.name+": paid inputs");
    assert.equal(recipe.permanentAccess,false,good.name);
    assert.equal(recipe.finiteRuns,true,good.name);
  }
  let rows=0;
  for(const faction of factions)for(const good of added){
    const entry=source.entries[good.typeID],recipe=industry.getRecipe(good,faction.corporationID);
    assert.equal(entry.status,"ready",good.name);
    assert.equal(entry.outputPerRun,good.factionRecipe.output,good.name);
    const full=entry.eveMaterials.reduce((sum,m)=>sum+m.quantity*m.unitValueISK,0)*entry.outputPerRun/entry.eveOutputPerRun;
    const physical=require(root+"livingExoticMaterials").industry.finiteRecipe({materials:[]},good).materials;
    const part=physical.reduce((sum,m)=>sum+m.quantityPerRun*source.prices[m.typeID].valueISK,0);
    assert.equal(entry.eveValueISK,full,good.name);
    assert.equal(entry.factionPartValueISK,part,good.name);
    assert.equal(entry.mineralValueISK,Math.max(0,full-part),good.name);
    assert.equal(entry.legacyValueISK,entry.legacyPriceAnchorISK*good.factionRecipe.output*0.82,good.name);
    assert.deepEqual(entry.legacyMaterials,good.factionRecipe.fundedMaterials,good.name);
    assert.equal(entry.rule,entry.mineralValueISK<entry.legacyValueISK?"recipe-value":"legacy-cap",good.name);
    const materials=entry.rule==="legacy-cap"?good.factionRecipe.fundedMaterials:
      [0.6,0.25,0.15].map((share,index)=>({typeID:[34,35,36][index],
        typeName:["Tritanium","Pyerite","Mexallon"][index],
        quantityPerRun:Math.ceil(entry.mineralValueISK*share/source.prices[[34,35,36][index]].valueISK)}));
    assert.deepEqual(entry.materials,materials,good.name);
    assert.deepEqual(recipe.materials,[...materials,...physical],good.name);
    for(const old of entry.legacyMaterials){
      const fresh=materials.find(m=>m.typeID===old.typeID);
      assert.ok(fresh.quantityPerRun<=old.quantityPerRun,good.name+": original cap");
    }
    assert.equal(recipe.productQuantityPerRun,good.factionRecipe.output,good.name);
    assert.equal(recipe.timePerRunSeconds,good.factionRecipe.seconds,good.name);
    assert.equal(recipe.permanentAccess,false,good.name);
    assert.equal(recipe.finiteRuns,true,good.name);
    rows++;
  }
  assert.equal(rows,210,"42 additions times five factions");
  assert.equal(750+rows,960,"the original 750 checks plus every approved addition");
});


test("all 102 named phase-6 empire recipes match their separate additive baseline",
  {skip:world.available?false:world.reason},()=>{
  const added=baseline.phase6.recipeNames.map(name=>{
    const good=goodNamed(name);
    assert.ok(good?.factionRecipe,"named additive product "+name);
    return good;
  }).sort((a,b)=>a.typeID-b.typeID);
  assert.equal(added.length,102,"50 hulls and 52 items or T1 invention sources");
  assert.equal(new Set(added.map(good=>good.typeID)).size,102);
  const original=new Set(baseline.productTypeIDs);
  assert.ok(added.every(good=>!original.has(good.typeID)),"the original hash corpus remains separate");
  const all=catalog.GOODS.filter(good=>good.factionRecipe).map(good=>good.typeID).sort((a,b)=>a-b);
  const droneAdditions=[[2203,"Acolyte I"],[2205,"Acolyte II"],[2173,"Infiltrator I"],
    [2175,"Infiltrator II"],[15510,"Valkyrie I"],[21640,"Valkyrie II"],
    [15508,"Vespa I"],[21638,"Vespa II"],[2466,"Hornet II"],
    // b30.4 (order 23/34): the deep-core strip miner joins the advanced catalog as good 24305 (generator copies the 17912 row);
    [24305,"Modulated Deep Core Strip Miner II"]].map(([typeID,name])=>{
    const good=catalog.getGood(typeID);
    assert.equal(good?.name,name);
    assert.ok(good.factionRecipe,name);
    return typeID;
  });
  assert.deepEqual(all,[...baseline.productTypeIDs,...added.map(good=>good.typeID),...droneAdditions].sort((a,b)=>a-b));
  assert.equal(all.length,557,"445 unchanged originals plus 102 named additions, 9 gun-hull drones and the b30.4 deep-core strip miner");
  assert.deepEqual(baseline.phase6.empireRows.map(row=>row.corporationID),
    baseline.rows.map(row=>row.corporationID),"the same four empire corporations");
  for(const row of baseline.phase6.empireRows){
    const recipes=added.map(good=>legacyBaselineRecipe(good,row.corporationID));
    assert.equal(row.recipeCount,102);
    assert.equal(recipes.length,row.recipeCount);
    assert.equal(crypto.createHash("sha256").update(JSON.stringify(recipes)).digest("hex"),row.sha256,
      "faction "+row.factionID+": owner-approved phase-6 additive recipes");
  }
});

test("every saved bill stores its frozen pre-#338 anchor and the bill file is unchanged",()=>{
  const fs=require("node:fs"),path=require("node:path");
  const bytes=fs.readFileSync(path.join(__dirname,"../src/_secondary/pirateAdvancedBills.json"));
  assert.equal(crypto.createHash("sha256").update(bytes).digest("hex"),BILLS_SHA256,"saved pirate bills stay byte-identical to dedea637");
  assert.deepEqual(frozen.products,Object.keys(source.entries).map(Number).sort((a,b)=>a-b),"frozen product list = every saved bill");
  for(const [typeID,entry] of Object.entries(source.entries)) {
    assert.ok(entry.legacyPriceAnchorISK>0,entry.name);
    assert.equal(entry.legacyPriceAnchorISK,frozen.anchors[typeID],entry.name+": stored anchor = frozen pre-#338 anchor");
    assert.equal(entry.legacyValueISK,entry.legacyPriceAnchorISK*entry.outputPerRun*0.82,entry.name);
  }
  // The saved prices say which inputs had a catalog anchor when the file was
  // built. Derive the no-anchor-at-build list from them; never trust it alone.
  const unanchored=[];
  for(const [typeID,price] of Object.entries(source.prices)) {
    assert.ok(Object.hasOwn(frozen.anchors,typeID),price.name+": every valued type is frozen");
    if(price.source==="LU static anchor") assert.equal(price.valueISK,frozen.anchors[typeID],price.name);
    else if(frozen.anchors[typeID]>0) unanchored.push(Number(typeID));
  }
  assert.deepEqual(Object.keys(frozen.unanchoredInSavedBills).map(Number).sort((a,b)=>a-b),unanchored.sort((a,b)=>a-b));
  for(const [typeID,row] of Object.entries(frozen.unanchoredInSavedBills)) assert.equal(row.savedSource,source.prices[typeID].source,row.name);
});

test("the offline tool rebuilds the saved pirate bills exactly from the frozen anchors",
  {skip:reference.available?false:reference.reason},t=>{
  const fs=require("node:fs"),path=require("node:path");
  const ROOT=path.resolve(__dirname,"../..");
  const { SDE_BUILD }=require("../../tools/market-build-cost");
  const blueprints=[process.env.STARTER_VENDOR_SDE_ROOT,path.join(ROOT,"_local/sde"),path.join(ROOT,"data")]
    .filter(Boolean).map(parent=>path.join(parent,SDE_BUILD,"blueprints.jsonl")).find(file=>fs.existsSync(file));
  if(!blueprints) return t.skip("CCP JSONL "+SDE_BUILD+" missing; set STARTER_VENDOR_SDE_ROOT");
  const committed=fs.readFileSync(path.join(__dirname,"../src/_secondary/pirateAdvancedBills.json"),"utf8");
  const rebuilt=require("../../tools/industry-probe/pirate-bills").rebuildPirateBills({root:ROOT,blueprintsPath:blueprints});
  // ee79dae2/aae65741 appended keys out of numeric order; JS parses integer
  // keys in numeric order, so compare the canonical bytes (LU Market, 4 Nov).
  assert.equal(rebuilt,JSON.stringify(JSON.parse(committed),null,2)+"\n");
});
