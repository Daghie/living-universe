"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

test("pirate mining wings keep faction headquarters, trained crews and rotating moon assignments", { skip }, () => {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const state = runtime.plan.buildPopulationPlan(1000, 1700000000000);
  // The pirate factions have several employer corporations each (PIRATE_EMPLOYERS in
  // livingFactionPlacementPolicy.js, added with the employer roster), and the
  // fixed faction quotas are dealt across them. Corporation-level counts are
  // therefore not fixed; the faction's mining work is what stays exact.
  const pirateCorporations = state.corporateTerritories.corporations.filter(c => c.pirateFactionKey);
  for (const corporation of pirateCorporations) {
    assert.equal(corporation.bases.length, 1);
    assert.equal(corporation.bases[0].kind, "headquarters");
  }
  const pirateFactionIDs = [...new Set(pirateCorporations.map(c => c.factionID))];
  assert.equal(pirateFactionIDs.length, 5);
  for (const factionID of pirateFactionIDs) {
    const name = pirateCorporations.find(c => c.factionID === factionID).pirateFactionKey;
    const flights = Object.values(state.flights).filter(f => f.homeFactionID === factionID);
    const miners = flights.filter(f => f.family === "miner" && f.pirateMining);
    assert.ok(miners.length >= 4, name);
    const minerCorporations = new Set(miners.map(f => f.homeCorporationID));
    assert.ok([...minerCorporations].every(id => pirateCorporations.some(c => c.corporationID === id)), name);
    const moonMiners = miners.filter(f => f.pirateMining.resource === "moon");
    assert.equal(moonMiners.length, Math.floor(miners.length / 4), name);
    const miningEscorts = flights.filter(f => f.pirateMiningEscort);
    assert.equal(miningEscorts.length, 1, name);
    assert.equal(miningEscorts[0].family, "convoy");
    assert.deepEqual(miningEscorts[0].coverageRoles, ["escort"]);
    // pirateMining.js pairs an escort with a moon wing only at the same employer and
    // in the same system, so the escort must sit with the moon wings.
    assert.ok(moonMiners.every(f => f.homeCorporationID === miningEscorts[0].homeCorporationID &&
      f.currentSystemID === miningEscorts[0].currentSystemID), `${name}: moon wings and their escort are apart`);
    assert.ok(miners.every(f => [3, 4].includes(f.rung)));
    assert.ok(miners.every(f => f.actorIDs.every(id => ["experienced", "specialist"].includes(state.actors[id].skillTier))));
  }
});

