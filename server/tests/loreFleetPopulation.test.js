"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict"), crypto = require("node:crypto");
const reference = require("./helpers/referenceData").linkReferenceData();
const skip = reference.available ? false : reference.reason;
const { createPopulationPasses } = require("../src/space/npc/ambientTraffic/livingUniversePopulationPasses");
const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
const STARTERS = { police: "jita_police_rookie_cormorant_v1", escort: "jita_escort_standard_merlin_v1",
  combat: "jita_combat_standard_merlin_v1", miner: "jita_miner_standard_venture_v1",
  mining_support: "jita_mining_support_porpoise_v2", manufacturer: "jita_manufacturer_standard_badger_v1",
  salvager: "jita_salvager_cormorant_v1", market_operator: "jita_market_operator_standard_tayra_v1",
  hauler: "jita_hauler_civilian_badger_v1", courier: "jita_courier_standard_badger_v1",
  shuttle: "jita_shuttle_civilian_empty_v1", highsec_pirate: "jita_pirate_standard_kestrel_v4" };
const seed = "lore-fixed-population-20261029";
const factions = [500001,500002,500003,500004,500010,500011,500012,500019,500020];
const races = [1,2,4,8,2,1,4,4,8];
const pirates = ["angels","guristas","blood","sanshas","serpentis"];

function fixture(lore = false) {
  const state = { actors: {}, flights: {} };
  if (lore) state.loreFleetRevision = 1;
  let serial = 0, wing = 0;
  function add(factionID, role, count, subprofile = "") {
    for (let i = 0; i < count; i += 3) {
      const flightID = "wing_" + (++wing);
      const flight = state.flights[flightID] = { flightID, family: role === "highsec_pirate" ? "pirate" : role, actorIDs: [] };
      for (let j = i; j < Math.min(count,i+3); j++) {
        const actorID = "pilot_" + String(++serial).padStart(5,"0");
        flight.actorIDs.push(actorID);
        state.actors[actorID] = { actorID, flightID, factionID, corporationID: 42, homeStationID: 100,
          raceID: races[factions.indexOf(factionID)], pirateFactionKey: pirates[factions.indexOf(factionID)-4] || "",
          role, subprofile, skillTier: "", doctrineID: STARTERS[role],
          profileID: catalog.getLivingProfileID(STARTERS[role]), shipTypeID: 603,
          equipmentBand: "standard", pilotSkills: [], droneBay: [], fallbackDoctrineID: null, fallbackTripsRemaining: 0 };
      }
    }
  }
  for (const factionID of factions) {
    for (const [role,count] of [["police",100],["escort",60],["combat",60],["mining_support",30],
      ["manufacturer",10],["salvager",1],["market_operator",1],["hauler",20],["courier",20],["shuttle",20]]) add(factionID,role,count);
    for (const subprofile of ["ore_miner","lowsec","ice_miner"]) add(factionID,"miner",30,subprofile);
    if (factionID > 500004) add(factionID,"highsec_pirate",36,"roamer");
    if (lore) add(factionID,"escort",100); // Ensure the lore census exercises over 4,000 matrix pilots.
  }
  add(500001,"hauler",5000-serial);
  assert.equal(Object.keys(state.actors).length,5000);
  return state;
}
function passes() { return createPopulationPasses({ resolveProfileID: catalog.getLivingProfileID, log: { info() {} } }); }
function run(state) { const p=passes();p.applyPopulationSkillTiers(state,seed);p.applyTierHullLadder(state);p.applyFallbackPilotSkills(state);return state; }

test("OFF population bytes match the fixed-seed pre-wiring population", { skip }, () => {
  const state = run(fixture());
  const hash = crypto.createHash("sha256").update(JSON.stringify(state)).digest("hex");
  // b30.4 (order 23 / item 34): upper-tier miners gain Deep Core Mining; nothing else moved.
  assert.equal(hash,"ebf29d413275f461ee0060b052e7c0af553876a90cfdf8d2dc8ec11fb03d5ccc");
});

