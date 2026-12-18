"use strict";
require("./helpers/testEnv")();
// b35: empire deep ores now ship ON; this file pins the OFF state it was written for.
require("../src/config").livingEconomyEmpireDeepOresEnabled = false;
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();

test("a lowsec shortfall funds a convoy, preserves mined cargo through a loss and credits only survivors after restart",
  { skip: reference.available ? false : reference.reason }, async t => {
  const data = require("../src/space/worldData");
  const helpers = require("./helpers/livingWorld");
  const npcData = require("../src/space/npc/npcData");
  const catalog = require("../src/space/npc/ambientTraffic/ambientTrafficNpcCatalog");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors").forWorld(data);
  const employers = require("../src/services/corporation/empireEmployers");
  const policy = require("../src/services/mining/lowsecResourcePolicy");
  const reserve = require("../src/space/npc/ambientTraffic/livingLowsecMiningDemand");
  const demand = require("../src/space/npc/ambientTraffic/livingEconomyMiningDemand");
  const mining = require("../src/services/mining/miningRuntimeState");
  const transactionIDs = new Set(), applyBatch = mining.applyPersistedMiningBatch;
  t.mock.method(mining, "applyPersistedMiningBatch", (request, options) => {
    transactionIDs.add(request.transactionID);
    return applyBatch(request, options);
  });
  const corridor = corridors.corridors.find(c => c.corridorID === "sanshas-amarr");
  const basePolicy = require("../src/space/npc/ambientTraffic/livingEmpireBasePolicy");
  const typeID = policy.FAMILIES.Gneiss.typeIDs[0];
  // A qualification target has to be somewhere both sides can actually reach: an admitted
  // system with belts for the advanced ore, nearest the empire's own highsec and then
  // nearest the pirate home. This used to take `admitted[0]`, whatever sorted lowest by
  // system ID, which once the corridor covered four regions was a system on the far side
  // of ten highsec jumps rather than the Tash-Murkon pocket the scenario is written around.
  //
  // Belts are not enough, and asking only for them is what this line did next: a corridor
  // admits systems in both resource bands, and the nearest one to highsec is band `lowsec`,
  // which stops at Hedbergite. Gneiss is a `corridor` ore. So the scenario staged a Gneiss
  // shortfall against a system where Gneiss cannot exist, no site could be seeded, and the
  // claim came back NO_SUPPLIED_MINER_AND_ESCORT -- naming the miners, which were supplied,
  // rather than the ground. The band is the condition the comment above already claimed.
  const target = corridor.admitted
    .filter(row => data.getAsteroidBeltsForSystem(row.systemID).length > 0 &&
      policy.isTypeAllowedInBand(typeID, policy.resolveSystemResourceBand(row.systemID)))
    .sort((a, b) => a.empireJumps - b.empireJumps || a.pirateCost - b.pirateCost || a.systemID - b.systemID)[0];
  assert.ok(target, "the corridor admits no system with belts for the advanced ore");
  const permission = require("../src/space/npc/ambientTraffic/livingLowsecExpeditionPermission");
  const factionID = target.entries[0].factionID;
  const candidates = data.getStations().filter(s => basePolicy.stationPermitted(factionID, s, data))
    .map(station => ({ station, route: permission.plan(data, factionID, station.solarSystemID, target.systemID) }))
    .filter(row => row.route).sort((a, b) => a.route.length - b.route.length);
  assert.ok(candidates.length);
  const home = candidates[0].station;
  const entry = { factionID, entrySystemID: home.solarSystemID };
  const employer = employers.EMPLOYERS.find(e => e.factionID === entry.factionID && e.specialty === "mining");
  const escortEmployer = employers.EMPLOYERS.find(e => e.factionID === entry.factionID && e.specialty === "escort");
  const now = 1800000000000;
  const space = require("../src/space/runtime");
  const delivery = require("../src/space/npc/ambientTraffic/livingEconomyRuntime").createLivingEconomyRuntime({
    marketDaemonClient: new Proxy({}, { get() { return () => { throw Error("FORBIDDEN_TEST_MARKET_ACCESS"); }; } }),
    config: { ...require("../src/config"), livingEconomyEnabled: true, xEveEnabled: false } });
  let deliveryState = require("../src/space/npc/ambientTraffic/livingEconomyState").buildDefaultState();
  delivery._testing.setRuntimeStateForTest(deliveryState, now);
  const deposits = () => Object.values(deliveryState.miningDeposits);
  const economy = { shouldHoldReplacementFlight: () => false, actorCarriesFreight: () => false,
    getFlightCargo: () => [], notifyMiningArrival(flight, stationID, atMs) {
      assert.equal(flight.currentSystemID, entry.entrySystemID);
      assert.equal(stationID, Number(home.stationID));
      return delivery.notifyMiningArrival(flight, stationID, atMs);
    } };
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").createLivingUniverseRuntime({
    spaceRuntime: space, livingEconomyRuntime: economy,
    config: { miningMissionsEnabled: true, livingUniverseCorporationStockEnabled: true } });
  function actor(id, profileName, corporationID, role) {
    const profileID = catalog.getLivingProfileID(profileName), profile = npcData.getNpcProfile(profileID);
    assert.ok(profile, profileName);
    return helpers.actor(id, { ...npcData.getNpcLoadout(profile.loadoutID).governance,
      profileID, shipTypeID: profile.shipTypeID, corporationID, factionID: entry.factionID, skillTier: "specialist",
      homeStationID: Number(home.stationID), currentSystemID: entry.entrySystemID, role, flightID: role === "miner" ? "miners" : "escort" });
  }
  // #252 d9789f2b: stage the current specialist ore fit on these fresh Hulk
  // pilots. An older fit keeps its custody and needs a separately stocked
  // refit before departure; this fixture is about mining, combat and cargo.
  const actors = [actor("survivor", "lu_miner_specialist_ore_v1", employer.corporationID, "miner"),
    actor("casualty", "lu_miner_specialist_ore_v1", employer.corporationID, "miner"),
    actor("guard", "jita_police_standard_caracal_v1", escortEmployer.corporationID, "escort")];
  const flights = [helpers.flight("miners", actors.slice(0, 2)), helpers.flight("escort", actors.slice(2))];
  for (const f of flights) Object.assign(f, { family: f.flightID === "miners" ? "miner" : "escort",
    empireTerritoryRevision: 1,
    // The rung the runtime would have minted onto an exhumer wing. Expedition
    // eligibility reads it off the flight rather than off the crew, so staging
    // the hulls without it leaves the wing ineligible for its own scenario.
    ...(f.flightID === "miners" ? { rung: 3 } : {}),
    homeCorporationID: f.flightID === "miners" ? employer.corporationID : escortEmployer.corporationID,
    homeSystemID: entry.entrySystemID, homeStationID: Number(home.stationID), operationalBaseStationID: Number(home.stationID),
    currentSystemID: entry.entrySystemID, routeID: "qualification-home", currentNodeIndex: 0,
    direction: 1, phase: "docked", entityIDs: [], materialized: false });
  const pirateBase = data.getStations().find(s => corridor.staging.some(b => b.stationID === s.stationID) &&
    require("../src/space/npc/ambientTraffic/livingLowsecDeployments").routesFor(corridors,
      { pirateFactionKey: corridor.pirateFactionKey }, s).some(r => r.workSystemIDs.includes(target.systemID)));
  assert.ok(pirateBase);
  const planned = runtime.plan.buildPopulationPlan(400, now);
  const plannedFlight = Object.values(planned.flights).find(f => f.family === "pirate" && f.doctrineFactionKey === corridor.pirateFactionKey);
  assert.ok(plannedFlight);
  const pirate = { ...structuredClone(planned.actors[plannedFlight.actorIDs[0]]), actorID: "pirate",
    corporationID: pirateBase.corporationID };
  Object.assign(pirate, { homeStationID: pirateBase.stationID, currentSystemID: pirateBase.solarSystemID,
    factionID: corridor.pirateFactionID, flightID: "pirate" });
  const patrol = require("../src/space/npc/ambientTraffic/livingLowsecDeployments").routesFor(corridors,
    { pirateFactionKey: corridor.pirateFactionKey }, pirateBase).find(r => r.workSystemIDs.includes(target.systemID));
  const pirateFlight = helpers.flight("pirate", [pirate], { family: "pirate",
    homeFactionID: corridor.pirateFactionID, homeCorporationID: pirate.corporationID,
    homeStationID: pirate.homeStationID, operationalBaseStationID: pirate.homeStationID,
    currentSystemID: pirate.currentSystemID, homeSystemID: pirate.currentSystemID, phase: "docked",
    currentNodeIndex: 0, direction: 1, routeID: patrol.routeID, dynamicRouteSpec: patrol,
    doctrineFactionKey: corridor.pirateFactionKey, entityIDs: [], materialized: false });
  actors.push(pirate); flights.push(pirateFlight);
  let { state } = helpers.installUniverse({ runtime, actors, flights, nowMs: now,
    corporateTerritories: { rules: { empireTerritoryRevision: 1,
      hosting: [employer, escortEmployer].map(e => ({ corporationID: e.corporationID, stationID: Number(home.stationID),
        ownerCorporationID: home.corporationID, reason: "Disposable qualification hosting agreement" })) },
      corporations: [employer, escortEmployer].map(e => ({ ...e,
      bases: [{ stationID: Number(home.stationID), systemID: entry.entrySystemID, operatingSystemIDs: [entry.entrySystemID] }] })) } });
  state.corporateTerritories.corporations.push({ corporationID: pirate.corporationID,
    pirateFactionKey: corridor.pirateFactionKey, bases: [{ stationID: pirateBase.stationID,
      systemID: pirateBase.solarSystemID, routeIDs: [patrol.routeID], operatingSystemIDs: patrol.systemIDs }] });
  runtime._testing.setRouteDefinitionsForTest([{ routeID: "qualification-home", kind: "network",
    systemIDs: [entry.entrySystemID], endpointStationIDs: [Number(home.stationID), Number(home.stationID)], edges: [] }]);
  assert.ok(runtime.plan.registerNativeFreightRoute(patrol));
  const ledger = runtime.machines.getCorporationStockLedger(); ledger.clear();
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, actors.length,
    JSON.stringify({ actors: actors.map(a => ({ id: a.actorID, corp: a.corporationID, issued: a.stockDrawn })),
      fit: require("../src/space/npc/ambientTraffic/livingDeploymentFits").createDeploymentFitResolver(npcData)(pirate) }));
  const reserveStation = { corporationID: employer.corporationID, stationID: Number(home.stationID),
    systemID: entry.entrySystemID, factionID };
  const shortage = reserve.shortages([reserveStation], new Map(), () => ({ quantity: 0 })).find(s => s.oreTypeID === typeID);
  // 967ad491 replaced the 500-unit rare-ore buffer with the yield-derived shelf
  // from e7293564: Gneiss yields 800 Isogen per 100 units, so this 50% dock needs
  // 40 portions to cover the 16,000-Isogen floor. Moon buffers remain 500.
  const expectedUnits = Math.ceil(16000 / (800 * 0.5)) * 100;
  const economyCatalog = require("../src/space/npc/ambientTraffic/livingEconomyCatalog");
  assert.equal(economyCatalog.getReserveTargetQuantity(reserveStation, economyCatalog.getGood(typeID)), expectedUnits);
  assert.equal(shortage.shortage, expectedUnits);
  assert.equal(shortage.factoryShortfall, 0);
  const economyState = deliveryState;
  demand.raiseStockDemands(economyState, { shortages: [shortage], shortForMs: 1, addEvent() {} }, now);
  demand.raiseStockDemands(economyState, { shortages: [shortage], shortForMs: 1, addEvent() {} }, now + 1);
  const request = demand.listOpenDemands(economyState)[0];
  assert.ok(request);
  assert.equal(request.oreTypeID, typeID);
  assert.equal(request.requestedUnits, expectedUnits);
  const claimed = runtime.expeditions.claim({ missionID: request.demandID, corporationID: employer.corporationID,
    systemID: target.systemID, typeID, requestedUnits: request.requestedUnits, nowMs: now + 2 });
  assert.equal(claimed.success, true, JSON.stringify({ claimed, request,
    supplied: flights.map(f => runtime.machines.isFlightAssignmentSupplied(f)),
    rockTypes: [...new Set(Object.values(mining.readPersistedSystemEntities(target.systemID)).map(r => r.yieldTypeID))],
    expedition: flights.map(f => f.lowsecExpedition), target: target.systemID }));
  const miner = state.flights.miners;
  assert.equal(miner.lowsecExpedition.requestedUnits, expectedUnits);
  assert.equal(state.flights.escort.lowsecExpedition.requestedUnits, expectedUnits);
  const oreRemaining = () => Object.values(mining.readPersistedSystemEntities(target.systemID))
    .filter(r => r.yieldTypeID === typeID).reduce((n, row) => n + row.remainingQuantity, 0);
  const initialOre = oreRemaining();
  assert.ok(patrol.offensiveSystemIDs.includes(target.systemID));
  assert.equal(runtime.journeys.assign("pirate", { ownerID: "qualification-patrol", kind: "pirate_hunt",
    destination: { systemID: target.systemID, anchorID: miner.lowsecExpedition.site.anchorID } }, now + 2).success, true);
  const route = [...miner.missionJourney.systemIDs];
  assert.ok(route.length > 1);
  const visited = new Set([entry.entrySystemID]);
  let time = now + 2;
  // Stage the existing pirate first, following its own travel deadlines. The
  // convoy remains reserved at home until that patrol reaches the work belt.
  for (let i = 0; i < 100 && pirateFlight.missionJourney.status !== "arrived"; i++) {
    time = Math.max(time + 1, pirateFlight.nextTransitionAtMs);
    runtime.journeys.tick(space, pirateFlight, time);
  }
  assert.equal(pirateFlight.missionJourney.status, "arrived");
  function tick() {
    time += 1000;
    for (const f of Object.values(state.flights)) { runtime.journeys.tick(space, f, time); visited.add(f.currentSystemID); }
    runtime.expeditions.tick(time);
  }
  for (let i = 0; i < 10000 && miner.lowsecExpedition.status !== "mining"; i++) tick();
  assert.equal(miner.lowsecExpedition.status, "mining");
  assert.equal(pirateFlight.missionJourney.status, "arrived");
  assert.ok(pirateFlight.missionJourney.arrivedAtMs <= time);
  const scene = space.ensureScene(target.systemID);
  scene.sessions.set(998811, {});
  try {
    for (const f of flights) { runtime.pass.open(time); runtime.journeys.tick(space, f, time); }
    assert.ok(flights.every(f => f.materialized), JSON.stringify(flights.map(f => ({ id: f.flightID, materialized: f.materialized, error: f.lastError }))));
    const victim = scene.getEntityByID(state.actors.survivor.liveEntityID);
    const attacker = scene.getEntityByID(pirate.liveEntityID);
    const guard = scene.getEntityByID(state.actors.guard.liveEntityID);
    const npc = require("../src/space/npc/npcService");
    assert.equal(npc.noteNpcIncomingAggression(victim, attacker, time).success, true);
    runtime.expeditions.tick(time);
    const controller = npc.getControllerByEntityID(guard.itemID);
    assert.equal(controller.manualOrder?.targetID, attacker.itemID, "the assigned escort attacks the witnessed aggressor");
    assert.equal(controller.runtimeKind, "nativeCombat");
  } finally {
    scene.sessions.delete(998811);
    for (const f of flights) runtime.machines.cleanupPhysicalFlight(f);
  }
  for (let i = 0; i < 10000 && miner.lowsecExpedition.status !== "returning"; i++) tick();
  assert.equal(miner.lowsecExpedition.status, "returning", JSON.stringify(miner));
  assert.equal(miner.currentSystemID, target.systemID);
  assert.ok(route.every(id => visited.has(id)), "every real gate was crossed");
  const mined = runtime.machines.sumFlightMiningHolds(miner);
  assert.ok(mined.some(row => row.typeID === typeID && row.quantity > 0), JSON.stringify(miner.miningManifest));
  const transactions = [...transactionIDs].filter(id => id.startsWith(`${miner.miningManifest.cycleID}:virtual:`))
    .map(id => mining.readPersistedMiningTransaction(target.systemID, id));
  assert.ok(transactions.length > 0);
  assert.ok(transactions.every(transaction => transaction && Array.isArray(transaction.results)));
  const depleted = initialOre - oreRemaining();
  assert.ok(depleted > 0);
  // Critical mining bonuses affect transferred cargo; the transaction records
  // consumption of the finite deposit, independently of those bonuses.
  // Owner decision C (7 Oct): a partial wing continues through more than one
  // work interval. Compare exact depletion with every receipt of this trip,
  // deduplicated by transaction ID, rather than just the last interval.
  assert.equal(depleted, transactions.flatMap(transaction => transaction.results)
    .reduce((n, row) => n + row.acceptedQuantity, 0));
  assert.equal(deposits().length, 0);
  const survivingUnits = runtime.machines.getActorMiningHold(state.actors.survivor).reduce((n, row) => n + row.quantity, 0);
  assert.ok(survivingUnits > 0);
  assert.ok(runtime.machines.getActorMiningHold(state.actors.casualty).some(row => row.quantity > 0));
  const lost = state.actors.casualty, reservation = lost.stockReservationID;
  runtime.machines.recordShipDestruction(lost, "physical", { encounterID: "qualification-contact", systemID: target.systemID, nowMs: time });
  miner.missionJourney.casualties.push(lost.actorID);
  miner.missionJourney.bookedCasualties.push(lost.actorID);
  delete miner.missionJourney.hulls[lost.actorID];
  assert.notEqual(ledger.deployments.getIssue(lost.corporationID, reservation)?.status, "issued");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  assert.equal(store.writeState(state).success, true);
  state = store.readState(); runtime._testing.setRuntimeStateForTest(state, time);
  for (const f of Object.values(state.flights)) runtime.journeys.recover(f, time);
  for (let i = 0; i < 10000 && state.flights.miners.lowsecExpedition.status !== "complete"; i++) tick();
  assert.equal(state.flights.miners.lowsecExpedition.status, "complete");
  assert.equal(deposits().flatMap(d => d.ore).reduce((n, row) => n + row.quantity, 0), survivingUnits);
  assert.equal(store.writeState(state).success, true);
  state = store.readState(); runtime._testing.setRuntimeStateForTest(state, time); tick();
  deliveryState = JSON.parse(JSON.stringify(deliveryState));
  delivery._testing.setRuntimeStateForTest(deliveryState, time);
  assert.equal(delivery.notifyMiningArrival(state.flights.miners, Number(home.stationID), time), true);
  assert.equal(deposits().length, 1);
  assert.equal(deliveryState.metrics.miningRuns, 1);
  const credits = [];
  const submit = async specs => {
    credits.push(...specs);
    return specs.map(spec => ({ spec, success: true, response: { applied: true } }));
  };
  await delivery._testing.processPendingMiningDeposits(state, new Map(), time + 1, null, submit);
  assert.equal(credits.reduce((n, spec) => n + spec.deltaQuantity, 0), survivingUnits);
  assert.ok(credits.every(spec => spec.good.typeID === typeID && spec.station.stationID === home.stationID));
  deliveryState = JSON.parse(JSON.stringify(deliveryState));
  delivery._testing.setRuntimeStateForTest(deliveryState, time + 2);
  await delivery._testing.processPendingMiningDeposits(state, new Map(), time + 3, null, submit);
  assert.equal(credits.reduce((n, spec) => n + spec.deltaQuantity, 0), survivingUnits);
  t.diagnostic(JSON.stringify({ home: home.stationName, work: target.systemName,
    gates: route.length - 1, pirateBase: pirateBase.stationName, requestedUnits: expectedUnits,
    depleted, mined: mined.reduce((n, row) => n + row.quantity, 0), delivered: survivingUnits,
    simulatedSeconds: (time - now) / 1000 }));
});
