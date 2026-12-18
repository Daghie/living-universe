"use strict";

require("../helpers/testEnv")({ livingEconomy: true });
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const reference = require("../helpers/referenceData").linkWorldData();
assert.equal(reference.available, true, reference.reason);
const owners = require("../../src/space/npc/ambientTraffic/factionProductionOwners");
const policy = require("../../src/_secondary/factionStartingSalvage");
const universeStore = require("../../src/space/npc/ambientTraffic/livingUniverseState");
const economyStore = require("../../src/space/npc/ambientTraffic/livingEconomyState");
const industry = require("../../src/space/npc/ambientTraffic/livingEconomyIndustry");
const catalog = require("../../src/space/npc/ambientTraffic/livingEconomyCatalog");
const action = process.argv[2];
const evidencePath = path.join(process.env.EVEJS_TEST_STORE_ROOT, "salvage-conservation.json");
const nowMs = 1800000000000;
const runtime = require("../../src/space/npc/ambientTraffic/livingUniverseRuntime")
  .createLivingUniverseRuntime({ livingEconomyRuntime: {
    shouldHoldReplacementFlight: () => false, getAllocationRetirementBlockers: () => [],
  } });
const ledger = runtime.machines.getCorporationStockLedger();
const pool = ledger.factionResources;
const fresh = ["creation", "seed-old"].includes(action);
const state = fresh ? runtime.plan.buildPopulationPlan(1000, nowMs) : universeStore.readState();
runtime._testing.setRuntimeStateForTest(state, nowMs + 1);
if (fresh) ledger.clear();

function normalize(items) {
  const totals = new Map();
  for (const item of items) totals.set(item.typeID, (totals.get(item.typeID) || 0) + item.quantity);
  return [...totals].filter(([, quantity]) => quantity > 0).sort(([a], [b]) => a - b)
    .map(([typeID, quantity]) => ({ typeID, quantity }));
}

function conserve(label) {
  // This is the ordinary deployment view, not an allowance-specific source
  // total. Shared balances count once; each corporation's operations count once.
  const views = owners.EMPLOYERS.map(owner => ledger.deployments.get(owner.corporationID));
  const uniquePools = new Map(views.map(view => [view.factionID, view.bases]));
  const operations = views.flatMap(view => Object.values(view.operations));
  const sources = normalize(operations.filter(op => op.status === "credited").flatMap(op => op.items));
  const balances = normalize([...uniquePools.values()].flatMap(bases => Object.values(bases)
    .flatMap(base => Object.entries(base).map(([typeID, quantity]) => ({ typeID: Number(typeID), quantity })))));
  const custody = normalize(operations.filter(op => ["reserved", "issued", "in-transit"].includes(op.status)).flatMap(op => op.items));
  const lossesAndConsumption = normalize(operations.flatMap(op => ["lost", "consumed"].includes(op.status)
    ? op.items : op.status === "returned" ? op.returnSettlement?.missingItems || [] : []));
  assert.deepEqual(sources, normalize([...balances, ...custody, ...lossesAndConsumption]), label);
  assert.deepEqual(normalize(pool.listBalances().map(row => ({ typeID: row.typeID, quantity: row.available }))), balances,
    "corporation views expose exactly the unique local faction balances");
  const rawSources = pool.listCustody().filter(op => op.status === "credited" && op.authority === policy.AUTHORITY);
  const viewSources = operations.filter(op => op.status === "credited" && op.authority === policy.AUTHORITY);
  assert.equal(viewSources.length, rawSources.length, "ordinary views neither omit nor duplicate opening sources");
  return { sources, balances, custody, lossesAndConsumption };
}

function bills() {
  return [...new Set(owners.EMPLOYERS.map(owner => owner.factionID))]
    .map(factionID => pool.getStartingSalvage(factionID)).filter(Boolean);
}

function auditCleanup() {
  const types = new Set(bills()[0].types.map(type => type.typeID));
  const manifest = require("../../src/_secondary/factionMaterialCleanup").buildCleanupManifest({
    snapshot: pool.snapshot(), goods: catalog.TRADE_GOODS, atMs: nowMs + 3,
  });
  const rows = manifest.rows.filter(row => types.has(row.typeID));
  assert.equal(rows.length, 9 * 2 * 41, "all catalogued salvage balances enter the independent cleanup audit");
  for (const row of rows) {
    assert.ok(!row.exclusions.includes("receipt-history-does-not-reconcile"), `${row.factionID}:${row.stationID}:${row.typeID}`);
    assert.equal(row.proposedDebit, 0, "the approved allowance is not retired free-material stock");
    assert.ok(row.sourceReceipts.some(source => source.authority === policy.AUTHORITY));
  }
}

