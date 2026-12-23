"use strict";
const path = require("node:path"), assert = require("node:assert/strict");
const { finishPendingSave } = require("../helpers/finishPending");
// These child processes skip testEnv, so they take the X-Eve stand-in kernel themselves.
require("../helpers/idleXEveKernel")();
function buildGasFixture(storeRoot, { units = 2, wanted = units, waitForRefit = false } = {}) {
  if (process.env.EVEJS_TEST_STORE_ISOLATED !== "1") throw Error("SCRATCH_STORE_REQUIRED");
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(storeRoot, "gas-packs");
  require("../../src/contentPacks/contentPackManager").installContentPack(
    path.join(__dirname, "../../../content-packs/evejs-gas-sites-1.2.1.json"), { engineVersion: "0.12.9" });
  const ambient = "../../src/space/npc/ambientTraffic/";
  const universeStore = require(ambient + "livingUniverseState"), economyStore = require(ambient + "livingEconomyState");
  const catalog = require(ambient + "livingEconomyCatalog");
  const economy = require(ambient + "livingEconomyRuntime").createLivingEconomyRuntime({
    marketDaemonClient: new Proxy({}, { get() { return () => { throw Error("FORBIDDEN_FIXTURE_MARKET_ACCESS"); }; } }),
  });
  const space = require("../../src/space/runtime");
  const runtime = require(ambient + "livingUniverseRuntime").createLivingUniverseRuntime({ spaceRuntime: space,
    livingEconomyRuntime: economy, config: { miningMissionsEnabled: true, livingEconomyEnabled: true,
      livingUniverseMaterializationsPerTick: 2 } });
  const world = require("../helpers/livingWorld"), npc = require("../../src/space/npc/npcData");
  const supplier = 98190101, destination = catalog.getStation(60000880), systemID = destination.systemID;
  const profileCatalog = require(ambient + "ambientTrafficNpcCatalog"), now = Date.now();
  const actor = (id, role, profileName, tier) => {
    const profileID = profileCatalog.getLivingProfileID(profileName), profile = npc.getNpcProfile(profileID);
    assert.ok(profile, profileName);
    return world.actor(id, { ...npc.getNpcLoadout(profile.loadoutID).governance, skillTier: tier,
      actorID: id, flightID: "gas-world-wing", role, profileID, shipTypeID: profile.shipTypeID,
      primaryShipTypeID: profile.shipTypeID, corporationID: supplier, factionID: 500001,
      homeStationID: destination.stationID, homeSystemID: systemID, currentSystemID: systemID,
      pilot: { characterID: role === "miner" ? 990259001 : 990259002 } });
  };
  const miner = actor("gas-world-miner", "miner", "lu_miner_specialist_ore_v1", "specialist");
  const support = actor("gas-world-support", "mining_support", "jita_mining_support_porpoise_v2", "competent");
  const flight = world.flight("gas-world-wing", [miner, support], { family: "miner", routeID: "gas-world-home-ore",
    homeCorporationID: supplier, homeFactionID: 500001, homeStationID: destination.stationID,
    operationalBaseStationID: destination.stationID, empireTerritoryRevision: 1,
    currentSystemID: systemID, currentNodeIndex: 0, direction: 1, phase: "docked",
    entityIDs: [], materialized: false, nextTransitionAtMs: now });
  const { state } = world.installUniverse({ runtime, actors: [miner, support], flights: [flight], nowMs: now,
    corporateTerritories: { rules: { empireTerritoryRevision: 1, hosting: [{ corporationID: supplier,
      stationID: destination.stationID, ownerCorporationID: destination.corporationID,
      reason: "Explicit same-faction gas travel fixture" }] },
    // Keep this fixture in its declared single-system empire base. Without the
    // corporation specialty/revision contract, native travel is legacy known space.
    corporations: [{ corporationID: supplier, factionID: 500001, specialty: "mining", bases: [{ stationID: destination.stationID,
      systemID, kind: "headquarters", specialty: "mining", operatingSystemIDs: [systemID] }] }] } });
  // Installing the universe already started the economy, which dated the source journal after `now`. The
  // made-up economy below is another world, so that journal goes.
  require("../helpers/removeEconomyWorld")();
  const { state: economyState } = world.installEconomy({ runtime: economy, nowMs: now });
  const ledger = runtime.machines.getCorporationStockLedger(); ledger.factionAccess.configure(state);
  assert.equal(runtime.machines.ensureCorporationStockGenesis(state, now).issued, 2);
  const oreTokens = [miner.stockReservationID, support.stockReservationID];
  assert.deepEqual(economy.getGasMiningShortfalls(), [], "ordinary production recipes do not currently request gas");
  runtime.gasHarvesting.tick(now);
  assert.equal(flight.gasExpedition, undefined, "empty real recipe demand schedules no gas trip");
  assert.deepEqual([miner.stockReservationID, support.stockReservationID], oreTokens);
  const recipes = require("../../src/_secondary/gasHarvestingDemand").recipeGasInputs(catalog.TRADE_GOODS,
    require(ambient + "livingEconomyIndustry").getRecipe,
    require(ambient + "factionProductionOwners").EMPLOYERS.map(row => row.corporationID),
    id => Boolean(require("../../src/_secondary/gasHarvestingDemand").gasGood(id)));
  assert.deepEqual([...recipes.inputs], []);
  console.log("GAS_RECIPE_AUDIT=" + JSON.stringify({ recipes: recipes.recipes, ordinaryGasInputs: [...recipes.inputs] }));
  const dungeon = require("../../src/services/dungeon/dungeonRuntime"), authority = require("../../src/services/dungeon/dungeonAuthority");
  const siteService = require("../../src/services/dungeon/dungeonUniverseSiteService");
  const gasSites = require("../../src/_secondary/gasSites");
  const universe = require("../../src/services/dungeon/dungeonUniverseRuntime");
  const gasCatalog = require("../../src/_secondary/gasSiteCatalog");
  // A real authored highsec template at this explicitly permitted fixture base.
  // Its quantity and cleared defender state are fixture preconditions, not new
  // gameplay grants or an assertion that NPCs can kill defenders off-grid.
  let definition;
  for (const system of require("../../src/space/worldData").getSolarSystems()) {
    if (require("../../src/space/securityBands").classifySystem(system) !== "highsec") continue;
    definition = universe.listDesiredUniverseDungeonSiteDefinitions([system.solarSystemID], now,
      { families: ["gas_nebula"] }).definitions[0];
    if (definition) break;
  }
  assert.ok(definition);
  const chosen = gasCatalog.SITE_ROWS.map(row => ({ id: `client-dungeon:${row.dungeonID}`,
    template: authority.getTemplateByID(`client-dungeon:${row.dungeonID}`) })).find(row =>
    row.template?.securityBands?.includes("highsec") && (row.template.populationHints.safeFromNpc === true ||
      siteService._testing.resolveEncounterPlans(row.template.populationHints).length > 0));
  assert.ok(chosen, "a template with explicit defender state is required");
  definition.templateID = chosen.id;
  definition.spawnState = { ...definition.spawnState, populationHints: chosen.template.populationHints };
  definition.solarSystemID = systemID; definition.siteKey = "gas-world-fixture";
  definition.metadata.siteID = 5499002590000;
  const site = dungeon.createInstance({ ...definition, lifecycleState: "active", nowMs: now });
  const hints = site.spawnState.populationHints || authority.getTemplateByID(site.templateID).populationHints;
  const plans = siteService._testing.resolveEncounterPlans(hints);
  dungeon.mergeSpawnState(site.instanceID, { encounterStatesByKey: Object.fromEntries(plans.map(plan =>
    [plan.key, { completedAtMs: now, remainingEntityIDs: [] }])) }, { nowMs: now, durable: true });
  const cloud = gasSites.findGasSites(systemID).find(row => row.instanceID === site.instanceID).clouds[0];
  units = Math.min(units, cloud.originalQuantity);
  dungeon.mergeSpawnState(site.instanceID, { miningRockRemainingByID: Object.fromEntries(
    gasSites.findGasSites(systemID).find(row => row.instanceID === site.instanceID).clouds
      .map(row => [row.cloudID, row.cloudID === cloud.cloudID ? units : 0])) }, { nowMs: now, durable: true });
  const route = { routeID: flight.routeID, kind: "duty", systemID, systemIDs: [systemID],
    stationID: destination.stationID, endpointStationIDs: [destination.stationID],
    dutyAnchorID: site.metadata.siteID, resourceFamily: "ore" };
  runtime._testing.setRouteDefinitionsForTest([route]);
  flight.roleWorkContracts = require(ambient + "livingRoleWorkContracts").buildFlightDeclarations(
    ["miner", "mining_support"], route, { stationID: destination.stationID, hostingFamily: "miner" });
  const req = { missionID: "fixture-gas-shortage", corporationID: supplier, factionID: 500001,
    stationID: destination.stationID, typeID: cloud.typeID, requestedUnits: wanted, nowMs: now };
  const selected = runtime.gasHarvesting.plan(req); assert.equal(selected.success, true, JSON.stringify(selected));
  const claim = () => runtime.gasHarvesting.claim({ ...req, gasPlan: selected.data, gasClaim: selected.data.claim });
  const checked = claimed => {
    assert.equal(claimed.success, true, JSON.stringify(claimed));
    assert.ok([miner, support].every(row => row.miningFitRole === "gas"));
    assert.ok([miner, support].every((row, i) => row.stockReservationID !== oreTokens[i]));
    assert.ok(oreTokens.every(token => ledger.deployments.getIssue(supplier, token).status === "returned"));
    return { universeStore, economyStore, economy, runtime, space, state, economyState,
      miner, support, flight, site, cloud, route, req, now, systemID, supplier, destination, ledger };
  };
  // Keep the synchronous fixture API for its existing crash/unit callers. The
  // queue-ON journey waits for the same finite refit before checking it.
  return waitForRefit ? finishPendingSave(claim, {
    accept: result => !/^MINING_REFIT_(INTENT|PROJECTION|COMPLETION)_PENDING$/.test(result?.errorMsg || ""),
    label: "gas wing refit",
  }).then(checked) : checked(claim());
}
async function closeFixture() {
  await new Promise(resolve => setImmediate(resolve));
  await require("../../src/services/killmail/killmailPostCommitPipeline").shutdown();
  const store = require("../../src/gameStore");
  assert.equal(store.flushAllSync().success, true);
  await store._shutdownPersistenceWorkerForTests(); store._closeSqliteForTests();
}
module.exports = { buildGasFixture, closeFixture };
