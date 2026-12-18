"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;
const sizing = require("./fixtures/loreFleetGenesisSizing.json");
const T0 = 1_700_000_000_000;
const ambient = "../src/space/npc/ambientTraffic/";

function build() {
  const api = require(ambient + "livingUniverseRuntime").createLivingUniverseRuntime({
    livingEconomyRuntime: { shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [] },
  });
  const state = api.plan.buildPopulationPlan(5000, T0, { loreFleetRevision: 1, scoutRevision: 1 });
  api._testing.setRuntimeStateForTest(state, T0);
  const ledger = api.machines.getCorporationStockLedger();
  ledger.clear();
  return { api, state, ledger };
}

function add(map, key, quantity) { map.set(key, (map.get(key) || 0) + quantity); }
function sorted(map) { return Object.fromEntries([...map].sort(([a], [b]) => String(a).localeCompare(String(b)))); }

test("lore genesis issues every real pilot its matrix fit and leaves two fitted spare hulls per pilot", { skip, timeout: 170000 }, () => {
  const { api, state, ledger } = build();
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const owners = require(ambient + "factionProductionOwners");
  const resolveFit = require(ambient + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  // Repair-ship (31 Oct 2026), old -> new: fixture pilots 4031 -> 4714, spareHulls 8062 -> 9428, granted/issued 5000 -> 5683
  // (+683 wing logistics pilots; hulls 115 and marauders 22 unchanged; 8 logistics hull counts and 25 fitted-item counts up).
  // Scout gap (1 Nov 2026), old -> new: fixture pilots 4714 -> 4746, spareHulls 9428 -> 9492, granted/issued 5683 -> 5715
  // (+32 placed pirate scouts flying the faction entry tackler: Slasher 23->29, Executioner BR 25->31 / Sansha 22->29, Condor 22->28,
  // Atron 23->30; hulls 115 and marauders 22 unchanged; 19 fitted-item counts up, no new fitted item).
  const pilots = Object.values(state.actors).filter(actor => actor.loreFleetRevision === 1);
  assert.equal(pilots.length, sizing.pilots);
  const census = Object.fromEntries(Object.entries(sizing.byFaction).map(([faction, hulls]) => [faction, Object.fromEntries(Object.keys(hulls).map(hull => [hull, 0]))]));
  const flown = new Set(), requiredItems = new Map(Object.keys(sizing.fittedItems).map(name => [name, 0])), expectedBalances = new Map();
  for (const actor of pilots) {
    assert.equal(lore.FACTIONS[actor.factionID], owners.getEmployer(actor.corporationID)?.factionName, actor.actorID + " lore identity agrees with the canonical employer");
    const doctrine = lore.resolveDoctrineForActor(actor);
    assert.ok(doctrine, actor.actorID);
    assert.equal(actor.shipTypeID, doctrine.shipTypeID);
    const name = lore.FACTIONS[actor.factionID], hull = registry.resolveItemByTypeID(actor.shipTypeID).name;
    (census[name] ||= {})[hull] = (census[name][hull] || 0) + 1;
    flown.add(hull);
    const fit = resolveFit(actor);
    assert.ok(fit, actor.actorID + " resolves its complete fit");
    for (const item of fit.items) if (item.typeID !== actor.shipTypeID) {
      add(requiredItems, registry.resolveItemByTypeID(item.typeID).name, item.quantity);
    }
  }
  assert.deepEqual(census, sizing.byFaction, "exact real-census hull counts, not the superseded planned allocation");
  assert.equal(flown.size, new Set(Object.values(sizing.byFaction).flatMap(hulls => Object.entries(hulls).filter(([, count]) => count > 0).map(([hull]) => hull))).size);
  assert.equal(pilots.filter(actor => ["Golem", "Vargur", "Paladin", "Kronos"].includes(registry.resolveItemByTypeID(actor.shipTypeID).name)).length, sizing.marauders);
  assert.deepEqual(sorted(requiredItems), sizing.fittedItems, "actual validated modules, drones and per-module charges match industry sizing");

  const result = api.machines.ensureCorporationStockGenesis(state, T0);
  assert.equal(result.granted, 5000 + 683 + 32, "all pilots retain their existing first-world entitlement (5,000 plan + 683 wing logistics pilots + 32 placed pirate scouts)");
  assert.equal(result.issued, 5000 + 683 + 32, "every pilot receives exactly one initial fit");
  assert.equal(result.deficits, 0);
  let spareHulls = 0;
  for (const actor of pilots) {
    const fit = resolveFit(actor);
    const grant = ledger.deployments.getIssue(actor.corporationID, "pilot-genesis:" + actor.actorID);
    assert.equal(grant?.status, "credited", actor.actorID);
    assert.equal(grant.authority, "living-universe-genesis");
    assert.equal(grant.stationID, actor.homeStationID);
    assert.deepEqual(grant.items, fit.items.map(item => ({ ...item, quantity: item.quantity * 3 })), "one issued plus two complete spare fits");
    const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    assert.equal(issue?.status, "issued", actor.actorID);
    assert.equal(issue.shipTypeID, actor.shipTypeID);
    assert.deepEqual(issue.items, fit.items);
    spareHulls += grant.items.find(item => item.typeID === actor.shipTypeID).quantity - 1;
  }
  assert.equal(spareHulls, sizing.spareHulls);
  // Reconcile the physical hull pool including unchanged haulers/scouts. Extra
  // ammo and alternate mining kits add no hulls and cannot hide a missing ship.
  const matrixHulls = new Set(pilots.map(actor => actor.shipTypeID));
  for (const actor of Object.values(state.actors)) {
    const grant = ledger.deployments.getIssue(actor.corporationID, "pilot-genesis:" + actor.actorID);
    for (const item of grant?.items || []) if (matrixHulls.has(item.typeID)) add(expectedBalances, actor.factionID + ":" + grant.stationID + ":" + item.typeID, item.quantity);
    const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    for (const item of issue?.items || []) if (matrixHulls.has(item.typeID)) add(expectedBalances, actor.factionID + ":" + issue.stationID + ":" + item.typeID, -item.quantity);
  }
  const actual = () => new Map(ledger.factionResources.listBalances().filter(row => matrixHulls.has(row.typeID) && row.available > 0)
    .map(row => [row.factionID + ":" + row.stationID + ":" + row.typeID, row.available]));
  assert.deepEqual(sorted(actual()), sorted(new Map([...expectedBalances].filter(([, n]) => n > 0))));
  const before = sorted(actual());
  const again = api.machines.ensureCorporationStockGenesis(state, T0 + 1);
  assert.equal(again.granted, 0, "restart grants no second allowance");
  assert.equal(again.issued, 0, "restart issues no second fit");
  assert.deepEqual(sorted(actual()), before);
  fs.writeFileSync(path.join((process.env.TMPDIR || require("os").tmpdir()), "lore-genesis-stock.json"), JSON.stringify({ pilots: pilots.length, spareHulls, hulls: flown.size, result, census }, null, 2));
});

test("every reviewed matrix cell has a mintable complete fit and its faction holds the original or T1 invention source", { skip }, () => {
  const lore = require("../src/space/npc/governance/loreFleetLadder");
  const tool = require("../../tools/build-faction-blueprint-lists");
  const deps = tool.gameDeps();
  const catalog = require(ambient + "livingEconomyCatalog");
  const authority = require(ambient + "livingEconomyBlueprintAuthority.json");
  const loadout = require("../src/space/npc/governance/actorLoadout");
  const profiles = require(ambient + "ambientTrafficNpcCatalog");
  const resolveFit = require(ambient + "livingDeploymentFits").createDeploymentFitResolver(require("../src/space/npc/npcData"));
  let cells = 0;
  const mintableHulls = new Set();
  const alternateCells = lore.getAlternateCells().flatMap(cell => cell.factions.map(faction => ({ ...cell, faction })));
  assert.equal(lore.getAlternateCells().length, 29);
  for (const cell of lore.listCells().concat(alternateCells)) {
    const doctrine = lore.getDoctrine(cell.doctrineID);
    const actor = { actorID: "mint-cell-" + cells, role: doctrine.role };
    loadout.assignDoctrine(actor, doctrine, { profileID: profiles.getLoreProfileID(doctrine.doctrineID) });
    const fit = resolveFit(actor);
    assert.ok(fit, cell.doctrineID + " complete fit resolves");
    assert.equal(fit.shipTypeID, doctrine.shipTypeID);
    mintableHulls.add(fit.shipTypeID);
    const held = tool.listedForFaction(authority, cell.faction);
    for (const item of fit.items) {
      const good = catalog.getGood(item.typeID);
      assert.ok(good?.factionRecipe, cell.faction + ": " + deps.name(item.typeID) + " has a factory recipe");
      const source = deps.inventionSource(item.typeID);
      const original = source?.sourceBlueprintTypeID || deps.definitionByProduct(item.typeID)?.blueprintTypeID;
      assert.ok(original && held.has(original), cell.faction + ": " + deps.name(item.typeID) + " holds the original or T1 invention source");
      if (source) assert.ok([...held.values()].every(row => row.productTypeID !== item.typeID), "no T2 original bypasses invention");
    }
    cells++;
  }
  assert.equal(cells, 443 + 29 * 9, "every matrix cell and every faction mining alternate");
  assert.equal(mintableHulls.size, sizing.hulls);
});
