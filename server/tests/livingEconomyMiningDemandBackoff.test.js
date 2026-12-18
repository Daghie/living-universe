"use strict";

// G4 from INVESTIGATE-HIGH-VALUE-ORE-20260930: moon-ore and advanced-ore reserve
// demands that fail (NO_REACHABLE_CANDIDATE_SYSTEM) are closed by the mission layer
// and, being the oldest watched shortages, were re-raised first on the very next
// pulse. The same four filled the four-per-pulse budget for ever and a younger
// regional shortage (Omber, for Isogen) was never reached. A failed key now waits out
// a bounded, persisted backoff, and the budget goes to the next shortage.

require("./helpers/testEnv")();

const assert = require("assert/strict");
const path = require("path");
const { test } = require("node:test");

const miningDemand = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyMiningDemand"));
const stateStore = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyState"));
const watchScopes = require(path.join(__dirname, "../src/space/npc/ambientTraffic/livingEconomyMiningDemandWatch"));

const NOW_MS = 1_787_700_000_000;
const SHORT_FOR_MS = 10 * 60_000;
const PULSE_MS = 30_000;
const RESERVE_CORPORATION = 98190101;
const OMBER = 1227;
const KERNITE = 20;
const REGIONAL_SCOPE = "region:10000002";
// Four advanced ores and the twenty moon ores: one mining corporation's reserve list.
const RESERVE_ORES = [1229, 1232, 19, 1225,
  45490, 45491, 45492, 45493, 45494, 45495, 45496, 45497,
  45498, 45499, 45500, 45501, 45502, 45503, 45504, 45506];

function reserveShortages() {
  return RESERVE_ORES.map((oreTypeID) => ({
    corporationID: RESERVE_CORPORATION, stationID: 60001666, systemID: 30001377, factionID: 500001,
    resourceFamily: "ore", oreTypeID, shortage: 500, scanScope: watchScopes.GLOBAL_SCAN_SCOPE,
  }));
}

function regionalShortage(oreTypeID, corporationID = 1000001) {
  return {
    corporationID, stationID: 60000004, systemID: 30000001, factionID: 500004,
    resourceFamily: "ore", oreTypeID, shortage: 250_000, scanScope: REGIONAL_SCOPE,
  };
}

// One pulse, then the mission layer fails every demand it was handed, as it does when
// no candidate system is reachable.
function pulse(state, nowMs, shortages) {
  const result = miningDemand.raiseStockDemands(state, {
    shortages,
    evaluatedScopes: [watchScopes.GLOBAL_SCAN_SCOPE, REGIONAL_SCOPE],
    shortForMs: SHORT_FOR_MS,
  }, nowMs);
  const raisedKeys = miningDemand.listOpenDemands(state).map((demand) => demand.demandID);
  for (const demandID of raisedKeys) {
    miningDemand.resolveDemand(state, demandID, { status: "closed", closeReason: "failed" }, nowMs);
  }
  return { result, raisedKeys };
}

function runLoop(state, pulses, extra = () => []) {
  const raisedByKey = new Map();
  for (let index = 0; index < pulses; index += 1) {
    const nowMs = NOW_MS + SHORT_FOR_MS + 1 + (index * PULSE_MS);
    const { raisedKeys } = pulse(state, nowMs, [...reserveShortages(), ...extra(nowMs)]);
    for (const key of raisedKeys) raisedByKey.set(key, (raisedByKey.get(key) || 0) + 1);
  }
  return raisedByKey;
}

function seededState() {
  const state = stateStore.buildDefaultState();
  // The reserve has been short for a long time; Omber only just appeared.
  pulse(state, NOW_MS - (6 * 60 * 60_000), reserveShortages());
  state.miningDemands = {};
  return state;
}

