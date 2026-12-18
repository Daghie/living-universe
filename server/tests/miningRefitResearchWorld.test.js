"use strict";
require("./helpers/testEnv")({ livingUniverse: true, livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

test("a grounded miner requests its real module, collected core bills pay for copies and invention, and a finite build restores its fit", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const epoch = 1_800_000_000_000, population = universe.plan.buildPopulationPlan(1000, epoch);
  universe._testing.setRuntimeStateForTest(population, epoch);
  const ledger = universe.machines.getCorporationStockLedger(); ledger.factionAccess.configure(population);
  assert.equal(universe.machines.ensureCorporationStockGenesis(population, epoch).deficits, 0);
  const catalog = require(root + "livingEconomyCatalog"), exotic = require(root + "livingExoticMaterials");
  const industry = require(root + "livingEconomyIndustry"), workforce = require(root + "livingEconomyIndustrialWorkforce");
  const resolveFit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const { fitActor, difference } = require("../src/_secondary/multiRoleMiningFits");
  const pool = ledger.factionResources;
  const sourceBases = new Map();
  for (const base of ledger.factionAccess.productionStations().slice().sort((a, b) =>
    Number(b.kind === "headquarters") - Number(a.kind === "headquarters") || a.stationID - b.stationID)) {
    if (!sourceBases.has(base.factionID)) sourceBases.set(base.factionID, base);
  }
  const actor = Object.values(population.actors).find(row => row.role === "miner" && row.skillTier !== "entry" && row.miningFits?.gas &&
    difference(resolveFit(fitActor(row, "ore")).items, resolveFit(fitActor(row, "gas")).items)
      .some(item => catalog.getGood(item.typeID)?.factionRecipe?.kind === "advanced"));
  assert.ok(actor, "a validated barge changes between real gas and advanced ore equipment");
  assert.equal(universe.machines.miningRefits.refitPilot(actor, actor.homeStationID, "gas", epoch + 1).success, true);
  const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
  const wanted = difference(resolveFit(fitActor(actor, "ore")).items, issue.items)
    .find(item => catalog.getGood(item.typeID)?.factionRecipe?.kind === "advanced");
  const good = catalog.getGood(wanted.typeID), recipe = exotic.getIndex().get(good.typeID);
  assert.ok(recipe.supported);
  // b30.4: an advanced ore fit is now two DISTINCT advanced modules (one deep-core strip miner + one Modulated Strip Miner II),
  // not one module x2, so "partially supplied" = one of the two held, the other spent. Old: one advanced item with quantity > 1.
  const advancedGap = row => difference(resolveFit(fitActor(row, "ore")).items, resolveFit(fitActor(row, "gas")).items)
    .filter(item => catalog.getGood(item.typeID)?.factionRecipe?.kind === "advanced");
  const partial = Object.values(population.actors).find(row => row.role === "miner" && row.factionID !== actor.factionID && row.miningFits?.gas &&
    advancedGap(row).length >= 2);
  assert.ok(partial, "another faction has a real barge with a partially supplied advanced module set");
  assert.equal(universe.machines.miningRefits.refitPilot(partial, partial.homeStationID, "gas", epoch + 1).success, true);
  const partialGap = difference(resolveFit(fitActor(partial, "ore")).items,
    ledger.deployments.getIssue(partial.corporationID, partial.stockReservationID).items)
    .filter(item => catalog.getGood(item.typeID)?.factionRecipe?.kind === "advanced");
  const partialHeld = partialGap[0], partialWanted = partialGap[1];
  // One module is held at its home base (spares spent down to 1); the other is exhausted everywhere.
  for (const row of pool.listBalances().filter(row => row.factionID === partial.factionID && row.available &&
      (row.typeID === partialWanted.typeID || row.typeID === partialHeld.typeID))) {
    const quantity = row.available - Number(row.typeID === partialHeld.typeID && row.stationID === partial.homeStationID);
    if (!quantity) continue;
    const details = { corporationID: partial.corporationID, stationID: row.stationID,
      token: `fixture-partial-spares-spent:${row.typeID}:${row.stationID}`, items: [{ typeID: row.typeID, quantity }] };
    assert.equal(pool.reserve(details).success, true); assert.equal(pool.consume(details).success, true);
  }
  assert.equal(pool.available(partial.factionID, partialHeld.typeID, partial.homeStationID), 1);
  assert.equal(pool.available(partial.factionID, partialWanted.typeID, partial.homeStationID), 0);
  assert.equal(universe.machines.miningRefits.refitPilot(partial, partial.homeStationID, "ore", epoch + 2).errorMsg, "MINING_ORE_FIT_NOT_IN_STOCK");
  // Explicit finite fixture consumption represents exhaustion of spare modules.
  // It creates neither a replacement item nor a research core.
  for (const row of pool.listBalances().filter(row => row.factionID === actor.factionID && row.typeID === good.typeID && row.available)) {
    const details = { corporationID: actor.corporationID, stationID: row.stationID,
      token: `fixture-spares-spent:${row.stationID}`, items: [{ typeID: good.typeID, quantity: row.available }] };
    assert.equal(pool.reserve(details).success, true); assert.equal(pool.consume(details).success, true);
  }
  assert.equal(universe.machines.miningRefits.refitPilot(actor, actor.homeStationID, "ore", epoch + 2).errorMsg, "MINING_ORE_FIT_NOT_IN_STOCK");
  const populationStore = require(root + "livingUniverseState");
  assert.equal(populationStore.writeState(population, { force: true, fullRewrite: true }).success, true);
  assert.equal(populationStore.flushDurably().success, true);
  assert.deepEqual(populationStore.readState().actors[actor.actorID].miningRefitNeed, actor.miningRefitNeed);
  const usage = universe.inspect.getPilotProductionUsage(), state = require(root + "livingEconomyState").buildDefaultState();
  industry._testing.ensureIndustryState(state);
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger, pilotProductionUsage: usage });
  economy._testing.setRuntimeStateForTest(state, epoch);
  await economy._testing.buildPulsePort().reviewMiningRefitRequests(population, epoch + 3);
  const demand = Object.values(state.replacementDemands).find(row => row.actorID === actor.actorID);
  assert.ok(demand?.miningRefit);
  assert.deepEqual(demand.requirements.map(item => [item.typeID, item.quantity]), [[good.typeID, wanted.quantity]]);
  const partialDemand = Object.values(state.replacementDemands).find(row => row.actorID === partial.actorID);
  assert.deepEqual(partialDemand.requirements.map(item => [item.typeID, item.quantity]), [[partialWanted.typeID, partialWanted.quantity]]);
  assert.equal(economy.listReplacementRequirements().find(row => row.demandID === partialDemand.demandID).stockAlreadyNetted, true,
    "the normal production queue knows this bill already excludes existing usable modules");
  assert.equal(state.metrics.replacementHullLosses, 0, "rearming a grounded pilot is not a destroyed hull");
  await economy._testing.buildPulsePort().reviewMiningRefitRequests(population, epoch + 60_003);
  assert.equal(Object.values(state.replacementDemands).filter(row => row.actorID === actor.actorID).length, 1);
  const loaded = require(root + "livingEconomyState").readState();
  assert.deepEqual(loaded.replacementDemands[demand.demandID].miningRefit, demand.miningRefit);
  const restarted = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger, pilotProductionUsage: usage });
  restarted._testing.setRuntimeStateForTest(loaded, epoch + 60_004);
  await restarted._testing.buildPulsePort().reviewMiningRefitRequests(populationStore.readState(), epoch + 60_004);
  assert.equal(Object.values(loaded.replacementDemands).filter(row => row.actorID === actor.actorID).length, 1);

  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog, pilotProductionUsage: usage,
    getStockRow: () => ({ quantity: 0, price: 1 }), adjustStock: () => { throw Error("public stock used"); } });
  for (let pulse = 2; pulse <= 5; pulse++) {
    const time = epoch + pulse * 60_000 + 5;
    await economy._testing.buildPulsePort().reviewMiningRefitRequests(population, time);
    await economy._testing.processReplacementDemands(new Map(), time, null, supply);
    assert.equal(partialDemand.status, "pending", "existing partial stock cannot fulfil its own missing-only bill");
    assert.equal(partialDemand.fulfilledQuantities[partialWanted.typeID] || 0, 0);
    assert.equal(pool.available(partial.factionID, partialHeld.typeID, partial.homeStationID), 1, "the held module is not spent");
    assert.equal(Object.values(state.replacementDemands).filter(row => row.actorID === partial.actorID).length, 1);
  }
  await restarted._testing.buildPulsePort().reviewMiningRefitRequests(populationStore.readState(), epoch + 360_006);
  await restarted._testing.processReplacementDemands(new Map(), epoch + 360_006, null, supply);
  assert.equal(loaded.replacementDemands[partialDemand.demandID].status, "pending", "the same protected partial stock survives a cold review and settlement");
  assert.equal(Object.values(loaded.replacementDemands).filter(row => row.actorID === partial.actorID).length, 1);
  const stations = supply.stations();
  // The fixture scientist works at another permitted factory. Finished modules
  // must travel back to the miner's actual berth through finite custody too.
  const station = stations.find(row => row.factionID === actor.factionID &&
    row.stationID !== sourceBases.get(actor.factionID).stationID && row.stationID !== actor.homeStationID);
  assert.ok(station, "the fixture scientist has a permitted workplace away from the core source and miner");
  const pilot = { pilotID: 1, name: "Fixture scientist", skills: {} };
  state.industryPilots[1] = { ...pilot, corporationID: actor.corporationID, stationID: station.stationID };
  t.mock.method(workforce, "choosePilot", () => pilot);
  exotic.t1Access.grant(state, [station], epoch);
  const account = { factionID: actor.factionID, cashISK: 100_000_000, escrowISK: 0 };
  const native = require("../src/services/industry/industryRuntimeState");
  const deps = { getStockRow: supply.getStockRow, quoteCopyInstallationCost: native.quoteCopyInstallationCost,
    accountForCopyInstallation: () => account, checkpointCopyInstallation: () => true,
    adjustStock: async row => {
      const details = { corporationID: row.corporationID, stationID: row.station.stationID, token: row.adjustmentID,
        items: [{ typeID: row.good.typeID, quantity: Math.abs(row.deltaQuantity) }] };
      return row.deltaQuantity > 0 ? pool.credit(details) : pool.transaction(() => {
        const reserved = pool.reserve(details); return reserved.success ? pool.consume(details) : reserved;
      });
    } };
  const candidate = { good, station, recipe: industry.getRecipe(good, actor.corporationID),
    runs: 1, outputQuantity: 1, inputs: [], demandDriven: true };
  // Exercise the same stage for this faction, with explicit simulated online
  // minutes. Unrelated factions and clock checkpoints belong to their own
  // regressions and the full nine-faction detached replays.
  let onlineMs = 0, now = epoch + 360_010, copies = 0, attempts = 0, trips = 0;
  const scopedLedger = { ...ledger, factionResources: { ...pool, usageSnapshot: () => ({ clock: { onlineMs } }) } };
  const employers = require(root + "factionProductionOwners").EMPLOYERS.filter(row => row.factionID === actor.factionID);
  const accrue = require("../src/_secondary/exoticMaterials/exoticStage").run;
  function accrueUntilBill() {
    for (let minute = 0; minute < 4 * 1440; minute++) {
      accrue({ ledger: scopedLedger, usage, state, livingState: population, nowMs: now,
        catalog: exotic.getCatalog(), index: exotic.getIndex(), employers, goods: catalog.GOODS,
        reportFailure: (_s, _i, e) => { throw e; } });
      const lane = pool.listExoticSources().find(row => row.factionID === actor.factionID && row.lane === "datacore");
      if (lane && recipe.datacores.every(item => pool.available(actor.factionID, item.typeID, lane.stationID) >= item.quantity)) return lane;
      now += 60_000;
      onlineMs += 60_000;
    }
    assert.fail("a grounded complete bill must be issued within its unchanged online pace");
  }
  async function collect(lane) {
    const { createResearchCollection } = require("../src/_secondary/manufacturerTransport/collection");
    const { createMissionJourneys } = require(root + "livingMissionJourney");
    const manufacturer = { ...Object.values(population.actors).find(row => row.role === "manufacturer" && row.factionID === actor.factionID),
      manufacturerWorkplaceStationID: station.stationID, currentSystemID: 1 };
    const profile = require("../src/space/npc/governance/fittedShipProfile").resolveActorFittedProfile(manufacturer);
    assert.equal(profile.source, "fitted");
    assert.equal(ledger.deployments.getIssue(manufacturer.corporationID, manufacturer.stockReservationID).status, "issued");
    const flight = { flightID: manufacturer.flightID, actorIDs: [manufacturer.actorID], routeID: "fixture-route", phase: "docked", currentSystemID: 1, entityIDs: [] };
    const living = { createdAtMs: epoch, actors: { [manufacturer.actorID]: manufacturer }, flights: { [flight.flightID]: flight } };
    const anchor = (systemID, itemID = systemID * 100) => ({ itemID, kind: "station", systemID, position: { x: systemID * 1e6, y: 0, z: 0 } });
    let service;
    const journeys = createMissionJourneys({ getFlight: () => flight, getRoute: () => ({ systemIDs: [1, 2] }), getSpaceRuntime: () => ({}),
      getPath: (a, b) => a === b ? [a] : [a, b], validatePath: () => true, getHomeAnchor: () => anchor(1), getAnchor: anchor,
      getGate: (a, b) => anchor(a, a * 10 + b), getOrigin: f => anchor(f.currentSystemID), liveOrigin: f => anchor(f.currentSystemID),
      mark() {}, schedule() {}, detachRoaming() {}, capture() {}, estimate: () => 10000, transitMs: () => 5000,
      sync: f => { manufacturer.currentSystemID = f.currentSystemID; }, observed: () => false, pinned: () => false, landed: () => true,
      cleanup: f => { f.materialized = false; f.entityIDs = []; }, resume() {}, recordLosses() {}, returnPending: f => Boolean(f.missionJourney && service.blocked(f)) });
    const plan = { actorID: manufacturer.actorID, corporationID: manufacturer.corporationID, factionID: actor.factionID, productTypeID: good.typeID,
      sourceStationID: lane.stationID, sourceSystemID: 2, destinationStationID: station.stationID, destinationSystemID: 1,
      systemIDs: [1, 2], datacores: recipe.datacores };
    service = createResearchCollection({ state: () => living, actor: () => manufacturer, flight: () => flight, pool: () => pool, journeys,
      plans: () => flight.lastManufacturerTrip ? [] : [plan], materials: () => recipe.datacores.map(item => ({ ...item, lane: "datacore" })),
      volume: typeID => require("../src/services/inventory/itemTypeRegistry").resolveItemByTypeID(typeID).volume,
      capacity: () => ({ capacityM3: profile.cargoCapacityM3, usedM3: 0 }),
      ready: () => ledger.deployments.getIssue(manufacturer.corporationID, manufacturer.stockReservationID)?.status === "issued",
      projectCargo: () => true, clearCargo: () => true,
      checkpoint: () => true, mark() {}, markActor() {}, onTrip: row => { assert.equal(row.status, "delivered"); trips++; } });
    for (let step = 0; step < 60 && !flight.lastManufacturerTrip; step++) {
      service.tick(now); journeys.tick({}, flight, now); now = Math.max(now + 1000, Number(flight.nextTransitionAtMs) || 0);
    }
    assert.equal(flight.lastManufacturerTrip?.status, "delivered");
    assert.ok(recipe.datacores.every(item => pool.available(actor.factionID, item.typeID, station.stationID) >= item.quantity));
  }
  const earnedCopy = () => exotic.industry.pickCopy(exotic.industry.factionCopies(state.industryBlueprints, actor.corporationID, good.typeID), wanted.quantity);
  for (let retry = 0; retry < 12 && !earnedCopy(); retry++) {
    const lane = accrueUntilBill(); await collect(lane);
    let job = await industry._testing.startInvention(state, candidate, new Map(), deps, ++now);
    assert.ok(job);
    if (job.activity === "copying") {
      copies++; assert.ok(job.installationReceipt.amountISK > 0);
      assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs - 1), false);
      now = job.endsAtMs; assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, now), true);
      job = await industry._testing.startInvention(state, candidate, new Map(), deps, ++now);
    }
    attempts++; assert.equal(job.activity, "invention"); assert.ok(job.inventionChance > 0 && job.inventionChance < 1);
    assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, job.endsAtMs - 1), false);
    now = job.endsAtMs; assert.equal(await industry._testing.completeJob(state, job, new Map(), deps, now), true);
  }
  const earned = earnedCopy();
  assert.ok(earned); assert.ok(copies && attempts && trips); assert.ok(account.cashISK < 100_000_000);
  assert.equal(industry._testing.createManufacturingJob(state, candidate, earned, pilot, new Map(), supply.getStockRow, now), null,
    "the invention outcome cannot replace real missing assembly inputs");
  const inputs = candidate.recipe.materials.map(item => ({ typeID: item.typeID, quantity: item.quantityPerRun * wanted.quantity }));
  assert.equal(pool.credit({ corporationID: actor.corporationID, stationID: station.stationID, token: "fixture-supplied-assembly-inputs", items: inputs }).success, true);
  candidate.runs = wanted.quantity; candidate.outputQuantity = wanted.quantity;
  const build = industry._testing.createManufacturingJob(state, candidate, earned, pilot, new Map(), supply.getStockRow, ++now);
  assert.ok(build); assert.equal(await industry._testing.reserveInputs(state, build, new Map(), deps, now), true);
  assert.equal(await industry._testing.completeJob(state, build, new Map(), deps, build.endsAtMs - 1), false);
  now = build.endsAtMs; assert.equal(await industry._testing.completeJob(state, build, new Map(), deps, now), true);
  assert.ok(pool.available(actor.factionID, good.typeID, station.stationID) >= wanted.quantity);
  const delivery = { corporationID: actor.corporationID, stationID: station.stationID, destinationStationID: actor.homeStationID,
    token: "fixture-finished-module-freight", items: [{ typeID: good.typeID, quantity: wanted.quantity }] };
  assert.equal(pool.transfer(delivery).success, true);
  await economy._testing.processReplacementDemands(new Map(), ++now, null, supply);
  assert.equal(demand.status, "pending", "modules in real freight custody cannot release the miner");
  assert.equal(pool.settleTransfer({ ...delivery, delivered: true }).success, true);
  await economy._testing.processReplacementDemands(new Map(), ++now, null, supply);
  assert.equal(demand.status, "fulfilled"); assert.ok(demand.stockCreditedAtMs > 0);
  assert.equal(universe.machines.miningRefits.refitPilot(actor, actor.homeStationID, "ore", ++now).success, true);
  assert.equal(actor.doctrineID, actor.miningFits.ore.doctrineID); assert.equal(actor.miningRefitNeed, undefined);
  assert.equal(ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID).status, "issued");

  // Reuse the earned copy for a second finite build. Interrupt the replacement
  // response after its physical debit, then retire the pilot across a restart.
  // The new review must recover that exact receipt before cancelling the bill.
  assert.equal(universe.machines.miningRefits.refitPilot(actor, actor.homeStationID, "gas", ++now).success, true);
  const returned = pool.available(actor.factionID, good.typeID, actor.homeStationID);
  assert.ok(returned >= wanted.quantity);
  const exhausted = { corporationID: actor.corporationID, stationID: actor.homeStationID,
    token: "fixture-returned-spares-exhausted", items: [{ typeID: good.typeID, quantity: returned }] };
  assert.equal(pool.reserve(exhausted).success, true); assert.equal(pool.consume(exhausted).success, true);
  assert.equal(universe.machines.miningRefits.refitPilot(actor, actor.homeStationID, "ore", ++now).errorMsg, "MINING_ORE_FIT_NOT_IN_STOCK");
  await economy._testing.buildPulsePort().reviewMiningRefitRequests(population, now += 60_001);
  const second = Object.values(state.replacementDemands).find(row => row.actorID === actor.actorID && row.status === "pending");
  assert.ok(second); assert.notEqual(second.demandID, demand.demandID);
  assert.equal(pool.credit({ corporationID: actor.corporationID, stationID: station.stationID,
    token: "fixture-retirement-assembly-inputs", items: inputs }).success, true);
  const nextCopy = earnedCopy(); assert.ok(nextCopy);
  const secondBuild = industry._testing.createManufacturingJob(state, candidate, nextCopy, pilot, new Map(), supply.getStockRow, ++now);
  assert.ok(secondBuild); assert.equal(await industry._testing.reserveInputs(state, secondBuild, new Map(), deps, now), true);
  assert.equal(await industry._testing.completeJob(state, secondBuild, new Map(), deps, secondBuild.endsAtMs - 1), false);
  now = secondBuild.endsAtMs; assert.equal(await industry._testing.completeJob(state, secondBuild, new Map(), deps, now), true);
  const secondDelivery = { ...delivery, token: "fixture-retirement-module-freight" };
  assert.equal(pool.transfer(secondDelivery).success, true);
  assert.equal(pool.settleTransfer({ ...secondDelivery, delivered: true }).success, true);
  let lostResponse = false;
  const interruptedSupply = { ...supply, adjustStocks: async (...args) => {
    const results = await supply.adjustStocks(...args);
    assert.ok(results.every(row => row.success)); lostResponse = true;
    return results.map(row => ({ ...row, success: false, errorMsg: "FIXTURE_STOCK_REPLY_LOST" }));
  } };
  await economy._testing.processReplacementDemands(new Map(), ++now, null, interruptedSupply);
  assert.equal(lostResponse, true); assert.equal(second.status, "pending");
  assert.equal(second.fulfilledQuantities[good.typeID] || 0, 0);
  assert.equal(pool.available(actor.factionID, good.typeID, actor.homeStationID), 0, "the stock debit really committed");
  actor.retiredAtMs = ++now;
  assert.equal(populationStore.writeState(population, { force: true, fullRewrite: true }).success, true);
  assert.equal(populationStore.flushDurably().success, true);
  const economyStore = require(root + "livingEconomyState");
  assert.equal(economyStore.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(economyStore.flushDurably().success, true);
  const recoveredState = economyStore.readState(), recoveredPopulation = populationStore.readState();
  const recoveredLedger = require(root + "livingCorporationStock").createCorporationStockLedger();
  recoveredLedger.factionAccess.configure(recoveredPopulation);
  const recovering = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: recoveredLedger, pilotProductionUsage: usage });
  recovering._testing.setRuntimeStateForTest(recoveredState, ++now);
  const review = await recovering._testing.buildPulsePort().reviewMiningRefitRequests(recoveredPopulation, now += 60_001);
  assert.equal(review.recovered, wanted.quantity);
  assert.equal(recoveredState.replacementDemands[second.demandID].status, "cancelled");
  assert.equal(recoveredLedger.factionResources.available(actor.factionID, good.typeID, actor.homeStationID), wanted.quantity,
    "retirement returns every genuinely staged module after the lost request response");
  await recovering._testing.buildPulsePort().reviewMiningRefitRequests(recoveredPopulation, now += 60_001);
  assert.equal(recoveredLedger.factionResources.available(actor.factionID, good.typeID, actor.homeStationID), wanted.quantity,
    "the recovered return cannot credit the module twice");
});
