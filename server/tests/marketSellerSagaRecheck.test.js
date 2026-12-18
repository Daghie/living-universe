"use strict";
// #367 (b22 C1a): a seller saga saved mid-sale and resumed after a market-only reset must not
// credit (or tax) the seller for a faction bid the world no longer tracks. The bid is re-checked
// before every irreversible step: (a) the daemon fill, (b) the item consume, (c) the seller credit.
require("./helpers/testEnv")({ livingEconomy: true });

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { marketDaemonClient } = require(path.join(__dirname, "../src/services/market/marketDaemonClient"));
const escrow = require(path.join(__dirname, "../src/services/market/marketEscrowState"));
const proxy = require(path.join(__dirname, "../src/services/market/marketProxyService"));
const custody = require(path.join(__dirname, "../src/services/inventory/marketItemCustody"));
const runtime = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyRuntime"));
const store = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const log = require(path.join(__dirname, "../src/utils/logger"));
const characters = require(path.join(__dirname, "../src/services/character/characterState"));
const wallets = require(path.join(__dirname, "../src/services/account/walletState"));

let SELLER = 90000500;
const FILL = { filled_quantity: 6, vol_remaining: 14, state: "open", price: 10 };

// stage: "pre-fill" | "filled" | "consumed"
function setup({ tracked, stage, orderState = "open" }) {
  SELLER += 1;
  const state = store.buildDefaultState();
  state.procurement.corporations[1] = { cashISK: 800, escrowISK: 200, spentISK: 0, unitsBought: 0 };
  if (tracked) {
    state.procurement.orders[7] = { orderID: "7", corporationID: 1, stationID: 10, typeID: 34,
      state: orderState, price: 10, remainingQuantity: 20, escrowISK: 200 };
  }
  runtime._testing.setRuntimeStateForTest(state);
  assert.equal(characters.writeCharacterRecord(SELLER, { characterID: SELLER, name: "Seller", balance: 100,
    corporationID: 1000001, stationID: 10, solarSystemID: 30000142 }).success, true);
  const anchor = `9100${SELLER}`;
  const leg = { quantity: 6, reserved: true, consumed: stage === "consumed",
    sourceItem: { itemID: 555, ownerID: SELLER, locationID: 10, flagID: 4, typeID: 34 },
    destinationItem: { itemID: 555, ownerID: SELLER, locationID: 66000001, flagID: 4, typeID: 34 },
    reserveKey: "r", consumeKey: `c-${SELLER}`, releaseKey: `rel-${SELLER}` };
  const saga = { schemaVersion: 1, direction: "seller-fills-seed-buy", status: "forward",
    operationKey: `market-sale-recheck-${SELLER}`, sagaID: `recheck-${SELLER}`, anchorOrderID: anchor, orderID: "7",
    orderSource: "living_economy", sellerCharacterID: SELLER, sellerWalletID: SELLER,
    daemonAttempted: stage !== "pre-fill", fillResponse: stage === "pre-fill" ? null : FILL,
    itemLegs: [leg], typeID: 34, destinationStationID: 10, fillableQuantity: 6,
    availableQuantity: 20, orderPrice: 10, grossAmount: 60, salesTax: 5,
    achievementContributionsRecorded: true,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() };
  assert.equal(escrow.putEscrowRecordDurable({ orderId: anchor, escrowType: "seed-fill", pendingFill: saga }).success, true);
  const original = marketDaemonClient.call, orig = { ...custody };
  const calls = [], moves = [], grantKeys = [], warns = [], ctl = { stockFailures: 0 };
  const warnOrig = log.warn; log.warn = (...a) => { warns.push(a.join(" ")); };
  marketDaemonClient.call = async (method) => {
    calls.push(method);
    if (method === "FillOrder") return FILL;
    if (method === "GetOrder") return { source: "living_economy", row: { vol_remaining: 14 }, state: "open" };
    if (method === "AdjustSeedStock") { if (ctl.stockFailures > 0) { ctl.stockFailures--; throw new Error("stock reply lost"); } return { applied: true, station_id: 10, type_id: 34, quantity: 6, price: 10 }; }
    throw new Error(`Unexpected market call ${method}`);
  };
  custody.reserveSeedItem = () => { moves.push("reserve"); return { success: true, data: { item: leg.destinationItem }, changes: [] }; };
  custody.consumeSeedItem = () => { moves.push("consume"); return { success: true }; };
  custody.releaseSeedItem = () => { moves.push("release"); return { success: true }; };
  custody.grantSeedItem = (cmd) => { grantKeys.push(cmd.idempotencyKey); moves.push(`grant:${cmd.typeID}x${cmd.quantity}@${cmd.locationID}`); return { success: true }; };
  return { state, saga, anchor, calls, moves, grantKeys, warns, ctl,
    done() { log.warn = warnOrig; marketDaemonClient.call = original; Object.assign(custody, orig); proxy.__testHooks.stopMarketExpiryPollerForTests(); } };
}
const balance = (id) => wallets.getCharacterWallet(id).balance;
const resume = () => proxy.__testHooks.recoverPendingMarketFillSagas();

