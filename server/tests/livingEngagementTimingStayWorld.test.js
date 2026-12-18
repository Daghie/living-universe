"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const { setup, spawnAttacker } = require("./helpers/nativeEscortDefenseWorld");
const timing = require("../src/_secondary/livingCombatPilots/engagementTiming").engagementTiming;
const activeWarp = require("../src/space/destiny/simulation/warpPhase").isEntityInActiveWarp;

// 4 = END committed; 5 = that member's claim released at its real rejoin/replacement.
function ended(r) { return r?.nativeStayStage === 4 || r?.nativeStayStage === 5; }
function records(w) { return w.escort.entityIDs.map(id => timing.inspect(w.npc.getControllerByEntityID(id))); }
function children(w) { return w.scene.getDynamicEntities().filter(e => e.kind === "drone" &&
  w.escort.entityIDs.includes(Number(e.controllerID))); }
function nativeCommands(w, targetID) { return w.nativeOrders.filter(r => r.targetID === targetID); }
function opening(w, attacker) {
  for (let i = 0; i < 30 && new Set(w.launches.filter(r => r.success &&
    r.targetID === attacker.hostile.itemID).map(r => r.controllerID)).size < 2; i++) attacker.tick();
  attacker.proveCause?.();
  const launched = w.launches.filter(r => r.success && r.targetID === attacker.hostile.itemID);
  assert.ok(new Set(launched.map(r => r.controllerID)).size >= 2, "real capable parents establish the stay");
  const commands = nativeCommands(w, attacker.hostile.itemID);
  assert.ok(commands.length > 0);
  const first = commands[0].atMs;
  assert.ok(launched[0].atMs - first >= 600);
  const starts = launched.map(r => r.atMs).sort((a,b) => a-b);
  assert.ok(starts.slice(1).every((at, i) => at-starts[i] >= 600));
  return first;
}
function assertEnded(w, targetID) {
  const state = records(w);
  assert.equal(state.length, 3);
  assert.ok(state.every(r => ended(r)), "all three actual native stays committed END");
  assert.equal(children(w).length, 0, "actual native recall leaves no owned drone in space");
  for (const id of w.escort.entityIDs) {
    const hull = w.scene.getEntityByID(id), controller = w.npc.getControllerByEntityID(id);
    const record = timing.inspect(controller);
    assert.notEqual(controller.manualOrder?.orderID, record.nativeCommandID,
      "the real old manual attack was released");
    assert.equal(w.scene.getTargetsForEntity(hull).includes(targetID), false);
    assert.equal(w.scene.getSortedPendingTargetLocks(hull).some(r => r.targetID === targetID), false);
  }
  const recalledStock=[];
  for (const id of w.escort.actorIDs) {
    const actor=w.state.actors[id],expected=w.initialIssuedDroneBays.get(id);
    assert.deepEqual((actor.droneBay||[]).map(({typeID,quantity})=>({typeID,quantity})),w.initialDroneBays.get(id),
      "the authored doctrine remains unchanged");
    assert.equal(actor.stockReservationID,w.initialIssueTokens.get(id),"recall does not obtain a duplicate stock issue");
    const issue=w.universe.machines.getCorporationStockLedger().deployments.getIssue(actor.corporationID,actor.stockReservationID);
    assert.ok(issue&&issue.actorID===id);
    assert.equal(issue.status,"issued");
    const types=new Set(expected.map(row=>row.typeID));
    const stillIssued=issue.items.filter(row=>types.has(Number(row.typeID))&&row.quantity>0)
      .map(({typeID,quantity})=>({typeID:Number(typeID),quantity:Number(quantity)})).sort((a,b)=>a.typeID-b.typeID);
    assert.deepEqual(stillIssued,expected,"the same native issue owns the recalled drone stock");
    let remaining=null;
    if(Array.isArray(actor.remainingDroneBay)) {
      remaining=actor.remainingDroneBay.filter(row=>row.quantity>0)
        .map(({typeID,quantity})=>({typeID:Number(typeID),quantity:Number(quantity)})).sort((a,b)=>a.typeID-b.typeID);
      assert.deepEqual(remaining,expected,"this no-drone-loss control returns every genuinely issued surviving drone");
    } else {
      assert.equal(w.launches.some(row=>row.success&&row.controllerID===actor.liveEntityID),false,
        "an uninitialized remaining bay is valid only when this parent never launched");
      assert.equal(Object.keys(actor.launchedDroneTypes||{}).length,0);
      assert.equal((actor.liveDroneEntityIDs||[]).length,0);
    }
    recalledStock.push({id,issueToken:actor.stockReservationID,issued:expected,remaining,
      source:remaining?"native-remaining-bay":"unlaunched-native-issue"});
  }
  return recalledStock;
}
function finishAndRejoin(w, targetID, endedAt) {
  const recalledStock=assertEnded(w, targetID);
  const launches = w.launches.filter(r => r.targetID === targetID && r.success).length;
  const attacks = nativeCommands(w, targetID).length;
  const requests = w.weaponRequests.filter(r => w.escort.entityIDs.includes(r.hullID) && r.targetID === targetID).length;
  const attackRequests=w.nativeAttackRequests.filter(r=>r.targetID===targetID).length;
  const lockRequests=w.lockRequests.filter(r=>r.targetID===targetID).length;
  const moduleRequests=w.moduleRequests.filter(r=>r.targetID===targetID).length;
  for (let i = 0; i < 3; i++) {
    w.tick();
    assert.ok(records(w).every(r => ended(r)), "old receipt/scalars cause zero re-arms over three visits");
    for(const id of w.escort.entityIDs){const hull=w.scene.getEntityByID(id);
      assert.equal(w.scene.getTargetsForEntity(hull).includes(targetID),false);
      assert.equal(w.scene.getSortedPendingTargetLocks(hull).some(row=>row.targetID===targetID),false);}
  }
  assert.equal(w.launches.filter(r => r.targetID === targetID && r.success).length, launches);
  assert.equal(nativeCommands(w, targetID).length, attacks);
  assert.equal(w.weaponRequests.filter(r => w.escort.entityIDs.includes(r.hullID) && r.targetID === targetID).length, requests);
  assert.equal(w.nativeAttackRequests.filter(r=>r.targetID===targetID).length,attackRequests,"zero actual native attack requests after END");
  assert.equal(w.lockRequests.filter(r=>r.targetID===targetID).length,lockRequests,"zero actual new-lock/pending-lock requests after END");
  assert.equal(w.moduleRequests.filter(r=>r.targetID===targetID).length,moduleRequests,"zero actual old-target offensive module requests after END");
  const postEND={visits:3,attackRequests:w.nativeAttackRequests.filter(r=>r.targetID===targetID).length-attackRequests,lockRequests:w.lockRequests.filter(r=>r.targetID===targetID).length-lockRequests,
    moduleRequests:w.moduleRequests.filter(r=>r.targetID===targetID).length-moduleRequests};
  let joinedAt = 0;
  for (let i = 0; i <= 60 && w.clock.now-endedAt <= 60000; i++) {
    const client = w.scene.getEntityByID(w.miner.leadEntityID);
    if (client && !activeWarp(client) && !client.pendingWarp && w.escort.entityIDs.every(id => {
      const hull = w.scene.getEntityByID(id);
      return hull && !hull.pendingWarp && !activeWarp(hull) &&
        Math.hypot(hull.position.x-client.position.x, hull.position.y-client.position.y,
          hull.position.z-client.position.z) <= 25000;
    })) { joinedAt = w.clock.now; break; }
    w.tick();
  }
  console.log("B21_STAY_END_REJOIN", JSON.stringify({ targetID, endedAt, joinedAt,
    elapsedMs: joinedAt ? joinedAt-endedAt : null, records: records(w),
    recalledStock,
    postEND,
    client: { materialized: w.miner.materialized, phase: w.miner.phase, systemID: w.miner.currentSystemID },
    hulls: w.escort.entityIDs.map(id => { const e=w.scene.getEntityByID(id); return { id, mode:e?.mode,
      pending:Boolean(e?.pendingWarp), active:activeWarp(e), position:e?.position }; }) }));
  assert.ok(joinedAt && joinedAt-endedAt <= 60000, "the actual unobstructed native follow rejoins within60s");
  assert.equal(children(w).length, 0);
}