test("issued pirate miners keep distinct home sites and escort admitted reserve expeditions", { skip }, t => {
  const now = 1700000000000;
  const root = "../src/space/npc/ambientTraffic/";
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  ledger.clear();
  const economy = require(root + "livingEconomyRuntime").createLivingEconomyRuntime({ corporationStockLedger: ledger });
  economy._testing.setRuntimeStateForTest(require(root + "livingEconomyState").buildDefaultState(), now);
  const makeRuntime = () => require(root + "livingUniverseRuntime").createLivingUniverseRuntime({
    corporationStockLedger: ledger, livingEconomyRuntime: economy });
  let runtime = makeRuntime();
  let state = runtime.plan.buildPopulationPlan(1000, now);
  runtime._testing.setRuntimeStateForTest(state, now);
  runtime.machines.ensureCorporationStockGenesis(state, now);
  // Copy static dungeon authority into the disposable store; never link mutable
  // dungeon instances. Curse has no belts in the reference universe.
  const fs = require("node:fs"), path = require("node:path");
  // helpers/referenceData links both tables into the scratch store now, and
  // copying a linked directory onto itself throws. Copy only what is not linked.
  for (const table of ["dungeonAuthority", "dungeonClientContent"]) {
    const source = path.join(__dirname, "../../_local/gameStore/data", table);
    const target = path.join(process.env.EVEJS_GAMESTORE_DATA_DIR, table);
    if (fs.existsSync(target) && fs.realpathSync(target) === fs.realpathSync(source)) continue;
    fs.cpSync(source, target, { recursive: true });
  }
  process.env.EVEJS_CONTENT_PACKS_DIR = path.join(process.env.EVEJS_TEST_STORE_ROOT, "content-packs");
  const packs = require("../src/contentPacks/contentPackManager");
  packs.installContentPack(path.join(__dirname, "../../content-packs/living-universe-lowsec-moon-ore-1.0.0.json"));
  packs.clearContentPackSnapshotForTests();
  const dungeon = require("../src/services/dungeon/dungeonRuntime");
  const template = require("../src/services/dungeon/dungeonAuthority").listTemplatesByFamily("ore")
    .find(t => t.populationHints?.miningRocks?.length);
  assert.ok(template);
  const authority = require("../src/space/npc/ambientTraffic/livingLowsecCorridors")
    .forWorld(require("../src/space/worldData"));
  for (const corridor of authority.corridors) {
    for (const solarSystemID of corridor.homeSystemIDs.slice(0, 3)) {
      dungeon.createInstance({ templateID: template.templateID, solarSystemID, nowMs: now,
        runtimeFlags: { universeSeeded: true },
        metadata: { siteID: 900000000 + solarSystemID },
        position: { x: 100000000, y: 0, z: 0 } });
      assert.ok(require("../src/services/mining/lowsecAnomalyResources")
        .list(solarSystemID, 0, { includeOre: true }).length, `ore fixture ${solarSystemID}`);
    }
  }
  const moonTemplate = require("../src/services/dungeon/dungeonAuthority").listTemplatesByFamily("ore")
    .find(t => t.templateID.startsWith("living-universe:moon-ore:"));
  assert.ok(moonTemplate);
  const reach = require("../src/space/npc/ambientTraffic/territoryReach");
  for (const miner of Object.values(state.flights).filter(f => f.pirateMining?.resource === "moon")) {
    const corridor = authority.corridors.find(c => c.pirateFactionID === miner.homeFactionID);
    const paths = reach.paths(reach.reach(authority.graph, [miner.currentSystemID],
      id => !authority.excludes(id) && ["nullsec", "lowsec"].includes(authority.classify(id)), corridor.limits.maxStagingJumps));
    // Reserve convoys may occupy the old single moon destination. Real alternate
    // sites let both jobs depart while retaining the distinct-system rule.
    const targets = corridor.admitted.filter(row => paths.has(row.systemID)).slice(0, 3);
    assert.equal(targets.length, 3);
    for (const { systemID: solarSystemID } of targets) {
      dungeon.createInstance({ templateID: moonTemplate.templateID, solarSystemID, nowMs: now,
        runtimeFlags: { universeSeeded: true }, metadata: { siteID: 910000000 + solarSystemID },
        position: { x: 200000000, y: 0, z: 0 } });
    }
  }
  const miningFlights = Object.values(state.flights).filter(f => f.pirateMining);
  const selectedByFaction = new Map();
  for (const flight of miningFlights) {
    const rows = selectedByFaction.get(flight.homeFactionID) || { ore: [], moon: [] };
    rows[flight.pirateMining.resource].push(flight);
    selectedByFaction.set(flight.homeFactionID, rows);
  }
  const selected = [...selectedByFaction.values()].flatMap(rows => [
    ...rows.ore.slice(0, 3), ...rows.moon.slice(0, 1),
  ]);
  assert.equal(selectedByFaction.size, 5);
  assert.ok([...selectedByFaction.values()].every(rows => rows.ore.length >= 3 && rows.moon.length >= 1));
  const selectedIDs = new Set(selected.map(f => f.flightID));
  for (const flight of miningFlights) {
    if (selectedIDs.has(flight.flightID)) continue;
    for (const actorID of flight.actorIDs) delete state.actors[actorID];
    delete state.flights[flight.flightID];
  }
  const readyState = structuredClone(state);
  // a0add930 deliberately added reserve supply ahead of home rotation; the
  // unconditional home-only assertion hid behind missing exports until 33187dd6.
  // Check both empty and genuinely full shelves, using the real stock planner.
  for (const fullReserves of [false, true]) {
    state = structuredClone(readyState);
    runtime = makeRuntime();
    runtime._testing.setRuntimeStateForTest(state, now);
    if (fullReserves) {
      const catalog = require(root + "livingEconomyCatalog"), owners = require(root + "factionProductionOwners");
      const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog });
      const stations = require("../src/_secondary/pirateFactoryMaterials").materialStations(ledger, catalog, supply.stations());
      const goods = catalog.TRADE_GOODS.filter(g => catalog.isMineralGood(g) || catalog.isMiningResourceGood(g));
      for (const station of stations.filter(s => owners.getEmployer(s.corporationID)?.pirate)) {
        const items = goods.map(g => ({ typeID: g.typeID, quantity: Math.max(0,
          require(root + "livingLendableStock").keepTarget(station, g.typeID, catalog) -
          ledger.factionResources.available(station.factionID, g.typeID, station.stationID)) })).filter(row => row.quantity > 0);
        if (items.length) assert.equal(ledger.factionResources.credit({ corporationID: station.corporationID,
          stationID: station.stationID, token: `territory-full-reserves:${station.corporationID}:${station.stationID}`, items }).success, true);
      }
      assert.deepEqual(economy.getPirateMiningShortfalls(), [], "full shelves leave no reserve or factory shortfall");
    } else assert.ok(economy.getPirateMiningShortfalls().length > 0);
    const allMiners = selected.map(f => state.flights[f.flightID]);
    for (let i = 0; i < 40 && allMiners.some(f => !f.missionJourney); i++) runtime.expeditions.dispatchPirates(now + i * 15000 + 1);
    const systems = new Set(), belts = new Set(), nonBeltSystems = new Set(), sites = new Set(), domesticByFaction = new Map();
    let corridorSupply = 0;
    for (const miner of allMiners.filter(f => f.pirateMining.resource === "ore")) {
      assert.ok(miner.missionJourney, JSON.stringify({ id: miner.flightID, policy: miner.pirateMining,
        supplied: runtime.machines.isFlightAssignmentSupplied(miner), corp: miner.homeCorporationID, fullReserves }));
      const operation = miner.lowsecExpedition;
      const corridor = authority.corridors.find(c => c.pirateFactionID === miner.homeFactionID);
      assert.equal(miner.missionJourney.kind, "mining_expedition");
      // #279, owner 6-7 Oct 2026: ore trips may share a system, never a belt.
      // Owner decision B, 7 Oct: separate anomalies/deposits share a system;
      // native moon ore shares its ordinary belt.
      const site = operation.site, beltID = Number(site.dutyAnchorID || site.anchorID);
      const regularBelt = !site.instanceID && !site.generatedResourceSite &&
        require("../src/space/worldData").getAsteroidBeltsForSystem(site.systemID)
          .some(belt => Number(belt.itemID) === beltID);
      if (regularBelt) {
        const key = `${site.systemID}:${beltID}`;
        assert.equal(belts.has(key), false, "two wings cannot share an asteroid belt");
        belts.add(key);
      } else {
        const key = `${site.systemID}:${site.siteID || site.dutyAnchorID || site.anchorID}`;
        assert.equal(sites.has(key), false, "two wings cannot share a separate deposit or anomaly");
        sites.add(key);
        nonBeltSystems.add(site.systemID);
      }
      systems.add(operation.site.systemID);
      if (corridor.homeSystemIDs.includes(operation.site.systemID)) {
        domesticByFaction.set(miner.homeFactionID, (domesticByFaction.get(miner.homeFactionID) || 0) + 1);
      } else {
        corridorSupply++;
        assert.equal(fullReserves, false, "full reserves keep every ore wing in its home territory");
        assert.ok(corridor.admitted.some(row => row.systemID === operation.site.systemID));
        assert.equal(authority.classify(operation.site.systemID), "lowsec");
        assert.equal(operation.supply, true);
        assert.equal(operation.proactive, true);
        assert.ok(operation.requestedUnits > 0);
        const escort = state.flights[operation.escortFlightID];
        assert.ok(escort && !escort.pirateMiningEscort, "reserve supply cannot borrow the dedicated moon escort");
        assert.equal(escort.homeFactionID, miner.homeFactionID);
        assert.equal(escort.missionJourney.ownerID, operation.ownerID);
        assert.ok(runtime.machines.isFlightAssignmentSupplied(escort));
      }
      if (fullReserves) assert.equal(operation.supply, undefined);
      for (const route of [operation.systemIDs, miner.missionJourney.systemIDs]) {
        assert.ok(route.every((id, i, ids) => i === 0 || authority.graph.get(ids[i - 1]).includes(id)));
        assert.equal(route[0], miner.homeSystemID);
      }
      assert.equal(operation.systemIDs.at(-1), operation.site.systemID);
      assert.equal(miner.missionJourney.systemIDs.at(-1), operation.status === "rendezvous"
        ? miner.currentSystemID : operation.site.systemID,
      "#263, 3 Oct 2026: escorts rendezvous with miners before the outward journey");
      assert.equal(operation.homeStationID, miner.operationalBaseStationID,
        "the meeting never changes the miner's own return berth");
      assert.ok(miner.actorIDs.every(id => state.actors[id].stockReservationID));
    }
    for (const factionID of selectedByFaction.keys()) {
      if (fullReserves) assert.equal(domesticByFaction.get(factionID), 3,
        `faction ${factionID} keeps all three home ore journeys when its reserves are full`);
      const supplyWings = allMiners.filter(f => f.homeFactionID === factionID && f.lowsecExpedition?.supply);
      // Owner decision, 14 Oct 2026: no trip caps; only real eligible ore crews may supply.
      assert.ok(supplyWings.every(f => selectedByFaction.get(factionID).ore.some(row => row.flightID === f.flightID) &&
        f.pirateMining.resource !== "moon"), "supply uses existing ore crews, preserving dedicated moon crews");
    }
    assert.equal(corridorSupply > 0, !fullReserves, "only missing reserves dispatch escorted corridor supply");
    for (const miner of allMiners.filter(f => f.pirateMining.resource === "moon")) {
      assert.ok(miner.missionJourney, JSON.stringify({ flightID: miner.flightID, fullReserves,
        factionID: miner.homeFactionID, corporationID: miner.homeCorporationID,
        resource: miner.pirateMining, rung: miner.rung,
        supplied: runtime.machines.isFlightAssignmentSupplied(miner),
        phase: miner.phase, otherAssigned: Object.values(state.flights).filter(f => f.lowsecExpedition)
          .map(f => ({ id: f.flightID, systemID: f.lowsecExpedition.site.systemID,
            status: f.lowsecExpedition.status, escort: f.lowsecExpedition.escortFlightID })) }));
      const op = miner.lowsecExpedition;
      assert.equal(authority.classify(op.site.systemID), "lowsec");
      const moonKey = `${op.site.systemID}:${op.site.dutyAnchorID || op.site.anchorID}`;
      assert.equal(belts.has(moonKey) || sites.has(moonKey), false, "moon ore shares its belt or anomaly claim");
      if (op.site.instanceID) sites.add(moonKey); else belts.add(moonKey);
      systems.add(op.site.systemID);
      assert.equal(state.flights[op.escortFlightID].pirateMiningEscort, true);
      assert.equal(state.flights[op.escortFlightID].missionJourney.ownerID, op.ownerID);
    }
    t.diagnostic(JSON.stringify({ fullReserves, trips: allMiners.length, uniqueSystems: systems.size,
      uniqueOreBelts: belts.size, nonBeltOreSystems: nonBeltSystems.size }));
  }
});