function assertOpeningSources() {
  assert.equal(bills().length, 9);
  for (const bill of bills()) {
    const custodian = owners.EMPLOYERS.find(owner => owner.factionID === bill.factionID);
    const sources = Object.values(ledger.deployments.get(custodian.corporationID).operations)
      .filter(op => op.status === "credited" && op.authority === policy.AUTHORITY);
    assert.equal(sources.length, bill.bases.length,
      `${bill.factionID}: shared opening stock must have sources in its registered custody owner's ordinary view`);
    assert.equal(bill.creditCorporationID, custodian.corporationID);
    assert.deepEqual(normalize(sources.flatMap(op => op.items)), normalize(bill.types));
    assert.deepEqual(sources.map(op => op.stationID).sort((a, b) => a - b), bill.bases.map(base => base.stationID).sort((a, b) => a - b));
  }
}

function savePopulation() {
  assert.equal(universeStore.writeState(state, { fullRewrite: true }).success, true);
  assert.equal(universeStore.flushDurably().success, true);
}

function dependencies(owner, station) {
  return {
    getStockRow: (_map, stationID, typeID) => ({ quantity: pool.available(owner.factionID, typeID, stationID), price: 1 }),
    addEvent() {},
    adjustStock: async adjustment => {
      const details = { corporationID: owner.corporationID, stationID: station.stationID,
        token: adjustment.adjustmentID, authority: "living-economy", nowMs: nowMs + 2,
        items: [{ typeID: adjustment.good.typeID, quantity: Math.abs(adjustment.deltaQuantity) }] };
      if (adjustment.deltaQuantity < 0) { pool.reserve(details); pool.consume(details); }
      else pool.credit(details);
      return { success: true };
    },
  };
}

async function buildRigs() {
  const economy = economyStore.buildDefaultState();
  industry._testing.ensureIndustryState(economy);
  const good = catalog.GOODS.find(row => row.name === "Small Cargohold Optimization I");
  assert.ok(good);
  const jobs = [];
  // Caldari has separate opening-stock and industrial employers; Guristas
  // exercises the single-employer pirate pool with the same real rig recipe.
  for (const factionName of ["Caldari State", "Guristas Pirates"]) {
    const owner = owners.EMPLOYERS.find(row => row.factionName === factionName && (row.specialty === "industry" || row.pirate));
    assert.ok(owner, factionName);
    const bill = pool.getStartingSalvage(owner.factionID);
    const station = { ...catalog.getFactionIndustryStation({ ...owner, ...bill.bases[0], pirateFacility: owner.pirate }),
      stationID: bill.bases[0].stationID };
    const recipe = industry.getRecipe(good, station);
    assert.ok(recipe);
    assert.deepEqual(recipe.materials.map(row => [row.typeName, row.quantityPerRun]).sort(), [
      ["Alloyed Tritanium Bar", 4], ["Fried Interface Circuit", 6], ["Tripped Power Circuit", 3],
    ]);
    const deps = dependencies(owner, station);
    const job = industry._testing.createManufacturingJob(economy,
      { good, recipe, station, runs: 1, outputQuantity: 1, inputs: [], demandDriven: true },
      { blueprintAssetID: null, materialEfficiency: 0, timeEfficiency: 0 },
      { pilotID: owner.corporationID, name: "Conservation Manufacturer", skills: {} }, new Map(), deps.getStockRow, nowMs + 2);
    assert.ok(job);
    assert.equal(await industry._testing.reserveInputs(economy, job, new Map(), deps, nowMs + 2), true);
    conserve("reserved rig inputs remain conserved");
    assert.equal(await industry._testing.completeJob(economy, job, new Map(), deps, job.endsAtMs + 1), true);
    conserve("completed rig inputs and output remain conserved");
    for (const input of recipe.materials) assert.equal(pool.available(owner.factionID, input.typeID, station.stationID), 2500 - input.quantityPerRun);
    const pending = { corporationID: owner.corporationID, stationID: station.stationID,
      token: `conservation-reserved:${owner.factionID}`, items: [{ typeID: bill.types[0].typeID, quantity: 2 }] };
    assert.equal(pool.reserve(pending).success, true);
    const lost = { ...pending, token: `conservation-lost:${owner.factionID}`, destinationStationID: bill.bases[1].stationID,
      items: [{ typeID: bill.types[0].typeID, quantity: 3 }] };
    assert.equal(pool.transfer(lost).success, true);
    assert.equal(pool.lose(lost).success, true);
    conserve("available stock, pending custody, loss and rig consumption remain conserved");
    jobs.push({ jobID: job.jobID, corporationID: owner.corporationID, stationID: station.stationID });
  }
  assert.equal(economyStore.writeState(economy).success, true);
  assert.equal(economyStore.flushDurably().success, true);
  return jobs;
}

