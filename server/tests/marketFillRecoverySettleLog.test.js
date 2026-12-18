"use strict";
// Port 261126.2 stock seam (r89): a durable fill recovery that settles writes ONE info line
// '[MarketProxy] Fill recovery settled operation=<id> state=settled|compensated|failed-and-compensated|already-settled attempt=<N>' (the line a G1-B run pairs with each
// '[MarketProxy] Queued ambiguous fill recovery'). A failed attempt writes no settled line; the returned value is unchanged.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const runtime = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const store = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const log = require(path.join(__dirname, "../src/utils/logger"));
const custody = require(path.join(__dirname, "../src/services/inventory/marketItemCustody"));
const characters = require(path.join(__dirname, "../src/services/character/characterState"));

test("a settled durable fill recovery logs exactly one 'Fill recovery settled' line; a failed attempt logs none", async () => {
  const state = store.buildDefaultState();
  state.procurement.corporations[1] = { cashISK: 800, escrowISK: 200, spentISK: 0, unitsBought: 0 };
  state.procurement.orders[7] = { orderID: "7", corporationID: 1, stationID: 10, typeID: 34,
    state: "open", price: 10, remainingQuantity: 20, escrowISK: 200 };
  runtime._testing.setRuntimeStateForTest(state);
  const operationKey = "market-settle-log-op";
  const saga = { schemaVersion: 1, direction: "seller-fills-seed-buy", status: "forward",
    operationKey, sagaID: "settle-log", anchorOrderID: "90077", orderID: "7",
    sellerCredited: true, taxDebited: true, achievementContributionsRecorded: true,
    itemLegs: [], typeID: 34, destinationStationID: 10, fillableQuantity: 6,
    availableQuantity: 20, orderPrice: 10, grossAmount: 60, salesTax: 0,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  assert.equal(escrow.putEscrowRecordDurable({ orderId: saga.anchorOrderID, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const original = marketDaemonClient.call, originalInfo = log.info, originalError = log.error;
  let loseReply = true;
  marketDaemonClient.call = async method => {
    if (method === "FillOrder") return { filled_quantity: 6, vol_remaining: 14, state: "open", price: 10 };
    if (method === "GetOrder") return { source: "living_economy", row: { vol_remaining: 14 }, state: "open" };
    if (method === "AdjustSeedStock") {
      if (loseReply) { loseReply = false; throw new Error("stock reply lost"); }
      return { applied: true, station_id: 10, type_id: 34, quantity: 6, price: 10 };
    }
    throw new Error(`Unexpected market call ${method}`);
  };
  const infos = [];
  log.info = (...args) => { infos.push(args.join(" ")); };
  log.error = () => {};
  const job = { payload: { anchorOrderID: saga.anchorOrderID, operationKey }, attempt: 0 };
  const settledLines = () => infos.filter(line => line.startsWith("[MarketProxy] Fill recovery settled"));
  try {
    await assert.rejects(proxy.handleDurableMarketFillRecovery(job), /stock reply lost/);
    assert.deepEqual(settledLines(), [], "a failed attempt writes no settled line");
    const result = await proxy.handleDurableMarketFillRecovery({ ...job, attempt: 1 });
    assert.deepEqual(result, { operationKey, state: "settled" }, "the return value is unchanged");
    assert.deepEqual(settledLines(), [`[MarketProxy] Fill recovery settled operation=${operationKey} state=settled attempt=1`], "once, with the state and the attempt number");
    assert.equal(escrow.getEscrowRecord(saga.anchorOrderID), null);
    // an already-settled job (journal cleared elsewhere) prints its own one line
    assert.deepEqual(await proxy.handleDurableMarketFillRecovery({ ...job, attempt: 2 }), { operationKey, state: "already-settled" });
    assert.deepEqual(settledLines(), [
      `[MarketProxy] Fill recovery settled operation=${operationKey} state=settled attempt=1`,
      `[MarketProxy] Fill recovery settled operation=${operationKey} state=already-settled attempt=2`,
    ], "each state prints its one line, once");
  } finally {
    marketDaemonClient.call = original; log.info = originalInfo; log.error = originalError;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
});

// The other two end states. 'compensated' must print the same one line, either way it is reached:
//  (a) the saga ends compensated (the procurement order is no longer tracked: refused + refunded);
//  (b) the attempt fails with a definitive daemon rejection, the saga is compensated, and the handler returns failed-and-compensated (own state in the line).
let SELLER = 90000900;
async function compensatedRun({ tracked, rejectFill }) {
  SELLER += 1;
  const state = store.buildDefaultState();
  state.procurement.corporations[1] = { cashISK: 800, escrowISK: 200, spentISK: 0, unitsBought: 0 };
  if (tracked) state.procurement.orders[7] = { orderID: "7", corporationID: 1, stationID: 10, typeID: 34,
    state: "open", price: 10, remainingQuantity: 20, escrowISK: 200 };
  runtime._testing.setRuntimeStateForTest(state);
  assert.equal(characters.writeCharacterRecord(SELLER, { characterID: SELLER, name: "Seller", balance: 100,
    corporationID: 1000001, stationID: 10, solarSystemID: 30000142 }).success, true);
  const anchor = `9200${SELLER}`, operationKey = `market-settle-compensated-${SELLER}`;
  const leg = { quantity: 6, reserved: true, consumed: false,
    sourceItem: { itemID: 555, ownerID: SELLER, locationID: 10, flagID: 4, typeID: 34 },
    destinationItem: { itemID: 555, ownerID: SELLER, locationID: 66000001, flagID: 4, typeID: 34 },
    reserveKey: "r", consumeKey: `c-${SELLER}`, releaseKey: `rel-${SELLER}` };
  const saga = { schemaVersion: 1, direction: "seller-fills-seed-buy", status: "forward", operationKey, sagaID: `sc-${SELLER}`,
    anchorOrderID: anchor, orderID: "7", orderSource: "living_economy", sellerCharacterID: SELLER, sellerWalletID: SELLER,
    daemonAttempted: false, fillResponse: null, itemLegs: [leg], typeID: 34, destinationStationID: 10, fillableQuantity: 6,
    availableQuantity: 20, orderPrice: 10, grossAmount: 60, salesTax: 5, achievementContributionsRecorded: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const original = marketDaemonClient.call, orig = { ...custody }, originalInfo = log.info, originalWarn = log.warn, originalError = log.error;
  marketDaemonClient.call = async method => {
    if (method === "FillOrder") {
      if (rejectFill) throw Object.assign(new Error("rejected"), { code: "MARKET_DAEMON_RPC_REJECTED", marketDaemonOutcomeUnknown: false });
      return { filled_quantity: 6, vol_remaining: 14, state: "open", price: 10 };
    }
    if (method === "GetOrder") return { source: "living_economy", row: { vol_remaining: 14 }, state: "open" };
    if (method === "AdjustSeedStock") return { applied: true, station_id: 10, type_id: 34, quantity: 6, price: 10 };
    throw new Error(`Unexpected market call ${method}`);
  };
  custody.reserveSeedItem = () => ({ success: true, data: { item: leg.destinationItem }, changes: [] });
  custody.consumeSeedItem = () => ({ success: true });
  custody.releaseSeedItem = () => ({ success: true });
  custody.grantSeedItem = () => ({ success: true });
  const infos = [];
  log.info = (...a) => { infos.push(a.join(" ")); }; log.warn = () => {}; log.error = () => {};
  try {
    const job = { payload: { anchorOrderID: anchor, operationKey }, attempt: 3 };
    let result, thrown = null;
    try { result = await proxy.handleDurableMarketFillRecovery(job); } catch (error) { thrown = error; }
    return { result, thrown, operationKey, lines: infos.filter(line => line.startsWith("[MarketProxy] Fill recovery settled")), escrowGone: escrow.getEscrowRecord(anchor) === null };
  } finally {
    marketDaemonClient.call = original; Object.assign(custody, orig); log.info = originalInfo; log.warn = originalWarn; log.error = originalError;
    proxy.__testHooks.stopMarketExpiryPollerForTests();
  }
}

test("(a) a recovery that ends compensated (refused fill) logs the one line with state=compensated and its attempt", async () => {
  const r = await compensatedRun({ tracked: false, rejectFill: false });
  assert.equal(r.thrown, null);
  assert.equal(r.result.state, "compensated", "return value unchanged");
  assert.deepEqual(r.lines, [`[MarketProxy] Fill recovery settled operation=${r.operationKey} state=compensated attempt=3`]);
  assert.equal(r.escrowGone, true);
});

test("(b) a failed attempt that compensates (definitive daemon rejection) logs the one line with state=failed-and-compensated", async () => {
  const r = await compensatedRun({ tracked: true, rejectFill: true });
  assert.equal(r.thrown, null);
  assert.equal(r.result.state, "failed-and-compensated", "return value unchanged");
  assert.deepEqual(r.lines, [`[MarketProxy] Fill recovery settled operation=${r.operationKey} state=failed-and-compensated attempt=3`]);
  assert.equal(r.escrowGone, true);
});
