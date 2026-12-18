"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

// Pirate police patrol instead of parking in standby (#329; docs/changelog/traffic-protection.md). This is the
// Guristas police wing at H-PA29, so it keeps no standby custody: it flies its route, visits its berth only
// when short or damaged, and then goes back to patrol. `legacyStandby` rebuilds the wing a bundle 9 save would
// hold, parked by the old rule, to check that it is released to its patrol.
function fixture(t = null, { legacyStandby = false } = {}) {
  const world = require("./helpers/livingWorld");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const data = require("../src/space/worldData");
  const npcData = require("../src/space/npc/npcData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const resolveFit = require("../src/space/npc/ambientTraffic/livingDeploymentFits").createDeploymentFitResolver(npcData);
  const homeID = 30001269, now = 1800000000000;
  const station = data.getStationByID(60012568);
  const corporationID = Number(station.corporationID || station.ownerID), factionID = 500010;
  const space = t ? require("../src/space/runtime") : { scenes: new Map() }, requests = [];
  const scene = t && space.ensureScene(homeID);
  if (scene) {
    scene.broadcastAddBalls = () => {};
    scene.sessions.set(920000401, { characterID: 920000401 });
  }
  const economy = { shouldHoldReplacementFlight: () => false, shouldHoldFreightFlight: () => false,
    shouldHoldMiningFlight: () => false, actorCarriesFreight: () => false, getFlightCargo: () => [],
    isFlightCargoHull: () => false, getFlightFreightRisk: () => null,
    registerReplacementLoss: request => { requests.push(request); return []; } };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, livingEconomyRuntime: economy,
    config: { livingConflictEnabled: true } });
  const profileID = catalog.getLivingProfileID("jita_police_standard_caracal_v1");
  const profile = npcData.getNpcProfile(profileID), loadout = npcData.getNpcLoadout(profile.loadoutID);
  let actors = ["guard-1", "guard-2", "guard-3"].map((id, index) => world.actor(id, {
    ...loadout.governance, actorID: id, flightID: "guard", profileID, shipTypeID: profile.shipTypeID,
    homeStationID: station.itemID, homeStationCorporationID: corporationID, corporationID, factionID,
    currentSystemID: homeID, skillTier: "specialist", droneBay: loadout.droneBay,
    pilot: { characterID: 990012000 + index },
  }));
  let flight = world.flight("guard", actors, { family: "police", homeCorporationID: corporationID,
    homeStationID: station.itemID, operationalBaseStationID: station.itemID, homeSystemID: homeID,
    routeID: "home-guard", currentSystemID: homeID, currentNodeIndex: 0, phase: "docked",
    direction: 1, entityIDs: [], nextTransitionAtMs: now });
  if (t) t.after(() => { runtime.machines.cleanupPhysicalFlight(flight); scene.sessions.clear(); });
  let { state } = world.installUniverse({ runtime, actors, flights: [flight], corporateTerritories: {
    rules: { empireTerritoryRevision: 1 },
    corporations: [{ corporationID, bases: [{ stationID: station.itemID, systemID: homeID,
      operatingSystemIDs: [homeID] }] }] } });
  const route = { routeID: flight.routeID, kind: "duty", systemID: homeID,
    systemIDs: [homeID], stationID: station.itemID, dutyAnchorID: station.itemID };
  runtime._testing.setRouteDefinitionsForTest([route]);
  const ledger = runtime.machines.getCorporationStockLedger();
  ledger.clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, actors.length);
  runtime.protection.tick(now);
  let at = now;
  function travelUntil(done) {
    for (let i = 0; i < 20 && !done(); i++) {
      at = Math.max(at + 1000, flight.nextTransitionAtMs);
      runtime.journeys.tick(space, flight, at);
    }
    assert.ok(done(), `journey did not reach requested state: ${flight.phase}`);
  }
  if (legacyStandby) {
    assert.equal(runtime.assignments.claim(flight, { ownerID: `standby:${flight.flightID}`, kind: "security_standby",
      destination: { systemID: homeID, anchorID: station.itemID } }, at).success, true);
    travelUntil(() => flight.missionJourney?.status === "arrived");
    assert.equal(flight.missionJourney.kind, "security_standby");
  } else {
    assert.equal(flight.missionJourney ?? null, null, "no standby journey for a pirate police wing");
  }
  const fit = resolveFit(actors[1]);
  const validated = require("../src/space/npc/governance/npcDoctrineGovernance").validateDoctrine({
    ...loadout.governance, ...loadout, shipTypeID: profile.shipTypeID,
  });
  assert.equal(validated.success, true);
  const missile = require("../src/space/npc/governance/doctrineAuthoring")
    .itemTypeIDByName("Scourge Heavy Missile", "standby rearm fixture");
  assert.ok(fit.chargeBindings.some(binding => binding.chargeTypeID === missile));
  function shorten(actor = actors[1]) {
    actor.shipCondition = { damage: 0, armorDamage: 0 };
    actor.shipEquipment = { snapshotID: `spent:${actor.actorID}`, modules: validated.data.fittedItems.map(module => ({
      typeID: module.typeID, flagID: module.flagID, moduleState: {},
    })), charges: fit.chargeBindings.map(binding => ({ flagID: binding.moduleFlagID,
      typeID: binding.chargeTypeID, quantity: binding.quantityPerModule })) };
    const charge = actor.shipEquipment.charges.find(row => row.typeID === missile);
    assert.ok(charge.quantity >= 15);
    charge.quantity -= 15;
  }
  const fullMissiles = fit.chargeBindings.filter(binding => binding.chargeTypeID === missile)
    .reduce((sum, binding) => sum + binding.quantityPerModule, 0);
  let ammoChange = 0;
  function setAmmo(quantity) {
    const available = ledger.factionResources.available(factionID, missile, station.itemID);
    const details = { corporationID, stationID: station.itemID, token: `fixture-ammo:${++ammoChange}`,
      items: [{ typeID: missile, quantity: Math.abs(available - quantity) }], nowMs: at };
    if (available > quantity) {
      assert.equal(ledger.factionResources.reserve(details).success, true);
      assert.equal(ledger.factionResources.consume(details).success, true);
    } else if (available < quantity) {
      assert.equal(ledger.deployments.credit({ ...details, authority: "manufacturing" }).success, true);
    }
  }
  function restart(snapshot = state) {
    const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
    assert.equal(store.writeState(snapshot).success, true);
    state = store.readState();
    runtime._testing.setRuntimeStateForTest(state, at);
    runtime._testing.setRouteDefinitionsForTest([route]);
    flight = state.flights.guard;
    actors = flight.actorIDs.map(id => state.actors[id]);
    runtime.journeys.recover(flight, at);
  }
  return { runtime, ledger, station, missile, fullMissiles, shorten, travelUntil, setAmmo, restart, requests, scene,
    get state() { return state; }, get flight() { return flight; }, get actors() { return actors; },
    get now() { return at; }, tick(advance = 1000) { at += advance; runtime.protection.tick(at); },
    journeyTick(advance = 60000) { at += advance; runtime.journeys.tick(space, flight, at); },
    ammo: () => ledger.factionResources.available(factionID, missile, station.itemID),
    call() {
      const client = world.actor("client", { role: "hauler", flightID: "client", corporationID, factionID });
      const enemy = world.actor("enemy", { role: "pirate", flightID: "enemy", corporationID: 1000035,
        factionID: 500001, shipTypeID: actors[0].shipTypeID });
      state.actors.client = client; state.actors.enemy = enemy;
      state.flights.client = world.flight("client", [client], { family: "hauler", currentSystemID: homeID,
        routeID: flight.routeID, homeCorporationID: corporationID });
      state.flights.enemy = world.flight("enemy", [enemy], { family: "pirate", currentSystemID: homeID,
        homeCorporationID: enemy.corporationID, materialized: true });
      return runtime.protection.response({ encounterID: "distress-call", defenderFlightID: "client",
        attackerFlightID: "enemy", distressBeaconActive: true }, { systemID: homeID,
        anchorID: data.getStargatesForSystem(homeID)[0].itemID }, at);
    } };
}

