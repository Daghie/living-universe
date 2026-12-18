"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();

test("an empire miner's arrival uses the economy's own configured faction authority", {
  skip: reference.available ? false : reference.reason,
}, (t) => {
  const root = "../src/space/npc/ambientTraffic/", nowMs = 1700000000000;
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, nowMs);
  const stocks = require(root + "livingCorporationStock");
  const ledger = stocks.createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const base = ledger.factionAccess.stations("mining").find(row => row.factionID === 500001);
  assert.ok(base);
  const original = Object.values(population.flights).find(flight => flight.family === "miner" &&
    flight.homeCorporationID === base.corporationID && flight.currentSystemID === base.systemID);
  assert.ok(original, "an existing miner must be at its authorized mining base");
  const state = require(root + "livingEconomyState").buildDefaultState();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  economy._testing.setRuntimeStateForTest(state);
  const flight = { ...original, empireTerritoryRevision: 1, miningManifest: {
    cycleID: "injected-authority", completedAtMs: nowMs, ore: [{ typeID: 19, quantity: 200, volume: 16 }] } };
  t.mock.method(stocks, "getDefaultCorporationStockLedger", () => { throw Error("the unrelated default ledger must not authorize this arrival"); });
  assert.equal(economy.notifyMiningArrival(flight, base.stationID, nowMs), true);
  const deposit = state.miningDeposits["LEM-injected-authority"];
  assert.equal(deposit.destinationStationID, base.stationID);
  assert.equal(deposit.corporationID, base.corporationID);
  assert.equal(economy.notifyMiningArrival({ ...flight, miningManifest: { ...flight.miningManifest,
    cycleID: "wrong-berth" } }, 60003760, nowMs), false);
  assert.equal(state.miningDeposits["LEM-wrong-berth"], undefined);
});

// Owner decision, 21 October 2026: all bands can leave home with shipment protection.
test("pirate feeder reach no longer depends on distance, security flags or borders; stock permissions remain", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const root = "../src/space/npc/ambientTraffic/";
  const catalog = require(root + "livingEconomyCatalog");
  const planner = require(root + "livingEconomyRoutePlanner");
  const territory = require(root + "livingTerritorialPopulation");
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1700000000000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime();
  for (const [factionID, sourceID, destinationID, jumps] of [
    [500010, 60013261, 60012568, 3], [500019, 60014221, 60014326, 6],
  ]) {
    const flight = Object.values(population.flights).find(f => f.homeFactionID === factionID &&
      require(root + "livingFactionLogistics").hasCargoHauler(f, population));
    assert.ok(flight, "the faction already has a cargo crew");
    const route = planner.buildRouteSpec(catalog.getStation(sourceID), catalog.getStation(destinationID), factionID);
    const profile = economy._testing.getFlightLogisticsProfile(flight);
    assert.equal(profile.logisticsClass, "feeder");
    assert.equal(route.systemIDs.length - 1, jumps);
    assert.equal(route.routeClass, "regional", "distance still describes the trip");
    assert.equal(planner.routeSupportsProfile(route, profile), true);
    assert.equal(planner.routeSupportsProfile(route, { ...profile, lowSecurityAccess: false }), true);
    assert.equal(territory.allowsRoute(population, flight, route), true);
    const owner = require(root + "factionProductionOwners").getEmployer(flight.homeCorporationID);
    assert.equal(ledger.factionAccess.authorizeTransport(owner, sourceID), true);
    assert.equal(ledger.factionAccess.authorizeTransport(owner, destinationID), true);
    assert.equal(ledger.factionAccess.authorizeTransport(owner, 60003760), false);
    const foreign = planner.buildRouteSpec(catalog.getStation(sourceID), catalog.getStation(60003760), factionID);
    assert.equal(territory.allowsRoute(population, flight, foreign), true);
    assert.equal(planner.routeSupportsProfile({ ...route, allowedLogisticsClasses: ["regional", "bulk", "trunk", "secure"] }, profile), true,
      "hull bands no longer restrict an ordinary regional route");
    assert.equal(planner.routeSupportsProfile(route, { ...profile, logisticsClass: "unsupported" }), false);
  }
});

