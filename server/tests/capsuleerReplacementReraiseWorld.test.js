"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

// Queue row 86a, overlap proof: the re-raise and the MINING-REACH 75c path
// ("grounded pilots get their fit freighted from below a source's shelf target")
// must not supply one pilot twice. They meet on one demand (identity
// encounterID|actorID) and one deployment claim (the issue token), so the goods
// 75c freight delivers are consumed by that one demand into that one claim.

const LOSS_ID = "loss-86a-overlap";
const T = 1_700_000_000_000;
const skip = reference.available ? false : reference.reason;

test("a repeated loss demand and a below-shelf freight delivery supply one pilot once", { skip, timeout: 170000 }, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, T);
  universe._testing.setRuntimeStateForTest(population, T);
  const catalog = require(root + "livingEconomyCatalog");
  const employers = require(root + "factionProductionOwners");
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const resolveFit = require(root + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));

  // A pilot whose fit is entirely catalog goods, at a station its faction can
  // transport to, with a second such station to freight the fit from.
  let chosen = null;
  for (const actor of Object.values(population.actors)) {
    const employer = employers.getEmployer(actor.corporationID);
    if (!employer || !employer.factionID || employer.pirate || !population.flights[actor.flightID]) continue;
    if (!catalog.getStation(actor.homeStationID)) continue;
    const fit = resolveFit(actor);
    if (!fit?.items?.length || !fit.items.every(item => catalog.getGood(item.typeID))) continue;
    if (fit.items.filter(item => Number(item.typeID) === Number(actor.shipTypeID))
      .reduce((sum, item) => sum + item.quantity, 0) !== 1) continue;
    const stations = ledger.factionAccess.stations("industry")
      .filter(row => Number(row.factionID) === Number(employer.factionID) &&
        ledger.factionAccess.authorizeTransport(employer, Number(row.stationID)));
    const home = stations.find(row => Number(row.stationID) === Number(actor.homeStationID));
    const source = stations.find(row => Number(row.stationID) !== Number(actor.homeStationID));
    if (!home || !source) continue;
    chosen = { actor, employer, fit, source }; break;
  }
  assert.ok(chosen, "a pilot with a fit and two faction stations exists in the population");
  const destination = Number(chosen.actor.homeStationID);
  const actor = { ...chosen.actor, stockDrawn: false, stockGeneration: 1,
    awaitingStockShipTypeID: chosen.actor.shipTypeID, awaitingStockSinceMs: T };

  // The loss raises its demand; six hours later the re-raise calls the same path.
  const state = require(root + "livingEconomyState").buildDefaultState();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    pilotProductionUsage: universe.inspect.getPilotProductionUsage() });
  economy._testing.setRuntimeStateForTest(state, T);
  const victim = { ...actor, deploymentItems: chosen.fit.items, shipName: "fixture loss" };
  const first = economy.registerReplacementLoss({ encounterID: LOSS_ID, victims: [victim], nowMs: T });
  assert.equal(first.length, 1, "the loss raised one demand");
  const demand = state.replacementDemands[first[0]];
  assert.equal(demand.status, "pending");
  const second = economy.registerReplacementLoss({ encounterID: LOSS_ID, victims: [victim], nowMs: T + 6 * 3_600_000 });
  assert.deepEqual(second, first, "the re-raise returns the same demand");
  assert.equal(Object.values(state.replacementDemands).filter(row => row.encounterID === LOSS_ID).length, 1,
    "one demand key for one loss");
  assert.deepEqual(economy.replacementDemandForLoss(LOSS_ID, actor.actorID),
    { demandID: demand.demandID, status: "pending" });

  // 75c: the grounded pilot is a freight destination for its own fit.
  const livingState = { actors: { [actor.actorID]: actor }, flights: {} };
  const requirements = economy.listReplacementRequirements();
  const buildTargets = require(root + "livingFactionLogistics").buildTargets;
  const targets = buildTargets({ state, livingState, pool: ledger.factionResources, access: ledger.factionAccess,
    catalog, requirements, resolveFit, nowMs: T });
  const hullItem = chosen.fit.items.find(item => Number(item.typeID) === Number(actor.shipTypeID));
  const target = targets.get(`${chosen.employer.factionID}:${destination}:${hullItem.typeID}`);
  assert.ok(target && target.quantity > 0, "the 75c planner books this pilot's fit");
  assert.equal(target.hasGrounded, true, "as a grounded destination");

  // 75c freight arrives: the same transfer and delivered settlement a job makes.
  const delivery = demand.requirements.map(item => ({ typeID: item.typeID, quantity: item.quantity }));
  ledger.factionResources.credit({ corporationID: chosen.employer.corporationID,
    stationID: Number(chosen.source.stationID), token: "fixture-75c-source", items: delivery, nowMs: T });
  const transfer = { corporationID: chosen.employer.corporationID, stationID: Number(chosen.source.stationID),
    destinationStationID: destination, token: "fixture-75c-freight", items: delivery };
  assert.equal(ledger.factionResources.transfer(transfer).success, true);
  assert.equal(ledger.factionResources.settleTransfer({ ...transfer, delivered: true, nowMs: T + 10 }).success, true);

  // The one demand consumes those goods into the one deployment claim.
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog,
    pilotProductionUsage: universe.inspect.getPilotProductionUsage(),
    getStockRow: () => ({ quantity: 0, price: 1 }), adjustStock: () => { throw Error("public stock used"); } });
  await economy._testing.processReplacementDemands(new Map(), T + 20, null, supply);
  assert.equal(demand.status, "fulfilled");
  assert.ok(demand.stockCreditedAtMs > 0, "staged into deployment custody once");
  const creditedAt = demand.stockCreditedAtMs;

  const deployment = require(root + "livingDeploymentSupply").createDeploymentSupply({ getLedger: () => ledger,
    npcData: require("../src/space/npc/npcData"), getReserveDepth: () => 0, markActorDirty: () => {},
    getSkillTier: () => actor.skillTier, requestSupply: () => {} });
  assert.equal(deployment.draw(actor, actor.shipTypeID, { nowMs: T + 30 }), "drawn");
  const issueToken = actor.stockReservationID;
  const issue = ledger.deployments.getIssue(chosen.employer.corporationID, issueToken);
  assert.equal(issue.status, "issued");
  assert.equal(String(issue.actorID), String(actor.actorID));

  // A replay of the raise, the staging and the draw changes nothing.
  assert.deepEqual(economy.registerReplacementLoss({ encounterID: LOSS_ID, victims: [victim], nowMs: T + 7 * 3_600_000 }),
    first);
  await economy._testing.processReplacementDemands(new Map(), T + 40, null, supply);
  assert.equal(demand.stockCreditedAtMs, creditedAt, "the staged credit is not applied twice");
  assert.equal(deployment.draw(actor, actor.shipTypeID, { nowMs: T + 50 }), "drawn");
  assert.deepEqual(ledger.deployments.getIssue(chosen.employer.corporationID, issueToken), issue,
    "the pilot's claim is one issue, not a second");

  // Conservation probe (ROUNDS-LESSONS 6 Dec, lesson 5): every fit unit credited
  // for the loss is issued once, and a restart of the economy credits none again.
  assert.equal((issue.items || []).reduce((sum, item) => sum + Number(item.quantity), 0),
    demand.requirements.reduce((sum, item) => sum + Number(item.quantity), 0),
    "credited fit units equal issued fit units");
  const restarted = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger,
    pilotProductionUsage: universe.inspect.getPilotProductionUsage() });
  restarted._testing.setRuntimeStateForTest(state, T + 60);
  await restarted._testing.processReplacementDemands(new Map(), T + 70, null, supply);
  assert.equal(demand.stockCreditedAtMs, creditedAt, "a restart credits the package no further");
  assert.equal(restarted.replacementDemandForLoss(LOSS_ID, actor.actorID).demandID, demand.demandID);
  assert.equal(deployment.draw(actor, actor.shipTypeID, { nowMs: T + 80 }), "drawn");
  assert.deepEqual(ledger.deployments.getIssue(chosen.employer.corporationID, issueToken), issue,
    "still one issue after the restart");
  // And the 75c planner no longer asks to freight this pilot a second fit.
  const afterTargets = buildTargets({ state, livingState, pool: ledger.factionResources, access: ledger.factionAccess,
    catalog, requirements: restarted.listReplacementRequirements(), resolveFit, nowMs: T + 90 });
  const afterTarget = afterTargets.get(`${chosen.employer.factionID}:${destination}:${hullItem.typeID}`);
  assert.ok(!afterTarget || afterTarget.hasGrounded !== true, "the drawn pilot is not a grounded freight destination");
});
