"use strict";
require("./helpers/testEnv")();
const actorNumber = require("./helpers/actorNumber");
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const reference = require("./helpers/referenceData");
const world = reference.linkWorldData();
const skip = world.available ? false : world.reason;
const T1 = 1_700_000_000_000;
let api, fresh, legacy;

// #598: the legacy-plan golden depends on the reference data the tree links, not
// only on the code. Record one golden per reference-data version, keyed by a
// fingerprint of the tables the plan reads: every tree linked to the same copy
// gets the same answer, and a copy nobody recorded fails saying so instead of
// drifting into a mystery hash.
const PLAN_REFERENCE_TABLES = ["solarSystems", "stargates", "stations", "npcOwnerDirectory"];
const PLAN_REFERENCE_GOLDENS = new Map([
  ["680c3e714d53745087244904370ffcceaf293ccf1515e1de5cb482d364afda82", {
    label: "SDE 3396210 / DatabaseCreator 2026-10-19 (261115.2-era copy; no npcOwnerDirectory)",
    registeredHQStationID: null,
    legacySHA256: "f0aa1ac0e5d118a3022a217f98405d57ef152f1d92de3735fe1903984747ced3",
  }],
  ["0ef8e782d50e1aa036125ac51d9fa44f76e35d2c4a0de4a2f5e73597e04de7f0", {
    label: "SDE 3720952 / DatabaseCreator 2026-11-27 (261126.2 copy)",
    registeredHQStationID: 60012211,
    legacySHA256: "7955512ee53db2545eb92c3c615a86af0c074f9aec1564d54067e5a8d5c6f435",
  }],
]);
function planReferenceFingerprint() {
  const hash = crypto.createHash("sha256");
  for (const table of PLAN_REFERENCE_TABLES) {
    const file = path.join(reference.LIVE_DATA_DIR, table, "data.json");
    hash.update(table + "\n");
    if (!fs.existsSync(file)) { hash.update("absent\n"); continue; }
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    // The `source` header carries the generation timestamp; only the rows are the plan's input.
    const rows = table === "npcOwnerDirectory"
      ? { corporationsByID: parsed.corporationsByID, charactersByID: parsed.charactersByID }
      : parsed[table];
    hash.update(JSON.stringify(rows));
    hash.update("\n");
  }
  return hash.digest("hex");
}
function plans() {
  if (!api) {
    api = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
      livingEconomyRuntime: { shouldHoldReplacementFlight:()=>false, getAllocationRetirementBlockers:()=>[] } });
    legacy = api.plan.buildPopulationPlan(5000,T1,{loreFleetRevision:0});
    fresh = api.plan.buildPopulationPlan(5000,T1,{loreFleetRevision:1,scoutRevision:1}); // the real genesis options
  }
  return {api,fresh,legacy};
}

