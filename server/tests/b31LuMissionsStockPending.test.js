"use strict";

// b31 save-fence P3b F1 (R18 VERDICT-CODE 'D-1'/'F1'): a mission's stock credit that meets a PENDING fence at settlement was
// swallowed as a failure after the mission row was deleted = a lost credit. The intent now stays on the account and is
// replayed under the same token. D-1: the two pendings (fence owed after commit / refused at start, nothing staged) are
// distinguishable, and both mean 'keep the intent'.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");

const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const treasury = require("../src/_secondary/factionMarkets/treasury");
const { createEconomyPort } = require("../src/_secondary/luMissions/economyPort");
const persistence = require("../src/_secondary/persistencePending");

const FACTION = owners.EMPLOYERS.find((row) => !row.pirate).factionID;
const STATION = 60003925;
const TRITANIUM = 34;
const KEY = "7:3008416:1";
const row = () => ({ key: KEY, kind: "shortageDelivery", characterID: 7, agentID: 3008416, missionSequence: 1,
  factionID: FACTION, corporationID: 1000009, stationID: STATION, typeID: TRITANIUM, quantity: 1000,
  boardKey: `${FACTION}:${STATION}:${TRITANIUM}`, rewardCents: 575000, bonusCents: 57500, bonusMinutes: 60, offeredAtMs: 1000 });

function fixture(creditStock) {
  const account = { factionID: FACTION, cashISK: 1e9, escrowISK: 0 };
  treasury.ensureLedger(account, 1);
  let commits = 0;
  const economy = createEconomyPort({ accounts: () => [account], accountFor: () => null, creditStock,
    commit: () => { commits++; }, nowMs: () => 1000 });
  assert.equal(economy.reserve(row()).success, true);
  return { account, economy, get commits() { return commits; } };
}
const pending = () => persistence.pendingError({ pending: true }, "DEPLOYMENT_STOCK_FENCE_PENDING");

test("F1: a pending fence at settlement keeps the credit intent; nothing is reported as a stock fault", () => {
  const f = fixture(() => { throw pending(); });
  const result = f.economy.settle(KEY, { paidCents: 575000, at: 2000 });
  assert.equal(result.success, true);
  assert.equal(result.stockPending, true, "pending is its own outcome");
  assert.equal(result.stockError, null, "a pending fence is not a failure");
  assert.equal(f.account.luMissions[KEY], undefined, "the mission row is settled as before");
  const owed = f.account.luMissionStockOwed?.[KEY];
  assert.ok(owed, "the credit intent is kept on the account");
  assert.equal(owed.token, `lu-mission:${KEY}`);
  assert.equal(owed.quantity, 1000);
});

test("F1: the kept intent is replayed under the SAME token and credited once", () => {
  const calls = [];
  let mode = "pending";
  const f = fixture(details => { calls.push(details); if (mode === "pending") throw pending(); return { success: true }; });
  f.economy.settle(KEY, { paidCents: 575000, at: 2000 });
  assert.equal(f.economy.retryOwedStock(3000).pending, 1, "still pending -> kept");
  assert.ok(f.account.luMissionStockOwed[KEY], "kept while pending");
  assert.equal(f.account.luMissionStockOwed[KEY].attempts, 0, "pending never counts as an attempt");
  mode = "ok";
  const done = f.economy.retryOwedStock(4000);
  assert.equal(done.credited, 1);
  assert.equal(f.account.luMissionStockOwed, undefined, "intent cleared after the credit");
  assert.deepEqual([...new Set(calls.map(call => call.token))], [`lu-mission:${KEY}`]);
  assert.equal(f.economy.retryOwedStock(5000).credited, 0, "nothing is credited twice");
});

test("F1: a real failure is counted per entry and given up (reported) after 20 attempts", () => {
  const f = fixture((details) => { if (details.nowMs === 2000) throw pending(); throw new Error("FACTION_BASE_UNAUTHORIZED"); });
  f.economy.settle(KEY, { paidCents: 575000, at: 2000 });
  let failed = [];
  for (let attempt = 1; attempt <= 25 && !failed.length; attempt += 1) failed = f.economy.retryOwedStock(3000 + attempt).failed;
  assert.equal(failed.length, 1);
  assert.equal(failed[0].error, "FACTION_BASE_UNAUTHORIZED");
  assert.equal(f.account.luMissionStockOwed, undefined);
});

test("D-1: a refusal at start (nothing staged) is its own retryable code and F1 keeps the intent for it too", () => {
  assert.equal(typeof persistence.refusedError, "function");
  const refused = persistence.refusedError();
  assert.equal(refused.code, "STOCK_FENCE_OWED_REFUSED");
  assert.equal(refused.notStaged, true);
  assert.equal(persistence.isPending(refused), true, "retryable like any pending");
  assert.equal(persistence.isRefused(refused), true);
  assert.equal(persistence.isRefused(pending()), false, "fence-owed-after-commit is not a refusal");
  const f = fixture(() => { throw refused; });
  const result = f.economy.settle(KEY, { paidCents: 575000, at: 2000 });
  assert.equal(result.stockPending, true);
  assert.ok(f.account.luMissionStockOwed?.[KEY]);
});

// R18 P3b-1: the owed credit must survive a restart. The account rides the economy state's procurement block; the
// normaliser spreads it whole (livingEconomyState.js ~510-525), so an unknown field is kept - proven here, not assumed.
test("P3b-1: luMissionStockOwed on a faction or corporation account survives the real state normaliser; a retry then credits once", () => {
  const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");
  const calls = [];
  let mode = "pending";
  const f = fixture(details => { calls.push(details.token); if (mode === "pending") throw pending(); return { success: true }; });
  f.economy.settle(KEY, { paidCents: 575000, at: 2000 });
  const saved = JSON.parse(JSON.stringify({ procurement: { factions: { [FACTION]: f.account }, corporations: { 5: { ...f.account } } } }));
  const reloaded = stateStore._testing.normalizeState(saved);
  const faction = reloaded.procurement.factions[FACTION], corp = reloaded.procurement.corporations[5];
  assert.ok(faction.luMissionStockOwed, "the settle left an owed credit on the account and the normaliser kept the field");
  assert.ok(corp.luMissionStockOwed, "the corporation account keeps the field too");
  assert.deepEqual(Object.keys(faction.luMissionStockOwed), [KEY], "faction account keeps the owed credit");
  assert.deepEqual(Object.keys(corp.luMissionStockOwed), [KEY], "corporation account keeps it too");
  const second = createEconomyPort({ accounts: () => [faction], accountFor: () => null, nowMs: () => 9000, commit: () => {},
    creditStock: details => { calls.push(details.token); return { success: true }; } });
  mode = "ok";
  assert.equal(second.retryOwedStock(9000).credited, 1);
  assert.equal(second.retryOwedStock(9001).credited, 0);
  assert.equal(calls.filter(token => token === `lu-mission:${KEY}`).length >= 2, true);
});