test("pirate fleets cannot materialize fits from a cash-only supplier", { skip }, () => {
  const state = require("../src/space/npc/ambientTraffic/livingUniverseRuntime").plan.buildPopulationPlan(1000, 1);
  const accounts = new Map(), stock = new Map(), receipts = [];
  const key = (corp, station, type) => `${corp}:${station}:${type}`;
  const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
  const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/13-piratePurchases");
  const port = { runtimeState: {}, listReplacementRequirements: () => [], commitFactionSource() {},
    catalog: { getGood: () => ({ priceAnchor: 1 }) },
    procurement: { ensureCorporation(_state, { corporationID }) {
      if (!accounts.has(corporationID)) accounts.set(corporationID, { cashISK: 1000000 });
      return accounts.get(corporationID);
    } },
    getCorporationStockLedger: () => ({ factionAccess: { active: () => true }, factionResources: {
      available(faction, type, station) { return stock.get(key(faction, station, type)) || 0; },
      credit(receipt) {
        receipts.push(receipt);
        for (const item of receipt.items) stock.set(key(owners.getEmployer(receipt.corporationID).factionID,
          receipt.stationID, item.typeID), item.quantity);
        return { success: true };
      },
    } }) };
  stage.run({ port, livingState: state, nowMs: 2 });
  assert.equal(receipts.length, 0);
  assert.equal(accounts.size, 0, "no supplier means no cash debit or free stock");
});