test("a failing reserve family no longer starves a younger Isogen-bearing shortage", () => {
  const state = seededState();
  const raised = runLoop(state, 120, () => [regionalShortage(OMBER)]);
  assert.ok(raised.get(`1000001:${OMBER}`) >= 1, "Omber is raised within an hour of pulses");
  // Every reserve key is still tried, just not every pulse.
  for (const oreTypeID of RESERVE_ORES) {
    assert.ok(raised.get(`${RESERVE_CORPORATION}:${oreTypeID}`) >= 1, `reserve ${oreTypeID} still gets its turn`);
  }
});

test("a failed key is skipped during its backoff and retried after it", () => {
  const state = stateStore.buildDefaultState();
  const shortage = regionalShortage(OMBER);
  pulse(state, NOW_MS, [shortage]);
  const first = pulse(state, NOW_MS + SHORT_FOR_MS + 1, [shortage]);
  assert.deepEqual(first.raisedKeys, [`1000001:${OMBER}`]);
  const key = `1000001:${OMBER}`;
  assert.equal(state.miningDemands[key].failureCount, 1);

  const during = pulse(state, NOW_MS + SHORT_FOR_MS + 1 + PULSE_MS, [shortage]);
  assert.deepEqual(during.raisedKeys, [], "still inside the backoff");
  const closedAt = state.miningDemands[key].closedAtMs;
  const after = pulse(state, closedAt + miningDemand.FAILURE_BACKOFF_BASE_MS + 1, [shortage]);
  assert.deepEqual(after.raisedKeys, [key], "retried once the cooldown ends");
  assert.equal(state.miningDemands[key].failureCount, 2, "it failed again, so the next cooldown doubles");
  const again = pulse(state, closedAt + miningDemand.FAILURE_BACKOFF_BASE_MS + 2 + PULSE_MS, [shortage]);
  assert.deepEqual(again.raisedKeys, [], "the doubled cooldown holds");
});

test("the backoff grows with repeated failures and is capped below the retention window", () => {
  assert.equal(miningDemand.failureBackoffMs(1), miningDemand.FAILURE_BACKOFF_BASE_MS);
  assert.equal(miningDemand.failureBackoffMs(2), miningDemand.FAILURE_BACKOFF_BASE_MS * 2);
  assert.equal(miningDemand.failureBackoffMs(40), miningDemand.FAILURE_BACKOFF_MAX_MS);
  assert.ok(miningDemand.FAILURE_BACKOFF_MAX_MS < miningDemand.DEMAND_TTL_MS,
    "a cooling row must outlive its cooldown or the prune would end it early");
});

test("the backoff is on the persisted demand row, so it survives a restart", () => {
  const state = stateStore.buildDefaultState();
  const shortage = regionalShortage(KERNITE);
  pulse(state, NOW_MS, [shortage]);
  pulse(state, NOW_MS + SHORT_FOR_MS + 1, [shortage]);
  const restarted = JSON.parse(JSON.stringify(state));
  const during = pulse(restarted, NOW_MS + SHORT_FOR_MS + 1 + PULSE_MS, [shortage]);
  assert.deepEqual(during.raisedKeys, []);
});

test("a demand that completed, or was never failed, is not delayed", () => {
  const state = stateStore.buildDefaultState();
  const shortage = regionalShortage(OMBER);
  pulse(state, NOW_MS, [shortage]);
  miningDemand.raiseStockDemands(state, { shortages: [shortage], evaluatedScopes: [REGIONAL_SCOPE], shortForMs: SHORT_FOR_MS },
    NOW_MS + SHORT_FOR_MS + 1);
  const key = `1000001:${OMBER}`;
  miningDemand.resolveDemand(state, key, { status: "closed", closeReason: "complete" }, NOW_MS + SHORT_FOR_MS + 2);
  assert.equal(state.miningDemands[key].failureCount || 0, 0);
  const next = miningDemand.raiseStockDemands(state, { shortages: [shortage], evaluatedScopes: [REGIONAL_SCOPE], shortForMs: SHORT_FOR_MS },
    NOW_MS + SHORT_FOR_MS + 3);
  assert.equal(next.raised, 1);
});