test("a short pirate patrol wing docks, takes its missing 15 missiles at home, and resumes its patrol", { skip }, () => {
  const f = fixture();
  f.shorten();
  f.setAmmo(15);
  const before = f.ammo();
  f.tick();
  f.travelUntil(() => f.flight.phase === "docked");
  assert.equal(f.actors[1].shipEquipment.charges.filter(row => row.typeID === f.missile)
    .reduce((sum, row) => sum + row.quantity, 0), f.fullMissiles - 15, "nothing is replenished in space");
  f.tick();
  assert.equal(f.actors[1].shipEquipment, null, "existing home recovery rearms the survivor");
  const after = f.ammo();
  assert.equal(before - after, 15, "only the missing rounds leave finite home stock");
  f.tick();
  f.travelUntil(() => !f.flight.missionJourney);
  assert.equal(f.flight.phase, "docked", "back on its route at the berth, not in standby");
  assert.equal(f.requests.length, 0, "locally available rounds need no supply request");
});

test("a short patrol wing stays docked without stock, requests the existing supply, and leaves after delivery", { skip }, () => {
  const f = fixture(); f.shorten(); f.setAmmo(0); f.tick();
  f.travelUntil(() => f.flight.phase === "docked");
  f.tick();
  assert.ok(f.requests.length > 0);
  assert.equal(f.requests[0].victims[0].homeStationID, f.station.itemID);
  assert.equal(f.requests[0].encounterID, "rearm:guard-2:spent:guard-2");
  const journey = f.flight.missionJourney, revision = journey.revision;
  for (let i = 0; i < 10; i++) {
    f.journeyTick(); f.tick();
    assert.equal(f.flight.phase, "docked");
    assert.equal(f.flight.missionJourney, journey, "no new dock/undock journey while stock is absent");
    assert.equal(journey.revision, revision);
  }
  assert.equal(f.ammo(), 0);
  f.restart();
  assert.equal(f.flight.phase, "docked");
  f.setAmmo(15); f.tick();
  assert.equal(f.actors[1].shipEquipment, null);
  assert.equal(f.ammo(), 0);
  f.tick();
  f.travelUntil(() => !f.flight.missionJourney);
});

