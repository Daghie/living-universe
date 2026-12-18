"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const referenceData = require("./helpers/referenceData");
const reference = referenceData.linkReferenceData();
const test = require("node:test");
const assert = require("node:assert/strict");
const { createFactionPilotProductionUsage } = require("../src/_secondary/factionPilotProductionUsage");
const actorLoadout = require("../src/space/npc/governance/actorLoadout");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const factions = [...new Set(employers.EMPLOYERS.map(e => e.factionID))];
function fixture() {
  return createFactionPilotProductionUsage({ getEmployer: employers.getEmployer,
    observeFit: actorLoadout.observeFit,
    resolveFit: actor => ({ shipTypeID: actor.shipTypeID, items: [
      { typeID: actor.shipTypeID, quantity: 1 }, { typeID: 200, quantity: 4 },
      ...(actor.droneBay || [])] }) });
}
function actorFor(factionID, id = String(factionID)) {
  return { actorID: id, ...employers.EMPLOYERS.find(e => e.factionID === factionID),
    role: "combat", profileID: "current", doctrineID: "current", shipTypeID: 100,
    droneBay: [{ typeID: 300, quantity: 2 }] };
}

test("all nine factions have separate bounded usage, and empty/unavailable differ", () => {
  const usage = fixture();
  assert.equal(usage.snapshot().state, "unavailable");
  usage.replacePopulation([]);
  assert.equal(usage.snapshot().state, "available");
  assert.equal(usage.snapshot().has(factions[0], 100), false);
  const actors = factions.map((id, index) => ({ ...actorFor(id), shipTypeID: 100 + index }));
  usage.replacePopulation(actors);
  for (const [index, actor] of actors.entries()) {
    assert.equal(usage.snapshot().has(actor.factionID, 100 + index), true);
    assert.equal(usage.snapshot().has(actor.factionID, 100 + (index + 1) % 9), false);
    assert.equal(usage.snapshot().has(actor.factionID, 300), true);
  }
  assert.equal(usage.snapshot().factions.length, 9);
  const saved = usage.snapshot();
  usage.dispose();
  assert.equal(saved.has(actors[0].factionID, 100), true, "published snapshots are immutable");
  assert.equal(usage.getWorkCounts().contributors, 0);
  assert.equal(usage.getWorkCounts().manifests, 0);
});

test("real doctrine writers refresh current/selected fallback/primary and revoke unused items", () => {
  const usage = fixture(), actor = actorFor(factions[0]);
  actor.fallbackDoctrineID = "unselected";
  usage.replacePopulation([actor]);
  assert.equal(usage.snapshot().has(actor.factionID, 900), false);
  actorLoadout.assignDoctrine(actor, { doctrineID: "changed", shipTypeID: 400,
    droneBay: [{ typeID: 500, quantity: 1 }] }, { profileID: "changed" });
  assert.equal(usage.snapshot().has(actor.factionID, 100), false);
  assert.equal(usage.snapshot().has(actor.factionID, 500), true);
  actorLoadout.swapToFallback(actor, { doctrineID: "selected", shipTypeID: 600,
    droneBay: [{ typeID: 700, quantity: 1 }] }, { profileID: "selected", tripCount: 2 });
  assert.equal(usage.snapshot().has(actor.factionID, 600), true);
  assert.equal(usage.snapshot().has(actor.factionID, 400), true, "primary still required during fallback");
  actorLoadout.restorePrimary(actor);
  assert.equal(usage.snapshot().has(actor.factionID, 600), false);
  assert.equal(usage.snapshot().has(actor.factionID, 400), true);
  actor.droneBay[0].typeID = 800;
  usage.updateActor(actor);
  assert.equal(usage.snapshot().has(actor.factionID, 500), false);
  assert.equal(usage.snapshot().has(actor.factionID, 800), true);
  const nextEmployer = employers.EMPLOYERS.find(e => e.factionID === factions[1]);
  const oldFaction = actor.factionID;
  Object.assign(actor, nextEmployer);
  usage.updateActor(actor);
  assert.equal(usage.snapshot().has(oldFaction, 400), false);
  assert.equal(usage.snapshot().has(actor.factionID, 400), true);
  usage.removeActor(actor.actorID);
  assert.equal(usage.snapshot().has(actor.factionID, 400), false);
  actorLoadout.restorePrimary(actor);
  assert.equal(usage.snapshot().contributors, 0);
});

