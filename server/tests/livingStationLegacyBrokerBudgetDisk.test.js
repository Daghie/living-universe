"use strict";
require("./helpers/testEnv")({ livingEconomy: true });
// b21.x: the daily legacy-sell broker budget is part of the economy state and comes back from a real
// write and cold read (the split storage), not only through the in-memory normaliser.
const test = require("node:test");
const assert = require("node:assert/strict");
const stateStore = require("../src/space/npc/ambientTraffic/livingEconomyState");

test("stationTradingLegacyBrokerDays survives an actual economy write and reload", () => {
  const state = stateStore.buildDefaultState();
  state.createdAtMs = 1;
  state.stationTradingLegacyBrokerDays = { 500001: { day: 20000, budgetISK: 25000000, spentISK: 23000000.5 },
    500002: { day: 20000, budgetISK: 1250000, spentISK: 0 } };
  assert.equal(stateStore.writeState(state, { force: true, fullRewrite: true }).success, true);
  assert.equal(stateStore.flushDurably().success, true);
  const cold = stateStore.readState();
  assert.deepEqual(cold.stationTradingLegacyBrokerDays, state.stationTradingLegacyBrokerDays);
});