test("A4 END: actual NPC attacker death recalls every native wing and physically rejoins the employer", { skip }, async t => {
  const stayLines = [];
  const realInfo = require("../src/utils/logger").info;
  t.mock.method(require("../src/utils/logger"), "info", function (line, ...rest) {
    if (String(line).startsWith("[LivingEscortStay]")) stayLines.push(String(line));
    return realInfo.call(this, line, ...rest);
  });
  const w = await setup(t), victim = w.scene.getEntityByID(w.miner.leadEntityID);
  const attacker = require("./helpers/nativeDroneDefenseAttacker")(t,w,w.clock,victim);
  attacker.start();
  opening(w,attacker);
  attacker.proveDamage();
  let goneAt = 0, endedAt = 0;
  for (let i = 0; i < 90 && !endedAt; i++) {
    attacker.tick();
    if (!goneAt && (!w.scene.getEntityByID(attacker.hostile.itemID) || attacker.hostile.destroyed)) goneAt=w.clock.now;
    if (records(w).every(r => ended(r))) endedAt=w.clock.now;
  }
  assert.ok(goneAt, "real outgoing native damage destroys the actual attacker");
  assert.ok(endedAt && endedAt-goneAt <= 2000, "END begins within the existing2s bound");
  finishAndRejoin(w,attacker.hostile.itemID,endedAt);
  // b22 D3 (#364 part 2): per guard, the native order / stay start / stay END are each ONE line per change, never per think.
  if (process.env.D3_LINES) console.log(stayLines.join("\n"));
  for (const id of w.escort.entityIDs) {
    const mine = stayLines.filter(l => l.includes(` ship=${id} `)), kind = k => mine.filter(l => l.includes(` kind=${k} `));
    const target = attacker.hostile.itemID;
    assert.equal(kind("order").filter(l => l.includes("type=attack") && l.includes(`target=${target} `)).length, 1, `D3: ${id} one attack order line`);
    assert.equal(kind("stay-start").length, 1, `D3: ${id} one stay-start line`);
    assert.match(kind("stay-start")[0], /result=begun untilms=\d+/i, "D3: stay begun with its untilMs");
    assert.ok(kind("stay-end").length >= 1 && kind("stay-end").length <= 2, `D3: ${id} stay-end once per reason: ${JSON.stringify(kind("stay-end"))}`);
    // Not per think: the run is ~90 visits. The return follow / resume orders DO alternate a few times per hull after END (seen
    // 09 Nov: ~4x return<->resume, #364 churn evidence, reported to CPL), so the bound is 16, not "a handful".
    assert.ok(mine.length <= 16, `D3: ${id} no per-think lines (${mine.length})`);
  }
});

