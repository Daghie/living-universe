"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const fs = require("node:fs"), path = require("node:path");
// The #261 catalog resolves exotic misses through the item registry. Link
// references before any catalog miss can freeze that registry without data.
const reference = require("./helpers/referenceData").linkReferenceData();
const root = "../src/space/npc/ambientTraffic/";
const catalog = require(root + "livingEconomyCatalog");
const store = require(root + "livingEconomyState");
const refining = require(root + "livingEconomyReprocessing");
const owners = require(root + "factionProductionOwners");
const { settleDeposit } = require("../src/_secondary/pirateEconomy");
const byName = name => catalog.TRADE_GOODS.find(g => g.name === name);
const MERCOXIT = byName("Mercoxit").typeID, MORPHITE = byName("Morphite").typeID;
const VELDSPAR = byName("Veldspar").typeID, SPODUMAIN = byName("Spodumain").typeID;
const CORP = 1000157, FACTION = 500020, STATION = 60013993, NOW = 1_800_000_000_000;

function fixture(t) {
  const file = path.resolve(__dirname, "../../_local/gameStore/data/reprocessingStatic/data.json");
  if (!fs.existsSync(file)) { t.skip("native reprocessing reference data unavailable"); return null; }
  const profiles = new Map(JSON.parse(fs.readFileSync(file, "utf8")).reprocessingTypes.map(row => [row.typeID, row]));
  const reprocessing = { getReprocessingProfile: id => profiles.get(Number(id)),
    getTypeMaterials: id => profiles.get(Number(id))?.materials || [] };
  const station = { stationID: STATION, corporationID: CORP, factionID: FACTION, systemID: 30004623,
    name: "Serpentis fixture dock", factionResourceAccess: true, reprocessingEfficiency: 0.5, demand: {} };
  const base = { ...station, purpose: "industry" };
  const thinCatalog = Object.create(catalog);
  Object.defineProperties(thinCatalog, { STATIONS: { value: [station] },
    getStation: { value: id => Number(id) === STATION ? station : null },
    getFactionIndustryStation: { value: () => station } });
  const rows = new Map();
  const pool = require(root + "livingFactionResources").createFactionResources({
    read: id => rows.get(id), write: (id, row) => { rows.set(id, structuredClone(row)); return true; },
    remove: id => rows.delete(id), flush: () => {}, authorize: () => true,
  });
  const ledger = { factionResources: pool, factionAccess: { active: () => true,
    stations: () => [base], productionStations: () => [base], authorize: () => true,
    atStation: () => owners.getEmployer(CORP) } };
  let state = store.buildDefaultState(), durable;
  state.catalogRevision = require(root + "livingEconomyRuntime").CATALOG_REVISION;
  state.createdAtMs = NOW - 10000;
  state.procurement.factionInitialFundingAllowed = false;
  state.procurement.corporations[CORP] = { corporationID: CORP, fundingFactionID: FACTION };
  state.procurement.factions = { [FACTION]: { factionID: FACTION, cashISK: 0, miningIncomeISK: 0 } };
  const stateStore = { ...store, readState: () => structuredClone(durable || state),
    writeState: snapshot => { durable = structuredClone(snapshot); return { success: true }; },
    flushDurably: () => ({ success: true }) };
  const makeRuntime = () => require(root + "livingEconomyRuntime").createLivingEconomyRuntime({
    stateStore, catalog: thinCatalog, corporationStockLedger: ledger, reprocessing,
    worldData: { getStationByID: () => station },
  });
  const runtime = makeRuntime();
  runtime._testing.setRuntimeStateForTest(state, NOW);
  const deposit = (id, typeID, quantity) => ({ depositID: id, corporationID: CORP,
    destinationStationID: STATION, arrivalStationID: STATION, status: "pending", creditRawOre: true,
    ore: [{ typeID, quantity }], creditedTypeIDs: [], createdAtMs: NOW, oreUnits: quantity });
  const supply = require(root + "livingFactionEconomy").createFactionEconomy({ ledger, catalog: thinCatalog,
    getStockRow: () => ({ quantity: 0 }), adjustStock: () => { throw Error("public stock touched"); },
    commitFactionSource: () => stateStore.writeState(state) });
  return { runtime, pool, reprocessing, station, thinCatalog, stateStore, deposit,
    get state() { return state; }, get cash() { return state.procurement.factions[FACTION].cashISK; },
    stock: typeID => pool.available(FACTION, typeID, STATION),
    async settle(livingState = {}, nowMs = NOW) { await this.runtime._testing.processPendingMiningDeposits(livingState, new Map(), nowMs); },
    restart() {
      this.runtime = makeRuntime(); this.runtime.getEventJournal();
      state = this.runtime._testing.getRuntimeState(); return state;
    },
    refineDeps: { ...supply, stations: [station], getStation: thinCatalog.getStation, factionScoped: true,
      reprocessing, resolveEfficiency: () => runtime.getNpcRefineryEfficiency(STATION),
      stockShortfallsByScope: new Map([[`faction:${FACTION}`, new Map([[MORPHITE, 200]])]]) },
  };
}