test("shared keep targets equal legacy freight reserves for every input and industry base", {
  skip: reference.available ? false : reference.reason,
}, (t) => {
  const root = "../src/space/npc/ambientTraffic/";
  const catalog = require(root + "livingEconomyCatalog");
  const { keepTarget } = require(root + "livingLendableStock");
  const { buildTargets } = require(root + "livingFactionLogistics");
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1700000000000);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  // internal-docs/DECISIONS-queue-20261002.md, #254/#264 item 1 and #257
  // S2/S3 (owner, 3 Oct): faction reserves include pirate facilities and docks.
  const bases = ledger.factionAccess.materialStations();
  assert.equal(new Set(bases.map(base => base.factionID)).size, 9);
  assert.equal(new Set(bases.map(base => base.stationID)).size, bases.length);
  assert.ok(bases.some(base => base.kind === "headquarters"));
  assert.ok(bases.some(base => base.kind !== "headquarters"));
  const inputs = new Map(catalog.PROCUREMENT_INPUT_GOODS.map(good => [good.typeID, good]));
  const ores = catalog.TRADE_GOODS.filter(good => good.category === catalog.CATEGORY.ORE);
  for (const good of ores) inputs.set(good.typeID, good);
  assert.ok(inputs.size > catalog.PROCUREMENT_INPUT_GOODS.length, "also covers ores discovered from balances");
  // Only balances are synthetic: discover every ore, without crediting stock or
  // invoking actors' spare-fit targets. Bases, permissions and goods are real.
  const pool = { listBalances: () => ores.map(good => ({ typeID: good.typeID })), available: () => 0 };
  const targets = buildTargets({ state: { jobs: {} }, livingState: { actors: {} },
    pool, access: ledger.factionAccess, catalog, requirements: [] });
  const expected = new Map();
  let comparisons = 0, aboveBase = 0, baseFloor = 0;
  for (const base of bases) {
    const station = base.reserveOnly || base.pirateReserveDock && !base.pirateFacility
      ? catalog.getFactionReserveStation(base) : catalog.getFactionIndustryStation(base);
    assert.ok(station);
    assert.equal(station.factionResourceAccess, true);
    for (const good of inputs.values()) {
      // Frozen pre-refactor formula from 243fd07b; do not derive the oracle
      // from keepTarget or the new freight implementation.
      const legacy = Math.max(catalog.getTargetQuantity(station, good), good.targetQuantity || 0);
      const label = `${base.factionID}:${base.stationID}:${good.typeID}`;
      assert.equal(keepTarget(station, good.typeID), legacy, label);
      if (legacy > (good.targetQuantity || 0)) aboveBase++;
      else baseFloor++;
      // Real bases need not currently have demand above their base reserve.
      // Exercise both sides explicitly without dropping any real-base case.
      for (const multiplier of [0.5, 2]) {
        const variant = { ...station, demand: { ...station.demand, [good.category]: multiplier } };
        const variantLegacy = Math.max(catalog.getTargetQuantity(variant, good), good.targetQuantity || 0);
        assert.equal(keepTarget(variant, good.typeID), variantLegacy, `${label}:demand=${multiplier}`);
        if (variantLegacy > (good.targetQuantity || 0)) aboveBase++;
        else baseFloor++;
      }
      if (legacy > 0 && good.category !== catalog.CATEGORY.SALVAGE) expected.set(label, (expected.get(label) || 0) + legacy);
      comparisons++;
    }
  }
  assert.ok(aboveBase > 0 && baseFloor > 0, "exercise demand scaling and the base floor");
  // Pirate facilities are production bases too, though stations("industry") omits them
  // on purpose (it grants starting stock): they keep the same reserve as a target, from
  // their own yield-derived shelves rather than the frozen empire formula above.
  const facilities = ledger.factionAccess.pirateFacilities().granted;
  assert.ok(facilities.length > 0);
  for (const base of facilities) {
    const station = catalog.getFactionIndustryStation(base);
    for (const good of inputs.values()) {
      const quantity = keepTarget(station, good.typeID);
      if (quantity > 0 && good.category !== catalog.CATEGORY.SALVAGE) expected.set(`${base.factionID}:${base.stationID}:${good.typeID}`, quantity);
    }
  }
  // Owner, 3 Nov 2026 (salvage on demand, d5920656): salvage gets a freight target only from a factory request.
  for (const key of targets.keys()) assert.notEqual(catalog.getGood(Number(key.split(":")[2]))?.category, catalog.CATEGORY.SALVAGE, key);
  assert.equal(targets.size, expected.size);
  for (const [key, quantity] of expected) {
    assert.equal(targets.get(key)?.quantity, quantity, key);
    assert.equal(targets.get(key).shortfall, quantity, "no on-dock stock or inbound cargo");
  }
  t.diagnostic(`${bases.length} bases x ${inputs.size} input goods = ${comparisons} old/new comparisons; ${expected.size} freight targets`);
});

