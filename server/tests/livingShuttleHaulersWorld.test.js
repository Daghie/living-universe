"use strict";

const isolation = require("./helpers/testEnv")({ livingEconomy: true });
const test = require("node:test");
const { CHILD_TIMEOUT_MS } = require("./helpers/childTimeout");
const assert = require("node:assert/strict");
const { createFixtureSaveRetry } = require("./helpers/retryBusyFixtureSave");

// Replay a busy fixture from its fresh state and cleared ledger; keep its original result assertions.
function fixtureTest(name, options, run) {
  return test(name, options, async t => createFixtureSaveRetry(t, {
    resetFixture: () => require("../src/space/npc/ambientTraffic/livingCorporationStock").createCorporationStockLedger().clear(),
    resetTables: ["livingCorporationStock"],
  })(run));
}
const reference = require("./helpers/referenceData").linkWorldData();
const root = "../src/space/npc/ambientTraffic/";

function fixture() {
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.clear();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    corporationStockLedger: ledger,
    marketDaemonClient: { call() { throw Error("SHUTTLE_TEST_MARKET_FORBIDDEN"); } },
  });
  const universe = require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    corporationStockLedger: ledger, livingEconomyRuntime: economy, spaceRuntime: { scenes: new Map() },
  });
  return { ledger, universe };
}

function coldRead(state) {
  const path = require("node:path");
  const store = require(root + "livingUniverseState");
  assert.equal(store.writeState(state).success, true);
  assert.equal(require("../src/gameStore").flushAllSync().success, true);
  // The product's own actor/flight specs (row paths, cold rows, mirrored fields) drive the reader.
  const specs = store._testing.COLLECTION_SPECS.filter(spec => ["actors", "flights"].includes(spec.stateKey))
    .map(({ stateKey, path: rowPath, coldPath, mirrorFields }) => ({ stateKey, path: rowPath, coldPath, mirrorFields }));
  assert.equal(specs.length, 2);
  const child = require("node:child_process").spawnSync(process.execPath, ["--max-old-space-size=128",
    path.join(__dirname, "helpers/readShuttlePopulation.js"), path.join(isolation.storeRoot, "gamestore.sqlite"),
    JSON.stringify(specs)],
  { encoding: "utf8", timeout: CHILD_TIMEOUT_MS });
  assert.equal(child.status, 0, JSON.stringify({ signal: child.signal, error: child.error?.message, stderr: child.stderr }));
  const saved = JSON.parse(child.stdout);
  // Key-order free: the reader rebuilds each record from its main and cold rows (L11 2c), which lists
  // the cold fields last (helpers/readShuttlePopulation.js).
  const { canonicalJson } = require("./helpers/canonicalJson");
  const digest = collection => {
    const hash = require("node:crypto").createHash("sha256");
    for (const id of Object.keys(collection).sort()) hash.update(canonicalJson(collection[id]) + "\n");
    return { count: Object.keys(collection).length, sha256: hash.digest("hex") };
  };
  assert.equal(saved.version, state.shuttleHaulersVersion || 0);
  assert.deepEqual(saved.actors, digest(state.actors));
  assert.deepEqual(saved.flights, digest(state.flights));
  return store.readState();
}

