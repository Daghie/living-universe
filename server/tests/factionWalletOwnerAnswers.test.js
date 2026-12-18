"use strict";
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const accounts = require("../src/space/npc/ambientTraffic/livingFactionAccounts");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createFactionMarkets } = require("../src/_secondary/factionMarkets");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const owner = employers.EMPLOYERS.find(row => row.specialty === "industry");

function legacyAccount() {
  const account = { factionID: owner.factionID, cashISK: 1000, escrowISK: 10 };
  const ledger = treasury.ensureLedger(account, 1);
  ledger.treasury = { rebalancedAtMs: 1, centralCents: 20000, emergencyCents: 5000,
    allocations: { 1: 74000, 2: 1000 }, weights: { 1: 99, 2: 1 }, profitMarkCents: 0 };
  return account;
}

// Owner Q14/Q15, 4 Oct evening: grant-only genesis and a universal wallet.
test("new faction accounts receive only the opening grant, with old capital available when the grant is off", () => {
  for (const capital of [50000000, 2000000000, 5000000000, 20000000000]) {
    const procurement = { corporations: {} };
    const account = accounts.ensureAccount(procurement, owner.corporationID, capital, 1, 10000000000);
    assert.equal(account.cashISK, 10000000000);
    assert.equal(account.startingCapitalISK, 0);
    assert.equal(account.ledger.sources.startingGrant, 0);
    assert.equal(account.ledger.sources.opening, 1000000000000);
    assert.equal(treasury.balance(account).balanced, true);
    const restart = JSON.parse(JSON.stringify(procurement));
    assert.deepEqual(accounts.ensureAccount(restart, owner.corporationID, capital, 2, 10000000000), account);
    const ungranted = accounts.ensureAccount({ corporations: {} }, owner.corporationID, capital, 1, 0);
    assert.equal(ungranted.cashISK, capital);
    assert.equal(ungranted.ledger.sources.startingGrant, capital * 100);
  }
});

test("merging saved employer wallets preserves all old cash and escrow with the opening grant", () => {
  const procurement = { corporations: { [owner.corporationID]: {
    corporationID: owner.corporationID, cashISK: 123, escrowISK: 7, startingCapitalISK: 20000000000 } } };
  const account = accounts.ensureAccount(procurement, owner.corporationID, 50000000, 1, 10000000000);
  assert.equal(account.cashISK, 10000000123);
  assert.equal(account.escrowISK, 7);
  assert.equal(account.startingCapitalISK, 20000000000);
  assert.equal(account.ledger.legacy.cashISK, 123);
  assert.equal(account.ledger.sources.startingGrant, 0);
  assert.equal(treasury.balance(account).balanced, true);
});

test("every region can spend all faction cash outside the saved emergency budget", () => {
  const account = legacyAccount();
  const money = structuredClone(account);
  for (const region of [1, 2, 999]) assert.equal(treasury.spendable(account, region), 95000);
  assert.deepEqual(account.ledger.treasury, { version: 2, rebalancedAtMs: 1, emergencyCents: 5000, profitMarkCents: 0 });
  const expected = structuredClone(money); expected.ledger.treasury = structuredClone(account.ledger.treasury);
  assert.deepEqual(account, expected, "migration changes claims only, including neither cash nor the ledger");
  assert.throws(() => treasury.spend(account, 999, 95001), /FACTION_CASH_UNAVAILABLE/);
  assert.deepEqual(treasury.spend(account, 999, 95000), { version: 2, amountCents: 95000, refunded: false });
  assert.equal(treasury.balance(account).balanced, true);
});

test("an old pending regional refund cannot recreate shares or refill the emergency budget", () => {
  const account = legacyAccount();
  account.ledger.treasury.emergencyCents = 0;
  const debit = { regionID: "2", regionalCents: 1000, centralCents: 1000, refunded: false };
  treasury.refund(account, debit); treasury.refund(account, debit);
  assert.equal(debit.refunded, true);
  assert.equal(treasury.spendable(account, 999), 100000);
  assert.deepEqual(account.ledger.treasury, { version: 2, rebalancedAtMs: 1, emergencyCents: 0, profitMarkCents: 0 });
  assert.equal(account.cashISK, 1000);
  assert.equal(treasury.balance(account).balanced, true);
});