test("a planned empire hauler collects ore and delivers through the real freight arrival contract", {
  skip: reference.available ? false : reference.reason,
}, async () => {
  const nowMs = 1700000000000;
  const root = "../src/space/npc/ambientTraffic/";
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(400, nowMs);
  universe._testing.setRuntimeStateForTest(population, nowMs);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime();
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, nowMs);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const port = economy._testing.buildPulsePort();
  const ledger = port.getCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const catalog = require(root + "livingEconomyCatalog");
  const planner = require(root + "livingEconomyRoutePlanner");
  const territory = require(root + "livingTerritorialPopulation");
  const ore = catalog.PROCUREMENT_INPUT_GOODS.find(good => good.name === "Veldspar");
  assert.ok(ore);
  let selection;
  for (const flight of Object.values(population.flights).filter(row => row.family === "hauler" || row.family === "convoy")) {
    const base = ledger.factionAccess.stations("mining").find(base => {
      if (base.kind === "headquarters" || base.factionID !== flight.homeFactionID || base.stationID === flight.operationalBaseStationID ||
          ledger.factionAccess.stations("industry").some(row => row.stationID === base.stationID)) return false;
      const source = catalog.getStation(flight.operationalBaseStationID), destination = catalog.getStation(base.stationID);
      const route = planner.buildRouteSpec(source, destination, base.factionID);
      return route && route.allowedLogisticsClasses.includes(flight.logisticsProfile?.logisticsClass || "feeder") &&
        territory.allowsRoute(population, flight, route);
    });
    if (base) { selection = { flight, base }; break; }
  }
  assert.ok(selection, "a real industrial crew can reach a distinct mining outpost");
  const { flight, base } = selection;
  // Begin at its real home dock; the production planner must send it to collect.
  const home = catalog.getStation(flight.operationalBaseStationID);
  flight.phase = "docked";
  flight.currentSystemID = home.systemID;
  flight.currentNodeIndex = 0;
  flight.direction = 1;
  flight.dynamicRouteSpec = planner.buildRouteSpec(home, catalog.getStation(base.stationID), base.factionID);
  flight.routeID = flight.dynamicRouteSpec.routeID;
  const working = { ...population, flights: { [flight.flightID]: flight } };
  ledger.factionResources.credit({ corporationID: base.corporationID, stationID: base.stationID,
    token: "world-mining-deposit", items: [{ typeID: ore.typeID, quantity: 10000 }] });
  await port.factionLogistics.plan(working, nowMs);
  assert.ok(flight.freightReposition, "the empty hauler is sent to the mining depot");
  assert.equal(Object.keys(state.jobs).length, 0, "repositioning does not reserve or deliver ore");
  flight.currentNodeIndex = flight.dynamicRouteSpec.systemIDs.length - 1;
  flight.currentSystemID = flight.dynamicRouteSpec.systemIDs.at(-1);
  assert.equal(economy.notifyStationArrival(flight, base.stationID, nowMs + 1000), true);
  await port.factionLogistics.plan(working, nowMs + 2000);
  const job = Object.values(state.jobs)[0];
  assert.ok(job, "the hauler loads physical ore at the mining depot");
  assert.equal(job.status, "in_transit");
  assert.equal(job.sourceStationID, base.stationID);
  assert.notEqual(job.destinationStationID, base.stationID);
  assert.equal(ledger.factionResources.available(base.factionID, ore.typeID, job.destinationStationID), 0);
  const savedProfile = flight.logisticsProfile;
  flight.logisticsProfile = { ...savedProfile, logisticsClass: "unavailable-hold" };
  flight.routeID = "displaced-route";
  const market = require("../src/services/market/marketDaemonClient");
  const call = market.call;
  let marketCalls = 0;
  market.call = () => { marketCalls++; throw new Error("Private cargo reached the public market"); };
  try {
    await economy._testing.recoverStaleFreightJobs(working, new Map(), nowMs + 2500);
    assert.equal(marketCalls, 0);
    assert.equal(job.status, "in_transit");
    assert.equal(job.routeRecoveryError, "FREIGHT_ROUTE_RECOVERY_PATH_UNAVAILABLE");
    assert.equal(ledger.factionResources.getOperation(job.corporationID, job.jobID).status, "in-transit");
  } finally { market.call = call; }
  flight.logisticsProfile = savedProfile;
  flight.routeID = job.routeID;
  assert.equal(economy.notifyStationArrival(flight, base.stationID, nowMs + 3000), false);
  flight.currentNodeIndex = flight.dynamicRouteSpec.systemIDs.length - 1;
  flight.currentSystemID = flight.dynamicRouteSpec.systemIDs.at(-1);
  assert.equal(economy.notifyStationArrival(flight, job.destinationStationID, nowMs + 4000), true);
  port.factionLogistics.reconcile(working, nowMs + 5000);
  assert.equal(job.status, "delivered");
  assert.equal(ledger.factionResources.available(base.factionID, ore.typeID, job.destinationStationID), job.quantity);
  assert.ok(ledger.factionAccess.stations("industry").some(row => row.stationID === job.destinationStationID));
});