test("A4 END: a live stock-fitted Raven cannot renew the physical flight's90s stay", { skip }, async t => {
  const w=await setup(t), attacker=spawnAttacker(t,w);
  const commandAt=opening(w,attacker);
  let endedAt=0;
  while(w.clock.now <= commandAt+92000 && !endedAt) {
    attacker.tick();
    if(records(w).every(r => ended(r))) endedAt=w.clock.now;
  }
  const client=w.scene.getEntityByID(w.miner.leadEntityID);
  console.log("B21_STAY_TIMEOUT_BOUNDARY",JSON.stringify({commandAt,endedAt,elapsedMs:endedAt-commandAt,
    records:records(w),client:{id:client?.itemID,position:client?.position,active:activeWarp(client),
      pending:Boolean(client?.pendingWarp),bubble:client?.bubbleID},
    parents:w.escort.entityIDs.map(id=>{const e=w.scene.getEntityByID(id);return{id,bubble:e?.bubbleID,
      position:e?.position,clientDistance:e&&client?Math.hypot(e.position.x-client.position.x,
        e.position.y-client.position.y,e.position.z-client.position.z):null};})}));
  assert.ok(w.scene.getEntityByID(attacker.hostile.itemID) && !attacker.hostile.destroyed,
    "the authentic attacker is still alive, so this exercises the timeout END");
  assert.ok(endedAt >= commandAt+90000 && endedAt <= commandAt+92000,
    "the physical flight spends exactly one90s budget plus existing cadence");
  finishAndRejoin(w,attacker.hostile.itemID,endedAt);
});

test("A4 END: actual attacker warp ends defense without pursuing it, then native recall and rejoin finish", { skip }, async t => {
  const w=await setup(t), attacker=spawnAttacker(t,w,"Raven",{distanceMeters:70000});
  // Leave after the real Protection command, before requiring any wing out:
  // an authentic END with no launch is required too. Normal tackle/warp physics
  // decides whether this authored long-range hull can actually get away.
  // It begins outside the escorts' actual point range; no tackle is removed.
  for(let i=0;i<60&&!nativeCommands(w,attacker.hostile.itemID).length;i++)attacker.tick();
  attacker.proveCause();
  const requestedAt=w.clock.now;
  assert.equal(w.npc.issueManualOrder(attacker.hostile.itemID,{type:"resume"}).success,true);
  assert.ok(records(w).every(r=>r.nativeStayStage===1), "the genuine defense is still active before the attacker leaves");
  const initialScramble=require("../src/space/modules/hostileModuleRuntime").getEntityWarpScrambleStatus(attacker.hostile);
  assert.equal(initialScramble,0,"the unblocked native departure prerequisite is real");
  const warp=require("../src/space/npc/npcRuntime").warpToPoint(attacker.hostile.itemID,
    {...attacker.hostile.position,x:attacker.hostile.position.x+300000000000},{forceImmediateStart:false});
  assert.equal(warp.success,true,warp.errorMsg);
  let activeAt=activeWarp(attacker.hostile)?w.clock.now:0,endedAt=0;
  for(let i=0;i<30&&(!endedAt||!activeAt);i++) {
    attacker.tick();
    if(!activeAt && activeWarp(attacker.hostile)) activeAt=w.clock.now;
    if(!endedAt && records(w).every(r=>ended(r))) endedAt=w.clock.now;
  }
  console.log("B21_STAY_ATTACKER_WARP_BOUNDARY",JSON.stringify({requestedAt,activeAt,endedAt,
    hostile:{mode:attacker.hostile.mode,pending:Boolean(attacker.hostile.pendingWarp),
      warp:attacker.hostile.warpState,alignTime:attacker.hostile.alignTime,
      scramble:require("../src/space/modules/hostileModuleRuntime").getEntityWarpScrambleStatus(attacker.hostile)},
    managedWakeAt:warp.data?.ingressCompleteAtMs,initialScramble,
    maxTargetRange:attacker.hostile.maxTargetRange,
    parentLocks:w.escort.entityIDs.map(id=>w.scene.getTargetsForEntity(w.scene.getEntityByID(id))),
    records:records(w)}));
  assert.ok(activeAt && activeAt>=requestedAt,"native active warp, rather than a request flag, is observed");
  assert.ok(endedAt && endedAt-activeAt<=2000);
  finishAndRejoin(w,attacker.hostile.itemID,endedAt);
});

test("A4 cold follow:100native visits never launch or repeatedly reroll an unauthorized drone phase", {skip}, async t=>{
  const w=await setup(t);
  const before=records(w).map(r=>r.engagementGeneration);
  for(let i=0;i<100;i++)w.tick();
  assert.equal(w.nativeOrders.length,0,"the actual producer issued no attack/Protection command");
  assert.equal(w.launches.filter(r=>r.success&&w.escort.entityIDs.includes(r.controllerID)).length,0);
  assert.equal(children(w).length,0);
  const after=records(w);
  assert.deepEqual(after.map(r=>r.engagementGeneration),before,
    "a cold follow neither arms a phase nor clears/reselects it on every poll");
  assert.ok(after.every(r=>r.nativeStayStage===0&&r.droneAtMs===0&&!(r.armed&8)&&!(r.woken&8)));
  console.log("B21_STAY_COLD_FOLLOW",JSON.stringify({visits:100,before,
    after:after.map(r=>({generation:r.engagementGeneration,phase:r.droneAtMs,armed:r.armed,woken:r.woken})),
    launches:w.launches,ownedChildren:children(w).length}));
});