async function assertRefused(t, expectedMoves, expectedCalls) {
  await resume();
  assert.equal(balance(SELLER), 100, "seller not paid, not taxed");
  assert.deepEqual(t.moves, expectedMoves);
  assert.deepEqual(t.calls, expectedCalls);
  assert.equal(escrow.getEscrowRecord(t.anchor), null, "terminal: saga record cleared");
  assert.equal(t.state.procurement.orders[7], undefined);
  const before = [...t.moves], callsBefore = [...t.calls];
  await resume();
  assert.deepEqual(t.moves, before, "second resume is a no-op");
  assert.deepEqual(t.calls, callsBefore);
}

test("(a) resumed before the daemon fill, bid gone: reservation released, no fill, no credit", async () => {
  const t = setup({ tracked: false, stage: "pre-fill" });
  try { await assertRefused(t, ["release"], []); } finally { t.done(); }
});

test("(a) a cancelling bid is not filled afresh", async () => {
  const t = setup({ tracked: true, stage: "pre-fill", orderState: "cancelling" });
  try { await resume(); assert.equal(balance(SELLER), 100); assert.deepEqual(t.calls, []); assert.deepEqual(t.moves, ["release"]); }
  finally { t.done(); }
});

test("(b) resumed after the daemon fill, before the consume, bid gone: items released, no credit", async () => {
  const t = setup({ tracked: false, stage: "filled" });
  // The saga replays its already-journaled FillOrder (same idempotency key); nothing new fills.
  try { await assertRefused(t, ["release"], ["FillOrder"]); } finally { t.done(); }
});

test("(c) resumed after the consume, bid gone: items granted back at the seller's station, no credit or tax", async () => {
  const t = setup({ tracked: false, stage: "consumed" });
  try { await assertRefused(t, ["grant:34x6@10"], ["FillOrder"]); } finally { t.done(); }
});

test("control: tracked open bid, resumed after the fill: consumed, credited once, settled once", async () => {
  const t = setup({ tracked: true, stage: "filled" });
  try {
    await resume();
    assert.equal(balance(SELLER), 100 + 60 - 5);
    assert.deepEqual(t.moves, ["consume"]);
    assert.equal(escrow.getEscrowRecord(t.anchor), null);
    assert.equal(t.state.procurement.orders[7].remainingQuantity, 14);
    await resume();
    assert.equal(balance(SELLER), 155);
  } finally { t.done(); }
});

test("control: a cancelling bid whose daemon fill already ran is still paid and settled", async () => {
  const t = setup({ tracked: true, stage: "filled", orderState: "cancelling" });
  try { await resume(); assert.equal(balance(SELLER), 155); assert.equal(escrow.getEscrowRecord(t.anchor), null); }
  finally { t.done(); }
});

test("paid seller + bid definitively NOT_TRACKED: ends PROCUREMENT_SETTLED_ORPHAN, record cleared, one warn, 2nd resume no-op", async () => {
  const t = setup({ tracked: false, stage: "consumed" });
  t.saga.sellerCredited = true; t.saga.taxDebited = true;
  assert.equal(escrow.putEscrowRecordDurable({ orderId: t.anchor, escrowType: "seed-fill", pendingFill: t.saga }).success, true);
  try {
    await resume();
    assert.deepEqual(t.moves, [], "no grant-back, no release, no consume");
    assert.equal(balance(SELLER), 100, "no new credit and no debit");
    assert.equal(escrow.getEscrowRecord(t.anchor), null, "journal record cleared");
    assert.equal(t.warns.filter((l) => l.includes("PROCUREMENT_SETTLED_ORPHAN")).length, 1, "ONE warn line");
    assert.ok(t.warns.some((l) => l.includes("order 7") && l.includes(String(SELLER)) && l.includes("60")), "names order, seller, gross");
    const before = [...t.calls];
    await resume();
    assert.deepEqual(t.calls, before, "second resume is a no-op");
    assert.equal(t.warns.filter((l) => l.includes("PROCUREMENT_SETTLED_ORPHAN")).length, 1);
  } finally { t.done(); }
});

test("paid seller + TRANSIENT settlement failure: saga stays, retried, warn once per saga, then settles", async () => {
  const t = setup({ tracked: true, stage: "consumed" });
  t.saga.sellerCredited = true; t.saga.taxDebited = true; t.ctl.stockFailures = 2;
  assert.equal(escrow.putEscrowRecordDurable({ orderId: t.anchor, escrowType: "seed-fill", pendingFill: t.saga }).success, true);
  try {
    await assert.rejects(resume(), /stock reply lost/);
    assert.ok(escrow.getEscrowRecord(t.anchor)?.pendingFill, "stays journaled");
    await assert.rejects(resume(), /stock reply lost/);
    assert.equal(t.warns.filter((l) => l.includes("settlement of order 7 is pending")).length, 1, "warn once per saga, not per retry");
    assert.equal(t.warns.filter((l) => l.includes("PROCUREMENT_SETTLED_ORPHAN")).length, 0);
    await resume();
    assert.equal(escrow.getEscrowRecord(t.anchor), null);
    assert.equal(t.state.procurement.orders[7].remainingQuantity, 14);
    assert.equal(balance(SELLER), 100);
  } finally { escrow.removeEscrowRecordDurable(t.anchor); t.done(); }
});

