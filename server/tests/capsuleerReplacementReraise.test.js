"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/livingWorld");
const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
const { createDeploymentStock } = require("../src/space/npc/ambientTraffic/livingDeploymentStock");
const { createDeploymentSupply } = require("../src/space/npc/ambientTraffic/livingDeploymentSupply");

// Queue row 86a: a pilot whose boarding keeps finding no finite fit re-raises the
// replacement demand its loss created, once per configured interval, and only when
// its loss has no live demand. The economy here is a stand-in that keeps the
// demand identity map of the real one (encounterID|actorID), so "one demand per
// loss" is observable without the whole economy running.

const FIT = [{ typeID: 50, quantity: 1 }];
const LOSS_ID = "loss-86a";
const HOUR_MS = 3_600_000;

function fixture(options = {}) {
  const rows = {}, calls = { demands: [], log: [] }, demands = new Map();
  let serial = 0, state = null;
  // A migrated pilot lost its ship before the migration boot: that loss already
  // owns a demand under its old encounter id, not the synthetic migration row's.
  if (options.migration) demands.set("enc-old|a", { demandID: "LER-OLD", status: "pending" });
  const economy = {
    registerReplacementLoss(details) {
      calls.demands.push(structuredClone(details));
      const ids = [];
      for (const victim of details.victims || []) {
        const identity = `${details.encounterID}|${victim.actorID}`;
        const found = demands.get(identity);
        if (found) { ids.push(found.demandID); continue; }
        // A package rejected at creation: metrics and an event, no demand row.
        if (options.rejectFirst && calls.demands.length === 1) continue;
        const demandID = `LER-${String(++serial).padStart(8, "0")}`;
        demands.set(identity, { demandID, status: "pending" });
        ids.push(demandID);
      }
      return ids;
    },
    replacementDemandForLoss(encounterID, actorID) {
      return demands.get(`${encounterID}|${actorID}`) || null;
    },
    notifyCapsuleerCargoLoss: () => true, registerSalvageOpportunity() {},
  };
  const stockRows = new Map();
  const deployments = createDeploymentStock({ read: (key, fallback) => stockRows.get(key) || fallback,
    write: (key, row) => { stockRows.set(key, structuredClone(row)); return true; } });
  const supply = createDeploymentSupply({ getLedger: () => ({ deployments }), markActorDirty() {},
    getSkillTier: () => "", resolveFit: () => ({ items: FIT }) });
  const config = { ...require("../src/config"), livingUniverseCorporationStockEnabled: true,
    ...(options.config || {}) };
  const actor = world.actor("a", { role: "escort", flightID: "f", corporationID: 999,
    pilot: { characterID: 42 }, doctrineID: "fixture", profileID: "fixture", shipTypeID: 50,
    primaryShipTypeID: 50, homeStationID: 100, homeSystemID: 1, currentSystemID: 3,
    stockGeneration: 0, stockDrawn: false, stockReservationID: null, losses: 0,
    // An adopted pilot is grounded at its clone home, still awaiting a hull.
    ...(options.migration ? { currentSystemID: 1, stockGeneration: 1, losses: 1, awaitingStockShipTypeID: 50 } : {}) });
  const flight = world.flight("f", [actor], { family: "patrol", routeID: "r", homeStationID: 100,
    homeSystemID: 1, currentSystemID: 3, phase: "virtual_transit", entityIDs: [],
    ...(options.migration ? { currentSystemID: 1, phase: "docked", replacementDemandIDs: ["LER-OLD"] } : {}) });
  // One runtime per call. The first call creates the world state; later calls
  // (restarts) install that same state in a fresh runtime, as a reload does.
  function make() {
    const api = createLivingUniverseRuntime({ config,
      log: { info: line => calls.log.push(["INFO", line]), warn: line => calls.log.push(["WARN", line]), debug() {} },
      spaceRuntime: { scenes: new Map() },
      npcData: { getNpcProfile: () => ({ profileID: "fixture", shipTypeID: 50, combatStrength: 1 }),
        getNpcLoadout: () => ({ modules: [], cargo: [] }) },
      deploymentSupply: supply, corporationStockLedger: { deployments },
      livingStateStore: { writeState: () => ({ success: true }), flushDurably: () => ({ success: true }) },
      worldData: { ...require("../src/space/worldData"),
        getStationByID: id => id === 100 ? { stationID: 100, solarSystemID: 1 } : null,
        getSolarSystemByID: () => ({ security: 0.8 }), getStaticSceneForSystem: () => [], getStargatesForSystem: () => [] },
      capsuleerStorage: { list: collection => structuredClone(rows[collection] || {}),
        put(collection, id, row) { (rows[collection] ||= {})[id] = structuredClone(row); return structuredClone(row); } },
      livingEconomyRuntime: economy });
    if (state) { api._testing.setRuntimeStateForTest(state, 1000); return api; }
    state = world.installUniverse({ runtime: api, actors: [actor], flights: [flight] }).state;
    // A migrated pilot is already grounded with no hull, so it needs no genesis fit.
    if (options.migration) return api;
    // The pilot's original fit is issued before the loss, so the loss settles a
    // real reservation and the home shelf is empty afterwards: boarding waits.
    deployments.credit({ corporationID: 999, stationID: 100, token: "fixture-genesis", items: FIT });
    deployments.reserve({ corporationID: 999, stationID: 100, token: "a:0:fixture", actorID: "a",
      shipTypeID: 50, items: FIT });
    deployments.issue({ corporationID: 999, token: "a:0:fixture", nowMs: 500 });
    actor.stockDrawn = true; actor.stockReservationID = "a:0:fixture"; actor.stockBaseStationID = 100;
    return api;
  }
  return { actor, flight, calls, demands, deployments, make, rows };
}