test("5000-pilot census uses reviewed faction cells, fixed utilities, and exact police shares", { skip }, () => {
  const state = run(fixture(true));
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  let matched = 0;
  for (const actor of Object.values(state.actors)) {
    if (["hauler","courier","shuttle"].includes(actor.role)) continue;
    const doctrine = lore.resolveDoctrineForActor(actor);
    assert.ok(doctrine, actor.actorID + ": " + actor.role + "/" + actor.subprofile);
    assert.equal(actor.doctrineID, doctrine.doctrineID, actor.actorID);
    assert.equal(actor.shipTypeID, doctrine.shipTypeID, actor.actorID);
    assert.equal(actor.loreFleetRevision,1);
    if (["salvager","market_operator"].includes(actor.role)) assert.equal(actor.skillTier,"competent");
    matched++;
  }
  assert.ok(matched > 4000);
  for (const factionID of factions) {
    const police = Object.values(state.actors).filter(a=>a.factionID===factionID && a.role==="police");
    for (const [subprofile,expected] of [["anti_pirate_response",40],["ratter_security_patrol",25],["heavy_response",20],["escort",15]]) {
      assert.equal(police.filter(a=>a.subprofile===subprofile).length, expected, factionID+"/"+subprofile);
    }
  }
  for (const flight of Object.values(state.flights)) {
    const crew=flight.actorIDs.map(id=>state.actors[id]);
    if (!crew.some(a=>["escort","combat","police","highsec_pirate"].includes(a.role))) continue;
    assert.equal(crew.filter(a=>a.loreFleetRole==="tackler").length,1,flight.flightID);
  }
});

test("every reviewed doctrine has a legal generated profile and complete spawn loadout", { skip }, () => {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const data = require("../src/space/npc/npcData");
  const { validateGovernedNpcDefinition } = require("../src/space/npc/governance/npcDoctrineGovernance");
  for (const doctrine of lore.getDoctrines()) {
    const profile = data.getNpcProfile(catalog.getLoreProfileID(doctrine.doctrineID));
    assert.ok(profile,doctrine.doctrineID);
    const loadout = data.getNpcLoadout(profile.loadoutID);
    assert.ok(loadout,profile.loadoutID);
    const result = validateGovernedNpcDefinition({ profile, loadout });
    assert.equal(result.success,true,doctrine.doctrineID+": "+result.errorMsg);
    assert.equal(profile.shipTypeID,doctrine.shipTypeID);
    if(doctrine.fleetRole&&doctrine.doctrineID.startsWith("lore_"))assert.equal(loadout.governance.fleetRole,doctrine.fleetRole,"authored fleet job survives the generated loadout");
    if(doctrine.engagementRangeMeters)assert.equal(loadout.governance.engagementRangeMeters,doctrine.engagementRangeMeters,"tackler keeps its authored 5km fleet orbit");
  }
});

module.exports = { fixture, run };


