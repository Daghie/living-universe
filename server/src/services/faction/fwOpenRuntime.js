"use strict";
const { getWallclockNowMs } = require("../../space/runtime/runtimeClock");
const model=require("./fwOpenModel");
const rewards=require("./fwOpenRewards");
const dungeon=()=>require("../dungeon/dungeonRuntime");
const service=()=>require("../dungeon/dungeonUniverseSiteService");
const ticks=new Map();
const isOpen=instance=>Boolean(instance?.templateID?.startsWith("evejs-fw:open:"));
function getPolicy(instance) {
  if(!instance?.templateID) return null;
  if(isOpen(instance)) return model.OPEN_POLICY;
  if(!instance.templateID.startsWith("evejs-fw:")) return null;
  return require("../dungeon/dungeonAuthority").getTemplateByIDReadOnly(instance.templateID)?.fwCapturePolicy || null;
}
const isSite=instance=>Boolean(getPolicy(instance));
const isUngated=instance=>{const policy=getPolicy(instance);return Boolean(policy&&!policy.roomKey);};
const distance=(a,b)=>Math.hypot(a.x-b.x,a.y-b.y,a.z-b.z);
const scope=require("../../space/destiny/identity/interactionScope");
function capturePoint(scene,instance,policy) {
  if(!policy.roomKey) return scene.getEntityByID(instance.metadata?.siteID);
  return service().listMaterializedUniverseSiteContentEntities(scene,{instanceID:instance.instanceID})
    .find(entity=>entity.dungeonEnvironmentKey==="fw-capture-point");
}
function npcSlot(entity, instance, policy=getPolicy(instance)) {
  if(!policy || entity?.dungeonMaterializedSiteContent!==true ||
    Number(entity.dungeonSiteInstanceID)!==Number(instance.instanceID) ||
    Number(entity.systemID)!==Number(instance.solarSystemID)) return null;
  return model.resolveNpcSlot(entity.dungeonEncounterKey,entity.typeID,policy);
}
function npcPresentationOverrides(record) {
  if(record?.dungeonMaterializedSiteContent!==true || !record.dungeonEncounterKey?.startsWith("fw-open:")) return undefined;
  const instance=dungeon().getInstanceReadOnly(record.dungeonSiteInstanceID);
  const slot=npcSlot(record,instance);
  if(!slot) return undefined;
  const factionID=slot.faction;
  return {ownerID:factionID,corporationID:require("./factionWarfareAuthority").getMilitiaCorporationID(factionID),
    warFactionID:factionID,fwAttackMethod:"attackFwNotSameFaction",bounty:0};
}
function faction(entity) {
  if(entity?.nativeNpc || entity?.dungeonEncounterKey?.startsWith("fw-open:")) {
    if(!entity.dungeonEncounterKey?.startsWith("fw-open:")) return 0;
    const slot=npcSlot(entity,dungeon().getInstanceReadOnly(entity.dungeonSiteInstanceID));
    if(!slot) return 0;
    Object.assign(entity,{fwOpenFaction:slot.faction,fwOpenSlot:slot.key});
    return slot.faction;
  }
  const id=Number(entity?.session?.characterID||entity?.characterID||entity?.ownerID);
  return id&&require("../corporation/fwCharacterEnlistmentMgrService").getPersistedEnlistmentFactionID(id)||0;
}
function players(scene,instance,requireMilitia=true,policy=getPolicy(instance),point=policy&&capturePoint(scene,instance,policy)) {
  const unique=new Map();
  if(!point || Number(instance.solarSystemID)!==Number(scene.systemID)) return [];
  for(const e of scene.dynamicEntities.values()) {
    const id=Number(e.session?.characterID||e.session?.charid);
    if(!id||e.kind!=="ship"||e.nativeNpc||e.destroyed||e.session?._characterControlDisconnected===true||
      e.session?.socket?.destroyed===true||e.session?._space?.shipID!==e.itemID||
      scene.sessions.get(e.session.clientID??id)!==e.session||!scope.canEntitiesInteractLocally(point,e)||
      (policy.roomKey&&(e.dungeonCurrentInstanceID!==instance.instanceID||e.dungeonCurrentRoomKey!==policy.roomKey||
        !require("../inventory/typeListAuthority").matchesTypeList(e,policy.allowedShipsList)))||
      (requireMilitia&&[29,328].includes(Number(e.groupID)))||
      require("../../space/destiny/simulation/warpPhase").isEntityInActiveWarp(e)||
      require("../../space/runtime/shipCloak").isEntityCloaked(e)||distance(e.position,policy.roomKey?point.position:instance.position)>policy.radius) continue;
    if(!requireMilitia || model.directionFor(faction(e),policy)) unique.set(id,e);
  }
  return [...unique.values()];
}
function hasPlayerPropulsion(scene,entity) {
  const instance=dungeon().getInstance(entity.dungeonSiteInstanceID);
  if(!isSite(instance)) return false;
  return players(scene,instance,false).some(ship=>[...(ship.activeModuleEffects?.values()||[])].some(effect=>
    effect?.effectName==="moduleBonusAfterburner" || effect?.effectName==="moduleBonusMicrowarpdrive"));
}
function save(instance,state) {dungeon().mergeSpawnState(instance.instanceID,{fwOpen:state},{durable:true});}
function setRemainingTime(scene,session,seconds) {
  const ship=scene?.getEntityByID(session?._space?.shipID);
  if(!ship) throw new Error("An active ship in space is required.");
  const visible=new Set(scene.getVisibleEntitiesForSession(session).map(entity=>entity.itemID));
  const matches=[];
  for(const instance of dungeon().listActiveInstancesBySystem(scene.systemID,{full:true})) {
    const policy=getPolicy(instance);
    if(!policy || (policy.roomKey && (ship.dungeonCurrentInstanceID!==instance.instanceID ||
      ship.dungeonCurrentRoomKey!==policy.roomKey))) continue;
    const point=capturePoint(scene,instance,policy);
    if(point && visible.has(point.itemID) && scope.canEntitiesInteractLocally(ship,point)) matches.push({instance,policy});
  }
  if(matches.length!==1) throw new Error("Exactly one visible FW control point is required on grid.");
  const [{instance,policy}]=matches;
  const maximumSeconds=policy.captureMs/1000;
  if(!Number.isFinite(seconds)||seconds<0||seconds>maximumSeconds) throw new Error(`Seconds must be between 0 and ${maximumSeconds}.`);
  if(rewards.getReceipt(instance)) throw new Error("This control point is already completed.");
  const side=faction(ship);
  const direction=model.directionFor(side,policy);
  if(!direction) throw new Error("Enlist with one of this complex's two militias before setting the timer.");
  const progress=direction*(policy.captureMs-seconds*1000);
  save(instance,{killed:{},...instance.spawnState.fwOpen,progress});
  ticks.delete(instance.instanceID);
  publishCapture(scene,instance,progress,0,getWallclockNowMs());
  return instance.instanceID;
}
function entities(scene,instance,policy) {
  return service().listMaterializedUniverseSiteContentEntities(scene,{instanceID:instance.instanceID}).flatMap(entity=>{
    const slot=npcSlot(entity,instance,policy);
    if(!slot) return [];
    Object.assign(entity,{fwOpenFaction:slot.faction,fwOpenSlot:slot.key});
    return [entity];
  });
}
function notify(ships,text) {
  for(const e of ships) e.session?.sendNotification?.("OnRemoteMessage","clientID",["CustomNotify",require("../_shared/serviceHelpers").buildDict([["notify",{type:"wstring",value:text}]])]);
}
function destroy(scene,entity,options={}) {
  const instance=dungeon().getInstance(entity.dungeonSiteInstanceID);
  const policy=getPolicy(instance);
  const npc=npcSlot(entity,instance,policy);
  if(!npc) return null;
  const state=instance.spawnState.fwOpen||{progress:0,killed:{}};
  const now=options.destructionNowMs??getWallclockNowMs();
  const slot=npc.key, defeated=state.defeated?.[slot]||0;
  if(defeated<policy.npcWaves && !(state.killed?.[slot]>now)) {
    const occupierID=policy.npcRespawnMsByRole
      ? require("./factionWarfareAuthority").getSystem(instance.solarSystemID)?.occupierID : null;
    const delay=model.npcReplacementDelay(policy,npc.faction,occupierID);
    save(instance,{...state,killed:{...state.killed,[slot]:now+delay},
      defeated:{...state.defeated,[slot]:defeated+1}});
  }
  return service().fwOpenPorts.remove(scene,entity,{terminalDestructionEffectID:1})||{success:true};
}
function cloakBlocked(scene,entity) {
  return dungeon().listActiveInstancesBySystem(scene.systemID,{full:true}).some(instance=>{
    const policy=getPolicy(instance);
    const center=policy?.roomKey?capturePoint(scene,instance,policy)?.position:instance.position;
    return policy&&center&&distance(entity.position,center)<=policy.radius&&!rewards.getReceipt(instance);
  });
}
function publishCapture(scene,instance,progress,active,now,completed=false) {
  const policy=getPolicy(instance);
  const points=service().listMaterializedUniverseSiteContentEntities(scene,{instanceID:instance.instanceID})
    .filter(entity=>entity.groupID===922);
  const lastCapturing=policy.factions[progress<0?0:1];
  const activeDirection=model.directionFor(active,policy);
  for(const point of points) {
    point.capturePoint={captureID:completed?"contested":active||"contested",lastIncident:(BigInt(Math.trunc(now))*10000n+116444736000000000n).toString(),
      points:(activeDirection?activeDirection*progress:Math.abs(progress))*100/policy.captureMs,
      captureTime:policy.captureMs/60000,lastCapturing:completed?active:lastCapturing};
  }
  if(points.length) scene.broadcastSlimItemChanges?.(points);
}
function finishVacatedSite(scene,instance,receipt,now) {
  if (scene && service().fwOpenPorts.occupied(scene,instance,instance.metadata.siteID)) {
    // The committed receipt owns the replacement timer. Suppress ordinary
    // expiry while players are still on the completed grid.
    if (instance.timers?.expiresAtMs > 0) {
      dungeon().setLifecycleState(instance.instanceID, instance.lifecycleState, {
        expiresAtMs: 0, nowMs: now, durable: true,
      });
    }
    return;
  }
  const expiresAtMs = receipt.replacementAtMs ?? undefined;
  dungeon().setLifecycleState(instance.instanceID,"completed",{
    lifecycleReason:expiresAtMs===undefined?"fw_capture_settled":model.DELAYED_REPLACEMENT_REASON,
    expiresAtMs,completedAtMs:now,nowMs:now,durable:true,
  });
  if(scene) service().fwOpenPorts.teardown(scene,instance);
}