test("A4 PLAYER: a real fitted player hit causes paced native stays, bounded END and physical rejoin",{skip},async t=>{
  const w=await setup(t),attacker=require("./helpers/nativePlayerAttacker")(t,w);
  for(let i=0;i<30&&new Set(w.launches.filter(r=>r.success&&r.targetID===attacker.entity.itemID)
    .map(r=>r.controllerID)).size<2;i++)w.tick();
  const launches=w.launches.filter(r=>r.success&&r.targetID===attacker.entity.itemID);
  assert.ok(new Set(launches.map(r=>r.controllerID)).size>=2,"actual real-player defense launches multiple stock wings");
  const commands=nativeCommands(w,attacker.entity.itemID);
  assert.ok(commands.length>0,"actual Protection owns the real player response");
  const commandAt=commands[0].atMs,starts=launches.map(r=>r.atMs).sort((a,b)=>a-b);
  assert.ok(starts[0]-commandAt>=600);
  assert.ok(starts.slice(1).every((at,i)=>at-starts[i]>=600));
  let endedAt=0;
  while(w.clock.now<=commandAt+92000&&!endedAt){w.tick();
    if(records(w).every(r=>ended(r)))endedAt=w.clock.now;}
  assert.ok(w.scene.getEntityByID(attacker.entity.itemID)&&!attacker.entity.destroyed,
    "the real SDE player hull survives, so this is a genuine bounded-stay END");
  assert.ok(endedAt>=commandAt+90000&&endedAt<=commandAt+92000);
  finishAndRejoin(w,attacker.entity.itemID,endedAt);
});

test("A4 F3: a genuinely scrammed scout holds the whole wing FIGHT after90s, then releases and rejoins",{skip},async t=>{
  const w=await setup(t,{scout:true}),primary=spawnAttacker(t,w);
  const commandAt=opening(w,primary),scoutID=w.escort.entityIDs.at(-1);
  const scout=w.scene.getEntityByID(scoutID),scoutActor=w.state.actors[scout.livingUniverseActorID];
  assert.equal(scoutActor.doctrineID,"regional_angels_piratescout_v1");
  assert.equal(scoutActor.role,"highsec_pirate");
  assert.equal(scout.npcRole,"highsec_pirate");
  const scoutDoctrine=require("../src/space/npc/governance/regionalTrafficDoctrineCatalog")
    .getRegionalTrafficDoctrines().find(d=>d.doctrineID===scoutActor.doctrineID);
  assert.equal(scout.typeID,scoutDoctrine.shipTypeID,"the surviving hull is the real stock-authored scout Slasher");
  while(w.clock.now<commandAt+80000)primary.tick();
  const profileID=require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_police_rookie_kestrel_v1");
  const tackler=spawnAttacker(t,w,"Kestrel",{profileID,targetHull:scout});
  const loop=require("../src/space/npc/npcBehaviorLoop");
  const hostile=require("../src/space/modules/hostileModuleRuntime");
  const step=()=>{primary.tick();loop.tickControllersByEntityID(w.scene,[tackler.hostile.itemID],w.clock.now);};
  let scrammedAt=0;
  while(w.clock.now<commandAt+90000&&!scrammedAt){step();
    if(hostile.getEntityWarpScrambleStatus(scout)>=2)scrammedAt=w.clock.now;}
  assert.ok(scrammedAt&&scrammedAt<commandAt+90000,"a real fitted scrambler holds the actual surviving scout before expiry");
  assert.ok(!scout.destroyed&&w.scene.getEntityByID(scoutID)===scout);
  const hits=[],warps=[];
  const damage=w.space.droneInterop.applyWeaponDamageToTarget;
  t.mock.method(w.space.droneInterop,"applyWeaponDamageToTarget",function(scene,source,target,...args){
    const result=damage.call(this,scene,source,target,...args);
    const applied=w.space.droneInterop.getAppliedDamageAmount(result?.damageResult);
    if(source?.kind==="drone"&&w.escort.entityIDs.includes(Number(source.controllerID))&&
      target?.itemID===primary.hostile.itemID&&applied>0)
      hits.push({atMs:w.clock.now,droneID:source.itemID,applied});
    return result;
  });
  const warp=w.scene.warpDynamicEntityToPoint;
  t.mock.method(w.scene,"warpDynamicEntityToPoint",function(entity,...args){
    if(w.escort.entityIDs.includes(entity?.itemID))warps.push({atMs:w.clock.now,id:entity.itemID});
    return warp.call(this,entity,...args);
  });
  while(w.clock.now<commandAt+94000){step();
    assert.ok(hostile.getEntityWarpScrambleStatus(scout)>=2,"the native tackle remains real throughout the held sample");}
  const before=hits.filter(h=>h.atMs<commandAt+90000),after=hits.filter(h=>h.atMs>=commandAt+90000);
  const heldRecords=records(w),heldWarps=warps.slice();
  assert.equal(w.npc.issueManualOrder(tackler.hostile.itemID,{type:"stop"}).success,true);
  let releasedAt=0,endedAt=0;
  for(let i=0;i<10&&!endedAt;i++){step();
    if(!releasedAt&&hostile.getEntityWarpScrambleStatus(scout)<2)releasedAt=w.clock.now;
    if(records(w).every(r=>ended(r)))endedAt=w.clock.now;}
  console.log("B21_STAY_F3",JSON.stringify({commandAt,scrammedAt,releasedAt,endedAt,
    scoutID,scoutAlive:!scout.destroyed,scoutType:scout.typeID,
    beforeHits:before,afterHits:after,heldWarps,heldRecords,
    tacklerProfile:profileID,tacklerEffects:[...tackler.hostile.activeModuleEffects.values()]
      .map(e=>({moduleID:e.moduleID,targetID:e.targetID,weaponFamily:e.weaponFamily}))}));
  assert.ok(releasedAt&&endedAt&&endedAt-releasedAt<=2000,"genuine native STOP removes real tackle before bounded END");
  finishAndRejoin(w,primary.hostile.itemID,endedAt);
  assert.ok(before.length>0,"capable already-out native drones actually damage the primary before expiry");
  assert.ok(heldRecords.every(r=>r.nativeStayStage===1),"the whole wing remains under its native fight while the scout is held");
  assert.equal(heldWarps.length,0,"no member attempts warp while the scout is genuinely scrammed");
  assert.ok(after.length>0,"actual drones keep fighting during mandatory native FIGHT after the voluntary budget is spent");
});

