"use strict";
require("./helpers/testEnv")();
const test=require("node:test"),assert=require("node:assert/strict");
const reference=require("./helpers/referenceData").linkReferenceData();
const skip=reference.available?false:reference.reason;
const miningGear = module => /^(?:Miner |Strip Miner |Modulated Strip Miner |Modulated Deep Core Strip Miner |Ice Harvester |Gas Cloud (?:Scoop|Harvester) |Mining Laser Upgrade |Ice Harvester Upgrade )/.test(module.name);
function actors() {
  const lore=require("../src/space/npc/governance/loreFleetLadder");
  return lore.listCells().filter(cell=>cell.factionID===500001&&["miner","mining_support"].includes(cell.role)).map(cell=>({
    actorID:cell.doctrineID,role:cell.role,loreFleetRole:cell.role,loreFleetRevision:1,loreFleetSubprofile:cell.subprofile,
    factionID:cell.factionID,skillTier:cell.tier,doctrineID:cell.doctrineID,shipTypeID:lore.getDoctrine(cell.doctrineID).shipTypeID }));
}

test("every lore miner keeps its matrix hull for ore, ice and gas; Ventures refuse ice",{skip},()=>{
  const lore=require("../src/space/npc/governance/loreFleetLadder");
  const before=JSON.stringify(lore.getDoctrines());
  const {validateDoctrine}=require("../src/space/npc/governance/npcDoctrineGovernance");
  const {STRICT_VALIDATION_OPTIONS}=require("../src/space/npc/governance/doctrineAuthoring");
  for(const actor of actors()) {
    const primary=lore.getDoctrine(actor.doctrineID);
    const fits=actor.role==="miner"?lore.getMiningFits(actor,actor.skillTier):lore.getMiningSupportFits(actor);
    assert.ok(fits.ore);assert.ok(fits.gas);
    if(primary.hullName==="Venture") assert.equal(fits.ice,undefined);
    else assert.ok(fits.ice);
    for(const [family,fit]of Object.entries(fits)) {
      assert.equal(fit.shipTypeID,primary.shipTypeID,actor.doctrineID+"/"+family);
      assert.equal(fit.skillTier,primary.skillTier);
      const {classifyModuleType}=require("../src/space/npc/governance/npcDoctrineGovernance");
      for(const module of fit.modules.filter(miningGear)) {
        // b30.4 (owner item 34): the competent tier's one T2 module is its Modulated Deep Core Strip Miner II.
        const deepCore = module.name === "Modulated Deep Core Strip Miner II" && actor.skillTier !== "entry";
        assert.equal(classifyModuleType(module.typeID).techTwo,deepCore||["experienced","specialist"].includes(actor.skillTier),module.name+" retains the tier's module grade");
      }
      assert.deepEqual(fit.modules.filter(m=>!miningGear(m)),primary.modules.filter(m=>!miningGear(m)),"tank, rigs and non-mining equipment stay exact");
      if(actor.role === "miner") {
        const kind = family === "ice" ? /^Ice Harvester (?:I|II)$/ : family === "gas" ? /^Gas Cloud (?:Scoop|Harvester) (?:I|II)$/ : /^(?:Miner|Strip Miner|Modulated Strip Miner|Modulated Deep Core Strip Miner) (?:I|II)$/;
        assert.equal(fit.modules.filter(module => kind.test(module.name)).reduce((sum,module)=>sum+module.quantity,0),2,fit.doctrineID+" keeps two harvesters");
      }
      assert.deepEqual(fit.droneBay,primary.droneBay);
      if(actor.role==="mining_support")assert.deepEqual(fit.charges,primary.charges,"unchanged foreman burst charges");
      assert.equal(validateDoctrine(fit,STRICT_VALIDATION_OPTIONS).success,true,fit.doctrineID);
    }
  }
  assert.equal(JSON.stringify(lore.getDoctrines()),before,"all 200 accepted primaries remain byte-identical");
});

test("lore mining metadata refresh preserves primary hull and widens skills for its legal alternates",{skip},()=>{
  const lore=require("../src/space/npc/governance/loreFleetLadder");
  const loadout=require("../src/space/npc/governance/actorLoadout");
  const {mergePilotSkillLists}=require("../src/space/npc/governance/doctrineFallbacks");
  const metadata=require("../src/_secondary/multiRoleMiningFits").createMiningFitMetadata({
    getFits:(tier,actor)=>lore.getMiningFits(actor,tier),getSupportFits:(id,actor)=>lore.getMiningSupportFits(actor),
    profileID:id=>"profile:"+id,assignDoctrine:loadout.assignDoctrine,mergeSkills:mergePilotSkillLists });
  for(const actor of actors()) {
    const primary=lore.getDoctrine(actor.doctrineID);
    loadout.assignDoctrine(actor,primary,{profileID:"profile:"+primary.doctrineID});
    const before=actor.doctrineID;
    metadata.configure(actor,{newPilot:true});
    assert.equal(actor.doctrineID,before,"new-pilot metadata must retain the chosen matrix resource fit");
    for(const pointer of Object.values(actor.miningFits)) assert.equal(pointer.shipTypeID,actor.shipTypeID);
    const snapshot=JSON.stringify(actor);
    assert.equal(metadata.configure(actor),false,"warm refresh is stable");
    assert.equal(JSON.stringify(actor),snapshot);
  }
});

test("new harvesting items have manufacturing and T2 invention sources",{skip:skip||require("./helpers/referenceData").requireTables(["industryBlueprints"])},()=>{
  const {readStaticTable}=require("../src/services/_shared/referenceData");
  const definitions=readStaticTable("industryBlueprints").blueprintDefinitions;
  const manufacture=new Map(),invented=new Set();
  for(const bp of definitions) {
    for(const item of bp.activities?.manufacturing?.products||[])manufacture.set(item.typeID,bp);
    if(bp.activities?.manufacturing)for(const item of bp.activities?.invention?.products||[])invented.add(item.typeID);
  }
  const lore=require("../src/space/npc/governance/loreFleetLadder");
  const {classifyModuleType}=require("../src/space/npc/governance/npcDoctrineGovernance");
  for(const doctrine of lore.getAlternateDoctrines())for(const module of doctrine.modules.filter(miningGear)) {
    const bp=manufacture.get(module.typeID);assert.ok(bp,module.name);
    if(classifyModuleType(module.typeID).techTwo)assert.ok(invented.has(bp.blueprintTypeID),module.name+" invention");
  }
});

test("every alternate mining module, charge and drone has a factory catalog good",{skip},()=>{
  const factory=new Set(require("../src/space/npc/ambientTraffic/factionProductionGoods.json").map(item=>item.typeID));
  const lore=require("../src/space/npc/governance/loreFleetLadder");
  const missing=new Set();
  for(const doctrine of lore.getAlternateDoctrines())for(const item of [...doctrine.modules,...doctrine.charges,...doctrine.droneBay]) {
    if(!factory.has(item.typeID))missing.add(doctrine.doctrineID+": "+item.name);
  }
  assert.deepEqual([...missing].sort(),[],"all alternate fit items must be rebuildable");
});
