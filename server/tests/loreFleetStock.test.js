"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");
const loadout = require("../src/space/npc/governance/actorLoadout");

function fixture(role = "police") {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const actor = { actorID: "lore-pilot", flightID: "lore-wing", corporationID: 42, factionID: 500001,
    role, subprofile: role === "miner" ? "ore_miner" : "heavy_response", skillTier: "specialist", loreFleetRevision: 1,
    loreFleetSubprofile: role === "miner" ? "ore_miner" : "heavy_response", homeStationID: 100, stockGeneration: 0, stockDrawn: false };
  const primary = lore.resolveDoctrineForActor(actor);
  loadout.assignDoctrine(actor,primary,{ profileID: "profile:"+primary.doctrineID });
  const lower = lore.lowerDoctrineForActor(actor), rows = new Map();
  const ledger = { deployments: createDeploymentStock({ read: (key,fallback)=>rows.get(key)||fallback,
    write: (key,value)=>{rows.set(key,structuredClone(value));return true;} }) };
  // Real finite stock, with the hull and its modules. The fitting sweep separately
  // checks every complete spawn loadout; this resolver also refuses a mismatched hull.
  const resolveFit = candidate => {
    const fit = lore.getDoctrine(candidate.doctrineID);
    if (!fit || fit.shipTypeID!==candidate.shipTypeID) return null;
    return { items: [{typeID:fit.shipTypeID,quantity:1}, ...fit.modules.map(m=>({typeID:m.typeID,quantity:m.quantity||1}))] };
  };
  const supply = createDeploymentSupply({getLedger:()=>ledger,resolveFit,markActorDirty(){},
    getSkillTier:id=>lore.getDoctrine(id)?.skillTier||"",getActor:()=>actor});
  const credit = (doctrine,token)=>ledger.deployments.credit({corporationID:42,stationID:100,token,
    items:resolveFit({...actor,doctrineID:doctrine.doctrineID,shipTypeID:doctrine.shipTypeID}).items});
  return {lore,actor,primary,lower,ledger,supply,credit,rows};
}

test("missing top hull issues exactly the tier-below faction fit and keeps the earned primary", {skip}, () => {
  const {actor,primary,lower,ledger,supply,credit}=fixture();
  credit(lower,"built-lower");
  assert.equal(supply.draw(actor,primary.shipTypeID),"drawn");
  assert.equal(actor.shipTypeID,lower.shipTypeID);
  assert.equal(actor.doctrineID,lower.doctrineID);
  assert.equal(actor.primaryDoctrineID,primary.doctrineID);
  assert.equal(actor.primaryShipTypeID,primary.shipTypeID);
  assert.equal(actor.skillTier,"specialist");
  const issue=ledger.deployments.getIssue(42,actor.stockReservationID);
  assert.equal(issue.status,"issued");
  assert.equal(issue.shipTypeID,lower.shipTypeID);
  assert.equal(supply.draw(actor,lower.shipTypeID),"drawn","replay reuses the same issued package");
  assert.equal(Object.values(ledger.deployments.get(42).operations).filter(row=>row.status==="issued").length,1);
});

test("when neither hull is available, refusal restores every actor fit and primary field", {skip}, () => {
  const {actor,primary,supply}=fixture(),before=JSON.stringify(actor);
  assert.equal(supply.draw(actor,primary.shipTypeID),"refused");
  assert.equal(JSON.stringify(actor),before);
});

test("a held lower ship stays put until its primary can really be drawn", {skip}, () => {
  const {actor,primary,lower,ledger,supply,credit}=fixture();
  credit(lower,"built-lower");
  assert.equal(supply.draw(actor,primary.shipTypeID),"drawn");
  const fallbackToken=actor.stockReservationID,before=JSON.stringify(actor);
  assert.equal(supply.draw(actor,primary.shipTypeID),"refused");
  assert.equal(JSON.stringify(actor),before);
  credit(primary,"built-primary");
  assert.equal(supply.draw(actor,primary.shipTypeID),"drawn");
  assert.equal(ledger.deployments.returnFit({corporationID:42,token:fallbackToken,stationID:100}).success,true);
  assert.equal(loadout.restorePrimary(actor),true);
  assert.equal(actor.doctrineID,primary.doctrineID);
  assert.equal(actor.shipTypeID,primary.shipTypeID);
  assert.equal(ledger.deployments.getIssue(42,fallbackToken).status,"returned");
});


test("a lower miner's alternate fits follow its issued hull and retain the earned primary", {skip}, () => {
  const {actor,primary,lower,supply,credit}=fixture("miner");
  credit(lower,"built-lower-miner");
  assert.equal(supply.draw(actor,primary.shipTypeID),"drawn");
  assert.equal(actor.primaryDoctrineID,primary.doctrineID);
  for(const pointer of Object.values(actor.miningFits))assert.equal(pointer.shipTypeID,lower.shipTypeID);
  assert.equal(actor.miningProfile.resourceFamily,"ore");
});

test("an interrupted primary issue replays its reservation without drawing a second package", {skip}, () => {
  const {actor,primary,lower,ledger,supply,credit}=fixture();
  credit(primary,"built-primary");credit(lower,"built-lower");
  const issue=ledger.deployments.issue;
  ledger.deployments.issue=()=>({success:false,errorMsg:"TEST_WRITE_REFUSED"});
  assert.equal(supply.draw(actor,primary.shipTypeID),"refused");
  assert.equal(actor.doctrineID,primary.doctrineID);
  assert.equal(actor.primaryDoctrineID,undefined);
  const token=actor.actorID+":0:"+primary.doctrineID;
  assert.equal(ledger.deployments.getIssue(42,token).status,"reserved");
  ledger.deployments.issue=issue;
  assert.equal(supply.draw(actor,primary.shipTypeID),"drawn");
  assert.equal(ledger.deployments.getIssue(42,token).status,"issued");
  assert.equal(Object.values(ledger.deployments.get(42).operations).filter(row=>row.status==="issued").length,1);
});


test("loss while flying a gas alternate still draws the tier-below matrix hull",{skip},()=>{
  const {lore,actor,primary,lower,supply,credit}=fixture("miner");
  const gas=lore.getMiningFits(actor).gas;
  loadout.assignDoctrine(actor,gas,{profileID:"profile:"+gas.doctrineID});
  actor.miningFitRole="gas";
  credit(lower,"built-lower-for-gas-pilot");
  assert.equal(supply.draw(actor,primary.shipTypeID),"drawn");
  assert.equal(actor.shipTypeID,lower.shipTypeID);
  assert.equal(actor.primaryDoctrineID,gas.doctrineID);
});