async function heldFirstConsumerRevocationFixture(t) {
  const w=await setup(t,{scout:true}),hits=[],budgets=[],shots=[];
  const begin=timing.beginDefense;
  t.mock.method(timing,"beginDefense",function(record,details){
    const result=begin.call(this,record,details);
    if(record.logicalFlightID===w.escort.flightID)budgets.push({atMs:w.clock.now,
      hullID:record.entityID,commandID:details.commandID,untilMs:result});
    return result;
  });
  const resolveShot=w.space.droneInterop.resolveTurretShot;
  t.mock.method(w.space.droneInterop,"resolveTurretShot",function(...args){
    const result=resolveShot.apply(this,args),action=args[0];
    const source=action?.attackerEntity,target=action?.targetEntity;
    if(source?.kind==="drone"&&w.escort.entityIDs.includes(Number(source.controllerID)))
      shots.push({atMs:w.clock.now,droneID:source.itemID,targetID:target?.itemID,
        nativeCycleMs:Number(action.weaponSnapshot?.durationMs)||null});
    return result;
  });
  const damage=w.space.droneInterop.applyWeaponDamageToTarget;
  t.mock.method(w.space.droneInterop,"applyWeaponDamageToTarget",function(scene,source,target,...args){
    const result=damage.call(this,scene,source,target,...args);
    const applied=w.space.droneInterop.getAppliedDamageAmount(result?.damageResult);
    if(source?.kind==="drone"&&w.escort.entityIDs.includes(Number(source.controllerID))&&applied>0)
      hits.push({atMs:w.clock.now,droneID:source.itemID,targetID:target.itemID,applied});
    return result;
  });
  const player=require("./helpers/nativePlayerAttacker")(t,w);
  assert.equal(player.realDamage,true,"a real fitted player hit establishes genuine native Protection");
  for(let i=0;i<30&&new Set(w.launches.filter(r=>r.success).map(r=>r.controllerID)).size<2;i++)w.tick();
  assert.ok(new Set(w.launches.filter(r=>r.success).map(r=>r.controllerID)).size>=2);
  assert.ok(w.nativeOrders.length>0);
  const firstCommandAt=w.nativeOrders[0].atMs,deadline=firstCommandAt+90000;
  const scout=w.scene.getEntityByID(w.escort.entityIDs.at(-1));
  while(w.clock.now<firstCommandAt+80000)w.tick();
  const profileID=require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_police_rookie_kestrel_v1");
  const tackler=spawnAttacker(t,w,"Kestrel",{profileID,targetHull:scout});
  const loop=require("../src/space/npc/npcBehaviorLoop"),hostile=require("../src/space/modules/hostileModuleRuntime");
  const step=()=>{w.tick();loop.tickControllersByEntityID(w.scene,[tackler.hostile.itemID],w.clock.now);};
  let scrammedAt=0;
  while(w.clock.now+1000<deadline){step();
    if(hostile.getEntityWarpScrambleStatus(scout)>=2&&!scrammedAt)scrammedAt=w.clock.now;}
  assert.ok(scrammedAt&&scrammedAt<deadline,"actual fitted tackle holds a surviving scout before the deadline");
  assert.ok(!scout.destroyed&&w.scene.getEntityByID(scout.itemID)===scout);
  assert.ok(hostile.getEntityWarpScrambleStatus(scout)>=2);
  const child=children(w).find(drone=>{
    const controller=w.npc.getControllerByEntityID(Number(drone.controllerID));
    const record=controller&&timing.inspect(controller);
    return record?.nativeStayStage===1&&record.nativeCommandID===controller.manualOrder?.orderID&&
      Number(drone.droneCombat?.targetID)===record.nativeTargetID&&
      Boolean(record.completed&8)&&Number.isFinite(Number(drone.droneCombat?.nextCycleAtMs))&&
      Math.max(deadline+1,Number(drone.droneCombat.nextCycleAtMs))<deadline+2000&&
      hits.some(hit=>hit.droneID===drone.itemID&&hit.targetID===record.nativeTargetID);
  });
  assert.ok(child,"the sample owns an actual already-fighting child with earlier applied damage and its own paid opening");
  const parent=w.scene.getEntityByID(Number(child.controllerID)),controller=w.npc.getControllerByEntityID(parent.itemID);
  const target=w.scene.getEntityByID(Number(child.droneCombat.targetID));
  assert.ok(target&&!target.destroyed&&!target.destroying);
  const original=timing.inspect(controller),budgetBefore=budgets.slice();
  assert.ok(budgetBefore.some(row=>row.untilMs===deadline),"the actual native issuer returned the fixed first-command deadline");
  assert.ok(budgetBefore.filter(row=>row.untilMs>0).every(row=>row.untilMs===deadline),
    "later observed native issuer commands share that same deadline");
  assert.ok(w.clock.now<deadline);
  return {w,shots,deadline,child,parent,controller,target,original};
}