function recoverVacatedSites(systemIDs,now) {
  const runtime = dungeon();
  const systems = systemIDs ?? require("./fwTerritoryCatalog").SYSTEM_IDS;
  for (const systemID of systems) {
    for (const summary of runtime.listActiveInstancesBySystem(systemID)) {
      if (!getPolicy(summary)) continue;
      const receipt = rewards.getReceipt(summary);
      if(!receipt) continue;
      const instance = runtime.getInstanceReadOnly(summary.instanceID);
      if (!instance) continue;
      const scene = service().fwOpenPorts.getLoadedScene(systemID);
      finishVacatedSite(scene, instance, receipt, now);
    }
  }
}

function tick(scene,instance,now) {
  const policy=getPolicy(instance);
  if(!policy) return;
  const root=scene.getEntityByID(instance.metadata.siteID);
  const point=capturePoint(scene,instance,policy);
  if(!root||!point) return;
  const committed=rewards.getReceipt(instance);
  if(committed) {
    rewards.settle(committed,[...scene.sessions.values()]);
    publishCapture(scene,instance,model.directionFor(committed.faction,policy)*policy.captureMs,committed.faction,now,true);
    if(!instance.spawnState.fwOpen?.completedAtMs) save(instance,{...instance.spawnState.fwOpen,completedAtMs:committed.completedAtMs});
    for(const npc of entities(scene,instance,policy)) service().fwOpenPorts.remove(scene,npc);
    ticks.delete(instance.instanceID);
    finishVacatedSite(scene,instance,committed,now);
    return;
  }
  let state=instance.spawnState.fwOpen||{progress:0,killed:{}};
  let npcs=entities(scene,instance,policy);
  for(const side of [...policy.factions].reverse()) for(let index=0;index<policy.npcCount;index++) {
    if(!policy.npcTypes[side]) continue;
    const key=`${side}:${index}`, deadline=state.killed?.[key]||0;
    const existing=npcs.find(e=>e.fwOpenSlot===key);
    if(deadline>now || state.defeated?.[key]>=policy.npcWaves) {if(existing) service().fwOpenPorts.remove(scene,existing);continue;}
    if(!existing) service().fwOpenPorts.npc(scene,instance,root,{key,faction:side,index,typeID:policy.npcTypes[side],
      sideOffset:-model.directionFor(side,policy),anchor:point.position,roomKey:policy.roomKey});
  }
  npcs=entities(scene,instance,policy);
  const ships=players(scene,instance,true,policy,point), sides=[...new Set(ships.map(faction))];
  const side=sides.length===1?sides[0]:0;
  const blocked=side&&npcs.some(e=>e.fwOpenFaction!==side&&distance(e.position,policy.roomKey?point.position:instance.position)<=policy.radius);
  const active=side&&!blocked?side:0;
  const previous=ticks.get(instance.instanceID);
  // Never count downtime, scene absence, or the interval before arrival/unblocking.
  const elapsed=previous&&previous.scene===scene&&previous.root===root&&previous.active===active&&now>=previous.now&&now-previous.now<=5000 ? now-previous.now:0;
  const progress=model.advance(state.progress,active,elapsed,policy);
  const finished=Boolean(active)&&model.directionFor(active,policy)*progress>=policy.captureMs;
  if(progress!==state.progress) {
    state={...state,progress};
    // Completion and its recipient snapshot are the same durable mutation.
    // Never persist a finished timer without its reward receipt.
    if(!finished) save(instance,state);
  }
  ticks.set(instance.instanceID,{now,active,scene,root});
  if(!finished) publishCapture(scene,instance,progress,active,now);
  if(finished) {
    const receipt=rewards.commit(instance,active,ships.map(e=>Number(e.session.characterID||e.session.charid)),now,policy);
    publishCapture(scene,instance,progress,active,now,true);
    rewards.settle(receipt,[...scene.sessions.values()]);
    save(instance,{...state,completedAtMs:receipt.completedAtMs});
    for(const ship of ships) {
      const participant=receipt.participants.find(entry=>entry.characterID===Number(ship.session.characterID||ship.session.charid));
      if(participant) notify([ship],policy.noRewards?`FW ${receipt.mode} complete.`:
        `FW ${receipt.mode} complete. ${participant.lp.toLocaleString()} militia LP received.`);
    }
    finishVacatedSite(scene,instance,receipt,now);
  }
}
module.exports={isSite,isOpen,isUngated,faction,players,hasPlayerPropulsion,npcPresentationOverrides,setRemainingTime,recoverVacatedSites,tick,destroy,cloakBlocked,_testing:{reset(){ticks.clear();}}};
