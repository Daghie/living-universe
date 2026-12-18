"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const fixture = require("./helpers/livingWorld");

function setup(t) {
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const space = require("../src/space/runtime"), world = require("../src/space/worldData");
  const native = require("../src/space/npc/nativeNpcStore");
  const authoring = require("../src/space/npc/governance/doctrineAuthoring");
  const profileID = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog").getLivingProfileID("manufacturer_research_heron_v1");
  const npc = require("../src/space/npc/npcData"), profile = npc.getNpcProfile(profileID);
  const governance = npc.getNpcLoadout(profile.loadoutID).governance;
  const employer = require("../src/space/npc/ambientTraffic/factionProductionOwners").EMPLOYERS.find(row => row.factionID === 500001 && row.specialty === "industry");
  // Itamo is an audited Caldari system directly gated to Jita. Perimeter is
  // deliberately outside this tree's empire authority and cannot be a route fixture.
  const homeSystem = 30000140, sourceSystem = 30000119, now = 1800000000000;
  const home = world.getStationsForSystem(homeSystem)[0], source = world.getStationsForSystem(sourceSystem)[0];
  const scenes = [homeSystem, sourceSystem].map(id => space.ensureScene(id));
  for (const scene of scenes) { scene.broadcastAddBalls = () => {}; scene.sessions.clear(); }
  const ledger = require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger({ authorizeFactionBase: () => true });
  // Explicit fixture access, real station addresses and the real faction pool.
  ledger.factionAccess.active = () => true;
  let wanted = true;
  const core = authoring.itemTypeIDByName("Datacore - Mechanical Engineering");
  const decryptor = authoring.itemTypeIDByName("Attainment Decryptor");
  const plan = { actorID: "manufacturer", factionID: employer.factionID, corporationID: employer.corporationID,
    sourceStationID: source.itemID, sourceSystemID: sourceSystem, destinationStationID: home.itemID,
    destinationSystemID: homeSystem, productTypeID: 700, datacores: [{ typeID: core, quantity: 2 }] };
  const calls = { losses: [], salvage: [] };
  const runtime = createLivingUniverseRuntime({ spaceRuntime: space, corporationStockLedger: ledger,
    config: { livingUniverseMaterializationsPerTick: 10 },
    log: { info() {}, debug() {}, warn: line => assert.fail(line) },
    livingEconomyRuntime: { planManufacturerResearchCollections: () => wanted ? [structuredClone(plan)] : [],
      actorCarriesFreight: () => false, getFlightCargo: () => [], getManufacturerWorkplaces: () => [],
      registerReplacementLoss: row => { calls.losses.push(row); return ["replacement"]; },
      registerSalvageOpportunity: row => calls.salvage.push(row) } });
  const actor = fixture.actor("manufacturer", { ...governance, role: "manufacturer", profileID, skillTier: "competent",
    shipTypeID: profile.shipTypeID, factionID: employer.factionID, corporationID: employer.corporationID,
    pilot: { characterID: 990101 }, flightID: "collection", currentSystemID: homeSystem,
    homeStationID: home.itemID, homeSystemID: homeSystem,
    manufacturerWorkplaceStationID: home.itemID, manufacturerWorkplaceSystemID: homeSystem });
  require("../src/space/npc/governance/actorLoadout").assignDoctrine(actor,
    require("../src/space/npc/governance/trafficDoctrineCatalog").getTrafficDoctrines()
      .find(row => row.doctrineID === "manufacturer_research_heron_v1"), { profileID });
  const companion = fixture.actor("companion", { ...actor, actorID: "companion", pilot: { characterID: 990102 } });
  const flight = fixture.flight("collection", [actor, companion], { family: "shuttle", routeID: "workplace",
    homeStationID: home.itemID, homeSystemID: homeSystem, homeCorporationID: employer.corporationID,
    currentSystemID: homeSystem, currentNodeIndex: 0, direction: 1, phase: "docked", nextTransitionAtMs: now });
  const { state } = fixture.installUniverse({ runtime, actors: [actor, companion], flights: [flight] });
  ledger.clear(); assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 2);
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "workplace", kind: "network",
    systemIDs: [homeSystem, sourceSystem], endpointStationIDs: [home.itemID, source.itemID] }]);
  ledger.factionResources.credit({ corporationID: employer.corporationID, stationID: source.itemID, token: "research-source",
    items: [{ typeID: core, quantity: 4 }, { typeID: decryptor, quantity: 2 }] });
  const service = runtime._testing.getManufacturerCollections();
  service.tick(now);
  assert.ok(flight.manufacturerTrip, JSON.stringify({ actor, flight, profile: require("../src/space/npc/governance/fittedShipProfile").resolveActorFittedProfile(actor) }));
  let time = now;
  function until(predicate) {
    for (let n = 0; n < 80 && !predicate(); n++) {
      service.tick(time); runtime.journeys.tick(space, flight, time);
      time = Math.max(time + 1000, Number(flight.nextTransitionAtMs) || time);
    }
    assert.ok(predicate(), JSON.stringify({ error: flight.lastError, trip: flight.manufacturerTrip, last: flight.lastManufacturerTrip, journey: flight.missionJourney }));
  }
  until(() => flight.manufacturerTrip?.status === "returning");
  wanted = false;
  // Observe the loaded ship at the source before adopting its pending return.
  scenes[1].sessions.set(999901, {});
  runtime.journeys.tick(space, flight, time);
  assert.equal(flight.entityIDs.length, 1, "only the travelling Manufacturer materializes");
  const entity = scenes[1].getEntityByID(actor.liveEntityID);
  assert.equal(entity.typeID, authoring.itemTypeIDByName("Heron"));
  assert.equal(entity.npcPilotCharacterID, actor.pilot.characterID);
  const cargo = () => native.listNativeCargoForEntity(entity.itemID).filter(row => row.cargoPurpose === "living_manufacturer_research");
  assert.deepEqual(cargo().map(row => [row.typeID, row.quantity]).sort(), [[core, 4], [decryptor, 2]].sort());
  assert.equal(companion.liveEntityID, 0); assert.equal(companion.currentSystemID, homeSystem);
  t.after(() => { for (const scene of scenes) scene.sessions.clear(); runtime.machines.cleanupPhysicalFlight(flight); });
  return { runtime, service, ledger, state, actor, companion, flight, entity, space, native, scenes,
    core, decryptor, source, home, homeSystem, sourceSystem, calls, until, cargo,
    get time() { return time; }, tick() { time += 1000; runtime.journeys.tick(space, flight, time); } };
}