test("a 5000-pilot matrix census actually flies all 443 cells, with police shares and faction tacklers", {skip},()=>{
  const lore=require("../src/space/npc/governance/loreFleetLadder");
  const policy=require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
  const state={actors:{},flights:{},loreFleetRevision:1};let pilot=0,wing=0;
  const add=(factionID,role,subprofile,tier,count)=>{
    for(let n=0;n<count;n+=3){
      const flightID="matrix-wing-"+(++wing),flight=state.flights[flightID]={flightID,family:role,actorIDs:[]};
      for(let index=n;index<Math.min(n+3,count);index++){
        const actorID="matrix-pilot-"+String(++pilot).padStart(5,"0");flight.actorIDs.push(actorID);
        state.actors[actorID]={actorID,flightID,factionID,role,subprofile,loreFleetRevision:1,loreFleetSubprofile:subprofile,skillTier:tier==="any"?"competent":tier,
          doctrineID:STARTERS[role],profileID:catalog.getLivingProfileID(STARTERS[role]),shipTypeID:603,
          equipmentBand:"standard",droneBay:[],pilotSkills:[]};
      }
    }
  };
  for(const factionID of factions)for(const cell of lore.listCells().filter(cell=>cell.factionID===factionID&&cell.role!=="tackler").sort((a,b)=>{
    if(a.role==="police"&&b.role==="police")return Object.keys(policy.LORE_POLICE_SHARES).indexOf(a.subprofile)-Object.keys(policy.LORE_POLICE_SHARES).indexOf(b.subprofile)||lore.TIERS.indexOf(a.tier)-lore.TIERS.indexOf(b.tier);
    return (a.role==="police"?-1:0)-(b.role==="police"?-1:0);
  })){
    const count=cell.role==="police"?policy.LORE_POLICE_SHARES[cell.subprofile]:
      ["salvager","market_operator","manufacturer"].includes(cell.role)?1:3;
    add(factionID,cell.role,cell.subprofile,cell.tier,count);
  }
  assert.ok(pilot<5000);add(500001,"hauler","","competent",5000-pilot);
  run(state);assert.equal(Object.keys(state.actors).length,5000);
  const census=new Map();
  for(const actor of Object.values(state.actors)){
    if(actor.role==="hauler")continue;
    const role=actor.loreFleetRole,subprofile=role==="tackler"?"one per wing":actor.loreFleetSubprofile;
    const cell=lore.resolveCell({factionID:actor.factionID,role,subprofile,tier:actor.skillTier});
    assert.ok(cell,actor.actorID);assert.equal(actor.doctrineID,cell.doctrineID);
    const key=[cell.faction,cell.role,cell.subprofile,cell.tier].join("|");census.set(key,(census.get(key)||0)+1);
  }
  assert.equal(census.size,443,"every matrix cell has an actual pilot after the population passes: "+lore.listCells().filter(cell=>!census.has([cell.faction,cell.role,cell.subprofile,cell.tier].join("|"))).map(cell=>[cell.faction,cell.role,cell.subprofile,cell.tier].join("/")).join(", "));
  for(const factionID of factions){
    const police=Object.values(state.actors).filter(actor=>actor.factionID===factionID&&actor.role==="police");
    assert.equal(police.length,400);
    for(const [subprofile,share]of Object.entries(policy.LORE_POLICE_SHARES))assert.equal(police.filter(actor=>actor.subprofile===subprofile).length,4*share);
  }
  require("node:fs").writeFileSync(require("node:path").join(require("node:os").tmpdir(),"lore-matrix-census.json"),JSON.stringify(Object.fromEntries([...census].sort()),null,2));
});

test("lore miners and mining support get the owner's fair 20/40/30/10 tier mix per faction", { skip }, () => {
  const mix = (state, factionID, role) => {
    const counts = { entry: 0, competent: 0, experienced: 0, specialist: 0 };
    for (const actor of Object.values(state.actors)) if (actor.factionID === factionID && actor.role === role) counts[actor.skillTier]++;
    return counts;
  };
  const lore = run(fixture(true));
  for (const factionID of factions) {
    assert.deepEqual(mix(lore, factionID, "miner"), { entry: 18, competent: 36, experienced: 27, specialist: 9 }, factionID + " miners");
    assert.deepEqual(mix(lore, factionID, "mining_support"), { entry: 6, competent: 12, experienced: 9, specialist: 3 }, factionID + " mining_support");
  }
});

test("tiers already held by lore pilots survive the fair-mix deal", { skip }, () => {
  const state = fixture(true);
  const held = Object.values(state.actors).filter(actor => actor.factionID === 500001 && actor.role === "miner").slice(0, 10);
  for (const actor of held) { actor.loreFleetRevision = 1; actor.skillTier = "specialist"; }
  run(state);
  for (const actor of held) assert.equal(actor.skillTier, "specialist");
  const miners = Object.values(state.actors).filter(actor => actor.factionID === 500001 && actor.role === "miner");
  assert.equal(miners.filter(actor => actor.skillTier === "specialist").length, 10);
});