test("wrong ownership and corrupt manifests grant nothing", () => {
  const usage = fixture(), actor = actorFor(factions[0]);
  actor.factionID = factions[1];
  usage.replacePopulation([actor]);
  assert.equal(usage.snapshot().has(factions[0], 100), false);
  actor.factionID = factions[0]; actor.droneBay[0].quantity = -1;
  usage.updateActor(actor);
  assert.equal(usage.snapshot().has(actor.factionID, 100), false);
  usage.replacePopulation([actorFor(factions[0])]);
  assert.equal(usage.snapshot().has(factions[0], 100), true);
});

test("waiting-state changes invalidate Monitor evidence without rebuilding production permissions", () => {
  const usage = fixture(), actor = actorFor(factions[0]);
  usage.replacePopulation([actor]);
  const snapshot = usage.snapshot(), before = usage.getWorkCounts(), revision = usage.getReplacementRevision();
  actor.awaitingStockShipTypeID = 100;
  assert.equal(usage.updateActor(actor), false);
  assert.notEqual(usage.getReplacementRevision(), revision);
  assert.equal(usage.snapshot(), snapshot);
  assert.equal(usage.getWorkCounts().manifestsBuilt, before.manifestsBuilt);
  assert.equal(usage.getWorkCounts().populationRowsRead, before.populationRowsRead);
  // #321: Shortfalls counts down the recovery and ship-fetch clocks, so their changes refresh it too.
  for (const change of [() => { actor.capsuleerRecovery = { phase: "home", readyAtMs: 5 }; },
    () => { actor.capsuleerRecovery.phase = "boarding"; }, () => { actor.awaitingStockSinceMs = 9; },
    () => { actor.fetchBlocked = "NO_SURPLUS_FIT_IN_FACTION"; }, () => { actor.fetch = { phase: "outbound" }; }]) {
    const prior = usage.getReplacementRevision();
    change(); usage.updateActor(actor);
    assert.notEqual(usage.getReplacementRevision(), prior);
  }
  assert.equal(usage.snapshot(), snapshot, "still no production-permission rebuild");
});

// Fast lane: the rule reads only the static race and pirate-hull tables, so CI
// asserts it without reference data. The named world-lane case below proves the
// item names still resolve to these tables.
test("production-rule matrix from the static race and pirate-hull tables", () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const amarr = 500003, caldari = catalog.GOODS.filter(good => catalog.getProductRaceID(good) === 1 &&
    !catalog.getPirateFactionID(good));
  assert.ok(caldari.length >= 4);
  const [used, unused] = [caldari.slice(0, 3), caldari.slice(3)];
  const native = catalog.GOODS.find(good => catalog.getProductRaceID(good) === 4 && !catalog.getPirateFactionID(good));
  const allowed = new Set(used.map(good => good.typeID));
  const pilotProductionUsage = { state: "available", has: (factionID, typeID) => factionID === amarr && allowed.has(typeID) };
  for (const hubTier of ["local", "regional"]) {
    const station = { raceID: 4, factionID: amarr, factionResourceAccess: true, hubTier, pilotProductionUsage };
    const nativeFactor = hubTier === "local" ? 1.5 : 2.25;
    for (const good of used) {
      assert.equal(catalog.getProductProductionFactor(station, good), nativeFactor, `used ${good.name}`);
      assert.equal(catalog.getProductProductionFactor({ ...station, factionResourceAccess: false }, good), 0,
        "a non-faction station gains nothing from faction pilots");
      assert.equal(catalog.getProductProductionFactor({ ...station, factionID: 500001 }, good), 0,
        "another faction's pilots do not extend this faction");
      assert.equal(catalog.getProductProductionFactor({ ...station, pilotProductionUsage: { ...pilotProductionUsage,
        state: "unavailable" } }, good), 0, "unavailable usage grants nothing");
    }
    for (const good of unused) assert.equal(catalog.getProductProductionFactor(station, good), 0, `unused ${good.name}`);
    assert.equal(catalog.getProductProductionFactor({ ...station, pilotProductionUsage: null }, native), nativeFactor);
  }
  const everything = { state: "available", has: () => true };
  for (const [typeID, pirateFactionID] of Object.entries(catalog.PIRATE_FACTION_BY_HULL_TYPE_ID)) {
    const hull = catalog.getGood(Number(typeID)) || { typeID: Number(typeID) };
    for (const factionID of [amarr, ...new Set(Object.values(catalog.PIRATE_FACTION_BY_HULL_TYPE_ID))]
      .filter(id => id !== pirateFactionID)) {
      assert.equal(catalog.getProductProductionFactor({ factionResourceAccess: true, factionID, raceID: 4,
        security: -0.5, pilotProductionUsage: everything }, hull), 0, `${factionID} cannot build ${typeID}`);
    }
    assert.ok(catalog.getProductProductionFactor({ factionResourceAccess: true, factionID: pirateFactionID,
      security: -0.5, pilotProductionUsage: everything }, hull) > 0, `${pirateFactionID} still builds ${typeID}`);
  }
});