test("#275: the issued Manufacturer's frigate carries ledger cargo visibly and resumes from its actual position after safe removal/restart", { skip }, t => {
  const f = setup(t), token = f.flight.manufacturerTrip.cargoToken;
  // Materializing a holding hull and adopting its pending return are separate
  // scheduler transitions. Drive the issued departure before asserting warp.
  for (let n = 0; n < 4 && !f.flight.warpPlan && f.flight.missionJourney.physicalStage !== "aligning"; n++) f.tick();
  assert.ok(f.flight.warpPlan || f.flight.missionJourney.physicalStage === "aligning", "the visible ship issues a real gate warp");
  f.entity.conditionState.armorDamage = 0.31;
  f.entity.mode = "STOP"; f.entity.speedFraction = 0; f.entity.velocity = { x: 0, y: 0, z: 0 };
  const position = structuredClone(f.entity.position);
  const controller = require("../src/space/npc/npcService").getControllerByEntityID(f.entity.itemID);
  assert.equal(require("../src/space/npc/nativeNpcService").destroyNativeNpcController(controller,
    { scene: f.scenes[1], nowMs: f.time + 1 }).success, true);
  assert.equal(f.flight.currentSystemID, f.sourceSystem);
  assert.deepEqual(f.flight.missionJourney.origin.position, position);
  assert.equal(f.ledger.factionResources.getOperation(f.actor.corporationID, token).status, "in-transit");
  assert.equal(f.ledger.factionResources.available(f.actor.factionID, f.core, f.home.itemID), 0, "safe removal never credits cargo at clone home");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  assert.equal(store.writeState(f.state).success, true);
  const reloaded = store.readState();
  f.runtime._testing.setRuntimeStateForTest(reloaded, f.time + 2);
  f.runtime._testing.recoverLoadedState(reloaded, f.time + 2);
  assert.equal(reloaded.actors.companion.currentSystemID, f.homeSystem);
  assert.deepEqual(reloaded.flights.collection.missionJourney.origin.position, position);
  f.scenes[1].sessions.clear();
  let time = f.time + 2;
  for (let n = 0; n < 80 && reloaded.flights.collection.manufacturerTrip; n++) {
    f.service.tick(time); f.runtime.journeys.tick(f.space, reloaded.flights.collection, time);
    time = Math.max(time + 1000, Number(reloaded.flights.collection.nextTransitionAtMs) || time);
  }
  assert.equal(reloaded.flights.collection.lastManufacturerTrip.status, "delivered");
  assert.equal(f.ledger.factionResources.available(f.actor.factionID, f.core, f.home.itemID), 4);
  assert.equal(f.ledger.factionResources.available(f.actor.factionID, f.decryptor, f.home.itemID), 2);
  assert.equal(reloaded.actors.manufacturer.shipCondition.armorDamage, 0.31);
  assert.equal(f.ledger.factionResources.getOperation(f.actor.corporationID, token).status, "delivered");
  assert.equal(reloaded.metrics.shipLosses, 0);
});

test("#275: genuine combat destruction loses the exact carried transfer once and leaves the companion and factory identity intact", { skip }, t => {
  const f = setup(t), issue = f.actor.stockReservationID, token = f.flight.manufacturerTrip.cargoToken;
  const result = require("../src/space/runtime/targetDamageApplication").applyWeaponDamageToTarget(f.scenes[1], null,
    f.entity, { em: 100000000, thermal: 100000000, kinetic: 100000000, explosive: 100000000 }, f.time + 1);
  assert.equal(result.destroyResult.success, true);
  f.tick(); f.tick(); f.service.tick(f.time + 1);
  assert.equal(f.ledger.factionResources.getOperation(f.actor.corporationID, token).status, "lost");
  assert.equal(f.ledger.deployments.getIssue(f.actor.corporationID, issue).status, "lost");
  assert.equal(f.ledger.factionResources.available(f.actor.factionID, f.core, f.home.itemID), 0);
  assert.equal(f.ledger.factionResources.available(f.actor.factionID, f.core, f.source.itemID), 0);
  assert.equal(f.state.metrics.shipLosses, 1); assert.equal(f.calls.losses.length, 1);
  assert.equal(f.calls.salvage.length, 1);
  assert.equal(f.companion.currentSystemID, f.homeSystem); assert.equal(f.companion.stockDrawn, true);
});