fixtureTest("a fresh 5000-pilot population replaces shuttle and courier work with real haulers", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const { ledger, universe } = fixture();
  const state = universe.plan.buildPopulationPlan(5000, 1800000000000);
  const actors = Object.values(state.actors);
  assert.equal(actors.length, 5000);
  assert.equal(actors.filter(actor => actor.role === "shuttle").length, 0,
    "the former 191 shuttle places must perform freight work");
  assert.equal(actors.filter(actor => actor.role === "market_operator").length, 9,
    "the owner retained Market Operations");
  assert.equal(actors.filter(actor => actor.role === "courier").length, 0,
    "the owner also converts the remaining nine courier pilots");
  assert.equal(actors.filter(actor => actor.role === "hauler").length, 969);
  assert.equal(state.shuttleHaulersVersion, 1);
  const author = require("../src/space/npc/governance/doctrineAuthoring");
  const shuttleHulls = new Set(["Caldari Shuttle", "Minmatar Shuttle", "Amarr Shuttle", "Gallente Shuttle"]
    .map(name => author.itemTypeIDByName(name)));
  assert.equal(actors.filter(actor => shuttleHulls.has(actor.shipTypeID)).length, 0);
  const factions = [500001, 500002, 500003, 500004, 500010, 500011, 500012, 500019, 500020];
  assert.deepEqual(factions.map(id => actors.filter(actor => actor.role === "hauler" && actor.factionID === id).length),
    [109, 108, 108, 108, 108, 107, 107, 107, 107]);
  const census = require(root + "livingPopulationCensus").summarizePopulation({ state, nowMs: 1800000000000 });
  assert.equal(census.target.roles.shuttle, 0);
  assert.equal(census.target.roles.courier, 0);
  assert.equal(census.target.roles.hauler, 969);
  assert.equal(census.target.blocks.travel, 0);
  for (const id of factions) {
    assert.equal(census.target.factions[id].blocks.travel, 0);
    assert.equal(census.target.factions[id].blocks.hauling_market, census.target.factions[id].roles.hauler + 1);
    const operators = require("../src/_secondary/planetaryOperators/operators")
      .designateOperators(Object.values(state.flights), id, 3);
    assert.equal(operators.length, 3, "the existing PI limit retains its standalone places");
    for (const operator of operators) {
      const flight = state.flights[operator.flightID];
      assert.equal(flight.coverageRole, "hauler");
      assert.deepEqual(flight.roleSequence, ["hauler"]);
      assert.equal(flight.actorIDs.length, 1);
    }
    const crews = Object.values(state.flights).filter(flight => flight.homeFactionID === id && flight.haulerMixVersion === 1);
    const bands = require(root + "flightFamilies/families/hauler").bands;
    const choose = require("../src/_secondary/factionHaulerMix").chooseHaulerBand;
    assert.deepEqual(crews.map(flight => flight.haulerGroupKey),
      crews.map((_, index) => choose(bands, index, crews.length)), "every reserved one-pilot pack counts in the faction mix");
  }
  for (const flight of Object.values(state.flights)) {
    assert.deepEqual(flight.roleSequence, flight.actorIDs.map(id => state.actors[id].role));
  }
  universe._testing.setRuntimeStateForTest(state, 1800000000000);
  ledger.factionAccess.configure(state);
  assert.equal(universe.machines.ensureCorporationStockGenesis(state, 1800000000000).deficits, 0);
  const catalogue = require("../src/space/npc/governance/regionalTrafficDoctrineCatalog");
  for (const actor of actors.filter(actor => actor.role === "hauler")) {
    const line = catalogue.getEmpireKeyForAffiliation(actor.factionID, actor.raceID);
    const small = author.itemTypeIDByName(catalogue.EMPIRE_DEFINITIONS[line].haulers[0]);
    const grant = ledger.deployments.getIssue(actor.corporationID, "pilot-genesis:" + actor.actorID);
    assert.equal(grant.shipTypeID, small);
    assert.equal(grant.items.find(item => item.typeID === small).quantity, 3);
    assert.equal(ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID).status, "issued");
  }
  // Other roles can supply a finite larger hull (the market operators grant
  // Tayras). Reconcile every hull grant, actual issue and station balance.
  const expectedHulls = new Map();
  const add = (faction, station, type, quantity) => {
    const key = [faction, station, type].join(":");
    expectedHulls.set(key, (expectedHulls.get(key) || 0) + quantity);
  };
  for (const actor of actors) {
    const grant = ledger.deployments.getIssue(actor.corporationID, "pilot-genesis:" + actor.actorID);
    add(actor.factionID, grant.stationID, grant.shipTypeID,
      grant.items.find(item => item.typeID === grant.shipTypeID).quantity);
    const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    assert.equal(issue.shipTypeID, actor.shipTypeID);
    add(actor.factionID, issue.stationID, issue.shipTypeID,
      -issue.items.find(item => item.typeID === issue.shipTypeID).quantity);
  }
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const actualHulls = new Map(ledger.factionResources.listBalances()
    .filter(row => registry.resolveItemByTypeID(row.typeID)?.categoryID === 6)
    .map(row => [[row.factionID, row.stationID, row.typeID].join(":"), row.available]));
  for (const key of new Set([...expectedHulls.keys(), ...actualHulls.keys()])) {
    assert.equal(actualHulls.get(key) || 0, expectedHulls.get(key) || 0, key);
  }
  const balances = ledger.factionResources.listBalances();
  const tokens = actors.map(actor => actor.stockReservationID);
  universe.machines.ensureCorporationStockGenesis(state, 1800000001000);
  assert.deepEqual(ledger.factionResources.listBalances(), balances, "genesis repeats no grant or debit");
  assert.deepEqual(actors.map(actor => actor.stockReservationID), tokens);
  const loaded = coldRead(state);
  assert.equal(loaded.shuttleHaulersVersion, 1);
  assert.equal(Object.values(loaded.actors).filter(actor => actor.role === "shuttle").length, 0);
  assert.equal(Object.values(loaded.actors).filter(actor => actor.role === "courier").length, 0);
});

fixtureTest("a saved shuttle population reloads and reconciles without conversion or replacement", {
  skip: reference.available ? false : reference.reason,
}, () => {
  const { universe } = fixture();
  const state = universe.plan.buildPopulationPlan(1000, 1800000000000, { shuttleHaulersVersion: 0 });
  assert.equal(state.shuttleHaulersVersion, undefined);
  assert.equal(Object.values(state.actors).filter(actor => actor.role === "shuttle").length, 31);
  assert.equal(Object.values(state.actors).filter(actor => actor.role === "courier").length, 9);
  const loaded = coldRead(state);
  const savedImage = JSON.parse(JSON.stringify(state));
  assert.deepEqual(loaded.actors, savedImage.actors);
  assert.deepEqual(loaded.flights, savedImage.flights);
  const reconciled = universe.plan.reconcilePopulationPlan(loaded, 1000, 1800000001000);
  assert.equal(reconciled.mintedFlights, 0);
  assert.equal(reconciled.retiredFlights, 0);
  assert.equal(reconciled.state.shuttleHaulersVersion, undefined);
  assert.deepEqual(reconciled.state.actors, savedImage.actors);
  assert.deepEqual(Object.keys(reconciled.state.flights).sort(), Object.keys(state.flights).sort());
});