test("real 5000-pilot genesis plan has exact faction hulls, police shares and one faction tackler per fighting wing", {skip}, () => {
  const {fresh,legacy}=plans();
  const lore=require("../src/space/npc/governance/loreFleetLadder");
  fs.writeFileSync(path.join((process.env.TMPDIR || require("os").tmpdir()),"legacy-population.json"),JSON.stringify(legacy));
  // Scout gap, old -> new: 5000+683 -> 5000+683+32 actors; report.scouts 0 -> 32 (one placed scout per two gangs of each pirate corporation).
  assert.equal(Object.keys(fresh.actors).length,5000+683+32,"5,000 plan pilots + 683 wing logistics pilots + 32 placed pirate scouts");
  assert.equal(fresh.loreFleetRevision,1);
  assert.equal(Object.hasOwn(legacy,"loreFleetRevision"),false);
  // #329 (5b6a55b9, 24eb1319) added home-guard routes and moved the first pirate police wing onto one.
  // b28: off-grid kills state (empty at genesis) joins the plan.
  // b30.4 (order 23/34), old cd081540... -> new: the legacy population's miner fits carry one Modulated Deep Core Strip Miner II (and the
  // competent tier moves civilian -> veteran band, Strip Miner I x2 -> deep core + Strip Miner I); INFERRED from the doctrine delta
  // (oreLoreDoctrines.js, multiRoleMiningDoctrineCatalog.js), the only genesis inputs b30.4 touched; hash passes on the b30.3 base.
  // Port 261126.2 (P2c-2): the NPC corporation rows come from stock's npcOwnerDirectory table; if the test world does not link it,
  // every registered HQ is null and the plan hash moves to 0472ed6a (lfbisect, 28 Nov). Archangels' registered HQ is 60012211.
  // Port 261126.2: pin moved b0cbd4e0... -> 7955512e... . The old pin PASSES on the 261115.2 reference data and FAILS on
  // 261126.2's (same code, same test; both runs 28 Nov, drive1 lu/p2b-work/lore-{old,new}.log). The plan differs in corporateTerritories,
  // roamingConflict, 374 of 5000 actors and 289 of 1559 flights = routes and home/operating systems. Stock data cause (diff of the
  // two reference tables): 4 new stargates (Ienakkamon-T-LIWS, Jufvitte-Renyn), Arzad -> Starkman and Ezzara changed faction
  // 500003 -> 500002, 7 low-sec systems' security -0.001, 1 new station (Starkman II). #598: both pins are kept, selected by the
  // linked copy's fingerprint (one golden per reference-data version); a third copy fails with "reference data differs".
  const fingerprint = planReferenceFingerprint();
  const golden = PLAN_REFERENCE_GOLDENS.get(fingerprint);
  assert.ok(golden, `reference data differs: fingerprint ${fingerprint} is not recorded in PLAN_REFERENCE_GOLDENS; record a golden for this copy (${reference.LIVE_DATA_DIR})`);
  assert.equal(legacy.corporateTerritories.corporations.find(c=>c.corporationID===1000124).registeredHQStationID,golden.registeredHQStationID,`registered HQ resolves from the NPC corporation rows (${golden.label})`);
  const legacySHA256 = crypto.createHash("sha256").update(JSON.stringify(legacy)).digest("hex");
  assert.equal(legacySHA256,golden.legacySHA256,`recorded legacy 5000 population with gun-hull drones and #329 pirate home guards (${golden.label})`);
  // Mutated plan must not match the pin for this copy:
  assert.notEqual(crypto.createHash("sha256").update(JSON.stringify({ ...legacy, populationSize: legacy.populationSize + 1 })).digest("hex"), golden.legacySHA256);
  // The 683 wing logistics pilots and the 32 scouts (actor number > 5000) are the only additions; the 5,000 plan pilots keep their roles.
  const added=a=>actorNumber(a.actorID)>5000;
  const roles = state => Object.values(state.actors).filter(a=>!added(a)).reduce((out,a)=>{
    const key=a.factionID+"/"+a.role;out[key]=(out[key]||0)+1;return out;
  },{});
  assert.deepEqual(roles(fresh),roles(legacy),"no role or faction population is added by the lore table");
  const canonicalNames = new Map(Object.values(require("../src/space/npc/ambientTraffic/livingUniverseAffiliations").FACTIONS)
    .map(faction => [faction.factionID, faction.factionName]));
  const counts=new Map();let checked=0,scouts=0;
  for (const actor of Object.values(fresh.actors)) {
    if (["hauler","shuttle","courier"].includes(actor.role)) continue;
    if (fresh.flights[actor.flightID]?.pirateRole==="scout") {scouts++;continue;}
    // Use the canonical registry's name, not the lore index's own ID map, so
    // a swapped numeric faction cannot make its census agree with itself.
    const cell=lore.resolveCell({faction:canonicalNames.get(actor.factionID),role:actor.loreFleetRole,
      subprofile:actor.loreFleetRole === "tackler" ? "one per wing" : actor.loreFleetSubprofile,tier:actor.skillTier});
    assert.ok(cell,actor.actorID+" canonical faction cell");
    assert.equal(cell.factionID,actor.factionID,"canonical numeric faction in the real census");
    const expected=lore.getDoctrine(cell.doctrineID);
    assert.ok(expected,actor.actorID+" "+actor.role+"/"+actor.subprofile);
    assert.equal(actor.doctrineID,expected.doctrineID,actor.actorID);
    assert.equal(actor.shipTypeID,expected.shipTypeID,actor.actorID);
    const key=[actor.factionID,actor.loreFleetRole,actor.loreFleetSubprofile,actor.skillTier,expected.hullName].join("|");
    counts.set(key,(counts.get(key)||0)+1);checked++;
  }
  assert.equal(scouts,32,"the placed pirate scouts are skipped by the wing census and counted here");
  assert.ok(checked>3000,"enough faction pilots for a broad real-plan census");
  for (const factionID of Object.keys(lore.FACTIONS).map(Number)) {
    const police=Object.values(fresh.actors).filter(a=>a.factionID===factionID&&a.role==="police"&&!added(a));
    for (const [subprofile,share] of Object.entries(require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy").LORE_POLICE_SHARES)) {
      const actual=police.filter(a=>a.subprofile===subprofile).length;
      assert.ok(Math.abs(actual-police.length*share/100)<=1,factionID+"/"+subprofile+": "+actual);
    }
  }
  let wings=0;
  for (const flight of Object.values(fresh.flights)) {
    const crew=flight.actorIDs.map(id=>fresh.actors[id]);
    if (flight.pirateRole==="scout" || !crew.some(a=>["escort","combat","police","highsec_pirate"].includes(a.role))) continue;
    assert.equal(crew.filter(a=>a.loreFleetRole==="tackler").length,1,flight.flightID);wings++;
  }
  const marauders=Object.values(fresh.actors).filter(actor=>["Golem","Vargur","Paladin","Kronos"].includes(lore.getDoctrine(actor.doctrineID)?.hullName)).length;
  assert.ok(marauders>0,"tier-stratified duties retain the approved Marauders under the original picker");
  const report={pilots:5000,checked,scouts,wings,marauders,counts:Object.fromEntries([...counts].sort()),
    legacySHA256,referenceFingerprint:fingerprint};
  fs.writeFileSync(path.join((process.env.TMPDIR || require("os").tmpdir()),"lore-genesis-census.json"),JSON.stringify(report,null,2));
});

test("the optional genesis revision survives state normalization and metadata serialization", {skip}, () => {
  const state=require("../src/space/npc/ambientTraffic/livingUniverseState");
  assert.equal(Object.hasOwn(state.buildDefaultState(),"loreFleetRevision"),false);
  assert.equal(Object.hasOwn(state._testing.normalizeState({}),"loreFleetRevision"),false);
  const normalized=state._testing.normalizeState({loreFleetRevision:1});
  assert.equal(normalized.loreFleetRevision,1);
  assert.equal(state._testing.buildMetaV2(normalized).loreFleetRevision,1);
});

function stockFixture() {
  const {api,fresh}=plans();
  const config=require("../src/config");config.livingUniverseCorporationStockGroundUnsuppliedPilots=true;
  const state=structuredClone(fresh);
  api._testing.setRuntimeStateForTest(state,T1);
  const actor=Object.values(state.actors).find(a=>a.factionID===500001&&a.role==="police"&&
    a.loreFleetRole!=="tackler"&&a.loreFleetSubprofile==="heavy_response"&&a.skillTier==="specialist");
  assert.ok(actor,"Caldari Marauder pilot in the actual plan");
  const primary=actor.doctrineID;
  const lore=require("../src/space/npc/governance/loreFleetLadder"),lower=lore.lowerDoctrineForActor(actor);
  const ledger=api.machines.getCorporationStockLedger();ledger.clear();ledger.factionAccess?.configure(state);
  const resolve=require("../src/space/npc/ambientTraffic/livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const catalog=require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const credit=(doctrine,token)=>{
    const candidate={...actor};
    require("../src/space/npc/governance/actorLoadout").assignDoctrine(candidate,doctrine,{profileID:catalog.getLoreProfileID(doctrine.doctrineID)});
    const fit=resolve(candidate);assert.ok(fit,doctrine.doctrineID);
    const result=ledger.deployments.credit({corporationID:actor.corporationID,stationID:actor.homeStationID,token,items:fit.items});
    assert.equal(result.success,true,"deliver the exact reviewed fit to the finite shelf");return result;
  };
  return {api,state,actor,primary: lore.getDoctrine(primary),lower,ledger,credit};
}

test("the real loss path reports the lower issued ship honestly and recovers only after the primary is built", {skip}, () => {
  const {api,actor,primary,lower,ledger,credit}=stockFixture();
  credit(primary,"initial-primary");
  assert.equal(api.machines.drawHullForActor(actor,primary.shipTypeID),"drawn");
  const lostToken=actor.stockReservationID;
  credit(lower,"built-lower");
  assert.equal(api.machines.issueReplacementHull(actor,primary.shipTypeID,T1),"fallback");
  assert.equal(actor.doctrineID,lower.doctrineID);
  assert.equal(actor.primaryDoctrineID,primary.doctrineID);
  assert.equal(ledger.deployments.getIssue(actor.corporationID,lostToken).status,"lost");
  assert.equal(ledger.deployments.getIssue(actor.corporationID,actor.stockReservationID).shipTypeID,lower.shipTypeID);
  const lowerToken=actor.stockReservationID;
  assert.equal(api.machines.recoverFromFallbackFit(actor,actor.homeStationID,T1+1),false);
  assert.equal(actor.doctrineID,lower.doctrineID);
  credit(primary,"rebuilt-primary");
  assert.equal(api.machines.recoverFromFallbackFit(actor,actor.homeStationID,T1+2),true);
  assert.equal(actor.doctrineID,primary.doctrineID);
  assert.equal(actor.shipTypeID,primary.shipTypeID);
  assert.equal(ledger.deployments.getIssue(actor.corporationID,lowerToken).status,"returned");
  assert.equal(api.machines.recoverFromFallbackFit(actor,actor.homeStationID,T1+3),false,"recovery replay is harmless");
});


test("every fighting wing follows the unchanged smallest/fastest pilot rule",{skip},()=>{
  const {fresh}=plans(),lore=require("../src/space/npc/governance/loreFleetLadder");
  const registry=require("../src/services/inventory/itemTypeRegistry");
  const {getTypeAttributeValue}=require("../src/services/fitting/liveFittingState");
  let checked=0;
  for(const flight of Object.values(fresh.flights)){
    if(flight.pirateRole==="scout")continue;
    const crew=flight.actorIDs.map(id=>fresh.actors[id]).filter(actor=>["escort","combat","police","highsec_pirate"].includes(actor.role))
      .filter(actor=>actorNumber(actor.actorID)<=5000); // the added wing logistics hull (number > 5000) is never the tackler
    if(!crew.length)continue;
    let best=null;
    for(const actor of crew){
      const primary=lore.resolveDoctrineForActor({...actor,loreFleetRole:actor.role});
      const mass=Number(registry.resolveItemByTypeID(primary.shipTypeID).mass);
      const speed=Number(getTypeAttributeValue(primary.shipTypeID,"maxVelocity"));
      if(!best||mass<best.mass||(mass===best.mass&&speed>best.speed))best={actor,mass,speed};
    }
    assert.equal(crew.find(actor=>actor.loreFleetRole==="tackler")?.actorID,best.actor.actorID,flight.flightID);
    checked++;
  }
  assert.ok(checked>800);
});