test("each pirate faction gets raider flights spread over its legal territory", { skip }, t => {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const placement = require("../src/space/npc/ambientTraffic/livingFactionPlacementPolicy");
  const state = runtime.plan.buildPopulationPlan(1000, 1700000000000);
  assert.equal(Object.keys(state.actors).length, 1000);
  assert.ok(Object.values(state.flights).every(f => f.family !== "shuttle" &&
    f.actorIDs.length >= 1 && f.actorIDs.length <= 4));
  for (const flight of Object.values(state.flights)) {
    const actors = flight.actorIDs.map(id => state.actors[id]);
    assert.equal(flight.currentSystemID, flight.homeSystemID, `${flight.flightID} must start at its berth`);
    assert.ok(actors.every(a => a.currentSystemID === flight.currentSystemID));
    if (["hauler", "convoy"].includes(flight.family)) {
      assert.equal(flight.phase, "docked");
      assert.equal(flight.freightJobID, null);
      assert.equal(flight.virtualTravel, null);
      if (flight.coverageRoles?.length) {
        assert.ok(actors.every(actor => flight.coverageRoles.includes(actor.role)),
          `${flight.flightID}: coverage roles must match the flight's real crew`);
      } else {
        assert.ok(actors.every(actor => ["hauler", "escort"].includes(actor.role)),
          `${flight.flightID}: share flight has an unsupported role`);
      }
    }
  }
  assert.ok(Object.values(state.flights).every(f => f.family !== "pirate" ||
    placement.PIRATE_FACTION_IDS.includes(f.homeFactionID)), "an empire flight is never a pirate");
  // Each pirate faction deals its raider gangs across its employer corporations
  // (PIRATE_EMPLOYERS in livingFactionPlacementPolicy.js), and an employer with no
  // legal patrol route hosts none -- the audit says so as combatDeployment
  // "undeployed". So the raider properties are checked per faction, and the audit is
  // checked against the flights each corporation actually hosts.
  const counts = new Map();
  const pirateCorporations = state.corporateTerritories.corporations.filter(c => c.pirateFactionKey);
  for (const factionID of placement.PIRATE_FACTION_IDS) {
    const corporations = pirateCorporations.filter(c => c.factionID === factionID);
    const name = corporations[0].pirateFactionKey;
    const flights = Object.values(state.flights).filter(f => f.family === "pirate" &&
      f.homeFactionID === factionID);
    assert.ok(flights.length > 0, `${name} has no combat flights`);
    for (const corporation of corporations) {
      const hosted = flights.filter(f => f.homeCorporationID === corporation.corporationID).length;
      assert.equal(corporation.combatDeployment.plannedFlights, hosted, corporation.corporationName);
      assert.equal(corporation.combatDeployment.status, hosted ? "planned" : "undeployed", corporation.corporationName);
    }
    assert.ok(flights.every(f => f.coverageRoles?.includes("highsec_pirate") &&
      f.actorIDs.every(id => state.actors[id].role === "highsec_pirate")));
    assert.ok(new Set(flights.map(f => f.routeID)).size > 1, `${name} uses one corridor`);
    assert.ok(flights.every(f => f.dynamicRouteSpec), "patrol paths survive reload");
    assert.ok(flights.some(f => state.roamingConflict.groups[`roaming_${f.flightID}`]),
      `${name} has no active roaming group`);
    counts.set(factionID, flights.length);
  }
  assert.deepEqual(
    placement.PIRATE_FACTION_IDS.map(factionID => counts.get(factionID)),
    placement.PIRATE_FACTION_IDS.map(factionID => (
      placement.factionCombatQuotas(1000)[factionID].highsec_pirate / 4
    )),
    "raider gang counts must follow the fixed faction combat quotas",
  );
  // The posting is spread across the regions the corridor names, not stacked on
  // whichever one the faction's home happens to border. Balance is counted per pirate
  // faction rather than per corporation: four Angel corporations each balancing alone
  // is four gangs in Derelik, because Derelik is every one of their nearest region.
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  const postings = new Map();
  for (const flight of Object.values(state.flights).filter(f => f.family === "pirate")) {
    const key = String(flight.doctrineFactionKey || "");
    if (!postings.has(key)) postings.set(key, []);
    postings.get(key).push(Number(flight.dynamicRouteSpec?.workRegionID) || 0);
  }
  for (const corridor of corridors.policy.corridors) {
    const posted = postings.get(corridor.pirateFactionKey) || [];
    const regions = new Set(posted);
    t.diagnostic(`${corridor.pirateFactionKey}: ${posted.length} flights over ${regions.size} of ` +
      `${corridor.lowsecRegionIDs.length} regions ${JSON.stringify([...regions])}`);
    assert.ok(posted.length, `${corridor.pirateFactionKey} has no posted flights`);
    assert.ok(posted.every(id => corridor.lowsecRegionIDs.includes(id)),
      `${corridor.pirateFactionKey} posts outside its corridor: ${JSON.stringify(posted)}`);
    assert.equal(regions.size, Math.min(posted.length, corridor.lowsecRegionIDs.length),
      `${corridor.pirateFactionKey} stacks flights on ${regions.size} region(s)`);
  }
  const restored = JSON.parse(JSON.stringify(state));
  runtime._testing.setRuntimeStateForTest(restored, 1700000000000);
  const pirates = Object.values(restored.flights).filter(f => f.family === "pirate");
  const visited = new Map(pirates.map(f => [f.flightID, new Set([f.currentSystemID])]));
  for (const flight of pirates) {
    const route = runtime.plan.getRouteDefinition(flight.routeID);
    assert.deepEqual(route.systemIDs, flight.dynamicRouteSpec.systemIDs);
    assert.ok(route.edges.every(e => e.sourceGateID && e.destinationGateID));
  }
  for (let step = 1; step <= 600; step++) {
    runtime.machines.tickRoamingConflict({ scenes: new Map() }, 1700000000000 + step * 60_000);
    for (const flight of pirates) {
      visited.get(flight.flightID).add(flight.currentSystemID);
      assert.ok(flight.dynamicRouteSpec.systemIDs.includes(flight.currentSystemID));
    }
  }
  assert.ok(pirates.every(f => visited.get(f.flightID).size > 1), JSON.stringify(pirates.filter(f =>
    visited.get(f.flightID).size <= 1).map(f => ({ flight: f.flightID, group: f.roamingGroupID,
      phase: f.phase, route: f.routeID, next: f.nextTransitionAtMs }))));
  for (const factionID of placement.PIRATE_FACTION_IDS) {
    const reached = new Set(pirates.filter(f => f.homeFactionID === factionID)
      .flatMap(f => [...visited.get(f.flightID)]));
    assert.ok(reached.size > 2, `faction ${factionID} never travels beyond one corridor`);
  }
});

