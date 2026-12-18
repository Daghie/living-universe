"use strict";

const test = require("node:test"), assert = require("node:assert/strict");
const root = "../../src/space/npc/ambientTraffic/";
const { finishPendingSave, waitForSave } = require("./finishPending");

module.exports = function miningSupplyJourney(factionID) {
  const reference = require("./referenceData");
  const linked = reference.linkWorldData();
  const skip = linked.available ? reference.requireTables(["dungeonAuthority", "dungeonClientContent"]) || false : linked.reason;
  test(`fresh faction ${factionID}: required ice uses legal sources, refits, returns and refines at its dock`, { skip }, async t => {
    const space = require("../../src/space/runtime"), world = require("../../src/space/worldData");
    const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
    let marketCalls = 0;
    const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
      marketDaemonClient: { call() { marketCalls++; throw Error("UNEXPECTED_ISOLATED_MINING_MARKET_CALL"); } } });
    const runtime = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({ spaceRuntime: space,
      livingEconomyRuntime: economy, corporationStockLedger: ledger, config: { miningMissionsEnabled: true } });
    let clock = 1_792_000_000_000;
    const population = runtime.plan.buildPopulationPlan(1000, clock);
    runtime._testing.setRuntimeStateForTest(population, clock);
    ledger.factionAccess.configure(population);
    assert.equal(runtime.machines.ensureCorporationStockGenesis(population, clock).deficits, 0);
    const state = require(root + "livingEconomyState").buildDefaultState();
    economy._testing.setRuntimeStateForTest(state, clock);
    const port = economy._testing.buildPulsePort(), catalog = port.catalog;
    const policy = await port.refreshMineralPolicy(population, clock);
    assert.equal(policy.config.iceProductMinimum, 100);
    const faction = policy.factions.find(f => f.factionID === factionID);
    if (factionID <= 500004) assert.ok(faction.miners.some(row => row.capacityM3 > 6000), "real whole-wing capacity is captured");
    const demand = require(root + "livingPirateIceDemand").forPort(port);
    const wants = demand.shortages(policy, []).filter(row => row.factionID === factionID);
    assert.ok(wants.length >= 1);
    const products = catalog.TRADE_GOODS.filter(g => g.category === catalog.CATEGORY.ICE_PRODUCT);
    assert.equal(products.length, 7);
    const refusals = [], trips = [], coveredProducts = new Set();
    const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ...port, ledger });
    try {
      for (const [index, want] of wants.entries()) {
        let remaining = want.shortage;
        for (let trip = 0; remaining > 0 && trip < 8; trip++) {
          const request = { missionID: `MM-supply-${factionID}-${index}-${trip}`, typeID: want.oreTypeID,
            typeName: want.oreTypeName, requestedUnits: remaining, resourceFamily: "ice",
            requiredIceSupply: want.requiredIceSupply === true,
            corporationID: want.corporationID, factionID, stationID: want.stationID,
            destinationStationID: want.stationID, destinationSystemID: want.systemID, nowMs: clock + 1000 };
          let plan;
          for (let turn = 0; turn < 240; turn++) {
            plan = runtime.missions.planKnownSpaceIce({ ...request, nowMs: request.nowMs + turn * 1000 });
            if (plan.success || !/BACKLOG/.test(plan.errorMsg || "")) break;
          }
          if (!plan.success) {
            refusals.push({ raw: want.oreTypeName, product: want.mineralTypeName, reason: plan.errorMsg });
            assert.match(plan.errorMsg, /NO_REACHABLE|NO_LEGAL|NOT_AUTHORIZED|INSUFFICIENT_UNCOMMITTED_ICE/,
              "only a source/permission refusal is acceptable; missing ships, fits or equipment is a defect");
            break;
          }
          const flight = population.flights[plan.data.flightID], actors = flight.actorIDs.map(id => population.actors[id]);
          assert.equal(flight.homeFactionID, factionID);
          assert.equal(Boolean(flight.pirateMining), plan.data.pirateTrip === true);
          const oldTokens = actors.map(a => a.stockReservationID);
          const needsRefit = actors.some(a => a.role === "miner" && a.miningFitRole !== "ice");
          const previousCycle = Number(flight.miningCycleNumber) || 0;
          const claimed = runtime.missions.claimMinerFlightForMission(flight.flightID, request.missionID, request.typeID,
            { ...request, dynamicIceJourney: true });
          if (plan.data.pirateTrip) assert.equal(claimed.errorMsg, "DEDICATED_PIRATE_MINER");
          else assert.equal(claimed.success, true, claimed.errorMsg);
          const assigned = await finishPendingSave(() => runtime.missions.claimKnownSpaceIce({ ...request, routeID: plan.data.routeID,
            systemID: plan.data.systemID, icePlan: plan.data, iceClaim: plan.data.claim }), {
            accept: result => !/^MINING_REFIT_(INTENT|PROJECTION|COMPLETION)_PENDING$/.test(result?.errorMsg || ""),
            label: "required ice wing refit",
          });
          assert.equal(assigned.success, true, assigned.errorMsg);
          assert.equal(flight.knownSpaceIceExpedition.requiredIceSupply, true);
          const territory = require(root + "livingTerritorialPopulation");
          assert.equal(territory.requiredIceRoutes(world).canMine(factionID, plan.data.systemID), true);
          if (plan.data.pirateTrip) {
            assert.ok(flight.knownSpaceIceExpedition.pirate);
            assert.ok(!flight.missionID, "a pirate ice trip never takes an ordinary mining claim");
          }
          assert.ok(actors.some(a => a.miningFitRole === "ice"));
          if (needsRefit) assert.ok(actors.some((a, i) => a.stockReservationID !== oldTokens[i]), "the first ice switch issues its finite fit");
          const sourceIDs = new Set(plan.data.field.members.map(row => Number(row.entityID)));
          const sourceRows = () => Object.values(require("../../src/services/mining/miningRuntimeState")
            .readPersistedSystemEntities(plan.data.systemID)).filter(row => sourceIDs.has(Number(row.itemID || row.entityID)) && Number(row.yieldTypeID) === request.typeID)
            .reduce((sum, row) => sum + Math.max(0, Number(row.remainingQuantity) || 0), 0);
          const before = sourceRows();
          assert.ok(before > 0, "the exact chosen field has finite persisted ice before extraction");
          const receipts = new Map();
          const transitSystemIDs = new Set();
          const capture = () => {
            const receipt = flight.miningManifest?.virtualMiningAccounting;
            if (receipt?.transactionID && Number(flight.miningManifest.cycleNumber) > previousCycle) {
              receipts.set(receipt.transactionID, structuredClone(receipt));
            }
          };
          let delivered = 0;
          for (let step = 0; step < 700; step++) {
            for (const systemID of flight.missionJourney?.systemIDs || []) {
              transitSystemIDs.add(systemID);
              if (plan.data.pirateTrip) assert.notEqual(
                require(root + "livingLowsecCorridors").forWorld(world).classify(systemID), "highsec",
                `pirate ice transit cannot enter highsec system ${systemID}`);
            }
            if (flight.missionJourney) assert.equal(territory.runFlight(population, flight, {}, world, clock, () => true, () => false), true,
              "scheduled entry accepts every leg of the authorized required-ice journey");
            runtime.journeys.tick(space, flight, clock);
            if (process.env.EVEJS_DURABLE_FENCE_QUEUE === "1") await waitForSave("npcRuntimeState", "miningRuntimeState");
            capture();
            runtime.expeditions.tick(clock);
            if (process.env.EVEJS_DURABLE_FENCE_QUEUE === "1") await waitForSave("npcRuntimeState", "miningRuntimeState");
            capture();
            if (flight.knownSpaceIceExpedition?.depositID) {
              await economy._testing.processPendingMiningDeposits(population, new Map(), clock + 1, null, supply.adjustStocks);
            }
            if (flight.knownSpaceIceExpedition?.status === "complete") {
              const op = flight.knownSpaceIceExpedition;
              delivered = op.deliveredUnits;
              const deposit = state.miningDeposits[op.depositID];
              assert.equal(deposit.destinationStationID, want.stationID);
              assert.equal(deposit.status, "delivered");
              assert.ok(delivered > 0);
              // Native critical cycles add explicit bonus yield; waste consumes
              // source without cargo. Check both exact equations, as in the
              // existing knownSpaceIceRuntimeJourneyWorld regression.
              for (const receipt of receipts.values()) {
                assert.equal(receipt.unassignedDepletedUnits, 0);
                assert.equal(receipt.depletedUnits + receipt.criticalUnits, receipt.transferredUnits + receipt.wastedUnits);
              }
              const total = key => [...receipts.values()].reduce((sum, receipt) => sum + receipt[key], 0);
              assert.equal(before - sourceRows(), total("depletedUnits"), "the chosen field matches exact depletion receipts");
              assert.equal(delivered, total("transferredUnits"), "delivered cargo matches exact transfer receipts, including critical cycles");
              const balances = ledger.factionResources.listBalances();
              await economy._testing.processPendingMiningDeposits(population, new Map(), clock + 2, null, supply.adjustStocks);
              assert.deepEqual(ledger.factionResources.listBalances(), balances, "deposit replay preserves stock");
              break;
            }
            clock = Math.max(clock + 60_000, Number(flight.nextTransitionAtMs) || clock);
          }
          assert.ok(delivered > 0, JSON.stringify({ op: flight.knownSpaceIceExpedition, journey: flight.missionJourney }));
          const source = world.getSolarSystemByID(plan.data.systemID);
          trips.push({ raw: want.oreTypeName, typeID: want.oreTypeID, units: delivered,
            source: source?.solarSystemName || plan.data.systemID, systemID: plan.data.systemID,
            regionID: source?.regionID, security: source?.security,
            transitSystemIDs: [...transitSystemIDs],
            sourceFactionID: require(root + "livingEmpireTerritory").owner(source) });
          remaining = Math.max(0, remaining - delivered);
          const released = runtime.missions.releaseKnownSpaceIce(flight.flightID, request.missionID, clock + 1);
          assert.ok(released === true || released?.success, JSON.stringify(released));
          runtime.missions.releaseMinerFlightClaim(flight.flightID, request.missionID);
          clock += 1000;
        }
        // Refine only at the faction's real authorized dock using the existing
        // run owner. Frozen outputs and debit/credit receipts remain authoritative.
        for (let step = 0; step < 8; step++) await require(root + "livingEconomyPulseStages/18-oreReprocessing").run({
          port, pass: new Map([["stockMap", new Map()]]), nowMs: clock + step + 1 });
      }
      assert.ok(trips.length > 0, "this faction completes at least one legal ice trip");
      const fresh = await port.refreshMineralPolicy(population, clock + 3600000);
      const materials = fresh.factions.find(f => f.factionID === factionID).materials;
      const holdings = {};
      for (const product of products) {
        const held = ledger.factionResources.listBalances().filter(row => row.factionID === factionID && row.typeID === product.typeID)
          .reduce((sum, row) => sum + row.available, 0);
        if (held >= 100) coveredProducts.add(product.name);
        holdings[product.name] = held;
        assert.equal(materials.find(row => row.typeID === product.typeID).covered, held,
          `finished product ${product.name} counts once`);
      }
      t.diagnostic(JSON.stringify({ factionID, minimum: 100, wants, trips, holdings, suppliedProducts: [...coveredProducts], refusals }));
      assert.equal(coveredProducts.size, 7, "required cross-space ice trips supply all seven refined products");
      assert.equal(marketCalls, 0);
    } finally { space._testing.clearScenes(); }
  });
};