test("A4 F3 first-consumer revocation: real STOP closes old-target cycles",{skip},async t=>{
  const {w,shots,deadline,child,parent,controller,target,original}=await heldFirstConsumerRevocationFixture(t);
  const actionAt=deadline+1,tc=Math.max(deadline+2,Number(child.droneCombat.nextCycleAtMs));
  const ownedIDs=children(w).filter(d=>Number(d.controllerID)===parent.itemID).map(d=>d.itemID);
  assert.ok(tc<deadline+2000&&ownedIDs.length>0);
  w.clock.now=actionAt; const stopped=w.npc.issueManualOrder(parent.itemID,{type:"stop"});
  assert.equal(stopped.success,true); assert.equal(controller.manualOrder?.type,"stop");
  assert.equal(controller.manualOrder?.orderID,stopped.orderID); assert.notEqual(stopped.orderID,original.nativeCommandID);
  w.clock.now=tc; require("../src/services/drone/droneRuntime").tickScene(w.scene,w.clock.now);
  const boundaryShots=shots.filter(r=>ownedIDs.includes(r.droneID)&&r.targetID===target.itemID&&r.atMs===tc);
  w.clock.now=tc+1; w.universe.machines.syncFlightDroneEngagement(w.space,w.clock.now); const t1=w.clock.now;
  console.log("B21_F3_FIRST_CONSUMER_REVOKED",JSON.stringify({deadline,actionAt,tc,t1,parentID:parent.itemID,ownedIDs,targetID:target.itemID,oldUUID:original.nativeCommandID,stopUUID:stopped.orderID,boundaryShots}));
  assert.ok(deadline<actionAt&&actionAt<tc&&tc<t1); assert.equal(boundaryShots.length,0);
  assert.equal(controller.manualOrder?.orderID,stopped.orderID,"the newer real STOP remains owned");
});