test("same-system freight uses a timed station-transfer route and real packaged fitting volumes", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const root = "../src/space/npc/ambientTraffic/";
  const world = require("../src/space/worldData");
  const catalog = require(root + "livingEconomyCatalog");
  const authority = require(root + "livingEmpireTerritory").forWorld(world);
  const planner = require(root + "livingEconomyRoutePlanner");
  const employers = require("../src/services/corporation/empireEmployers");
  let pair;
  for (const employer of employers.EMPIRES) {
    for (const systemID of authority.systems(employer.factionID)) {
      const stations = world.getStationsForSystem(systemID);
      if (stations.length > 1) { pair = { employer, stations }; break; }
    }
    if (pair) break;
  }
  assert.ok(pair);
  const route = planner.buildRouteSpec(catalog.getStation(pair.stations[0].stationID),
    catalog.getStation(pair.stations[1].stationID), pair.employer.factionID);
  assert.ok(require(root + "livingStationTransfer").isStationTransferSpec(route));
  assert.equal(authority.allows(pair.employer.factionID, route), true);
  assert.equal(authority.allows(pair.employer.factionID, { ...route,
    endpointStationIDs: [route.endpointStationIDs[0], route.endpointStationIDs[0]] }), false);
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const item = registry.resolveItemByName("125mm Gatling AutoCannon II").match;
  assert.ok(item);
  const good = require(root + "livingFactionLogistics").logisticsGood({ ...catalog, getGood: () => null }, item.typeID);
  assert.ok(good.volume > 0);
  assert.equal(good.name, item.name);
  assert.equal(good.volume, require("../src/services/inventory/itemStore").getPackagedVolumeForType(item.typeID, item));
});

