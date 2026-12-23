"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const industry = require(root + "livingEconomyIndustry");
const logistics = require(root + "livingFactionLogistics");
const owners = require(root + "factionProductionOwners");
const stateStore = require(root + "livingEconomyState");

// A factory builds until the pilots living at it have their spare ships AND its
// own shelf is free to send out (owner, 22 Dec 2026).
const pirate = owners.EMPLOYERS.find(row => row.factionID === 500010);
const product = catalog.GOODS.find(row => row.name === "'Arbalest' Cruise Launcher I");
const CEILING = 10; // the factory's shelf: one wing's worth and its reserve
const SATISFIED = Math.round(CEILING * 0.7);
const now = 1_800_000_000_000;
const station = { ...catalog.STATIONS[0], corporationID: pirate.corporationID, factionID: pirate.factionID,
  factionResourceAccess: true, hubTier: "local", security: -0.4, demand: {}, production: {} };
const key = `${pirate.factionID}:${station.stationID}:${product.typeID}`;

function pilot(actorID, extra = {}) {
  return { actorID, corporationID: pirate.corporationID, factionID: pirate.factionID, homeStationID: station.stationID,
    stockDrawn: true, fitItems: [{ typeID: product.typeID, quantity: 1 }], ...extra };
}
// What the real freight walk protects at this station for these pilots.
function walk(actors, reserveDepth = 2) {
  const access = { stations: () => [], authorizeTransport: () => true };
  return logistics.buildTargets({ state: { jobs: {} }, livingState: { actors, flights: {} }, access,
    pool: { listBalances: () => [], available: () => 0, getOperation: () => null },
    catalog: { PROCUREMENT_INPUT_GOODS: [], getGood: catalog.getGood }, requirements: [], reserveDepth,
    resolveFit: actor => ({ items: (actor.doctrineID === "ore-fit" ? actor.oreItems : actor.fitItems) || [] }) });
}
function minerPilot(quantity, actorID = "miner") {
  const items = [{ typeID: product.typeID, quantity }];
  return pilot(actorID, { role: "miner", shipTypeID: 1, fitItems: items, oreItems: items,
    miningFits: { ore: { doctrineID: "ore-fit", shipTypeID: 1 } } });
}
const crew = count => Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, pilot(`p${i}`)]));

function candidate(t, held, residentReserves) {
  t.mock.method(catalog, "getProducerCeiling", () => CEILING);
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  return industry._testing.buildCandidate(state, new Map(),
    (_map, _stationID, typeID) => ({ quantity: typeID === product.typeID ? held : 1e8, price: 1 }),
    station, product, now, { residentReserves });
}
const reserves = (actors, depth) => logistics.residentReserves(walk(actors, depth));

test("a shelf holding only the residents' spares is empty: the factory builds its shelf", t => {
  const kept = reserves(crew(20));
  assert.equal(kept.get(key), 40);
  const built = candidate(t, 40, kept);
  assert.ok(built, "the factory builds");
  assert.equal(built.shortage, CEILING);
  assert.equal(built.normalShortage, CEILING);
});

test("full spares and a full shelf build nothing; one below the stop line builds", t => {
  const kept = reserves(crew(20));
  assert.equal(candidate(t, 40 + CEILING, kept), null);
  assert.equal(candidate(t, 40 + SATISFIED, kept), null);
  assert.equal(candidate(t, 40 + SATISFIED - 1, kept).shortage, CEILING - SATISFIED + 1);
});

test("spares half lost are refilled before the shelf counts again", t => {
  const kept = reserves(crew(20));
  assert.equal(candidate(t, 20, kept).shortage, CEILING);
  // A whole shelf's worth arrives: it completes spares, so the factory goes on.
  assert.equal(candidate(t, 20 + CEILING, kept).shortage, CEILING);
  assert.equal(candidate(t, 40 + CEILING, kept), null);
});