test("A4 F3 first-consumer: actual native drone cycle precedes the next owned visit after expiry",{skip},async t=>{
  const w=await setup(t,{scout:true}),hits=[],budgets=[],shots=[];
  const begin=timing.beginDefense;
  t.mock.method(timing,"beginDefense",function(record,details){
    const result=begin.call(this,record,details);
    if(record.logicalFlightID===w.escort.flightID)budgets.push({atMs:w.clock.now,
      hullID:record.entityID,commandID:details.commandID,untilMs:result});
    return result;
  });
  const resolveShot=w.space.droneInterop.resolveTurretShot;
  t.mock.method(w.space.droneInterop,"resolveTurretShot",function(...args){
    const result=resolveShot.apply(this,args),action=args[0];
    const source=action?.attackerEntity,target=action?.targetEntity;
    if(source?.kind==="drone"&&w.escort.entityIDs.includes(Number(source.controllerID)))
      shots.push({atMs:w.clock.now,droneID:source.itemID,targetID:target?.itemID,
        nativeCycleMs:Number(action.weaponSnapshot?.durationMs)||null});
    return result;
  });
  const damage=w.space.droneInterop.applyWeaponDamageToTarget;
  t.mock.method(w.space.droneInterop,"applyWeaponDamageToTarget",function(scene,source,target,...args){
    const result=damage.call(this,scene,source,target,...args);
    const applied=w.space.droneInterop.getAppliedDamageAmount(result?.damageResult);
    if(source?.kind==="drone"&&w.escort.entityIDs.includes(Number(source.controllerID))&&applied>0)
      hits.push({atMs:w.clock.now,droneID:source.itemID,targetID:target.itemID,applied});
    return result;
  });
  const player=require("./helpers/nativePlayerAttacker")(t,w);
  assert.equal(player.realDamage,true,"a real fitted player hit establishes genuine native Protection");
  for(let i=0;i<30&&new Set(w.launches.filter(r=>r.success).map(r=>r.controllerID)).size<2;i++)w.tick();
  assert.ok(new Set(w.launches.filter(r=>r.success).map(r=>r.controllerID)).size>=2);
  assert.ok(w.nativeOrders.length>0);
  const firstCommandAt=w.nativeOrders[0].atMs,deadline=firstCommandAt+90000;
  const scout=w.scene.getEntityByID(w.escort.entityIDs.at(-1));
  while(w.clock.now<firstCommandAt+80000)w.tick();
  const profileID=require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_police_rookie_kestrel_v1");
  const tackler=spawnAttacker(t,w,"Kestrel",{profileID,targetHull:scout});
  const loop=require("../src/space/npc/npcBehaviorLoop"),hostile=require("../src/space/modules/hostileModuleRuntime");
  const step=()=>{w.tick();loop.tickControllersByEntityID(w.scene,[tackler.hostile.itemID],w.clock.now);};
  let scrammedAt=0;
  while(w.clock.now+1000<deadline){step();
    if(hostile.getEntityWarpScrambleStatus(scout)>=2&&!scrammedAt)scrammedAt=w.clock.now;}
  assert.ok(scrammedAt&&scrammedAt<deadline,"actual fitted tackle holds a surviving scout before the deadline");
  assert.ok(!scout.destroyed&&w.scene.getEntityByID(scout.itemID)===scout);
  assert.ok(hostile.getEntityWarpScrambleStatus(scout)>=2);
  const child=children(w).find(drone=>{
    const controller=w.npc.getControllerByEntityID(Number(drone.controllerID));
    const record=controller&&timing.inspect(controller);
    return record?.nativeStayStage===1&&record.nativeCommandID===controller.manualOrder?.orderID&&
      Number(drone.droneCombat?.targetID)===record.nativeTargetID&&
      Boolean(record.completed&8)&&Number.isFinite(Number(drone.droneCombat?.nextCycleAtMs))&&
      Math.max(deadline+1,Number(drone.droneCombat.nextCycleAtMs))<deadline+2000&&
      hits.some(hit=>hit.droneID===drone.itemID&&hit.targetID===record.nativeTargetID);
  });
  assert.ok(child,"the sample owns an actual already-fighting child with earlier applied damage and its own paid opening");
  const parent=w.scene.getEntityByID(Number(child.controllerID)),controller=w.npc.getControllerByEntityID(parent.itemID);
  const target=w.scene.getEntityByID(Number(child.droneCombat.targetID));
  assert.ok(target&&!target.destroyed&&!target.destroying);
  const original=timing.inspect(controller),budgetBefore=budgets.slice();
  assert.ok(budgetBefore.some(row=>row.untilMs===deadline),"the actual native issuer returned the fixed first-command deadline");
  assert.ok(budgetBefore.filter(row=>row.untilMs>0).every(row=>row.untilMs===deadline),
    "later observed native issuer commands share that same deadline");
  assert.ok(w.clock.now<deadline);
  const events=[],owner=require("../src/_secondary/capsuleerRecovery/nativeOwners").get(parent);
  assert.equal(typeof owner.engagementDefenseClientID,"function");
  const read=owner.engagementDefenseClientID;
  t.mock.method(owner,"engagementDefenseClientID",function(scene,hull,enemy,current,record,now){
    const result=read.call(this,scene,hull,enemy,current,record,now);
    if(hull===parent&&enemy===target)events.push({event:"native-owner-query-return",atMs:w.clock.now,
      nativeNowMs:now,result,UUID:current.manualOrder?.orderID,nativeUUID:record.nativeCommandID,
      targetID:enemy.itemID,stage:record.nativeStayStage});
    return result;
  });
  const sync=w.universe.machines.syncFlightDroneEngagement;
  t.mock.method(w.universe.machines,"syncFlightDroneEngagement",function(...args){
    events.push({event:"whole-wing-visit-enter",atMs:w.clock.now});
    return sync.apply(this,args);
  });
  // Advance only the declared test clock. The due time is READ from this real
  // child's already-running native cycle; no readiness/cadence/physics field is written.
  const priorNativeCycleAt=Number(child.droneCombat.nextCycleAtMs);
  const firstConsumerAt=Math.max(deadline+1,priorNativeCycleAt);
  assert.ok(Number.isFinite(priorNativeCycleAt)&&firstConsumerAt<deadline+2000,
    "an actual already-running native cycle is due before the next 2 s owner cadence");
  w.clock.now=firstConsumerAt;
  const drones=require("../src/services/drone/droneRuntime");
  events.push({event:"native-drone-tick-enter",atMs:w.clock.now});
  drones.tickScene(w.scene,w.clock.now);
  events.push({event:"native-drone-tick-return",atMs:w.clock.now});
  const boundaryShots=shots.filter(row=>row.droneID===child.itemID&&
    row.targetID===target.itemID&&row.atMs===firstConsumerAt);
  const boundaryHits=hits.filter(row=>row.droneID===child.itemID&&
    row.targetID===target.itemID&&row.atMs===firstConsumerAt);
  // Two separate public negative actions follow the real combat pass. A caller
  // flag and a cold admission still cannot create another opening after D.
  const noChild=drones.prepareLivingDroneOpening(w.scene,parent,target,w.clock.now,{alreadyOut:true});
  const cold=drones.prepareLivingDroneOpening(w.scene,parent,target,w.clock.now);
  assert.equal(events.filter(row=>row.event==="whole-wing-visit-enter").length,0);
  assert.ok(events.some(row=>row.event==="native-owner-query-return"&&row.atMs===firstConsumerAt));
  assert.ok(hostile.getEntityWarpScrambleStatus(scout)>=2);
  const afterConsumer=timing.inspect(controller),budgetAfterConsumer=budgets.slice();
  w.clock.now=firstConsumerAt+1;
  w.universe.machines.syncFlightDroneEngagement(w.space,w.clock.now);
  const firstVisitAt=w.clock.now,budgetAfterVisit=budgets.slice();
  console.log("B21_F3_FIRST_CONSUMER",JSON.stringify({firstCommandAt,deadline,firstConsumerAt,firstVisitAt,
    scrammedAt,scoutID:scout.itemID,parentID:parent.itemID,droneID:child.itemID,targetID:target.itemID,
    priorNativeCycleAt,boundaryShots,boundaryHits,noChildReady:noChild.ready,coldReady:cold.ready,
    original,afterConsumer,budgetBefore,budgetAfterConsumer,budgetAfterVisit,events,
    priorAppliedHits:hits.filter(hit=>hit.droneID===child.itemID&&hit.targetID===target.itemID),
    explicitNativeConsumerActions:"one actual public drone tick pass plus two public negative boundary actions",
    observationLimit:"actual native cycle attempt; applied damage reported separately, no guaranteed hit/all movement attempts/physical recall"}));
  assert.ok(deadline<firstConsumerAt&&firstConsumerAt<firstVisitAt);
  assert.ok(boundaryShots.length>0,"the first actual native consumer executes this already-paid drone cycle before the next owned visit");
  assert.equal(noChild.ready,false,"a caller flag alone cannot grant native continuation");
  assert.equal(cold.ready,false,"new launch admission closes at the fixed budget");
  assert.ok(budgetAfterConsumer.filter(row=>row.untilMs>0).every(row=>row.untilMs===deadline));
  assert.ok(budgetAfterVisit.filter(row=>row.untilMs>0).every(row=>row.untilMs===deadline));
  assert.equal(afterConsumer.nativeCommandID,original.nativeCommandID);
  assert.equal(afterConsumer.engagementGeneration,original.engagementGeneration);
  assert.equal(afterConsumer.droneAtMs,original.droneAtMs,"the actual current operation keeps its own opening clock");
});