test("a pirate holds its nullsec home region and hunts the lowsec separately", { skip }, () => {
  // Every other corporation in the audit works the space it holds, so a base's
  // operating area is its claim. A pirate's is not: it holds a pocket of nullsec
  // and deploys into somebody else's lowsec, up to the staging budget away. Read
  // as a claim that made the pirates the largest territorial powers in the
  // cluster out of ground they only pass through, which is what the panel's
  // Territory map was drawing.
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  const securityBands = require("../src/space/securityBands");
  const worldData = require("../src/space/worldData");
  const state = runtime.plan.buildPopulationPlan(1000, 1700000000000);
  const pirates = state.corporateTerritories.corporations.filter(c => c.pirateFactionKey);
  assert.ok(pirates.length >= 5, "the world stood up no pirate corporations");
  const solar = id => worldData.getSolarSystemByID(id);
  for (const corporation of pirates) {
    const held = corporation.pirateTerritory;
    assert.ok(held, `${corporation.corporationName} reports no territory of its own`);
    const corridor = corridors.policy.corridors.find(c => c.corridorID === held.corridorID);
    assert.equal(corridor.pirateFactionKey, corporation.pirateFactionKey);
    assert.deepEqual(held.homeRegionIDs, corridor.homeRegionIDs);
    // The claim is the home region, all of it nullsec and none of it anywhere
    // else. This is the number the map draws as territory.
    assert.ok(held.claimedSystemIDs.length > 0, `${corporation.corporationName} claims nothing`);
    for (const systemID of held.claimedSystemIDs) {
      const system = solar(systemID);
      assert.ok(corridor.homeRegionIDs.includes(Number(system.regionID)),
        `${corporation.corporationName} claims ${system.solarSystemName} outside its home region`);
      assert.equal(securityBands.classifySecurityStatus(system.security),
        securityBands.SECURITY_BAND.NULLSEC,
        `${corporation.corporationName} claims ${system.solarSystemName}, which is not nullsec`);
    }
    // And the hunting ground is everywhere its bases may fly that the claim
    // does not cover -- disjoint from it by construction, and never empty, since
    // a pirate with no lowsec to deploy into has no legal base at all.
    assert.ok(held.huntingSystemIDs.length > 0,
      `${corporation.corporationName} has nowhere to hunt`);
    const claimed = new Set(held.claimedSystemIDs);
    assert.ok(held.huntingSystemIDs.every(id => !claimed.has(id)),
      `${corporation.corporationName} counts ground twice`);
    const worked = new Set(corporation.bases.flatMap(b => b.operatingSystemIDs));
    assert.deepEqual(held.huntingSystemIDs, [...worked].filter(id => !claimed.has(id)).sort((a, b) => a - b));
  }
  // An empire is untouched by any of this: its claim is still its geography.
  for (const corporation of state.corporateTerritories.corporations.filter(c => !c.pirateFactionKey)) {
    assert.equal(corporation.pirateTerritory, undefined);
  }
});