test("used foreign equipment has exactly the native factor; public, unused and foreign pirate hull rules stay in place", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const goods = ["Kestrel", "Scourge Light Missile", "Light Missile Launcher I", "Large Shield Extender I"]
    .map(name => catalog.getGood(itemTypeIDByName(name)));
  const allowed = new Set(goods.map(good => good.typeID));
  const pilotProductionUsage = { state: "available", has: (factionID, typeID) => factionID === 500003 && allowed.has(typeID) };
  for (const hubTier of ["local", "regional"]) for (const good of goods) {
    const station = { raceID: 4, factionID: 500003, factionResourceAccess: true, hubTier, pilotProductionUsage };
    assert.equal(catalog.getProductProductionFactor(station, good), hubTier === "local" ? 1.5 : 2.25);
    assert.equal(catalog.getProductProductionFactor(station, good), catalog.getProductProductionFactor({
      ...station, pilotProductionUsage: null, raceID: catalog.getProductRaceID(good) }, good));
    assert.equal(catalog.getProductProductionFactor({ ...station, factionResourceAccess: false }, good), 0);
    assert.equal(catalog.getProductProductionFactor({ ...station, pilotProductionUsage: null }, good), 0);
  }
  const pirate = catalog.GOODS.find(good => catalog.getPirateFactionID(good) > 0);
  assert.ok(pirate);
  assert.equal(catalog.getProductProductionFactor({ factionResourceAccess: true, factionID: 500003, security: -0.5,
    pilotProductionUsage: { state: "available", has: () => true } }, pirate), 0);
});

test("5,000 pilots share manifests; unchanged production reads and dirty movement do no roster/fit rebuild", () => {
  const usage = fixture();
  const actors = Array.from({ length: 5000 }, (_, i) => actorFor(factions[i % 9], `a-${i}`));
  usage.replacePopulation(actors);
  const before = usage.getWorkCounts(), snapshot = usage.snapshot();
  assert.equal(before.populationRowsRead, 5000);
  assert.equal(before.manifestsBuilt, 1);
  for (let pulse = 0; pulse < 20; pulse++) {
    for (const actor of actors) { actor.currentSystemID = pulse; usage.updateActor(actor); }
    for (let station = 0; station < 100; station++) for (let typeID = 1; typeID <= 400; typeID++) {
      assert.equal(usage.snapshot(), snapshot);
      snapshot.has(factions[station % 9], typeID);
    }
  }
  const after = usage.getWorkCounts();
  assert.equal(after.populationRowsRead, before.populationRowsRead);
  assert.equal(after.populationBuilds, 1);
  assert.equal(after.manifestsBuilt, before.manifestsBuilt);
  assert.equal(after.manifests, 1);
  const replacement = { ...actors[0], shipTypeID: 900 };
  usage.updateActor(replacement);
  assert.equal(usage.snapshot().has(replacement.factionID, 900), true);
  usage.removeActor(replacement.actorID);
  assert.equal(usage.snapshot().has(replacement.factionID, 900), false);
  assert.equal(usage.getWorkCounts().manifests, 1);
});