test("a call skips the docked short wing, then takes its recovered hulls from the station", { skip }, () => {
  const f = fixture(); f.shorten(); f.setAmmo(0); f.tick();
  f.travelUntil(() => f.flight.phase === "docked");
  assert.equal(f.call(), null, "a call cannot bypass pending dock recovery");
  assert.equal(f.flight.phase, "docked");
  f.setAmmo(15);
  assert.equal(f.call(), f.flight, "supplied wing can answer directly from the dock");
  assert.equal(f.flight.missionJourney.kind, "security_response");
  assert.equal(f.flight.phase, "mission_waiting");
  assert.equal(f.flight.missionJourney.origin.itemID, f.station.itemID);
  assert.equal(f.actors[1].shipEquipment, null);
  assert.deepEqual(f.flight.missionJourney.hulls, {}, "spent travel magazines cannot overwrite recovery");
  assert.equal(f.ammo(), 0);
  f.travelUntil(() => f.flight.missionJourney.status === "arrived");
  assert.equal(f.flight.phase, "mission_holding");
});

test("a damaged patrol wing uses the existing five-minute home repair, including after restart", { skip }, () => {
  const f = fixture(); f.shorten();
  f.actors[1].shipEquipment.charges.find(row => row.typeID === f.missile).quantity += 15;
  f.actors[1].shipCondition.armorDamage = 0.2;
  f.actors[1].shipEquipment.modules[0].moduleState.damage = 0.1;
  const before = f.ammo();
  f.tick(); f.travelUntil(() => f.flight.phase === "docked"); f.tick();
  assert.equal(f.actors[1].repairReadyAtMs, f.now + 300000);
  f.restart();
  f.tick(299999);
  assert.equal(f.flight.phase, "docked");
  assert.equal(f.actors[1].shipCondition.armorDamage, 0.2);
  f.tick(1);
  assert.equal(f.actors[1].shipCondition, null);
  assert.equal(f.actors[1].shipEquipment, null);
  assert.equal(f.ammo(), before, "repairing complete magazines consumes no ammunition");
  f.tick();
  f.travelUntil(() => !f.flight.missionJourney);
});

test("replaying a dock recovery after its ledger write consumes the 15 rounds only once", { skip }, () => {
  const f = fixture(); f.shorten(); f.setAmmo(15); f.tick();
  f.travelUntil(() => f.flight.phase === "docked");
  const beforeActorWrite = structuredClone(f.state);
  f.tick();
  assert.equal(f.ammo(), 0);
  f.restart(beforeActorWrite);
  assert.ok(f.actors[1].shipEquipment, "simulate interrupted world write after durable rearm debit");
  f.tick();
  assert.equal(f.actors[1].shipEquipment, null);
  assert.equal(f.ammo(), 0, "rearm receipt prevents a second debit");
  assert.equal(f.requests.length, 0);
  f.tick();
  f.travelUntil(() => !f.flight.missionJourney);
});

