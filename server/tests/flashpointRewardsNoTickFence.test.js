"use strict";

// Port 261115.2 census findings (a) and (b): flashpointRuntime commitTerminal calls
// settleRewards on every scene tick of a completed Observatory Flashpoint. Each delivery
// pass can run sync fences (the reward table's transaction flush, the characters flush
// after standings). Those must fire once per reward and per leg, never per tick:
//   - a sealed receipt with nothing pending runs no delivery pass;
//   - after a failed pass the next one waits DELIVERY_RETRY_MS (30 s).
require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");
const gameStore = require("../src/gameStore");
const walletState = require("../src/services/account/walletState");
const rewards = require("../src/services/observatoryFlashpoint/flashpointRewards");
const dungeonRuntime = require("../src/services/dungeon/dungeonRuntime");

const TABLE = "observatoryFlashpointReplay";
const CHARACTER = 90000001;

function seedReceipt(instanceID, legState) {
  const id = `flashpoint-v1:${instanceID}`;
  const leg = { id: `${id}:${CHARACTER}:pilot`, kind: "characterISK", ownerID: CHARACTER, amount: 1000,
    state: legState, options: { entryTypeID: 99 } };
  const receipt = { id, instanceID, solarSystemID: 30000142, completedAtMs: 1, policyVersion: 1,
    eligibleCount: 1, participants: [{ characterID: CHARACTER, gross: 1000, legs: [leg] }] };
  gameStore.ensureTable(TABLE);
  assert.equal(gameStore.write(TABLE, `/receipts/${id}`, receipt).success, true);
  if (legState === "pending") {
    assert.equal(gameStore.write(TABLE, `/pending/${CHARACTER}`, { [leg.id]: { receiptID: id } }).success, true);
  }
  assert.equal(gameStore.flushTableSync(TABLE).success, true);
  return { instanceID, solarSystemID: 30000142 };
}

function countFences(t) {
  const counts = { sync: 0 };
  const realOne = gameStore.flushTableSync, realMany = gameStore.flushTablesSync;
  t.mock.method(gameStore, "flushTableSync", function counted(...args) { counts.sync += 1; return realOne.apply(this, args); });
  t.mock.method(gameStore, "flushTablesSync", function counted(...args) { counts.sync += 1; return realMany.apply(this, args); });
  return counts;
}

test.after(() => gameStore._closeSqliteForTests());

test("a sealed, fully paid receipt runs no delivery pass and no fence, tick after tick", async t => {
  const instance = seedReceipt(7001, "paid");
  const counts = countFences(t);
  const wallet = t.mock.method(walletState, "adjustCharacterBalanceAsync", async () => assert.fail("no payment owed"));
  for (let tick = 0; tick < 10; tick += 1) {
    const receipt = await rewards.settleRewards(instance, [CHARACTER], 1);
    assert.equal(receipt.id, "flashpoint-v1:7001");
  }
  assert.equal(counts.sync, 0, "no sync fence per tick");
  assert.equal(wallet.mock.callCount(), 0);
});

test("a failing payment is retried at most every 30 s, not on every tick", async t => {
  const instance = seedReceipt(7002, "pending");
  const counts = countFences(t);
  const wallet = t.mock.method(walletState, "adjustCharacterBalanceAsync",
    async () => ({ success: false, errorMsg: "WALLET_LIMIT" }));
  await assert.rejects(rewards.settleRewards(instance, [CHARACTER], 1), /WALLET_LIMIT/);
  const firstPassFences = counts.sync;
  assert.equal(wallet.mock.callCount(), 1);
  assert.ok(firstPassFences >= 1, "the refusal's attempt counter was sealed once");

  for (let tick = 0; tick < 10; tick += 1) {
    await rewards.settleRewards(instance, [CHARACTER], 1);
  }
  assert.equal(wallet.mock.callCount(), 1, "no payment retry inside the 30 s window");
  assert.equal(counts.sync, firstPassFences, "no sync fence per tick inside the window");

  // Once the window has passed, the next tick retries the leg.
  const realNow = Date.now;
  t.mock.method(Date, "now", () => realNow() + 31_000);
  await assert.rejects(rewards.settleRewards(instance, [CHARACTER], 1), /WALLET_LIMIT/);
  assert.equal(wallet.mock.callCount(), 2, "retried after the window");
});