test("pending 21 Mercoxit and healthy Veldspar settle once, survive upgrade, and refine only whole native portions", async t => {
  const f = fixture(t); if (!f) return;
  const old = f.deposit("old-completed-native-sale", MERCOXIT, 21);
  old.status = "delivered"; old.grossMarketValue = 364707840;
  old.pirateOreSettlement = { token: "old-sale", keptItems: [], soldItems: [{ typeID: MERCOXIT, quantity: 21, unitPrice: 17367040 }], amount: old.grossMarketValue };
  f.state.miningDeposits = { old, mercoxit: f.deposit("mercoxit", MERCOXIT, 21),
    healthy: f.deposit("healthy", VELDSPAR, 100) };
  f.stateStore.writeState(f.state);
  f.restart(); // Actual initialize over an existing catalog-revision-9 snapshot.
  // #255 pays its opening grant at this real boot; raw ore settlement must
  // preserve that exact cash and receipt rather than treating it as ore income.
  const openingCash = f.cash;
  assert.equal(openingCash, 10_000_000_000);
  const openingReceipt = structuredClone(f.state.procurement.factions[FACTION].ledger.openingGrant);
  assert.equal(openingReceipt.amountISK, openingCash);
  assert.equal(openingReceipt.receiptID, `faction-opening:${FACTION}`);
  assert.deepEqual(f.state.miningDeposits.old, old, "upgrade preserves the completed historical receipt");
  assert.equal(f.state.miningDeposits.mercoxit.status, "pending");
  await f.settle(); await f.settle();
  assert.equal(f.state.metrics.miningDepositsDelivered, 2);
  assert.equal(f.state.miningDeposits.mercoxit.status, "delivered");
  assert.equal(f.state.miningDeposits.healthy.status, "delivered");
  assert.equal(f.stock(MERCOXIT), 21); assert.equal(f.stock(VELDSPAR), 100);
  assert.equal(f.stock(MORPHITE), 0); assert.equal(f.cash, openingCash);
  assert.deepEqual(f.state.stageFailures, {});
  await refining.process(f.state, new Map(), f.refineDeps, NOW + 2);
  assert.equal(f.stock(MERCOXIT), 21); assert.equal(f.stock(MORPHITE), 0);
  assert.equal(Object.keys(f.state.reprocessingRuns).length, 0, "21 units never produce fractional/free minerals");
  f.stateStore.writeState(f.state); f.restart();
  assert.equal(f.stock(MERCOXIT), 21, "existing raw Mercoxit custody survives initialization");
  assert.equal(f.state.miningDeposits.mercoxit.status, "delivered");
  await f.settle();
  assert.equal(f.stock(MERCOXIT), 21, "a delivered raw parcel is not credited again after restart");
  assert.equal(f.state.metrics.miningDepositsDelivered, 2);
  f.state.miningDeposits.full = f.deposit("full", MERCOXIT, 79);
  await f.settle(); assert.equal(f.stock(MERCOXIT), 100);
  await refining.process(f.state, new Map(), f.refineDeps, NOW + 3);
  assert.equal(f.stock(MERCOXIT), 0); assert.equal(f.stock(MORPHITE), 0, "ore debit precedes minerals");
  f.stateStore.writeState(f.state); f.restart();
  await refining.process(f.state, new Map(), f.refineDeps, NOW + 4);
  await refining.process(f.state, new Map(), f.refineDeps, NOW + 5);
  assert.equal(f.stock(MORPHITE), 70, "100 native Mercoxit yields 140 Morphite at this dock's 50%");
  assert.equal(f.stock(MERCOXIT), 0); assert.equal(f.cash, openingCash);
  assert.equal(f.state.metrics.miningDepositsDelivered, 3);
  assert.deepEqual(f.state.procurement.factions[FACTION].ledger.openingGrant, openingReceipt,
    "settlement and cold restart preserve the once-only opening receipt");
  assert.deepEqual(f.state.miningDeposits.old, old, "no retroactive sale, refund or stock grant");
});

