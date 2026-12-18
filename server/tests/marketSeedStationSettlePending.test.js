"use strict";
// PR #795 continued (reviewer FINAL T1/T2/T5): a living_station seed-sell fill whose exchange settleSale answers a pending save.
// The buyer is paid out once (ISK debit once, item once) and the saga returns success, but the journal (escrow anchor) STAYS and a
// recovery is queued; the recovery replays settleSale and only then removes the anchor, never debiting/delivering twice. A plain or
// refused error still throws (no delivery) and queues the recovery. The recovery job itself rethrows the pending (pendingRetry).
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const runtime = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const custody = require(path.join(__dirname, "../src/services/inventory/marketItemCustody"));
const characters = require(path.join(__dirname, "../src/services/character/characterState"));
const wallets = require(path.join(__dirname, "../src/services/account/walletState"));
const log = require(path.join(__dirname, "../src/utils/logger"));
const { pendingError, refusedError } = require(path.join(__dirname, "../src/_secondary/persistencePending"));

const STATION = 60003760, SYSTEM = 30000142, TYPE = 34, QTY = 5, PRICE = 10;
let seq = 0;

async function fixture(t, settleSale) {
  seq++;
  const buyer = 90079500 + seq, anchor = `9500${seq}`, operationKey = `pr795-settle-pending-${seq}`;
  assert.equal(characters.writeCharacterRecord(buyer, { characterID: buyer, name: `Buyer ${seq}`, balance: 1_000_000,
    corporationID: 1000001, stationID: STATION, solarSystemID: SYSTEM }).success, true);
  const saga = { schemaVersion: 1, direction: "buyer-consumes-seed-sell", status: "forward", operationKey, sagaID: `pr795-${seq}`,
    anchorOrderID: anchor, orderID: "7", orderSource: "living_station", chargeBuyerWallet: true, buyerCharacterID: buyer,
    buyerWalletID: buyer, destinationStationID: STATION, typeID: TYPE, tradedQuantity: QTY, availableQuantity: 20,
    orderPrice: PRICE, grossCost: QTY * PRICE, stationMarketOwnerID: STATION, achievementContributionsRecorded: true,
    daemonAttempted: false, fillResponse: null, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  const anchorRecord = { orderId: anchor, escrowType: "seed-fill", pendingFill: saga };
  assert.equal(escrow.putEscrowRecordDurable(anchorRecord).success, true);
  const calls = { settle: 0, grants: 0, fills: 0, fillKeys: [], jobs: [] };
  t.mock.method(runtime.getDefaultLivingEconomyRuntime(), "getStationExchange", () => ({
    settleSale: async input => { calls.settle++; return settleSale(input, calls.settle); } }));
  t.mock.method(custody, "grantSeedItem", () => { calls.grants++; return { success: true, data: { changes: [] } }; });
  const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
  t.mock.method(marketDaemonClient, "call", async (method, request) => {
    if (method === "FillOrder") { calls.fills++; calls.fillKeys.push(request.idempotency_key); return { filled_quantity: QTY, vol_remaining: 15, state: "open", price: PRICE }; }
    throw new Error(`unexpected market call ${method}`);
  });
  for (const level of ["warn", "error", "info"]) t.mock.method(log, level, () => {});
  const scheduler = { schedule: async job => { calls.jobs.push(job); }, cancel: async () => {} };
  proxy.bindDurableScheduler(scheduler);
  t.after(() => { proxy.unbindDurableScheduler(scheduler); proxy.__testHooks.stopMarketExpiryPollerForTests(); });
  const balance = () => wallets.getCharacterWallet(buyer).balance;
  return { buyer, anchor, operationKey, saga, anchorRecord, calls, balance, before: balance() };
}
const run = (f, options) => proxy.__testHooks.executeSeedSellFillSaga(f.anchorRecord, f.saga, "Tritanium", options);
// The exchange's own checkpoint pending, as saveSale tags it.
const ownedPending = () => Object.assign(pendingError({ timedOut: true }, "DURABLE_FLUSH_PENDING"), { sellerSaveOwed: true });

test("T1 a pending seller save: success, debit once, item once, anchor STAYS, recovery queued; recovery closes it without a second debit/delivery", async t => {
  const f = await fixture(t, (input, n) => { if (n === 1) throw ownedPending(); return { success: true, replayed: true }; });
  const result = await run(f);
  assert.equal(result.compensated, false);
  assert.equal(f.calls.grants, 1, "item delivered once");
  assert.equal(f.balance(), f.before - QTY * PRICE, "debited once");
  assert.ok(escrow.getEscrowRecord(f.anchor), "the journal stays while the seller save is pending");
  assert.equal(f.calls.jobs.length, 1, "a recovery is queued");
  // the recovery job: settleSale now succeeds -> anchor removed, nothing is paid or delivered again
  const settled = await proxy.handleDurableMarketFillRecovery({ attempt: 1, payload: { anchorOrderID: f.anchor, operationKey: f.operationKey } });
  assert.equal(settled.state, "settled");
  assert.equal(escrow.getEscrowRecord(f.anchor), null, "the anchor is removed only after the replay succeeded");
  assert.equal(f.calls.grants, 1, "no second delivery");
  assert.equal(f.balance(), f.before - QTY * PRICE, "no second debit");
  assert.equal(new Set(f.calls.fillKeys).size, 1, "any daemon fill replay carries the same idempotency key (daemon dedupes)");
});

test("T2 a plain or refused settleSale error still throws, delivers nothing and queues the recovery", async t => {
  for (const make of [() => new Error("economy write exploded"), () => refusedError(), () => pendingError({ timedOut: true })]) {
    const f = await fixture(t, () => { throw make(); });
    await assert.rejects(run(f));
    assert.equal(f.calls.grants, 0, "no delivery");
    assert.ok(escrow.getEscrowRecord(f.anchor), "journal kept");
    assert.equal(f.calls.jobs.length, 1, "recovery queued");
  }
});

test("T4 the recovery job rethrows a seller-save pending (pendingRetry), the anchor stays", async t => {
  const f = await fixture(t, () => { throw ownedPending(); });
  await run(f);
  await assert.rejects(proxy.handleDurableMarketFillRecovery({ attempt: 1, payload: { anchorOrderID: f.anchor, operationKey: f.operationKey } }),
    error => error.pending === true);
  assert.ok(escrow.getEscrowRecord(f.anchor));
  assert.equal(f.calls.grants, 1);
  assert.equal(f.balance(), f.before - QTY * PRICE);
});

test("T5 the false-positive hint only for a started pending save, not for refused or plain errors", () => {
  const describe = proxy.__testHooks.describeMarketFailureForPlayer;
  assert.match(describe(pendingError({ timedOut: true }), "ref1"), /false positive/);
  assert.doesNotMatch(describe(refusedError(), "ref2"), /false positive/);
  assert.doesNotMatch(describe(new Error("boom"), "ref3"), /false positive/);
});
