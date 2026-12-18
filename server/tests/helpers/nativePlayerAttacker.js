"use strict";

// Real headless player inventory, legal SDE fit, native target acquisition and
// native weapon cycle. No supplied hit, lock, health or LU authority.
const assert=require("node:assert/strict");
module.exports=function nativePlayerAttacker(t,w,{ tankFit = [] } = {}){
  const items=require("../../src/services/inventory/itemStore");
  const types=require("../../src/services/inventory/itemTypeRegistry");
  const {itemTypeIDByName}=require("../../src/space/npc/governance/doctrineAuthoring");
  const skills=require("../../src/services/skills/skillState");
  const characters=require("../../src/services/character/characterState");
  const fitting=require("../../src/services/fitting/liveFittingState");
  const owner=920000999;
  characters.writeCharacterRecord(owner,{characterID:owner,characterName:"Timing player",
    corporationID:1000035,securityStatus:0,locationID:w.scene.systemID});
  const learned=skills.grantCharacterSkillTypes(owner,skills.getPublishedSkillTypes().map(s=>s.typeID),5);
  assert.ok(learned.length>0,"real published player skill records are authored atMAX");
  const grant=(location,flag,name,quantity=1,options={})=>{
    const type=types.resolveItemByTypeID(itemTypeIDByName(name));
    const result=items.grantItemToOwnerLocation(owner,location,flag,type,quantity,options);
    assert.equal(result.success,true,result.errorMsg);
    return result.data.items[0];
  };
  const ship=grant(w.scene.systemID,0,"Rokh",1,{singleton:1});
  const gun=grant(ship.itemID,27,"125mm Railgun I",1,{singleton:1,moduleState:{online:true}});
  const ammo=grant(ship.itemID,27,"Antimatter Charge S",100);
  const legal=fitting.validateFitForShip(owner,ship,gun,27,[]);
  assert.equal(legal.success,true,legal.errorMsg);
  assert.equal(fitting.resolveFitOnlineState(owner,ship,gun,[]).online,true);
  const tank = tankFit.map(({ name, family, slot, active = false }) => ({
    item: grant(ship.itemID, fitting.SLOT_FAMILY_FLAGS[family][slot], name, 1,
      { singleton: 1, moduleState: { online: true } }), active }));
  const modules = [gun, ...tank.map(row => row.item)];
  for (const module of tank.length ? modules : []) {
    const others = modules.filter(other => other.itemID !== module.itemID);
    const fit = fitting.validateFitForShip(owner, ship, module, module.flagID, others);
    assert.equal(fit.success, true, fit.errorMsg);
    // Rigs carry no "online" effect, so resolveFitOnlineState answers { applies: false } for them;
    // only an online-gated module must prove it is powered.
    const online = fitting.resolveFitOnlineState(owner, ship, module, others);
    if (online.applies) assert.equal(online.online, true, online.reason);
  }
  items.setActiveShipForCharacter(owner,ship.itemID);
  const victim=w.scene.getEntityByID(w.miner.leadEntityID);
  const session={characterID:owner,corporationID:1000035,
    _space:{shipID:ship.itemID,systemID:w.scene.systemID},sendNotification(){}};
  const entity=w.space._testing.buildShipEntityForTesting(session,{...ship,modules,
    spaceState:{position:{...victim.position,x:victim.position.x+1500},mode:"STOP"}},w.scene.systemID);
  entity.session=session;
  w.scene.dynamicEntities.delete(w.player.itemID);
  w.scene.dynamicEntities.set(entity.itemID,entity);
  w.scene.sessions.set(owner,session);
  w.player=entity;
  w.tick();
  for (const row of tank.filter(row => row.active)) {
    const activation = w.scene.activateGenericModule(session, items.findItemById(row.item.itemID), null,
      { repeat: 100 });
    assert.equal(activation.success, true, activation.errorMsg);
  }
  assert.equal(w.nativeOrders.length,0,"there was no native defense before real player aggression");
  const requestedAt=w.clock.now,lock=w.scene.addTarget(session,victim.itemID);
  assert.equal(lock.success,true,lock.errorMsg);
  for(let i=0;i<90&&!w.scene.getTargetsForEntity(entity).includes(victim.itemID);i++)w.tick();
  assert.ok(w.scene.getTargetsForEntity(entity).includes(victim.itemID),"the player completes a real native lock");
  const lockedAt=w.clock.now,before=Number(victim.conditionState?.shieldCharge??1);
  const activation=w.scene.activateGenericModule(session,items.findItemById(gun.itemID),null,
    {targetID:victim.itemID,activationHint:"weapon",repeat:1});
  assert.equal(activation.success,true,activation.errorMsg);
  let realDamage=Number(victim.conditionState?.shieldCharge??1)<before;
  for(let i=0;i<10&&!realDamage;i++){
    const previous=Number(victim.conditionState?.shieldCharge??1);w.tick();
    if(Number(victim.conditionState?.shieldCharge??1)<previous)realDamage=true;
  }
  console.log("B21_REAL_PLAYER_ATTACK",JSON.stringify({shipID:ship.itemID,shipType:ship.typeID,
    gunID:gun.itemID,gunType:gun.typeID,ammoID:ammo.itemID,ammoType:ammo.typeID,
    requestedAt,lockedAt,atMs:w.clock.now,realDamage,skills:learned.length,tank:tank.map(r=>({typeID:r.item.typeID,flagID:r.item.flagID,active:r.active})),
    resource:fitting.buildShipResourceState(owner,items.findShipItemById(ship.itemID)),
    requests:w.weaponRequests.filter(r=>r.hullID===ship.itemID)}));
  assert.ok(realDamage,"the actual fitted player gun deals genuine damage to the employer");
  return {entity,victim,session,gun,ammo,requestedAt,lockedAt,realDamage};
};
