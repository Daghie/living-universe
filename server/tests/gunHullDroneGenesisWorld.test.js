"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;
const root = "../src/space/npc/ambientTraffic/";

// Seed the played-world receipt before the fresh-world fixture can run economy genesis.
test("U5: played corporations receive exactly the A3 drone-original delta once, at the genesis station, and never stock", { skip }, t => {
  const genesis = require(root + "livingEconomyBlueprintGenesis");
  const authority = require(root + "livingEconomyBlueprintAuthority");
  const industry = require("../src/services/industry/industryRuntimeState");
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const corporation = authority.listCorporations().find(c => c.corporationID === 1000134);
  const ledger = require(root + "livingCorporationStock").createCorporationStockLedger();
  const stockBefore = ledger.factionResources.listBalances();
  // An older played library may also lack a pre-existing original. This update
  // grants only the accepted A3 delta, even when other drone originals are absent.
  const old = { ...corporation, blueprints: corporation.blueprints.filter(b =>
    !["Acolyte I", "Hobgoblin I"].includes(b.productName)) };
  let library = [old];
  t.mock.method(authority, "listCorporations", () => library);
  assert.equal(genesis.runGenesis({ force: true }).failures, 0);
  const blueprint = name => ({ blueprintTypeID: itemTypeIDByName(name + " Blueprint"),
    blueprintName: name + " Blueprint", productTypeID: itemTypeIDByName(name), productName: name,
    authorityClass: "genuine_normal_bpo" });
  const additions = [blueprint("Acolyte I"), blueprint("Hobgoblin I")];
  library = [{ ...old, blueprints: [...old.blueprints, ...additions] }];
  const before = industry.listBlueprintInstancesByOwner(corporation.corporationID, null, null).blueprints;
  const result = genesis.runDroneBlueprintGrant({ force: true });
  assert.equal(result.success, true);
  assert.equal(result.granted, 1);
  const after = industry.listBlueprintInstancesByOwner(corporation.corporationID, null, null).blueprints;
  const added = after.filter(b => !before.some(old => old.itemID === b.itemID));
  assert.deepEqual(added.map(b => b.typeID), [additions[0].blueprintTypeID], "only the A3 Acolyte original is granted");
  const stationID = require("../src/services/inventory/itemStore")
    .getIdempotentGrantReceipt(genesis.receiptKeyFor(corporation.corporationID)).data.locationID;
  assert.ok(added.every(b => b.original && b.locationID === stationID));
  assert.equal(genesis.runDroneBlueprintGrant({ force: true }).granted, 0);
  assert.equal(industry.listBlueprintInstancesByOwner(corporation.corporationID, null, null).blueprints.length, after.length);
  assert.deepEqual(ledger.factionResources.listBalances(), stockBefore, "the delta grant never grants stock");
});

test("W2: a fresh 5000-pilot plan stocks the changed drone flights and two spares, by faction and tech level", { skip }, t => {
  const { itemTypeIDByName } = require("../src/space/npc/governance/doctrineAuthoring");
  const csv = fs.readFileSync(path.join(__dirname,
    "fixtures/gunHullDrones/FITS-drones-for-gun-hulls-20261103.csv"), "utf8").trim().split(/\r?\n/).slice(1);
  const expected = new Map(csv.map(line => {
    const [, id, , drones] = line.split(","), [, name, quantity] = /^(.*) x(\d+)$/.exec(drones);
    return [id, { typeID: itemTypeIDByName(name), quantity: Number(quantity), tech: / II$/.test(name) ? "T2" : "T1" }];
  }));
  const api = require(root + "livingUniverseRuntime").createLivingUniverseRuntime();
  const state = api.plan.buildPopulationPlan(5000, 1_700_000_000_000, { loreFleetRevision: 1 });
  // Isolate this cohort's stock so the exact count cannot be masked by the
  // pre-existing drone ships elsewhere in the same 5000-pilot plan.
  state.actors = Object.fromEntries(Object.entries(state.actors).filter(([, a]) => expected.has(a.doctrineID)));
  assert.ok(Object.keys(state.actors).length > 100, "a substantial changed-fit cohort exists");
  for (const f of Object.values(state.flights)) f.actorIDs = f.actorIDs.filter(id => state.actors[id]);
  state.flights = Object.fromEntries(Object.entries(state.flights).filter(([, f]) => f.actorIDs.length));
  api._testing.setRuntimeStateForTest(state, 1_700_000_000_000);
  const ledger = api.machines.getCorporationStockLedger();
  ledger.clear(); ledger.factionAccess.configure(state);
  const result = api.machines.ensureCorporationStockGenesis(state, 1_700_000_000_000);
  assert.equal(result.deficits, 0);
  const totals = {}, missing = [];
  for (const actor of Object.values(state.actors)) {
    const drone = expected.get(actor.doctrineID);
    const row = (totals[actor.factionID] ||= { T1: { fitted: 0, spares: 0, expectedFitted: 0, expectedSpares: 0 },
      T2: { fitted: 0, spares: 0, expectedFitted: 0, expectedSpares: 0 } })[drone.tech];
    row.expectedFitted += drone.quantity; row.expectedSpares += drone.quantity * 2;
    const issue = ledger.deployments.getIssue(actor.corporationID, actor.stockReservationID);
    const quantity = issue?.items.find(i => i.typeID === drone.typeID)?.quantity || 0;
    row.fitted += quantity;
    if (quantity !== drone.quantity) missing.push(actor.actorID);
  }
  const droneTech = new Map([...expected.values()].map(d => [d.typeID, d.tech]));
  for (const balance of ledger.factionResources.listBalances()) {
    const tech = droneTech.get(balance.typeID);
    if (tech && totals[balance.factionID]) totals[balance.factionID][tech].spares += balance.available;
  }
  t.diagnostic(`GUNHULL_W2_EVIDENCE ${JSON.stringify({ pilots: Object.keys(state.actors).length, totals, result })}`);
  assert.deepEqual(missing, [], "every changed pilot was issued its doctrine drones");
  for (const [factionID, techs] of Object.entries(totals)) for (const [tech, row] of Object.entries(techs)) {
    assert.equal(row.fitted, row.expectedFitted, `${factionID}/${tech} fitted`);
    assert.equal(row.spares, row.expectedSpares, `${factionID}/${tech} two spare fits`);
  }
});


test.after(() => require("../src/gameStore").shutdown("gun-hull-drone-genesis-test"));
