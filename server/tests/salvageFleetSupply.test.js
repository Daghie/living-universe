"use strict";
const test=require("node:test"),assert=require("node:assert/strict");
const {process}=require("../src/space/npc/ambientTraffic/livingSalvageFleet");
function fixture(){
  const state={createdAtMs:100,salvageSites:{s:{siteID:"s",status:"available",recoveryMs:100, wrecks:[{actorID:"a",salvage:[{typeID:1,quantity:3}]}]}},salvageJobs:{},metrics:{}};
  let status="outbound",available=true,balance=0,checkpoint=true;
  const tokens=new Set();
  const d={fleets:{claim:()=>available?{flightID:"f",corporationID:2,stationID:3,ownerID:"salvage:s"}:null,
    status:()=>status,load:(_j,items)=>items,returnHome:()=>({success:true}),release:()=>{}},
    claimSite:()=>({recoveredActorIDs:["a"]}),getStation:()=>({stationID:3}),getGood:()=>({typeID:1}),
    checkpoint:async()=>checkpoint,adjustStock:async details=>{if(!tokens.has(details.adjustmentID)){tokens.add(details.adjustmentID);balance+=details.deltaQuantity;}return {success:true};}};
  return {state,d,setStatus:x=>status=x,setAvailable:x=>available=x,setCheckpoint:x=>checkpoint=x,balance:()=>balance,
    run:now=>process(state,new Map(),d,now)};
}
test("timers cannot replace a fleet's journey and delivery retries do not mint cargo",async()=>{
  const f=fixture();f.setAvailable(false);await f.run(1000);assert.equal(Object.keys(f.state.salvageJobs).length,0);
  f.setAvailable(true);await f.run(2000);await f.run(999999);assert.equal(f.balance(),0);
  f.setStatus("arrived");await f.run(1000000);await f.run(1000100);assert.equal(f.balance(),0);
  f.setStatus("returned");f.setCheckpoint(false);await f.run(1000200);assert.equal(f.balance(),0);
  f.setCheckpoint(true);await f.run(1000300);await f.run(1000400);assert.equal(f.balance(),3);
});
test("losing a loaded salvage fleet prevents delivered stock",async()=>{
  const f=fixture();await f.run(1000);f.setStatus("arrived");await f.run(2000);await f.run(2100);
  f.setStatus("lost");await f.run(3000);f.setStatus("returned");await f.run(4000);
  assert.equal(f.balance(),0);assert.equal(f.state.salvageJobs["fleet:s"].status,"lost");
});
test("an unclaimed site stays held for one hour and a later fleet gets a distinct attempt receipt",async()=>{
  const f=fixture();await f.run(1000);f.setStatus("lost");await f.run(2000);
  assert.equal(f.state.salvageSites.s.status,"available");const first=f.state.salvageJobs["fleet:s"];
  f.setStatus("outbound");await f.run(3601999);assert.equal(Object.keys(f.state.salvageJobs).length,1);
  await f.run(3602000);const second=f.state.salvageJobs["fleet:s:2"];
  assert.ok(second);assert.equal(first.status,"lost");assert.equal(second.status,"outbound");assert.equal(f.balance(),0);
});

test("a supplied salvage fleet visits the wreck position and carries salvage only on its salvager",()=>{
  const {createPort}=require("../src/space/npc/ambientTraffic/livingSalvageFleet");
  const actors=[{actorID:"carrier",role:"salvager",liveEntityID:100,pilot:{characterID:7}},
    {actorID:"escort",role:"escort",liveEntityID:101}];
  const flight={flightID:"f",family:"salvage",phase:"docked",currentSystemID:1,homeCorporationID:2,
    homeStationID:3,actorIDs:actors.map(a=>a.actorID)};
  const rows=new Map();let serial=0;
  const port=createPort({state:()=>({flights:{f:flight}}),actors:()=>actors,ready:()=>true,mark:()=>{},
    world:{getStaticSceneForSystem:()=>[]},catalog:{getGood:()=>({volume:1})},
    wrecks:()=>[{wreckID:50,sourceEntityID:20,position:{x:1,y:2,z:3}}],
    store:{listNativeCargoForEntity:id=>[...rows.values()].filter(r=>r.entityID===id),
      allocateCargoID:()=>({success:true,data:++serial}),removeNativeCargo:id=>rows.delete(id),
      upsertNativeCargo:r=>{rows.set(r.cargoID,r);return {success:true};}},
    journeys:{assign:(_id,spec)=>{flight.missionJourney={...spec,home:{anchorID:3},status:"outbound",hulls:{carrier:{cargo:[]}},casualties:[]};return {success:true};},
      returnHome:()=>({success:true})}});
  const site={siteID:"s",systemID:1,wrecks:[{sourceEntityID:20}]};
  const claim=port.claim(site,100);assert.equal(claim.stationID,3);assert.equal(site.wrecks[0].wreckID,50);
  assert.deepEqual(flight.salvageSite.position,{x:1,y:2,z:3});
  assert.equal(port.claim({...site,siteID:"other"},101),null,"an assigned fleet cannot serve two sites");
  flight.materialized=true;flight.missionJourney.status="arrived";
  const job={...claim,jobID:"j"};assert.deepEqual(port.load(job,[{typeID:1,quantity:300}]),[{typeID:1,quantity:225}]);
  assert.equal([...rows.values()][0].entityID,100);
  assert.equal(flight.missionJourney.hulls.carrier.cargo[0].quantity,225);
  flight.missionJourney.casualties.push("escort");assert.equal(port.status(job),"arrived");
  flight.missionJourney.casualties.push("carrier");assert.equal(port.status(job),"lost");
  port.release(job,200);assert.equal(rows.size,0);assert.equal(flight.salvageManifest,undefined);
});