test("(b) post-fill refusal: granted back exactly once under the refusal key, one orphan log line across two resumes", async () => {
  const t = setup({ tracked: false, stage: "consumed" });
  try {
    await resume();
    await resume();
    assert.equal(t.grantKeys.length, 1, "granted back exactly once");
    assert.match(t.grantKeys[0], /:refusal-restore$/, "idempotent restore key");
    assert.equal(t.warns.filter((l) => l.includes("orphan")).length, 1, "ONE orphan log line");
    assert.equal(balance(SELLER), 100);
  } finally { t.done(); }
});

test("(c) an already-credited saga on a tracked bid finishes normally (no refusal after the credit)", async () => {
  const t = setup({ tracked: true, stage: "consumed" });
  t.saga.sellerCredited = true; t.saga.taxDebited = true;
  assert.equal(escrow.putEscrowRecordDurable({ orderId: t.anchor, escrowType: "seed-fill", pendingFill: t.saga }).success, true);
  try {
    await resume();
    assert.deepEqual(t.moves, [], "no grant-back, no release");
    assert.equal(balance(SELLER), 100, "no second credit");
    assert.equal(escrow.getEscrowRecord(t.anchor), null);
    assert.equal(t.state.procurement.orders[7].remainingQuantity, 14, "settled once");
  } finally { t.done(); }
});

// Port 261126.2 (R23 M1): stock charges the initial broker fee up front, then LU's re-check can
// find the bid untracked. The refused sale must give the fee back (once), not keep it.
test("(a) fee already charged, bid then untracked: refused, fee refunded exactly once, items released", async () => {
  const t = setup({ tracked: false, stage: "pre-fill" });
  assert.equal(characters.writeCharacterRecord(SELLER, { characterID: SELLER, name: "Seller", balance: 75,
    corporationID: 1000001, stationID: 10, solarSystemID: 30000142 }).success, true);
  t.saga.initialOrderBrokerFee = { amount: 25, securityTaxAmount: 0, side: "sell", characterID: SELLER,
    stationID: 10, marketOwnerID: 10, structureOwnerCorpID: 0, payer: { id: SELLER, isCorp: false, accountKey: null } };
  t.saga.initialOrderBrokerFeeDebited = true;
  assert.equal(escrow.putEscrowRecordDurable({ orderId: t.anchor, escrowType: "seed-fill", pendingFill: t.saga }).success, true);
  try {
    await resume();
    assert.equal(balance(SELLER), 100, "the 25 ISK fee came back");
    assert.deepEqual(t.moves, ["release"]);
    await resume();
    assert.equal(balance(SELLER), 100, "refunded once, not twice");
    assert.equal(escrow.getEscrowRecord(t.anchor), null);
  } finally { t.done(); }
});

// R23: the settled-orphan exit is a finished trade, so the structure market owner's share of the
// broker fee the player paid must be credited there too (exactly once, also across a resume).
test("settled-orphan with a structure fee: the market owner is credited exactly once", async () => {
  const corpWallets = require(path.join(__dirname, "../src/services/corporation/corpWalletState"));
  const fixtures = require(path.join(__dirname, "../src/services/corporation/coreFixtureSeeder"));
  fixtures.ensureCoreFixtures();
  const OWNER_CORP = fixtures.PLAYER_CORPORATION_ID;
  assert.equal(corpWallets.setCorporationWalletDivisionBalance(OWNER_CORP, 1000, 1_000).success, true);
  const t = setup({ tracked: false, stage: "consumed" });
  t.saga.sellerCredited = true; t.saga.taxDebited = true;
  t.saga.initialOrderBrokerFee = { amount: 25, securityTaxAmount: 0, side: "sell", characterID: SELLER,
    stationID: 10, marketOwnerID: OWNER_CORP, structureOwnerCorpID: OWNER_CORP,
    payer: { id: SELLER, isCorp: false, accountKey: null } };
  t.saga.initialOrderBrokerFeeDebited = true;
  assert.equal(escrow.putEscrowRecordDurable({ orderId: t.anchor, escrowType: "seed-fill", pendingFill: t.saga }).success, true);
  const before = corpWallets.getCorporationWalletBalance(OWNER_CORP);
  try {
    await resume();
    assert.equal(corpWallets.getCorporationWalletBalance(OWNER_CORP), before + 25, "owner got the 25 ISK share");
    assert.equal(escrow.getEscrowRecord(t.anchor), null, "record cleared");
    await resume();
    assert.equal(corpWallets.getCorporationWalletBalance(OWNER_CORP), before + 25, "credited once, not twice");
  } finally { t.done(); }
});