test("a mining pilot's reserve is not shelf stock", t => {
  const miner = minerPilot(6);
  const kept = reserves({ miner });
  assert.equal(walk({ miner }).get(key).spareFitQuantity, 0, "not a spare-fit row: sales keep is unchanged");
  assert.equal(kept.get(key), 12);
  assert.equal(candidate(t, 12, kept).shortage, CEILING);
  assert.equal(candidate(t, 12 + CEILING, kept), null);
});

test("two miners at one base: their reserves add up", t => {
  const kept = reserves({ miner: minerPilot(6), second: minerPilot(4, "second") });
  assert.equal(kept.get(key), 20);
  assert.equal(candidate(t, 20, kept).shortage, CEILING);
  assert.equal(candidate(t, 20 + CEILING, kept), null);
});

test("a base with no resident pilots is planned as before", t => {
  const elsewhere = reserves({ far: pilot("far", { homeStationID: catalog.STATIONS[1].stationID }) });
  assert.equal(elsewhere.get(key), undefined);
  assert.equal(candidate(t, SATISFIED, elsewhere), null);
  assert.equal(candidate(t, SATISFIED - 1, elsewhere).shortage, CEILING - SATISFIED + 1);
});

for (const depth of [0, 2, 5]) {
  test(`freight and factory protect the same spares at reserve depth ${depth}`, t => {
    // One pilot still waits for a ship: freight also holds that first ship, which is not a spare.
    const actors = { ...crew(20), miner: minerPilot(6), waiting: pilot("waiting", { stockDrawn: false }) };
    const row = walk(actors, depth).get(key);
    const freightKeeps = 27 * depth;
    assert.equal(row?.quantity, freightKeeps + 1);
    const kept = reserves(actors, depth);
    assert.equal(kept.get(key) || 0, freightKeeps);
    assert.equal(candidate(t, freightKeeps + SATISFIED, kept), null);
    assert.equal(candidate(t, freightKeeps + SATISFIED - 1, kept).shortage, CEILING - SATISFIED + 1);
  });
}