test("a pass that throws before the leg loop also waits 30 s (review 4a re-check item 2)", async t => {
  const instance = seedReceipt(7003, "pending");
  // Start well past any window an earlier case left open.
  const base = Date.now() + 10 * 60_000;
  t.mock.method(Date, "now", () => base);
  const scan = t.mock.method(dungeonRuntime, "listInstancesByFamily", () => { throw new Error("SCAN_FAILED"); });
  const counts = countFences(t);
  await assert.rejects(rewards.settleRewards(instance, [CHARACTER], 1), /SCAN_FAILED/);
  for (let tick = 0; tick < 10; tick += 1) {
    await rewards.settleRewards(instance, [CHARACTER], 1);
  }
  assert.equal(scan.mock.callCount(), 1, "no new delivery pass inside the window");
  assert.equal(counts.sync, 0, "no sync fence per tick");
});

// #491: one flashpoint pass applied every standings leg and then took ONE characters flush; a
// 30-recipient reward used to run up to 30 synchronous fences on the game thread. The legs are
// still marked paid only after that flush (a failed flush leaves them pending for the retry).
test("#491: one characters flush covers every standings leg of the pass, then all are marked paid", async t => {
  const base = Date.now() + 60 * 60_000; // past any retry window an earlier case left open
  t.mock.method(Date, "now", () => base);
  const instanceID = 7004, id = `flashpoint-v1:${instanceID}`;
  const players = [90000011, 90000012];
  const legs = players.map(characterID => ({ id: `${id}:${characterID}:standings`, kind: "standing",
    ownerID: characterID, amount: 0.5, state: "pending" }));
  const receipt = { id, instanceID, solarSystemID: 30000142, completedAtMs: 1, policyVersion: 1,
    eligibleCount: players.length, participants: players.map((characterID, i) => ({ characterID, gross: 1000, legs: [legs[i]] })) };
  gameStore.ensureTable(TABLE);
  // Earlier cases in this file leave their failed pilot legs pending on the shared table; this
  // pass must own every pending leg it delivers.
  gameStore.remove(TABLE, "/pending/90000001");
  assert.equal(gameStore.write(TABLE, `/receipts/${id}`, receipt).success, true);
  for (const leg of legs) {
    assert.equal(gameStore.write(TABLE, `/pending/${leg.ownerID}`, { [leg.id]: { receiptID: id } }).success, true);
  }
  assert.equal(gameStore.flushTableSync(TABLE).success, true);
  t.mock.method(dungeonRuntime, "listInstancesByFamily", () => []);
  const standing = t.mock.method(require("../src/services/character/standingRuntime"), "applyStandingChanges",
    () => ({ success: true }));
  const charactersFlushes = [];
  const realOne = gameStore.flushTableSync.bind(gameStore);
  t.mock.method(gameStore, "flushTableSync", (table, ...rest) => {
    if (table === "characters") { charactersFlushes.push(table); return { success: true }; }
    return realOne(table, ...rest);
  });
  await rewards.settleRewards({ instanceID, solarSystemID: 30000142 }, players, 1);
  assert.equal(standing.mock.callCount(), 2, "both standings legs were applied in the pass");
  assert.equal(charactersFlushes.length, 1, "one characters flush for the whole pass (was one per leg)");
  const sealed = gameStore.read(TABLE, `/receipts/${id}`).data;
  for (const participant of sealed.participants) assert.equal(participant.legs[0].state, "paid", "paid after the flush");
  for (const characterID of players) {
    assert.equal(gameStore.read(TABLE, `/pending/${characterID}`).errorMsg, "ENTRY_NOT_FOUND", "the outbox row is cleared");
  }
});