test("uncatalogued ore is held in custody, releases its miner, stops retrying, and a catalog update resumes it", async t => {
  const f = fixture(t); if (!f) return;
  // The catalog loses Veldspar for now, so a real, creditable type stands in for new ore.
  const real = f.thinCatalog.getGood.bind(f.thinCatalog);
  Object.defineProperty(f.thinCatalog, "getGood", { configurable: true, value: id => Number(id) === VELDSPAR ? null : real(id) });
  const unknown = f.deposit("unknown", VELDSPAR, 21);
  unknown.assignedFlightID = "miner-1";
  f.state.miningDeposits = { unknown, healthy: f.deposit("healthy", SPODUMAIN, 100) };
  const flight = { flightID: "miner-1", miningManifest: { depositID: "unknown", depositStatus: "pending" } };
  const living = { flights: { "miner-1": flight } };
  await f.settle(living);
  assert.equal(unknown.status, "held", "parked, not pending");
  assert.deepEqual(unknown.ore, [{ typeID: VELDSPAR, quantity: 21 }], "the ore stays in custody");
  assert.match(unknown.lastError, new RegExp("UNCATALOGUED_MINING_DELIVERY:" + VELDSPAR));
  assert.equal(unknown.hold.reason, "UNCATALOGUED_MINING_DELIVERY");
  assert.equal(unknown.hold.typeID, VELDSPAR);
  assert.equal(unknown.pirateOreSettlement, undefined);
  assert.equal(f.stock(VELDSPAR), 0); assert.equal(f.stock(SPODUMAIN), 100);
  assert.equal(f.cash, 0); assert.equal(f.state.metrics.miningDepositsDelivered, 1);
  assert.equal(flight.miningManifest.depositStatus, "lost", "the miner is released");
  assert.equal(f.state.metrics.miningDepositsHeld, 1);
  assert.equal(f.state.stageFailures.miningSettlement.failures, 1);
  assert.equal(f.runtime.getStatus().heldMiningDeposits, 1, "the Monitor can see it");
  assert.equal(f.runtime.getStatus().pendingMiningDeposits, 0);
  // Not retried every pulse: no new failure, no state churn.
  await f.settle(living, NOW + 1000); await f.settle(living, NOW + 2000);
  assert.equal(f.state.stageFailures.miningSettlement.failures, 1);
  assert.equal(unknown.status, "held"); assert.equal(unknown.hold.sinceMs, NOW);
  assert.equal(f.state.metrics.miningDepositsHeld, 1);
  // A catalog update that can trade the type resumes it; nothing was sold meanwhile.
  Object.defineProperty(f.thinCatalog, "getGood", { configurable: true, value: real });
  await f.settle(living, NOW + 3000);
  assert.equal(unknown.status, "delivered");
  assert.equal(f.stock(VELDSPAR), 21);
  assert.equal(unknown.hold, undefined);
});

test("a refinery deposit of ore the catalog does not trade is not held: only its minerals are credited", async t => {
  const f = fixture(t); if (!f) return;
  const refined = f.deposit("refined", 99999999, 21);
  refined.creditRawOre = false;
  refined.corporationID = owners.EMPLOYERS.find(row => !row.pirate).corporationID;
  f.state.miningDeposits = { refined };
  await f.settle();
  assert.notEqual(refined.status, "held");
  assert.equal(f.state.metrics.miningDepositsHeld || 0, 0);
  assert.equal(f.state.stageFailures?.miningSettlement, undefined);
});