const reraiseLogs = calls => calls.log.filter(([, line]) => line.includes("event=replacement_reraise"));

test("a pilot waiting past the interval gets one replacement demand, and a restart adds none", () => {
  const f = fixture({ rejectFirst: true });
  const api = f.make();
  api.capsuleers.lose(f.actor, "physical", { lossID: LOSS_ID, entityID: 7, nowMs: 1000 });
  const row = api.capsuleers.get(f.actor);
  assert.equal(row.phase, "home");
  assert.equal(f.calls.demands.length, 1, "the loss raised one demand attempt, which the economy refused");
  assert.equal(f.calls.demands[0].encounterID, LOSS_ID);
  const readyAtMs = row.readyAtMs;
  api.capsuleers.tick(readyAtMs);
  assert.equal(api.capsuleers.get(f.actor).blocker, "CAPSULEER_WAITING_FOR_FINITE_FIT");
  assert.equal(f.calls.demands.length, 1, "nothing re-raised before the interval");

  api.capsuleers.tick(readyAtMs + 6 * HOUR_MS + 1000);
  assert.equal(f.calls.demands.length, 2, "the wait past the interval raises the demand again");
  assert.equal(f.calls.demands[1].encounterID, LOSS_ID, "the same loss is the demand identity");
  assert.equal(f.calls.demands[1].victims[0].actorID, "a");
  assert.equal(f.demands.size, 1, "one demand for the loss");
  assert.equal(f.actor.capsuleerReplacementReraise.lossID, LOSS_ID);
  assert.equal(f.actor.capsuleerReplacementReraise.demandIDs.length, 1);
  assert.equal(f.actor.capsuleerReplacementReraise.outcome, "raised");
  assert.equal(reraiseLogs(f.calls).length, 1);
  assert.match(reraiseLogs(f.calls)[0][1], /outcome=raised demandID=LER-00000001/);

  api.capsuleers.tick(readyAtMs + 12 * HOUR_MS + 2000);
  assert.equal(f.calls.demands.length, 2, "a live demand is left alone at the next interval");
  assert.equal(f.actor.capsuleerReplacementReraise.outcome, "live");

  // Restart between intervals: the same rows, the same economy, a fresh runtime.
  const restarted = f.make();
  restarted.capsuleers.tick(readyAtMs + 18 * HOUR_MS + 3000);
  assert.equal(f.calls.demands.length, 2, "a restart does not raise a second demand");
  assert.equal(f.demands.size, 1, "still one demand for the loss");
});