function pruneActivity() {
  pool.transaction(() => {
    for (const bill of bills()) {
      for (let index = 0; index < 501; index++) {
        const details = { corporationID: bill.bases[0].corporationID, stationID: bill.bases[0].stationID,
          token: `conservation-prune:${bill.factionID}:${index}`,
          items: [{ typeID: bill.types[0].typeID, quantity: 1 }] };
        assert.equal(pool.reserve(details).success, true);
        assert.equal(pool.cancel(details).success, true);
      }
    }
  });
  assert.equal(pool.listReceipts().filter(row => row.authority === policy.AUTHORITY).length, 0,
    "real rolling activity overwrote every opening salvage display receipt");
  assertOpeningSources();
  conserve("permanent source operations conserve stock after the activity ring prunes the display receipts");
  auditCleanup();
}

(async () => {
  let initialized;
  if (action === "seed-old") {
    // The pre-allowance API had no startingSalvageOnce. Save a genuine populated
    // world through the ordinary genesis pass with that one feature absent.
    const grant = pool.startingSalvageOnce;
    delete pool.startingSalvageOnce;
    try { initialized = runtime.machines.ensureCorporationStockGenesis(state, nowMs + 1); }
    finally { pool.startingSalvageOnce = grant; }
    assert.equal(bills().length, 0);
    conserve("the older world is conserved before its first allowance");
    savePopulation();
    console.log('RESULT={"salvageGranted":0}');
    return;
  }
  const before = action === "restart" ? JSON.parse(fs.readFileSync(evidencePath, "utf8")) : null;
  initialized = runtime.machines.ensureCorporationStockGenesis(state, nowMs + 2);
  assertOpeningSources();
  conserve("the creation or next-start allowance has ordinary credited sources");
  let jobs;
  if (before) {
    jobs = before.jobs;
    const economy = economyStore.readState();
    for (const saved of jobs) {
      const job = economy.industryJobs[saved.jobID];
      assert.ok(job);
      const owner = owners.getEmployer(saved.corporationID);
      await industry._testing.completeJob(economy, job, new Map(), dependencies(owner, saved), job.endsAtMs + 2);
    }
  } else {
    jobs = await buildRigs();
    pruneActivity();
  }
  const evidence = { mode: bills()[0].mode, permanentBills: bills().length,
    salvageGranted: initialized.salvageGranted, rigsBuilt: jobs.length, jobs,
    sourceOperations: pool.listCustody().filter(row => row.status === "credited" && row.authority === policy.AUTHORITY).length,
    salvageActivityReceipts: pool.listReceipts().filter(row => row.authority === policy.AUTHORITY).length,
    bills: bills(), conservation: conserve("cold restart preserves all sources, stock, custody, losses and consumption") };
  auditCleanup();
  if (before) {
    assert.deepEqual(evidence.bills, before.bills, "cold restart cannot alter the one-time bill");
    assert.deepEqual(evidence.conservation, before.conservation, "cold restart or replay cannot mint a rig or replenish its ingredients");
  } else fs.writeFileSync(evidencePath, JSON.stringify(evidence));
  savePopulation();
  console.log(`RESULT=${JSON.stringify(evidence)}`);
})().then(() => require("../../src/gameStore").shutdown("salvage-conservation-fixture"))
  .catch(error => { console.error(error); process.exitCode = 1; });