test("a pirate hauler delivers a same-system factory input through the timed LU machine without profile overrides", {
  skip: reference.available ? false : reference.reason,
}, async () => {
  const root = "../src/space/npc/ambientTraffic/", now = 1800000000000;
  const catalog = require(root + "livingEconomyCatalog"), planner = require(root + "livingEconomyRoutePlanner");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: economy, corporationStockLedger: ledger, spaceRuntime: { scenes: new Map() } });
  const population = universe.plan.buildPopulationPlan(1000, now);
  universe._testing.setRuntimeStateForTest(population, now);
  ledger.factionAccess.configure(population);
  const state = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(state, now);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute });
  const port = economy._testing.buildPulsePort();
  const source = catalog.getStation(60013993), destination = catalog.getStation(60012859), factionID = 500020;
  const flight = Object.values(population.flights).find(f => f.homeFactionID === factionID &&
    require(root + "livingFactionLogistics").hasCargoHauler(f, population));
  assert.ok(flight);
  const owner = require(root + "factionProductionOwners").getEmployer(flight.homeCorporationID);
  const route = planner.buildRouteSpec(source, destination, factionID);
  assert.ok(route, "the empire highsec authority cannot deny domestic pirate routes");
  assert.equal(route.riskBand, "nullsec", "a station hop preserves its real security band");
  assert.ok(require(root + "livingTerritorialPopulation").allowsRoute(population, flight, route));
  flight.phase = "docked"; flight.currentSystemID = source.systemID; flight.currentNodeIndex = 0; flight.direction = 1;
  flight.dynamicRouteSpec = route; flight.routeID = route.routeID;
  // A finite test source and an existing real cargo hull. No permission/profile override.
  // docs/MINERAL-RESERVES.md: factories may spend strategic minerals, while
  // the 4 October release rule keeps each source HQ's 200k Tritanium shelf.
  const sourceBase = ledger.factionAccess.pirateFacilities().granted.find(b => b.stationID === source.stationID);
  assert.equal(sourceBase.kind, "headquarters");
  const reserveFloor = require(root + "livingLendableStock").keepTarget(
    catalog.getFactionIndustryStation(sourceBase), 34, undefined, "factory");
  assert.equal(reserveFloor, 0, "strategic minerals remain spendable by factories");
  const floor = 200000;
  // Both the factory and destination shelf may request cargo; only these ten
  // finite units above the source shelf are available to either request.
  ledger.factionResources.credit({ corporationID: owner.corporationID, stationID: source.stationID,
    token: "local-input", items: [{ typeID: 34, quantity: floor + 10 }] });
  for (const actorID of flight.actorIDs) {
    const actor = population.actors[actorID];
    const fit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"))(actor);
    actor.stockToken ||= `local-issued:${actorID}`;
    ledger.factionResources.credit({ corporationID: owner.corporationID, stationID: source.stationID,
      token: `local-hull:${actorID}`, items: fit.items });
    ledger.factionResources.reserve({ corporationID: owner.corporationID, stationID: source.stationID,
      token: actor.stockToken, actorID, shipTypeID: actor.shipTypeID, items: fit.items });
    ledger.factionResources.issue({ corporationID: owner.corporationID, token: actor.stockToken });
    actor.stockReservationID = actor.stockToken;
    actor.stockDrawn = true;
  }
  economy._testing.applyStockInputPlan({ rows: [{ demandKind: "production_input", demandClass: "stock",
    corporationID: owner.corporationID, stationID: destination.stationID, typeID: 34, remainingQuantity: 10 }], stats: {} });
  const working = { ...population, flights: { [flight.flightID]: flight } };
  await port.factionLogistics.plan(working, now);
  const job = state.jobs[flight.freightJobID];
  assert.ok(job); assert.equal(job.status, "in_transit"); assert.equal(job.quantity, 10);
  const evidence = require(root + "livingRoleWorkContracts").buildEvidenceIndex({ livingState: working, economyState: state });
  const activity = require(root + "livingPilotActivity").createPilotActivityIndex({ evidence, getActorCargo: economy.getActorCargo });
  const crewWork = flight.actorIDs.map(id => activity.workFor(population.actors[id], flight));
  assert.ok(crewWork.every(work => work.assignmentCargo.quantity === 10));
  assert.deepEqual(crewWork.map(work => work.cargo.quantity), [10, 0, 0],
    "one real issued hauler holds this load; the rest of its crew do not duplicate it");
  assert.equal(ledger.factionResources.available(factionID, 34, destination.stationID), 0);
  const registered = universe.plan.getRouteDefinition(flight.routeID);
  universe.machines.tickVirtual({ scenes: new Map() }, registered, flight, now + 5000);
  assert.equal(flight.phase, "virtual_station_transfer");
  const arrival = flight.nextTransitionAtMs;
  universe.machines.tickVirtual({ scenes: new Map() }, registered, flight, arrival - 1);
  assert.equal(job.status, "in_transit");
  universe.machines.tickVirtual({ scenes: new Map() }, registered, flight, arrival);
  assert.equal(job.status, "delivery_pending", "the local arrival notifies the freight owner");
  port.factionLogistics.reconcile(working, arrival + 1);
  assert.equal(job.status, "delivered");
  assert.equal(ledger.factionResources.available(factionID, 34, destination.stationID), 10);
  assert.equal(ledger.factionResources.available(factionID, 34, source.stationID), floor,
    "finite delivery preserves the source HQ shelf");
  port.factionLogistics.reconcile(working, arrival + 2);
  assert.equal(ledger.factionResources.available(factionID, 34, destination.stationID), 10);
  assert.equal(ledger.factionResources.available(factionID, 34, source.stationID), floor);
  assert.deepEqual(flight.actorIDs.flatMap(id => economy.getActorCargo(population.actors[id], flight)), [],
    "delivered inputs leave the pilot holds");
});
