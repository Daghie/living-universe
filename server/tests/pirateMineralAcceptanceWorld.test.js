"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";
const FACTIONS = [500010, 500011, 500012, 500019, 500020];

// A fresh, finite, unobserved supply/industry fixture. Advance real journey
// deadlines and fitted mining cycles; do not advance the rest of the universe.
// Production use is one native racial battlecruiser bill per six online hours,
// at each faction's first factory. Combat/losses and public trade are excluded.
test("finite fresh-world pirate supply stocks every HQ shelf and earns steady net Tritanium", {
  skip: reference.available ? false : reference.reason,
}, async t => {
  // Retain the actual ownership guards and all native quantity/cargo rules,
  // but put mutable repositories in memory for the long simulation. Static
  // generated reference tables remain read-only. The other native-world file
  // proves SQLite custody, depletion and restart boundaries without this seam.
  const nativeStore = require("../src/gameStore"), repositories = require("../src/gameStore/tableRepository");
  const tables = new Map(), revisions = new Map();
  const staticTables = new Set([...require("./helpers/referenceData").REFERENCE_TABLES,
    ...require("./helpers/referenceData").WORLD_TABLES]);
  const ok = () => ({ success: true });
  const memoryStore = { ...nativeStore, mayMutateTable: table => !staticTables.has(table),
    tableExists: table => tables.has(table) || staticTables.has(table) && nativeStore.tableExists(table),
    getTableMutationRevision: table => revisions.get(table) || 0,
    ensureTable(table) { if (!tables.has(table)) tables.set(table, {}); return ok(); },
    flushTableSync: ok, flushTableAsync: ok, flushTablesSync: ok, flushAllSync: ok,
    suspendTableFlush: ok, resumeTableFlush: ok, setTransientPath: ok, setTransientPaths: ok,
    registerTableFlushPrerequisite: ok, unregisterTableFlushPrerequisite: ok, setTableAutoFlush: ok,
    read(table, path) {
      if (staticTables.has(table)) return nativeStore.read(table, path);
      const parts = String(path || "").split("/").filter(Boolean);
      // The native standalone store bootstraps a missing mutable root on read.
      if (!parts.length && !tables.has(table)) tables.set(table, {});
      let value = tables.get(table);
      for (const part of parts) value = value?.[part];
      return value === undefined ? { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null }
        : { success: true, data: value };
    },
    write(table, path, value) {
      assert.ok(!staticTables.has(table), `cannot mutate static reference ${table}`);
      const parts = path.split("/").filter(Boolean);
      if (!parts.length) tables.set(table, value);
      else {
        let row = tables.get(table); if (!row) tables.set(table, row = {});
        for (const part of parts.slice(0, -1)) row = row[part] ||= {};
        row[parts.at(-1)] = value;
      }
      revisions.set(table, (revisions.get(table) || 0) + 1); return ok();
    },
    remove(table, path) {
      const parts = path.split("/").filter(Boolean); let row = tables.get(table);
      for (const part of parts.slice(0, -1)) row = row?.[part];
      if (row) delete row[parts.at(-1)];
      revisions.set(table, (revisions.get(table) || 0) + 1); return ok();
    },
  };
  memoryStore.readPersisted = memoryStore.read;
  const createRepository = repositories.createTableRepository;
  t.mock.method(repositories, "createTableRepository", (domain, options = {}) =>
    createRepository(domain, { ...options, store: memoryStore }));
  const now = 1800000000000 + Number(process.env.ACCEPT_SEED_OFFSET || 0) * 86400000, config = require("../src/config"), world = require("../src/space/worldData");
  const catalog = require(root + "livingEconomyCatalog"), industry = require(root + "livingEconomyIndustry");
  const stock = require(root + "livingCorporationStock");
  const ledger = stock.createCorporationStockLedger({ worldData: world });
  const access = ledger.factionAccess;
  const pirateRows = rows => rows.filter(row => FACTIONS.includes(row.factionID));
  const scopedAccess = { ...access,
    stations: specialty => pirateRows(access.stations(specialty)),
    productionStations: () => pirateRows(access.productionStations()),
    materialStations: () => pirateRows(access.materialStations()),
    planningSnapshot() {
      const view = access.planningSnapshot();
      return { ...view, materialStations: () => pirateRows(view.materialStations()) };
    },
  };
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    marketDaemonClient: { call() { assert.fail("finite pirate fixture must use its own station-stock adapter"); } },
    corporationStockLedger: { ...ledger, factionAccess: scopedAccess },
    stateStore: { ...require(root + "livingEconomyState"), writeState: () => ({ success: true }),
      flushDurably: () => ({ success: true }) },
  });
  const space = { scenes: new Map() };
  // Native living-state restart and depletion persistence are covered in
  // pirateMineralSupplyWorld. This fixture records each checkpoint's work.
  const stateStore = require(root + "livingUniverseState");
  const batches = [];
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: economy, spaceRuntime: space, corporationStockLedger: ledger,
    config: { ...config, miningMissionsEnabled: false }, // exclude unrelated generic idle missions
    livingStateStore: { ...stateStore, writeState(state, batch) {
      batches.push({ fullRewrite: batch.fullRewrite, actors: batch.dirtyActorIDs.length,
        flights: batch.dirtyFlightIDs.length }); return { success: true };
    }, flushDurably: () => ({ success: true }) },
  });
  const population = universe.plan.buildPopulationPlan(5000, now);
  ledger.factionAccess.configure(population);
  const economyState = require(root + "livingEconomyState").buildDefaultState();
  economy._testing.setRuntimeStateForTest(economyState, now);
  universe._testing.setRuntimeStateForTest(population, now);
  economy._testing.setFreightAdaptersForTest({ assignFreightRoute: universe.plan.assignFreightRoute,
    markLivingStateDirty: universe.persistence.markFlightDirty,
    syncManufacturerWorkplaces(updates) {
      for (const update of updates) {
        const actor = population.actors[update.actorID];
        actor.manufacturerWorkplaceStationID = update.stationID;
        actor.manufacturerWorkplaceSystemID = update.systemID;
      }
    } });
  // Apply the reviewed half-and-half workplaces before costing factory buffers.
  economy.syncManufacturerActors(Object.values(population.actors), now);
  const flights = Object.values(population.flights), actorsBefore = Object.keys(population.actors).length;
  const selected = [], selectedIDs = new Set();
  for (const factionID of FACTIONS) {
    const miners = flights.filter(f => f.homeFactionID === factionID && f.pirateMining?.resource === "ore" && [3, 4].includes(f.rung)).slice(0, 6);
    const guards = flights.filter(f => f.homeFactionID === factionID && !f.pirateMiningEscort &&
      (f.family === "escort" || f.family === "convoy" && f.coverageRole === "escort")).slice(0, 6);
    const carriers = flights.filter(f => f.homeFactionID === factionID && ["hauler", "convoy"].includes(f.family) &&
      population.actors[f.actorIDs[0]]?.role === "hauler").slice(0, 4);
    assert.equal(miners.length, 6); assert.equal(guards.length, 6); assert.equal(carriers.length, 4);
    selected.push(...miners, ...guards, ...carriers);
  }
  for (const flight of selected) {
    for (const actorID of flight.actorIDs) selectedIDs.add(actorID);
    flight.phase = "docked";
  }
  const deployments = require(root + "livingDeploymentSupply").createDeploymentSupply({ getLedger: () => ledger,
    npcData: require("../src/space/npc/npcData"), getReserveDepth: () => 0, markActorDirty() {}, getSkillTier: () => 4,
    requestSupply() {}, skipAtGenesis: actor => !selectedIDs.has(actor.actorID) });
  const issued = deployments.initialize(population, now);
  assert.equal(issued.deficits, 0);
  const pool = ledger.factionResources, port = economy._testing.buildPulsePort();
  const facilities = ledger.factionAccess.pirateFacilities().granted;
  const materials = require("../src/_secondary/pirateFactoryMaterials");
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog,
    getStockRow: () => ({ quantity: 0, price: 1 }), adjustStock: () => { throw Error("public stock touched"); }, commitFactionSource() {} });
  const stations = materials.materialStations(ledger, catalog, supply.stations()).filter(s => FACTIONS.includes(s.factionID));
  const typeRegistry = require("../src/services/inventory/itemTypeRegistry");
  const hulls = ["Drake", "Hurricane", "Harbinger", "Harbinger", "Brutix"];
  const production = FACTIONS.map((factionID, index) => {
    const factory = facilities.find(f => f.factionID === factionID);
    const resolution = typeRegistry.resolveItemByName(hulls[index], { exactOnly: true });
    const hull = resolution.match || typeRegistry.listItemTypes().find(row => row.categoryID === 6 && row.name === hulls[index]);
    assert.ok(hull, JSON.stringify({ name: hulls[index], resolution }));
    const recipe = industry.getRecipe(catalog.getGood(hull.typeID), factory.corporationID);
    assert.ok(recipe?.materials?.length, hulls[index]);
    return { ...factory, recipe, nextAtMs: now + 6 * 3600000, billsConsumed: 0, usedTritanium: 0 };
  });
  const initialFits = selectedIDs.size;
  const counters = Object.fromEntries(FACTIONS.map(factionID => [factionID, { trips: 0, oreVolumeM3: 0, jumps: 0 }]));
  const exercised = { ...population, flights: Object.fromEntries(selected.map(f => [f.flightID, f])),
    actors: Object.fromEntries([...selectedIDs].map(id => [id, population.actors[id]])) };
  universe._testing.setRuntimeStateForTest(exercised, now);
  let policy, peakWings = 0, maxStarts = 0, report = [], completeAt = null;
  let simulatedMinute = 0, simulationWorkBudgetExhausted = false;
  const steadyFlows = new Map();
  const portions = new Map(), recipes = new Map();
  const fit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  const capturedTrips = new Set();
  const closed = f => !f.lowsecExpedition || ["complete", "lost"].includes(f.lowsecExpedition.status);
  async function capture(at) {
    policy = require("../src/_secondary/mineralReservePolicy").buildPolicy(economyState, {
      config, livingState: population, catalog, stations,
      employer: require(root + "factionProductionOwners").getEmployer, balances: pool.listBalances(), usage: pool.usageSnapshot(),
      family: require("../src/services/mining/lowsecResourcePolicy").familyForTypeID,
      portion(typeID, stationID) {
        const key = `${typeID}:${stationID}`;
        if (!portions.has(key)) portions.set(key, require(root + "livingEconomyReprocessing").describeOrePortion(
          require("../src/services/reprocessing"), typeID, economy.getNpcRefineryEfficiency(stationID)));
        return portions.get(key);
      },
      fit,
      recipe(typeID, corporationID) {
        const key = `${typeID}:${corporationID}`;
        if (!recipes.has(key)) recipes.set(key, industry.getRecipe(catalog.getGood(typeID), corporationID));
        return recipes.get(key);
      }, receipt: plan => pool.getOperation(plan.corporationID, plan.token),
    }, at);
    economyState.mineralReservePolicy = policy;
    const inputPlan = { rows: [] };
    require("../src/_secondary/mineralReserveInputs").addReserveInputs(inputPlan, policy, {
      nowMs: at, available: (factionID, typeID, stationID) => pool.available(factionID, typeID, stationID),
    });
    // Declare the bill as a real factory input request. The native freight
    // planner can lend strategic minerals to production, but a reserve-only
    // request is not a production bill and cannot model this consumption sink.
    for (const line of production) for (const material of line.recipe.materials) {
      const quantity = material.quantityPerRun;
      inputPlan.rows.push({ demandID: `263-bill:${line.factionID}:${material.typeID}`,
        corporationID: line.corporationID, stationID: line.stationID, systemID: line.systemID,
        typeID: material.typeID, remainingQuantity: quantity,
        missingQuantity: Math.max(0, quantity - pool.available(line.factionID, material.typeID, line.stationID)),
        demandKind: "production_input", demandClass: "replacement", demandCreatedAtMs: at });
    }
    economy._testing.applyStockInputPlan(inputPlan);
    const usage = pool.usageSnapshot();
    const flows = new Map(FACTIONS.map(factionID => [factionID, { refined: 0, used: 0 }]));
    for (const row of usage.rows) if (row.typeID === 34 && flows.has(row.factionID)) {
      const totals = require("../src/_secondary/factionResourceUsage").rates(row, usage.clock.onlineMs);
      flows.get(row.factionID).refined += totals.refined;
      flows.get(row.factionID).used += totals.used;
    }
    for (const [factionID, flow] of flows) {
      const steady = steadyFlows.get(factionID) || { positiveNetSamples: 0, recentNetSamples: [], at: now };
      if (at - steady.at < 3600000) continue;
      const net = flow.refined - flow.used;
      steady.positiveNetSamples = net > 0 ? steady.positiveNetSamples + 1 : 0;
      steady.recentNetSamples = [...steady.recentNetSamples.slice(-2), net];
      steady.at = at; steadyFlows.set(factionID, steady);
    }
    report = policy.factions.filter(f => FACTIONS.includes(f.factionID)).map(f => {
      const trit = f.minerals.find(m => m.name === "Tritanium"), line = production.find(p => p.factionID === f.factionID);
      const headquarters = facilities.filter(base => base.factionID === f.factionID && base.kind === "headquarters")
        .map(base => ({ stationID: base.stationID, ready: pool.available(f.factionID, 34, base.stationID), target: 200000 }));
      const gaps = f.minerals.flatMap(m => m.bases.filter(b => b.ready < b.working).map(b => ({ mineral: m.name,
        station: b.stationID, ready: b.ready, working: b.working })));
      return { factionID: f.factionID, bases: f.bases.length, headquarters,
        allHeadquartersBaseBuffers: headquarters.every(base => base.ready >= base.target),
        strategicProgressPercent: trit.ready / trit.strategic * 100, fullBuffers: gaps.length === 0, gaps,
        readyTritanium: trit.ready, workingTritanium: trit.working, strategicTritanium: trit.strategic,
        refinedPerDay: trit.refinedPerDay, usedPerDay: trit.burnPerDay, netPerDay: trit.netPerDay,
        billsConsumed: line.billsConsumed, usedTritanium: line.usedTritanium,
        positiveNetSamples: steadyFlows.get(f.factionID)?.positiveNetSamples || 0,
        recentNetSamples: steadyFlows.get(f.factionID)?.recentNetSamples || [], ...counters[f.factionID] };
    });
  }
  await capture(now);
  const carriers = selected.filter(f => population.actors[f.actorIDs[0]]?.role === "hauler");
  console.log("263_ACCEPTANCE_SETUP", JSON.stringify({ actors: selectedIDs.size, flights: selected.length, bases: stations.length }));
  // Five-minute dispatch batches are deliberately slower than production's
  // minute cadence. The backup clock also gets only one native update per batch
  // (a conservative fifth of online renewal credit). Usage time advances by
  // every online minute, so income/use rates and working targets are not inflated.
  // Count the same 140 seconds of work while the owner's other jobs can
  // deschedule this Nice=10 process. The outer job/test timeouts still apply.
  const simulationCpuStart = process.cpuUsage(), simulationCpuBudgetUs = 140000000;
  const simulationWallStart = performance.now(), simulationWallBudgetMs = 120000;
  for (let minute = 0; minute <= 30 * 1440; minute += 5) {
    const cpu = process.cpuUsage(simulationCpuStart);
    // Finish with the existing acceptance assertions before the fixed outer
    // timeout, including when Nice=10 work is descheduled by another job.
    if (cpu.user + cpu.system >= simulationCpuBudgetUs ||
        performance.now() - simulationWallStart >= simulationWallBudgetMs) {
      simulationWorkBudgetExhausted = true; break;
    }
    simulatedMinute = minute;
    const at = now + minute * 60000;
    const started = performance.now(), timings = {};
    const measure = (stage, previous) => (timings[stage] = performance.now() - previous, performance.now());
    let previous = started;
    for (let tick = minute ? minute - 4 : 0; tick <= minute; tick++) pool.advanceUsageClock(now + tick * 60000);
    // Tick only the existing borrowed crews. Every gate and endpoint uses the
    // native journey engine and fitted movement estimate, with no teleport.
    for (const flight of selected) for (let step = 0; flight.missionJourney && flight.nextTransitionAtMs <= at && step < 64; step++) {
      universe.journeys.tick(space, flight, flight.nextTransitionAtMs);
    }
    universe.expeditions.tick(at);
    previous = measure("journeysAndMining", previous);
    for (const flight of selected) {
      const op = flight.lowsecExpedition;
      if (flight.family !== "miner" || !op?.supply || op.status !== "complete" || capturedTrips.has(op.ownerID)) continue;
      capturedTrips.add(op.ownerID);
      const row = counters[flight.homeFactionID]; row.trips++; row.jumps += op.systemIDs.length - 1;
      row.oreVolumeM3 += flight.miningManifest?.totalVolumeM3 || 0;
    }
    if (minute % 15 === 0) {
      // These are the exact native pulse stages used by the runtime, scoped to
      // faction custody. The public stock adapter above rejects all writes.
      require(root + "livingFactionLogistics").prepareMiningDeposits(economyState, population);
      await port.processPendingMiningDeposits(population, new Map(), at, undefined, supply.adjustStocks);
      await require(root + "livingEconomyPulseStages/18-oreReprocessing").run({ port,
        pass: { get: () => new Map() }, nowMs: at });
    }
    previous = measure("settlementAndCapture", previous);
    for (const line of production) {
      if (at < line.nextAtMs) continue;
      const items = line.recipe.materials.map(m => ({ typeID: m.typeID, quantity: m.quantityPerRun }));
      if (!items.every(item => pool.available(line.factionID, item.typeID, line.stationID) >= item.quantity)) continue;
      const token = `263-production:${line.factionID}:${line.billsConsumed}`;
      const reserved = pool.reserve({ corporationID: line.corporationID, stationID: line.stationID, token, items,
        nowMs: at, authority: "living-economy", reason: `NPC industry input reservation ${token}` });
      assert.equal(reserved.success, true);
      assert.equal(pool.consume({ corporationID: line.corporationID, token, nowMs: at }).success, true);
      line.billsConsumed++; line.usedTritanium += items.find(item => item.typeID === 34)?.quantity || 0;
      line.nextAtMs = at + 6 * 3600000;
    }
    // Use real freight for ore at drop-off berths and mineral placement at
    // other bases. Native route assignment/load/arrival settlement owns it.
    const work = port.factionLogistics;
    if (minute % 15 === 0) await work.plan(exercised, at);
    for (const flight of carriers) {
      const reposition = flight.freightReposition;
      if (reposition?.status === "enroute") {
        const route = flight.dynamicRouteSpec;
        reposition.fixtureDueAtMs ||= at + Math.max(60000, require(root + "livingEconomyRoutePlanner")
          .getEstimatedTravelMinutes(route.systemIDs.length - 1) * 60000);
        if (at < reposition.fixtureDueAtMs) continue;
        flight.currentNodeIndex = route.systemIDs.length - 1;
        flight.currentSystemID = route.systemIDs.at(-1); flight.phase = "docked";
        economy.notifyStationArrival(flight, reposition.targetStationID, at);
      }
      if (!flight.freightJobID) continue;
      const job = economyState.jobs[flight.freightJobID];
      if (!job || job.status !== "in_transit") continue;
      // The freight's ordinary scheduler is outside this fixture. Account its
      // native route's full estimated travel time before its arrival callback.
      job.fixtureDueAtMs ||= at + Math.max(60000, require(root + "livingEconomyRoutePlanner").getEstimatedTravelMinutes(flight.dynamicRouteSpec.systemIDs.length - 1) * 60000);
      if (at < job.fixtureDueAtMs) continue;
      const route = flight.dynamicRouteSpec;
      flight.currentNodeIndex = route.systemIDs.length - 1; flight.currentSystemID = route.systemIDs.at(-1); flight.phase = "docked";
      assert.equal(economy.notifyStationArrival(flight, job.destinationStationID, at), true);
    }
    work.reconcile(exercised, at);
    previous = measure("freight", previous);
    const before = selected.filter(f => f.family === "miner" && f.lowsecExpedition?.supply && !closed(f)).length;
    universe.expeditions.dispatchPirates(at);
    const after = selected.filter(f => f.family === "miner" && f.lowsecExpedition?.supply && !closed(f)).length;
    measure("dispatch", previous);
    if (minute < 15) console.log("263_STAGE_TIMINGS", JSON.stringify({ minute, ...timings }));
    maxStarts = Math.max(maxStarts, after - before);
    peakWings = Math.max(peakWings, selected.filter(f => f.family === "miner" && f.lowsecExpedition?.supply && !closed(f)).length);
    if (minute % 60 === 0) await capture(at);
    if (minute % 60 === 0 && minute) console.log("263_ACCEPTANCE_DAY", JSON.stringify({ day: minute / 1440,
      factions: report.map(r => ({ factionID: r.factionID, ready: r.readyTritanium, working: r.workingTritanium,
        gaps: r.gaps.length, billsConsumed: r.billsConsumed, trips: r.trips, net: r.netPerDay })) }));
    // Owner, 4 Oct (DECISIONS-queue-20261002): the release needs every HQ's
    // 200k shelf and steady positive net Tritanium, not the multi-week burst
    // buffers or 500M strategic floor. Measure positive online-window net use
    // at three consecutive hourly captures from native refinery credits less
    // actual recipe consumption. Cargo arrives in batches, so an hour with
    // no refinery arrival need not imply a negative sustained rate. Freight
    // never counts as income. Keep the full targets and production sink.
    // Stock can arrive and be consumed between hourly captures. Check the
    // actual post-settlement shelves on every batch, then capture the same
    // balances we will assert. Hourly samples still establish sustained net.
    const shelvesReady = facilities.filter(base => base.kind === "headquarters")
      .every(base => pool.available(base.factionID, 34, base.stationID) >= 200000);
    if (minute >= 6 * 60 && shelvesReady && report.every(r => r.netPerDay > 0 && r.positiveNetSamples >= 3)) {
      await capture(at);
      if (report.every(r => r.allHeadquartersBaseBuffers && r.netPerDay > 0 && r.positiveNetSamples >= 3)) {
        completeAt = minute; break;
      }
    }
  }
  await capture(now + simulatedMinute * 60000 + 60000);
  const freight = require(root + "livingFactionLogistics"), accessSnapshot = scopedAccess.planningSnapshot();
  const freightTargets = freight.buildTargets({ state: economyState, livingState: exercised, pool,
    access: accessSnapshot, catalog, requirements: port.getStockInputPlan().rows, resolveFit: fit });
  const freightChoices = freight.buildOpportunities({ targets: freightTargets, state: economyState, pool,
    access: accessSnapshot, catalog, routePlanner: require(root + "livingEconomyRoutePlanner"),
    earmarks: Object.values(economyState.refineEarmarks || {}), nowMs: now + simulatedMinute * 60000 });
  console.log("263_FREIGHT", JSON.stringify({ targets: [...freightTargets.values()].filter(r => r.typeID === 34),
    choices: freightChoices.filter(r => r.good.typeID === 34).map(r => ({ source: r.sourceStation.stationID,
      destination: r.destinationStation.stationID, available: r.sourceAvailable, needed: r.destinationNeeded })),
    jobs: Object.values(economyState.jobs).filter(j => j.typeID === 34).map(j => ({ from: j.sourceStationID,
      to: j.destinationStationID, quantity: j.quantity, status: j.status })), failures: economyState.stageFailures,
    carriers: carriers.map(f => ({ id: f.flightID, phase: f.phase, job: f.freightJobID,
      reposition: f.freightReposition, system: f.currentSystemID, lastError: f.lastError })) }));
  const result = { checkpointBatches: batches.length,
    fullRewrites: batches.filter(b => b.fullRewrite).length,
    hours: simulatedMinute / 60, completeAt, simulationWorkBudgetExhausted,
    peakWings, maxStarts, initialFits, actorsBefore,
    actorsAfter: Object.keys(population.actors).length, factions: report };
  console.log("263_ACCEPTANCE", JSON.stringify(result));
  assert.equal(simulationWorkBudgetExhausted, false, "acceptance must finish on its gameplay conditions");
  assert.ok(completeAt !== null, "every required shelf and sustained net income must complete the run");
  assert.equal(result.actorsAfter, actorsBefore);
  // Owner decision, 14 Oct 2026: no trip caps; only existing eligible ore crews bound active trips and starts.
  const oreWingCount = selected.filter(f => f.family === "miner").length;
  assert.ok(peakWings > 0 && peakWings <= oreWingCount);
  assert.ok(maxStarts > 2 && maxStarts <= oreWingCount);
  for (const stationID of [60012781, 60013069, 60014326]) {
    const hq = report.flatMap(r => r.headquarters).find(base => base.stationID === stationID);
    assert.ok(hq && hq.ready >= 200000, `required HQ ${stationID}: ${JSON.stringify(hq)}`);
  }
  assert.ok(report.every(r => r.headquarters.length > 0 && r.allHeadquartersBaseBuffers && r.trips > 0 &&
    r.netPerDay > 0 && r.positiveNetSamples >= 3 && r.recentNetSamples.every(net => net > 0) &&
    r.strategicTritanium === 500000000), JSON.stringify(result));
});