test("A4 N1: after every offensive stay is cancelled a genuinely scrammed scout keeps END pending until released",{skip},async t=>{
  const w=await setup(t,{scout:true}),primary=spawnAttacker(t,w,"Raven",{distanceMeters:70000});
  const scout=w.scene.getEntityByID(w.escort.entityIDs.at(-1));
  for(let i=0;i<60&&!nativeCommands(w,primary.hostile.itemID).length;i++)primary.tick();
  primary.proveCause();
  assert.ok(records(w).every(r=>r.nativeStayStage===1),"the genuine native stay is active for every member");
  const profileID=require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog")
    .getLivingProfileID("jita_police_rookie_kestrel_v1");
  const tackler=spawnAttacker(t,w,"Kestrel",{profileID,targetHull:scout});
  const loop=require("../src/space/npc/npcBehaviorLoop"),hostile=require("../src/space/modules/hostileModuleRuntime");
  const step=()=>{primary.tick();loop.tickControllersByEntityID(w.scene,[tackler.hostile.itemID],w.clock.now);};
  let scrammedAt=0;
  for(let i=0;i<40&&!scrammedAt;i++){step();if(hostile.getEntityWarpScrambleStatus(scout)>=2)scrammedAt=w.clock.now;}
  assert.ok(scrammedAt,"a real fitted scrambler holds the actual surviving scout");
  const warps=[],warp=w.scene.warpDynamicEntityToPoint;
  t.mock.method(w.scene,"warpDynamicEntityToPoint",function(entity,...args){
    if(w.escort.entityIDs.includes(entity?.itemID))warps.push({atMs:w.clock.now,id:entity.itemID});
    return warp.call(this,entity,...args);
  });
  // The attacker disappears from the grid (no pursuit order survives it); the scout stays genuinely held.
  const departing=primary.hostile;
  w.npc.destroyNpcControllerByEntityID(departing.itemID,{removeContents:true});
  let goneAt=0,cancelledAt=0,committedWhileHeld=0,lostAt=0;const trace=[];
  for(let i=0;i<40&&!lostAt;i++){
    step();
    const scram=hostile.getEntityWarpScrambleStatus(scout);
    if(scram<2)lostAt=w.clock.now;
    if(!goneAt&&(departing.destroyed||w.scene.getEntityByID(departing.itemID)!==departing))goneAt=w.clock.now;
    const stages=records(w).map(r=>r.nativeStayStage);
    trace.push({atMs:w.clock.now,scram,stages});
    if(!cancelledAt&&stages.every(stage=>stage>=2))cancelledAt=w.clock.now;
    if(!committedWhileHeld&&scram>=2&&stages.some(stage=>stage>=3))committedWhileHeld=w.clock.now;
    if(goneAt&&cancelledAt&&w.clock.now-Math.max(goneAt,cancelledAt)>=12000)break;
  }
  const heldRecords=records(w);
  console.log("B21_N1_NATIVE_HELD",JSON.stringify({scrammedAt,goneAt,cancelledAt,committedWhileHeld,lostAt,
    heldRecords,heldWarps:warps,trace,orders:w.escort.entityIDs.map(id=>{const c=w.npc.getControllerByEntityID(id),r=timing.inspect(c);
      return {id,type:c.manualOrder?.type,targetID:c.manualOrder?.targetID,old:c.manualOrder?.orderID===r.nativeCommandID,mode:w.scene.getEntityByID(id)?.mode};})}));
  assert.ok(goneAt&&cancelledAt,"all offensive stays really ended while the scout stayed held");
  assert.equal(committedWhileHeld,0,"END, old-order stop, recall and follow wait for a fresh scope with every survivor free");
  assert.equal(lostAt,0,"the native tackle remains real throughout the held sample");
  assert.ok(heldRecords.every(r=>r.nativeStayStage===2),"pending END is retained by every member");
  assert.equal(w.npc.issueManualOrder(tackler.hostile.itemID,{type:"stop"}).success,true);
  let releasedAt=0,endedAt=0;
  for(let i=0;i<10&&!endedAt;i++){step();
    if(!releasedAt&&hostile.getEntityWarpScrambleStatus(scout)<2)releasedAt=w.clock.now;
    if(records(w).every(r=>ended(r)))endedAt=w.clock.now;}
  console.log("B21_N1_NATIVE_RELEASE",JSON.stringify({releasedAt,endedAt}));
  assert.ok(releasedAt&&endedAt&&endedAt-releasedAt<=2000,"the first fresh free scope commits the pending END");
  const attacks=nativeCommands(w,departing.itemID).length;
  assert.equal(children(w).length,0,"actual native recall leaves no owned drone in space after the fresh scope");
  for(const id of w.escort.entityIDs){
    const record=timing.inspect(w.npc.getControllerByEntityID(id));
    assert.notEqual(w.npc.getControllerByEntityID(id).manualOrder?.orderID,record.nativeCommandID,
      "the real old manual attack was released");
  }
  for(let i=0;i<5;i++){w.tick();assert.ok(records(w).every(r=>ended(r)),"END is never re-armed");}
  assert.equal(nativeCommands(w,departing.itemID).length,attacks,"zero new native attack orders after END");
  assert.ok(records(w).every(r=>r.nativeStayStage===5),"every member's own claim ends at its real native rejoin or replacement");
});

test.after(async()=>{
  await new Promise(resolve=>setImmediate(resolve));
  const stats=await require("../src/services/killmail/killmailPostCommitPipeline").shutdown();
  const store=await require("../src/gameStore").shutdown("natural-stay-world");
  console.log("B21_STAY_WORLD_CLEANUP",JSON.stringify({killmails:stats,store:store.success,
    resources:process.getActiveResourcesInfo()}));
});
