"use strict";

const assert = require("assert");
const path = require("path");

const config = require(path.join(__dirname, "../src/config"));
const { marketDaemonClient } = require(path.join(
  __dirname,
  "../src/services/market/marketDaemonClient",
));
const catalog = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyCatalog",
));
const livingUniverseRuntime = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingUniverseRuntime",
));
const livingEconomyRuntime = require(path.join(
  __dirname,
  "../src/space/npc/ambientTraffic/livingEconomyRuntime",
));

async function main() {
  assert.strictEqual(config.livingEconomyEnabled, true, "living economy config must be enabled");
  // This verifier temporarily swaps the in-process economy state to test the
  // cargo lifecycle. Disable background pulses in this short-lived process so
  // that synthetic state can never be persisted over a running installation.
  config.livingEconomyEnabled = false;
  assert.ok(catalog.STATIONS.length >= 1_600, "universal station catalog did not cover reachable NPC-station space");
  // 9fccffe7 supplies the finite faction recipes; 12640fdd adds Morphite;
  // 573d507d adds three isotopes, d9789f2b (#252) the gas and ice harvesters,
  // 4ef13ed8 (#275) the Imicus, Magnate and Probe cargo frigates.
  // #553: 460 -> 571, all from factionProductionGoods.json: ee79dae2b +50 lore-fleet hulls, aae657415 +52 lore-fleet
  // items and T1 invention sources (28 modules, 17 ammo, 4 drones, 2 mining, 1 exploration), 803c08e4d +9 combat
  // drones for gun and missile AI fits. server/tests/verifyLivingEconomyCounts.test.js keeps these pins honest.
  assert.strictEqual(catalog.GOODS.length, 572, "unexpected living-economy goods count");
  assert.strictEqual(catalog.PROCUREMENT_GOODS.length, 52, "unexpected procurement input count");
  // 573d507d buys the three refined isotopes as industrial inputs.
  assert.strictEqual(catalog.PROCUREMENT_INPUT_GOODS.length, 67, "unexpected industrial procurement input count");
  assert.ok(catalog.PROCUREMENT_GOODS.every((good) => good.productionBatch === 0),
    "raw procurement inputs must not be manufactured");
  assert.strictEqual(new Set(catalog.PROCUREMENT_INPUT_GOODS.map((good) => good.typeID)).size,
    catalog.PROCUREMENT_INPUT_GOODS.length, "procurement must count each input once");
  assert.strictEqual(new Set(catalog.TRADE_GOODS.map((good) => good.typeID)).size,
    catalog.TRADE_GOODS.length, "the trade catalog must contain each item exactly once");
  const morphite = catalog.TRADE_GOODS.find((good) => good.name === "Morphite");
  assert.ok(morphite && catalog.isMineralGood(morphite));
  assert.strictEqual(morphite.targetQuantity, 200);
  assert.ok(catalog.PROCUREMENT_INPUT_GOODS.includes(morphite));
  for (const name of ["Mercoxit", "Mercoxit II-Grade", "Mercoxit III-Grade"]) {
    const ore = catalog.TRADE_GOODS.find((good) => good.name === name);
    assert.ok(ore && catalog.isMiningResourceGood(ore), `${name} must remain modeled raw ore`);
    assert.strictEqual(ore.productionBatch, 0);
    assert.ok(!catalog.GOODS.includes(ore), `${name} must not be a seeded manufactured good`);
  }
  assert.strictEqual(catalog.FREIGHT_ROUTES.length, 10, "unexpected freight route count");

  const populationTarget = 400;
  const population = livingUniverseRuntime.plan.buildPopulationPlan(populationTarget, Date.now());
  const roles = {};
  for (const actor of Object.values(population.actors)) {
    roles[actor.role] = (roles[actor.role] || 0) + 1;
  }
  // The configured population is a ceiling, not a quota -- see the comment at the
  // end of buildTerritorialPopulation in livingTerritorialPopulation.js. Unplaceable
  // roles and fractional fleets leave budget unused rather than inventing traffic to
  // spend it, which is the position #204 settled and 8950c13 relaxed the launcher for.
  //
  // So this is a floor and a ceiling, not an equality. The floor is 95% of target:
  // measured over targets 100/200/400/600/1000 the planner returns 95/193/386/577/957,
  // deterministic across seeds, and the worst of those ratios is 95.0%. A planner that
  // leaves more than one pilot in twenty on the table has changed shape enough to look at.
  const plannedActorCount = Object.keys(population.actors).length;
  const populationFloor = Math.round(populationTarget * 0.95);
  assert.ok(plannedActorCount <= populationTarget,
    `the planner exceeded its ceiling: ${plannedActorCount} > ${populationTarget}`);
  assert.ok(plannedActorCount >= populationFloor,
    `the planner left too much budget unused: ${plannedActorCount} < ${populationFloor}`);
  for (const role of ["hauler", "escort", "miner", "mining_support"]) {
    assert.ok(roles[role] > 0, `the population needs ${role} pilots`);
  }
  const employers = require(path.join(__dirname, "../src/services/corporation/empireEmployers"));
  for (const actor of Object.values(population.actors)) {
    const employer = employers.getEmployer(actor.corporationID);
    if (employer) assert.ok(employer.families.includes(population.flights[actor.flightID].family),
      `${employer.corporationName} received work outside its specialty`);
  }

  const tamaStock = new Map([
    ["60003760:210", { station_id: 60003760, type_id: 210, quantity: 100_000, price: 14.5 }],
    ["60005203:210", { station_id: 60005203, type_id: 210, quantity: 0, price: 14.5 }],
  ]);
  const secureCandidate = livingEconomyRuntime._testing.findFreightCandidate({
    routeID: "jita_tama",
    currentNodeIndex: 0,
    currentSystemID: 30000142,
    direction: 1,
    logisticsProfile: {
      logisticsClass: "secure",
      capacityM3: 18_000,
      shipmentMultiplier: 4,
      maximumCargoValueISK: 500_000_000,
      lowSecurityAccess: true,
    },
  }, tamaStock);
  assert.ok(secureCandidate, "a governed secure transport must accept Tama work");
  assert.strictEqual(secureCandidate.riskBand, "lowsec");
  assert.strictEqual(secureCandidate.logisticsProfile.logisticsClass, "secure");
  // Owner decision, 21 October 2026 (routePlanner.routeSupportsProfile): every real hauler band may fly any security
  // band; hull bands size and price the load, native gate/base checks and shipment escort custody authorize the trip.
  // This row used to assert the pre-decision rule ("an ordinary regional transport must reject Tama work", #344).
  const regionalCandidate = livingEconomyRuntime._testing.findFreightCandidate({
    routeID: "jita_tama",
    currentNodeIndex: 0,
    currentSystemID: 30000142,
    direction: 1,
    logisticsProfile: {
      logisticsClass: "regional",
      capacityM3: 12_000,
      shipmentMultiplier: 3,
      maximumCargoValueISK: 100_000_000,
      lowSecurityAccess: false,
    },
  }, tamaStock);
  assert.ok(regionalCandidate, "an ordinary regional transport may take Tama work (owner decision 21 Oct 2026)");
  assert.strictEqual(regionalCandidate.riskBand, "lowsec");
  assert.strictEqual(regionalCandidate.logisticsProfile.logisticsClass, "regional");
  assert.ok(regionalCandidate.quantity * 1 > 0 && regionalCandidate.cargoVolume <= 12_000,
    "the regional hull is still sized by its own hold, not the secure one's");

  const iceStock = new Map([
    ["60000880:16272", { station_id: 60000880, type_id: 16272, quantity: 100_000, price: 95 }],
    ["60003760:16272", { station_id: 60003760, type_id: 16272, quantity: 0, price: 95 }],
  ]);
  const iceCandidate = livingEconomyRuntime._testing.findFreightCandidate({
    routeID: "jita_halaima",
    currentNodeIndex: 4,
    currentSystemID: 30002781,
    direction: -1,
    logisticsProfile: {
      logisticsClass: "trunk",
      capacityM3: 650_000,
      shipmentMultiplier: 50,
      maximumCargoValueISK: 2_500_000_000,
      lowSecurityAccess: false,
    },
  }, iceStock);
  assert.ok(iceCandidate, "Halaima ice products must produce Jita-bound trunk work");
  assert.strictEqual(iceCandidate.good.typeID, 16272);
  assert.ok(iceCandidate.cargoVolume <= iceCandidate.logisticsProfile.capacityM3);

  const cargoTestFlight = {
    family: "hauler",
    freightJobID: "LEF-VERIFY",
  };
  const cargoTestJob = {
    jobID: "LEF-VERIFY",
    status: "reserving",
    typeID: 222,
    quantity: 12_000,
  };
  livingEconomyRuntime._testing.setRuntimeStateForTest({
    ...require(path.join(
      __dirname,
      "../src/space/npc/ambientTraffic/livingEconomyState",
    )).buildDefaultState(),
    jobs: { "LEF-VERIFY": cargoTestJob },
  });
  config.livingEconomyEnabled = true;
  assert.strictEqual(
    livingEconomyRuntime.shouldHoldFreightFlight(cargoTestFlight),
    true,
    "freighter departed before its reservation was committed",
  );
  assert.deepStrictEqual(livingEconomyRuntime.getFlightCargo(cargoTestFlight), []);
  cargoTestJob.status = "in_transit";
  assert.strictEqual(livingEconomyRuntime.shouldHoldFreightFlight(cargoTestFlight), false);
  assert.deepStrictEqual(livingEconomyRuntime.getFlightCargo(cargoTestFlight), [{
    typeID: 222,
    quantity: 12_000,
    singleton: false,
    cargoPurpose: "living_economy_manifest",
    freightJobID: "LEF-VERIFY",
  }]);
  cargoTestJob.status = "delivery_pending";
  assert.strictEqual(
    livingEconomyRuntime.shouldHoldFreightFlight(cargoTestFlight),
    true,
    "freighter departed before destination stock was committed",
  );
  assert.deepStrictEqual(livingEconomyRuntime.getFlightCargo(cargoTestFlight), []);
  config.livingEconomyEnabled = false;

  const key = { station_id: 60003760, type_id: 34 };
  const beforeRows = await marketDaemonClient.call("GetSeedStocks", { keys: [key] });
  assert.strictEqual(beforeRows.length, 1, "Jita Tritanium seed row is missing");
  const before = beforeRows[0];
  assert.ok(Number(before.quantity) >= 1, "Jita Tritanium stock is empty");

  const token = `living-economy-verify:${Date.now()}`;
  const reserveRequest = {
    ...key,
    delta_quantity: -1,
    new_quantity: null,
    new_price: Number(before.price),
    reason: "living economy verification reservation",
    adjustment_id: `${token}:reserve`,
    allow_create: false,
  };
  const first = await marketDaemonClient.call("AdjustSeedStock", reserveRequest);
  const duplicate = await marketDaemonClient.call("AdjustSeedStock", reserveRequest);
  assert.strictEqual(Number(first.quantity), Number(before.quantity) - 1);
  assert.strictEqual(Number(duplicate.quantity), Number(first.quantity));
  assert.strictEqual(first.applied, true);
  assert.strictEqual(duplicate.applied, false);

  const refund = await marketDaemonClient.call("AdjustSeedStock", {
    ...key,
    delta_quantity: 1,
    new_quantity: null,
    new_price: Number(before.price),
    reason: "living economy verification refund",
    adjustment_id: `${token}:refund`,
    allow_create: false,
  });
  assert.strictEqual(Number(refund.quantity), Number(before.quantity));

  console.log(JSON.stringify({
    ok: true,
    catalog: {
      stations: catalog.STATIONS.length,
      goods: catalog.GOODS.length,
      routes: catalog.FREIGHT_ROUTES.length,
    },
    population: {
      target: populationTarget,
      floor: populationFloor,
      actors: plannedActorCount,
      flights: Object.keys(population.flights).length,
      roles,
    },
    freightCargoLifecycle: {
      waitsForReservation: true,
      exactManifestWhileInTransit: true,
      waitsForDeliveryCommit: true,
    },
    market: {
      stationID: key.station_id,
      typeID: key.type_id,
      startingQuantity: Number(before.quantity),
      reservedQuantity: Number(first.quantity),
      duplicateApplied: duplicate.applied,
      restoredQuantity: Number(refund.quantity),
    },
  }, null, 2));
}

main()
  .catch((error) => {
    console.error(error.stack || error.message);
    process.exitCode = 1;
  })
  .finally(() => {
    if (marketDaemonClient._socket) {
      marketDaemonClient._backgroundReconnectEnabled = false;
      marketDaemonClient._socket.destroy();
    }
  });