// The real pulse stages: freight's walk records, the next pulse's factory planning reads.
test("the pulse stages hand freight's walk to factory input planning and to the factory", {
  skip: world.available ? false : world.reason,
}, async () => {
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const population = universe.plan.buildPopulationPlan(1000, 1_700_000_000_000);
  const FACTION = 500012; // every pilot lives at the one staffed factory
  const actors = Object.values(population.actors);
  for (const actor of actors) actor.stockDrawn = true;
  universe._testing.setRuntimeStateForTest(population);
  const usage = universe.inspect.getPilotProductionUsage();
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.factionAccess.configure(population);
  const homes = actors.filter(a => a.factionID === FACTION).map(a => a.homeStationID);
  const stationID = homes[0];
  const factory = ledger.factionAccess.productionStations().find(row => row.stationID === stationID);
  assert.ok(factory, "the pirate home is a factory");
  const state = stateStore.buildDefaultState();
  industry._testing.ensureIndustryState(state);
  state.industryPilots = {};
  for (let id = 1; id <= 10; id++) {
    state.industryPilots[id] = { pilotID: id, characterID: id, name: `Builder ${id}`, career: "manufacturer",
      corporationID: factory.corporationID, factionID: FACTION, stationID, skills: {}, identityStatus: "authoritative",
      countsAsPopulation: true, employerPolicyGrandfathered: true,
      industryWorkAvailability: { allocated: true, available: true, usable: true, operational: false,
        schedulerEligible: true, status: "unknown", blocker: "ROLE_WORK_CONTRACT_UNRESOLVED_ISSUE_244" } };
  }
  state.industryWorkforceSeededAtMs = 1;
  state.manufacturerIdentityBridge = { authoritative: true };
  state.nextIndustryPilotNumber = 10000;
  const economy = require(root + "livingEconomyRuntime")
    .createLivingEconomyRuntime({ corporationStockLedger: ledger, pilotProductionUsage: usage });
  economy._testing.setRuntimeStateForTest(state, now);
  const port = economy._testing.buildPulsePort();
  const view = port.createFactionSupply().stations().find(row => row.stationID === stationID);

  // The residents' spares, worked out apart from the runtime.
  const spares = logistics.residentReserves(logistics.buildTargets({ state: { jobs: {} }, livingState: population,
    access: ledger.factionAccess.planningSnapshot(), pool: ledger.factionResources, catalog, requirements: [] }));
  const kept = typeID => spares.get(`${FACTION}:${stationID}:${typeID}`) || 0;
  // A hull the residents fly whose spares already pass the shelf's stop line. Not a
  // premium hull: the faction's premium cap holds those whatever the shelf says.
  const premium = require(root + "livingExoticMaterials").industry.premiumIDs();
  const hull = catalog.GOODS.find(good => good.category === catalog.CATEGORY.SHIP && usage.has(FACTION, good.typeID) &&
    !premium.has(good.typeID) &&
    industry.getRecipe(good, factory.corporationID)?.permanentAccess &&
    industry._testing.corporationMayManufacture(view, good) &&
    catalog.getProducerCeiling(view, good) > 0 && kept(good.typeID) >= catalog.getProducerCeiling(view, good));
  assert.ok(hull, "a hull whose resident spares fill the factory's shelf");
  const materials = new Set(industry.getRecipe(hull, factory.corporationID).materials.map(row => row.typeID));
  const goods = new Map([...catalog.TRADE_GOODS, ...catalog.GOODS].map(good => [good.typeID, good]));
  // Every other product is plentiful, so only this hull can be short.
  const items = [...goods.keys()].filter(typeID => !materials.has(typeID))
    .map(typeID => ({ typeID, quantity: typeID === hull.typeID ? kept(hull.typeID) : 1e7 }));
  ledger.factionResources.credit({ corporationID: factory.corporationID, stationID, token: "shelf", items });

  const coverage = economy._testing.getPulseRegistry().list().find(row => row.id === "demandCoverage");
  const inputsFor = async nowMs => {
    await coverage.run({ port, pass: new Map([["stockMap", new Map()]]), nowMs, workBudget: null });
    return port.getStockInputPlan().rows.filter(row => row.stationID === stationID && row.demandClass !== "reserve" && materials.has(row.typeID));
  };
  const hullJobs = () => Object.values(state.industryJobs).filter(job => job.productTypeID === hull.typeID);
  const produce = nowMs => port.runProduction(new Map(), nowMs, null, null);

  assert.deepEqual(await inputsFor(now + 1), [], "before any freight walk the shelf counts the spares");
  await port.factionLogistics.plan(population, now + 2);
  assert.ok((await inputsFor(now + 3)).length > 0, "the empty factory now asks for the hull's materials");

  ledger.factionResources.credit({ corporationID: factory.corporationID, stationID, token: "materials",
    items: [...materials].map(typeID => ({ typeID, quantity: 1e8 })) });
  // A fresh runtime on the same state has no walk yet: nothing is built.
  const fresh = require(root + "livingEconomyRuntime")
    .createLivingEconomyRuntime({ corporationStockLedger: ledger, pilotProductionUsage: usage });
  fresh._testing.setRuntimeStateForTest(state, now + 4);
  await fresh._testing.buildPulsePort().runProduction(new Map(), now + 3_600_000, null, null);
  assert.equal(hullJobs().length, 0, "without a walk the factory plans as before");
  economy._testing.setRuntimeStateForTest(state, now + 5);
  await port.factionLogistics.plan(population, now + 6);
  // The economy state is swapped (reload, reset): the walk recorded for the old one is not used.
  const reloaded = structuredClone(state);
  economy._testing.setRuntimeStateForTest(reloaded, now + 7);
  await produce(now + 7_200_000);
  assert.equal(Object.values(reloaded.industryJobs).filter(job => job.productTypeID === hull.typeID).length, 0,
    "after a reload the factory plans as before");
  economy._testing.setRuntimeStateForTest(state, now + 8);
  await produce(now + 7_200_000);
  assert.ok(hullJobs().length > 0, "the factory builds the hull its residents' spares had hidden");
});