test("real-world corporate bases survive a save and support industry and an unpaired pirate stronghold", { skip }, () => {
  const runtime = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const coverage = require("../src/space/npc/ambientTraffic/livingUniverseCoverage");
  const first = runtime.plan.buildPopulationPlan(1000, 1700000000000);
  const later = runtime.plan.buildPopulationPlan(1000, 1700003600000);
  assert.deepEqual(first.corporateTerritories, later.corporateTerritories);
  assert.equal(coverage.auditCoverage(first).complete, true);
  const flights = Object.values(first.flights);
  assert.ok(first.corporateTerritories.corporations.some(c => {
    const families = new Set(flights.filter(f => f.homeFactionID === c.factionID).map(f => f.family));
    return ["miner", "hauler", "police"].every(f => families.has(f));
  }));
  const pirate = flights.find(f => f.family === "pirate");
  assert.ok(pirate);
  assert.ok(first.roamingConflict.groups[`roaming_${pirate.flightID}`]);
  for (const f of flights) {
    const c = first.corporateTerritories.corporations.find(c => c.corporationID === f.homeCorporationID);
    assert.ok(c.bases.some(b => b.stationID === f.homeStationID && b.routeIDs.includes(f.routeID)));
    for (const actorID of f.actorIDs) assert.equal(first.actors[actorID].homeStationID, f.homeStationID);
  }
  store.writeState(first);
  assert.deepEqual(store.readState().corporateTerritories, first.corporateTerritories);
});