test("5,000 pilots: an identical-fit re-draw keeps the snapshot and every economy cache downstream of it", () => {
  const usage = fixture();
  const actors = Array.from({ length: 5000 }, (_, i) => actorFor(factions[i % 9], `a-${i}`));
  usage.replacePopulation(actors);
  const economy = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime();
  const now = 1700000000000;
  economy._testing.setRuntimeStateForTest(require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState(), now);
  const state = economy._testing.getRuntimeState();
  economy.syncPilotProductionUsage(usage.snapshot());
  state.lastPulseAtMs = now;
  const snapshot = usage.snapshot(), before = usage.getWorkCounts();
  const projection = economy.getIndustrySourceRevision(now).economy, replacement = usage.getReplacementRevision();
  // What draw()/lose() in livingDeploymentSupply change, followed by markActorDirty.
  for (const [generation, actor] of actors.slice(0, 50).entries()) {
    Object.assign(actor, { stockReservationID: `${actor.actorID}:${generation + 1}:fit`, stockDrawn: true,
      stockGeneration: generation + 1, losses: 1 });
    usage.updateActor(actor);
    actor.stockDrawn = false; usage.updateActor(actor);
    actor.stockDrawn = true; usage.updateActor(actor);
    assert.equal(usage.snapshot(), snapshot, "a re-draw of the same fit grants and revokes nothing");
    economy.syncPilotProductionUsage(usage.snapshot());
  }
  assert.equal(usage.snapshot().revision, snapshot.revision);
  assert.notEqual(usage.getReplacementRevision(), replacement, "Monitor still sees the waiting-state change");
  assert.equal(usage.getWorkCounts().manifestsBuilt, before.manifestsBuilt);
  assert.equal(economy.getIndustrySourceRevision(now).economy, projection, "industry projection kept");
  assert.equal(state.lastPulseAtMs, now, "no back-to-back pulse and no cleared route opportunities");
  // A real grant still reaches the economy, but not under a running pulse.
  const granted = { ...actors[0], actorID: "granted", shipTypeID: 900 };
  usage.updateActor(granted);
  assert.notEqual(usage.snapshot(), snapshot);
  economy._testing.setPulseActiveForTest(true);
  economy.syncPilotProductionUsage(usage.snapshot());
  assert.equal(economy.getIndustrySourceRevision(now).economy, projection, "mid-pulse grant waits");
  assert.equal(state.lastPulseAtMs, now);
  economy._testing.setPulseActiveForTest(false);
  economy.syncPilotProductionUsage(usage.snapshot());
  assert.notEqual(economy.getIndustrySourceRevision(now).economy, projection, "applied once the pulse is over");
  assert.equal(economy.getIndustrySourceRevision(now).pilotProductionUsage, usage.snapshot().revision);
  assert.equal(state.lastPulseAtMs, 0);
  // Revoking the last contributor publishes again; re-adding the same pair inside
  // one update (release then re-grant) does not.
  const granting = usage.snapshot();
  Object.assign(granted, { stockGeneration: 9 }); usage.updateActor(granted);
  assert.equal(usage.snapshot(), granting);
  usage.removeActor("granted");
  assert.equal(usage.snapshot().has(granted.factionID, 900), false);
  assert.notEqual(usage.snapshot().revision, granting.revision);
});

const world = referenceData.linkWorldData();
test("fresh 1,000/5,000 and saved rosters manufacture every unchanged selected fit at home", {
  skip: world.available ? false : world.reason,
}, () => {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const catalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  const industry = require("../src/space/npc/ambientTraffic/livingEconomyIndustry");
  const { createDeploymentFitResolver } = require("../src/space/npc/ambientTraffic/livingDeploymentFits");
  const resolveFit = createDeploymentFitResolver(require("../src/space/npc/npcData"));
  for (const size of [1000, 5000]) {
    const runtime = createLivingUniverseRuntime();
    const state = runtime.plan.buildPopulationPlan(size, 1700000000000);
    runtime._testing.setRuntimeStateForTest(state);
    const original = JSON.stringify(state.actors);
    const usage = runtime.inspect.getPilotProductionUsage();
    assert.equal(usage.contributors, size);
    for (const actor of Object.values(state.actors)) {
      const fit = resolveFit(actor);
      assert.ok(fit, `${actor.actorID} has its existing validated fit`);
      const station = { factionResourceAccess: true, factionID: actor.factionID,
        raceID: actor.raceID, security: actor.factionID >= 500010 ? -0.5 : 0.8,
        hubTier: "local", pilotProductionUsage: usage };
      for (const item of fit.items) {
        const good = catalog.getGood(item.typeID);
        assert.ok(good, String(item.typeID));
        assert.ok(industry.getRecipe(good, actor.corporationID), good.name);
        assert.ok(catalog.getProductProductionFactor(station, good) > 0, `${actor.factionID}: ${good.name}`);
      }
    }
    assert.equal(JSON.stringify(state.actors), original, "permissions do not change fits/identity/stock");
    const restarted = createLivingUniverseRuntime();
    restarted._testing.setRuntimeStateForTest(JSON.parse(JSON.stringify(state)));
    assert.deepEqual(restarted.inspect.getPilotProductionUsage().factions, usage.factions);
  }
});