test("saved listing losses retain a signed profit watermark and only later profit refills the emergency budget", () => {
  const account = legacyAccount(), basis = require("../src/_secondary/factionMarkets/costBasis");
  treasury.noteSink(account, "broker", 1000, 2); account.cashISK -= 10;
  basis.recordContribution(account, { kind: "listing", atMs: 2, stationID: 10, typeID: 34, brokerCents: 1000 });
  account.ledger.treasury.profitMarkCents = -1000; account.ledger.treasury.emergencyCents = 0;
  const before = structuredClone(account);
  assert.equal(treasury.migrate(account), true);
  const expected = structuredClone(before);
  expected.ledger.treasury = { version: 2, rebalancedAtMs: 1, emergencyCents: 0, profitMarkCents: -1000 };
  assert.deepEqual(account, expected); assert.equal(treasury.balance(account).balanced, true);
  const restored = JSON.parse(JSON.stringify(account));
  treasury.rebalance(restored, [], 86_400_001);
  assert.equal(restored.ledger.treasury.emergencyCents, 0, "losses add no budget");
  treasury.noteProceeds(restored, 100, 3); restored.cashISK += 1;
  basis.recordContribution(restored, { kind: "sale", atMs: 3, stationID: 10, typeID: 34, proceedsCents: 100 });
  treasury.rebalance(restored, [], 2 * 86_400_000 + 1);
  assert.equal(restored.ledger.treasury.emergencyCents, 100);
  assert.equal(restored.ledger.treasury.profitMarkCents, -900);
  assert.equal(treasury.balance(restored).balanced, true);
});

test("a treasury review does no factory-history or regional-allocation work", () => {
  const account = legacyAccount(), state = {};
  Object.defineProperty(state, "industryJobs", { get() { throw Error("unnecessary factory scan"); } });
  const markets = createFactionMarkets({ state, catalog: {}, exchange: {}, employers, nowMs: 1,
    treasuryEnabled: true, stations: [], accountFor: () => account });
  markets.ensureTreasury(owner.factionID, account);
  assert.equal(markets.spendable(account, 999), 950);
  assert.equal(state.factionMarkets.factoryUse, undefined);
});

test("legacy allocation migration is durable before boot even with trading and opening grants off", () => {
  const runtime = require("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const base = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const config = require("../src/config"), oldGrant = config.livingEconomyFactionOpeningGrantISK;
  config.livingEconomyFactionOpeningGrantISK = 0;
  try {
    let disk = base.buildDefaultState(); disk.catalogRevision = runtime.CATALOG_REVISION;
    disk.procurement = { corporations: {}, factions: { [owner.factionID]: legacyAccount() } };
    disk.factionMarkets = { factoryUse: { computedAtMs: 1, byFaction: { [owner.factionID]: { 1: 99 } } } };
    const before = structuredClone(disk.procurement.factions[owner.factionID]);
    let fail = true;
    const store = { ...base, readState: () => structuredClone(disk), writeState: state => {
      if (fail) return { success: false }; disk = structuredClone(state); return { success: true };
    } };
    const boot = () => runtime.createLivingEconomyRuntime({ stateStore: store, config: { ...config,
      livingEconomyEnabled: true, livingEconomyStationTradingEnabled: false, xEveEnabled: false } }).getStatus();
    assert.throws(boot, /LIVING_ECONOMY_TREASURY_MIGRATION_PERSIST_FAILED/);
    assert.deepEqual(disk.procurement.factions[owner.factionID], before);
    fail = false; boot();
    const after = structuredClone(disk.procurement.factions[owner.factionID]);
    assert.equal(after.cashISK, before.cashISK); assert.equal(after.escrowISK, before.escrowISK);
    assert.equal(after.ledger.treasury.version, 2);
    assert.equal(disk.factionMarkets.factoryUse, undefined);
    assert.equal(treasury.balance(after).balanced, true);
    boot(); assert.deepEqual(disk.procurement.factions[owner.factionID], after);
  } finally { config.livingEconomyFactionOpeningGrantISK = oldGrant; }
});

test("a purchase in an unallocated region checkpoints cash and recovers once after a lost reply", async () => {
  let funds = legacyAccount(), state = {}, disk, lostReply = true, reject = false, credits = 0;
  const make = () => createStationExchange({ state, accountFor: () => funds, now: () => 10,
    canUseStation: () => true, checkpoint: () => { disk = structuredClone({ funds, state }); },
    pool: { credit: () => { credits++; return { success: true }; } },
    purchase: async row => {
      assert.equal(disk.funds.cashISK, funds.cashISK);
      assert.equal(disk.funds.ledger.treasury.version, 2);
      if (reject) throw Error("TRADING_QUOTE_CHANGED");
      if (lostReply) throw Error("reply lost");
      return { quantity: row.quantity, price: row.price };
    } });
  const input = { corporationID: owner.corporationID, stationID: 10, typeID: 34,
    quantity: 5, price: 2, orderID: "77", budgetRegionID: 999 };
  await assert.rejects(make().buy(input), /reply lost/);
  assert.equal(funds.cashISK, 990); assert.equal(funds.escrowISK, 20); assert.equal(credits, 0);
  ({ funds, state } = structuredClone(disk)); lostReply = false;
  await make().recover(); await make().recover();
  assert.equal(funds.cashISK, 990); assert.equal(funds.escrowISK, 10); assert.equal(credits, 1);
  const before = structuredClone(funds); reject = true;
  await assert.rejects(make().buy({ ...input, orderID: "78" }), /TRADING_QUOTE_CHANGED/);
  assert.deepEqual(funds, before);
  ({ funds, state } = structuredClone(disk)); await make().recover();
  assert.deepEqual(funds, before); assert.equal(credits, 1);
  assert.equal(treasury.balance(funds).balanced, true);
});