test("startup refuses an obsolete population without changing NPC history or player property", { skip }, () => {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const config = { ...require("../src/config"), livingUniverseEnabled: true,
    livingUniversePopulationSize: 1000, xEveEnabled: false, livingConflictEnabled: false };
  const before = universe.plan.buildPopulationPlan(400, 1700000000000);
  before.populationRevision = 17;
  before.corporateTerritories = null;
  before.metrics.completedTrips = 999;
  store.writeState(before);
  const database = require("../src/gameStore");
  const player = { characterID: 90000001, characterName: "Reset witness", balance: 123456 };
  database.write("characters", "/records/90000001", player);
  // Resource-site provisioning is separate from the population reset.
  const dependencies = { config,
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: {
      ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
      ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }),
    } };
  const runtime = universe.createLivingUniverseRuntime(dependencies);
  assert.throws(() => runtime.pass.open({ scenes: new Map() }, 1700003600000), /automatic reset refused/);
  const after = store.readState();
  assert.equal(after.populationRevision, 17);
  assert.equal(after.corporateTerritories, null);
  assert.deepEqual(after.actors, before.actors);
  assert.equal(after.metrics.completedTrips, 999);
  assert.deepEqual(database.read("characters", "/records/90000001").data, player);
  const reopened = universe.createLivingUniverseRuntime(dependencies);
  assert.throws(() => reopened.pass.open({ scenes: new Map() }, 1700007200000), /automatic reset refused/);
  assert.equal(store.readState().createdAtMs, after.createdAtMs);
});