test("a live demand for the loss is checked once per interval and never duplicated", () => {
  const f = fixture();
  const api = f.make();
  api.capsuleers.lose(f.actor, "physical", { lossID: LOSS_ID, entityID: 7, nowMs: 1000 });
  const row = api.capsuleers.get(f.actor);
  assert.equal(f.demands.size, 1, "the loss created its demand");
  api.capsuleers.tick(row.readyAtMs);
  api.capsuleers.tick(row.readyAtMs + 6 * HOUR_MS + 1000);
  assert.equal(f.calls.demands.length, 1, "no second registration while the demand is live");
  assert.equal(f.actor.capsuleerReplacementReraise.outcome, "live", "the re-raise checked and respected it");
  assert.deepEqual(f.actor.capsuleerReplacementReraise.demandIDs, [f.demands.get(`${LOSS_ID}|a`).demandID]);
  assert.match(reraiseLogs(f.calls)[0][1], /outcome=live/);
  api.capsuleers.tick(row.readyAtMs + 6 * HOUR_MS + 61_000);
  assert.equal(f.calls.demands.length, 1, "the interval gates the next check too");
  assert.equal(f.actor.capsuleerReplacementReraise.atMs, row.readyAtMs + 6 * HOUR_MS + 1000);
});

test("the interval follows the setting; 0 hours turns the re-raise off", () => {
  const off = fixture({ rejectFirst: true, config: { livingCapsuleerReplacementReraiseHours: 0 } });
  const offApi = off.make();
  offApi.capsuleers.lose(off.actor, "physical", { lossID: LOSS_ID, entityID: 7, nowMs: 1000 });
  const offReady = offApi.capsuleers.get(off.actor).readyAtMs;
  offApi.capsuleers.tick(offReady);
  offApi.capsuleers.tick(offReady + 100 * HOUR_MS);
  assert.equal(off.calls.demands.length, 1, "only the loss raised a demand");
  assert.equal(off.actor.capsuleerReplacementReraise, undefined);

  const two = fixture({ rejectFirst: true, config: { livingCapsuleerReplacementReraiseHours: 2 } });
  const twoApi = two.make();
  twoApi.capsuleers.lose(two.actor, "physical", { lossID: LOSS_ID, entityID: 7, nowMs: 1000 });
  const readyAtMs = twoApi.capsuleers.get(two.actor).readyAtMs;
  twoApi.capsuleers.tick(readyAtMs + 2 * HOUR_MS - 60_000);
  assert.equal(two.calls.demands.length, 1, "an hour short of the interval raises nothing");
  twoApi.capsuleers.tick(readyAtMs + 2 * HOUR_MS + 60_000);
  assert.equal(two.calls.demands.length, 2, "the configured interval raises it");
});

test("a pilot adopted by migration never raises a demand under its synthetic loss id", () => {
  const f = fixture({ migration: true });
  const api = f.make();
  // adoptGrounded is how a boot turns a grounded actor into a recovery row: a
  // synthetic lossID and no lost hull, so the loss work that raises a demand
  // never runs for it. That pilot's real loss already owns a demand under its
  // pre-migration encounter; a re-raise here would open a second identity for
  // one loss, which the brief forbids.
  const row = api.capsuleers.adoptGrounded(f.actor, { nowMs: 1000, continuation: {} });
  assert.equal(row.migrated, true);
  assert.match(String(row.lossID), /^migration:/);
  api.capsuleers.tick(row.readyAtMs);
  assert.equal(api.capsuleers.get(f.actor).blocker, "CAPSULEER_WAITING_FOR_FINITE_FIT",
    "the adopted pilot waits for a finite fit at its clone home");
  api.capsuleers.tick(row.readyAtMs + 6 * HOUR_MS + 1000);
  api.capsuleers.tick(row.readyAtMs + 12 * HOUR_MS + 2000);
  assert.equal(f.calls.demands.length, 0, "a migrated row raises no demand under migration:<id>");
  assert.equal(f.actor.capsuleerReplacementReraise, undefined, "no re-raise attempt is recorded");
  assert.equal(f.demands.get("enc-old|a").status, "pending", "the real loss's demand is untouched");
});