test("legacy timer jobs are retired rather than delivering unflown cargo",async()=>{
  const f=fixture();f.setAvailable(false);
  f.state.salvageJobs.old={jobID:"old",siteID:"s",status:"returning",outputs:[{typeID:1,quantity:100}]};
  await f.run(2000);
  assert.equal(f.state.salvageJobs.old.status,"failed");assert.equal(f.balance(),0);
});

test("physical casualties register their wreck source once before replacement changes the fit",()=>{
  const {createFlightLossRecovery}=require("../src/space/npc/ambientTraffic/livingFlightLossRecovery");
  const actor={actorID:"a",liveEntityID:10,shipTypeID:20};
  const flight={flightID:"f",entityIDs:[10],currentSystemID:1};
  const sites=[];const state={metrics:{replacements:0}};
  const recovery=createFlightLossRecovery({getState:()=>state,getFlightActors:()=>[actor],getLiveEntities:()=>[],
    getEconomy:()=>({registerSalvageOpportunity:d=>sites.push(d),registerReplacementLoss:()=>[]}),
    describeVictim:a=>({actorID:a.actorID,sourceEntityID:a.liveEntityID,shipTypeID:a.shipTypeID}),
    recordShipDestruction:()=>{actor.shipTypeID=30;},consumeKillCredit:()=>0,markActorDirty:()=>{},markFlightDirty:()=>{}});
  recovery.handleLoss({},flight,{},100,{preserveFlight:true});
  recovery.handleLoss({},flight,{},101,{preserveFlight:true});
  assert.equal(sites.length,1);assert.equal(sites[0].victims[0].shipTypeID,20);
  assert.equal(sites[0].victims[0].sourceEntityID,10);
});

test("a broken salvage fleet job stays pending while returned cargo from another fleet credits once", async () => {
  const f = fixture(), warnings = [];
  await f.run(1000); f.setStatus('arrived'); await f.run(2000); await f.run(2100);
  const good = f.state.salvageJobs['fleet:s'];
  const bad = { ...structuredClone(good), jobID: 'bad', siteID: 'bad', flightID: 'bad',
    status: 'delivery_pending', outputs: [{ typeID: 1, quantity: 100 }] };
  f.state.salvageSites.bad = { siteID: 'bad', status: 'assigned', wrecks: [] };
  f.state.salvageJobs = { bad, [good.jobID]: good };
  const status = f.d.fleets.status;
  f.d.fleets.status = job => { if (job.jobID === 'bad') throw Error('fleet receipt unavailable'); return status(job); };
  f.d.reportFailure = (...row) => warnings.push(row);
  f.setStatus('returned'); await f.run(2200); await f.run(2300);
  assert.equal(bad.status, 'delivery_pending'); assert.equal(good.status, 'completed');
  assert.equal(f.balance(), 3); assert.equal(f.state.metrics.salvageDepositsDelivered, 1);
  assert.ok(warnings.every(row => row[0] === 'salvageRecovery' && row[1].jobID === 'bad'));
});

test("the single-row salvage credit fallback runs one row at a time and passes only the row",async()=>{
  const salvage=require("../src/space/npc/ambientTraffic/livingEconomySalvage");
  const state={metrics:{}};
  state.salvageSites={};state.salvageJobs={};state.salvageSites.s={siteID:"s",status:"recovering",recoveryMs:1,createdAtMs:1};
  state.salvageJobs.j={jobID:"j",siteID:"s",status:"delivery_pending",destinationStationID:3,createdAtMs:1,
    outputs:[{typeID:1,quantity:3},{typeID:2,quantity:4},{typeID:3,quantity:5}]};
  let running=0,overlapped=false;const argumentCounts=[],order=[];
  const adapters={getStation:()=>({stationID:3}),getGood:typeID=>({typeID}),
    adjustStock:async(...args)=>{
      argumentCounts.push(args.length);order.push(args[0].good.typeID);
      if(++running>1)overlapped=true;
      await new Promise(resolve=>setTimeout(resolve,2));running--;return {success:true};}};
  await salvage.process(state,new Map(),adapters,1000);
  assert.deepEqual(argumentCounts,[1,1,1],"the adapter gets the row, not (row, index, array)");
  assert.equal(overlapped,false,"credits are not issued concurrently");
  assert.deepEqual(order,[1,2,3]);
  assert.equal(state.salvageJobs.j.status,"delivered");
});