test("a healthy patrol wing keeps flying its route and is not sent to the berth", { skip }, () => {
  const f = fixture(); f.shorten();
  f.actors[1].shipEquipment.charges.find(row => row.typeID === f.missile).quantity += 15;
  f.actors[1].shipCondition.shieldChargeRatio = 0.2;
  const phase = f.flight.phase, ammo = f.ammo();
  f.tick();
  assert.equal(f.flight.missionJourney ?? null, null);
  assert.equal(f.flight.phase, phase);
  assert.equal(f.ammo(), ammo);
  assert.equal(f.requests.length, 0);
});

test("an observed wing parked by the old rule is sent back to its patrol, docks only after arrival and rearms once", { skip }, t => {
  const f = fixture(t, { legacyStandby: true }), store = require("../src/space/npc/nativeNpcStore");
  const actor = f.actors[1], entityID = actor.liveEntityID;
  assert.equal(f.flight.materialized, true);
  assert.equal(actor.shipEquipment, null, "no saved survivor snapshot is needed to detect a newly spent magazine");
  const charge = store.listNativeCargoForEntity(entityID).find(row => row.moduleID && row.typeID === f.missile);
  assert.ok(charge.quantity >= 15);
  assert.equal(store.upsertNativeCargo({ ...charge, quantity: charge.quantity - 15 }, { transient: true }).success, true);
  f.setAmmo(15); f.tick();
  assert.equal(f.flight.missionJourney.pending?.returning, true, "the old standby is released to the patrol route");
  assert.equal(f.flight.materialized, true, "dispatching to the station cannot remove hulls before docking");
  assert.equal(f.ammo(), 15);
  f.travelUntil(() => f.flight.phase === "docked");
  assert.equal(f.flight.materialized, false);
  assert.equal(f.scene.getEntityByID(entityID), null);
  assert.equal(f.actors[1].liveEntityID, 0);
  assert.equal(f.actors[1].shipEquipment.charges.filter(row => row.typeID === f.missile)
    .reduce((sum, row) => sum + row.quantity, 0), f.fullMissiles - 15);
  f.journeyTick();
  assert.equal(f.flight.materialized, false, "an observer cannot respawn ships while they are docked");
  f.tick();
  assert.equal(f.flight.missionJourney.kind, "security_rearm", "back on its route, the short wing takes the existing rearm trip");
  for (let i = 0; i < 40 && f.flight.phase !== "docked"; i++) f.journeyTick(1000);
  assert.equal(f.flight.phase, "docked");
  f.tick();
  assert.equal(f.actors[1].shipEquipment, null, "the home recovery rearms the docked survivor");
  assert.equal(f.ammo(), 0, "only the missing rounds leave finite home stock, once");
  f.tick();
  let undocked = null;
  // The scheduler pass resets the per-tick materialization budget; this fixture drives the journey by hand.
  for (let i = 0; i < 60 && f.flight.missionJourney; i++) {
    f.runtime.pass.open(f.now + 1000);
    f.journeyTick(1000);
    if (f.flight.materialized && undocked === null) {
      undocked = store.listNativeCargoForEntity(f.actors[1].liveEntityID).filter(row => row.moduleID && row.typeID === f.missile)
        .reduce((sum, row) => sum + row.quantity, 0);
    }
  }
  assert.equal(undocked, f.fullMissiles, "after undocking the wing is in space again with its native magazines replenished");
  assert.equal(f.flight.missionJourney ?? null, null, "the rearmed wing finished its trip home and is back on its route");
  assert.equal(f.flight.phase, "docked");
  assert.equal(f.flight.materialized, false);
  assert.equal(f.requests.length, 0);
  assert.equal(f.ammo(), 0);
  assert.equal(f.state.metrics.shipLosses, 0);
  for (const pilot of f.actors) assert.equal(f.ledger.deployments.getIssue(pilot.corporationID,
    pilot.stockReservationID).status, "issued", "docking keeps the same issued hull custody");
});