test("a legacy pending native-price split retains its ore with no cash; a completed receipt is never replayed", () => {
  // DECISIONS-queue-20261002.md, #254/#264 items 9 and 11 (3 Oct 2026):
  // pending cash-out intent becomes receipted raw custody for real refining.
  const deposit = { depositID: "old-pending", destinationStationID: STATION, status: "pending",
    ore: [{ typeID: MERCOXIT, quantity: 21 }], pirateOreSettlement: { corporationID: CORP,
      stationID: STATION, token: "old-pending", keptItems: [],
      soldItems: [{ typeID: MERCOXIT, quantity: 21, unitPrice: 17367040 }], amount: 364707840 } };
  const plan = structuredClone(deposit.pirateOreSettlement), account = { cashISK: 0 }, receipts = new Map();
  let stock = 0;
  const d = { employer: owners.getEmployer, canRetain: () => true, good: catalog.getGood,
    account: () => account, checkpoint: () => { throw Error("save blocked"); },
    receipt: row => receipts.get(row.token),
    credit(row) {
      assert.equal(receipts.has(row.token), false, "custody is credited once");
      receipts.set(row.token, { ...row, status: "credited" });
      stock += row.items.reduce((sum, item) => sum + item.quantity, 0);
      return { success: true };
    } };
  assert.throws(() => settleDeposit(deposit, CORP, NOW, d), /save blocked/);
  assert.equal(deposit.status, "pending"); assert.equal(account.cashISK, 0);
  assert.equal(stock, 0, "a failed fence cannot credit retained ore");
  assert.deepEqual(deposit.pirateOreSettlement, { ...plan, refineOnlyRevision: 1,
    retainedSurplusToken: "old-pending:refine-surplus:v1",
    retainedSurplusItems: [{ typeID: MERCOXIT, quantity: 21 }] });
  d.checkpoint = () => {};
  for (const now of [NOW + 1, NOW + 2]) assert.equal(settleDeposit(deposit, CORP, now, d), true);
  assert.equal(stock, 21); assert.equal(receipts.size, 1);
  assert.equal(deposit.status, "delivered");
  const completed = { ...deposit, pirateOreSettlement: structuredClone(plan) };
  assert.equal(settleDeposit(completed, CORP, NOW + 3, d), true);
  assert.deepEqual(completed.pirateOreSettlement, plan);
  assert.equal(stock, 21); assert.equal(receipts.size, 1);
  assert.equal(account.cashISK, 0);
});

test("uncatalogued ore at a non-base berth stays in its pending parcel with a visible blocker", () => {
  const deposit = { depositID: "unknown-non-base", destinationStationID: STATION, arrivalStationID: STATION,
    status: "pending", ore: [{ typeID: 99999999, quantity: 21 }, { typeID: VELDSPAR, quantity: 100 }] };
  const before = structuredClone(deposit), account = { cashISK: 0 };
  assert.throws(() => settleDeposit(deposit, CORP, NOW, {
    employer: owners.getEmployer, canRetain: () => false, good: catalog.getGood, account: () => account,
    hold: () => { throw Error("uncatalogued parcel was prematurely handed to freight"); },
    checkpoint: () => { throw Error("uncatalogued parcel reached checkpoint"); },
  }), /UNCATALOGUED_MINING_DELIVERY:99999999/);
  assert.deepEqual(deposit, before, "every raw item stays in the original parcel");
  assert.equal(account.cashISK, 0);
});

test("freight metadata for an uncatalogued named item supplies no native-price sale quote", t => {
  if (!reference.available) { t.skip(reference.reason); return; }
  const registry = require("../src/services/inventory/itemTypeRegistry");
  const resolved = registry.resolveItemByName("Compressed Mercoxit");
  assert.equal(resolved.success, true);
  const item = resolved.match;
  assert.ok(item); assert.ok(item.basePrice > 0); assert.equal(catalog.getGood(item.typeID), null);
  const good = require(root + "livingFactionLogistics").logisticsGood(catalog, item.typeID);
  assert.ok(good.volume > 0); assert.equal(good.priceAnchor, 0);
  assert.equal(good.saleBlocker, "UNCATALOGUED_ITEM_UNPRICED");
});