test("repeated startup refuses obsolete populations without entering economy reset", { skip }, () => {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  const old = store.buildDefaultState();
  old.populationRevision = 17;
  old.actors = { oldPilot: { actorID: "oldPilot" } };
  store.writeState(old);
  let attempts = 0;
  const runtime = universe.createLivingUniverseRuntime({
    livingEconomyRuntime: { prepareReset() { attempts++; throw new Error("reset checkpoint refused"); } },
  });
  for (let i = 0; i < 2; i++) {
    assert.throws(() => runtime.pass.open({ scenes: new Map() }, 1700000000000 + i), /automatic reset refused/);
    assert.equal(store.readState().populationRevision, 17);
    assert.ok(store.readState().actors.oldPilot);
  }
  assert.equal(attempts, 0);
});

function reopenWith(saved) {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const store = require("../src/space/npc/ambientTraffic/livingUniverseState");
  return universe.createLivingUniverseRuntime({
    config: { ...require("../src/config"), livingUniverseEnabled: true,
      livingUniversePopulationSize: 1000, livingUniverseCorporationStockEnabled: false,
      livingEconomyEnabled: false, xEveEnabled: false, livingConflictEnabled: false },
    livingStateStore: { ...store, readState: () => saved },
    miningResourceSiteService: { buildGeneratedResourceSiteDefinition: () => ({}) },
    miningRuntimeState: {
      ensurePersistedGeneratedResourceBaselines: () => ({ success: true, data: {} }),
      ensurePersistedAsteroidBaselines: () => ({ success: true, data: {} }),
    },
  });
}

test("restart adopts a fleet population below its ceiling without planning more pilots", { skip }, () => {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const migration = require("../src/space/npc/ambientTraffic/livingEmployerRosterMigration");
  const saved = universe.plan.buildPopulationPlan(1000, 1700000000000);
  assert.equal(Object.keys(saved.actors).length, saved.populationSize,
    "the current planner spends every whole-flight role quota");
  // A plan built now already follows the employer roster and records it.
  assert.equal(migration.required(saved, saved.populationSize), false,
    "a plan built by current code must not ask for the employer roster migration");
  const identities = Object.keys(saved.actors);
  const opened = reopenWith(saved).pass.open(1700003600000).livingState;
  // Identity, not equality. assert.equal would build a line diff of two
  // 1,000-pilot plans on failure; that diff is quadratic and took the run past
  // 2.5 GB and its whole time limit without reporting the failure.
  assert.ok(opened === saved, "restart should adopt the saved plan itself");
  assert.deepEqual(Object.keys(opened.actors), identities);
  assert.ok(Object.values(opened.flights).every(f => f.family !== "shuttle"));
});

test("a plan saved before the roster migration migrates once, and the next restart adopts it", { skip }, () => {
  const universe = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const migration = require("../src/space/npc/ambientTraffic/livingEmployerRosterMigration");
  const saved = universe.plan.buildPopulationPlan(1000, 1700000000000);
  delete saved.populationMigration.employerRosterMigration;
  assert.equal(migration.required(saved, saved.populationSize), true);
  const flightIDs = Object.keys(saved.flights);
  const actorIDs = Object.keys(saved.actors);

  const first = reopenWith(saved).pass.open(1700003600000).livingState;
  assert.ok(first !== saved, "the first restart re-plans the old population");
  const receipt = first.populationMigration.employerRosterMigration;
  assert.equal(receipt.status, "complete");
  assert.equal(receipt.revision, migration.REVISION);
  assert.deepEqual(Object.keys(first.flights), flightIDs, "a clean roster keeps every flight");
  assert.deepEqual(Object.keys(first.actors), actorIDs, "and every pilot");
  assert.deepEqual(Object.keys(first.retirements || {}), []);
  assert.equal(migration.required(first, first.populationSize), false);

  const second = reopenWith(first).pass.open(1700007200000).livingState;
  assert.ok(second === first, "the second restart is a no-op");
  assert.deepEqual(Object.keys(second.retirements || {}), []);
});
