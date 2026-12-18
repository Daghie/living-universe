"use strict";

// Market lane C: /tradewars (read-only). The command answers in game with the war list and, for
// `stats`, the combat-effect counters beside the war spend. The runtimes are stubbed the way
// livingStageCommand.test.js stubs the LU runtime: a facade over the real module, swapped for the
// duration of the require only.
//
// RED on dev before this lane: livingUniverse.js has no handleTradeWarsCommand there, so the require
// below yields undefined and every call throws.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

function withCommand(t, { status, flights, wars, summary }) {
  const universePath = require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const economyPath = require.resolve("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const realUniverse = require(universePath);
  const realEconomy = require(economyPath);
  const fakeUniverse = Object.create(realUniverse, {
    getStatus: { value: () => status },
    inspect: { value: { listFlights: () => flights } },
  });
  const fakeEconomy = Object.create(realEconomy, {
    formatTradeWars: { value: () => wars },
    getTradeWarSummary: { value: () => summary },
  });
  require.cache[universePath].exports = fakeUniverse;
  require.cache[economyPath].exports = fakeEconomy;
  try {
    delete require.cache[require.resolve("../src/services/chat/commands/livingUniverse")];
    return require("../src/services/chat/commands/livingUniverse");
  } finally {
    require.cache[universePath].exports = realUniverse;
    require.cache[economyPath].exports = realEconomy;
  }
}

function reply(handler, text) {
  return handler({ characterID: 1, solarsystemid2: 30000001 }, text,
    { sendSystemMessage() {}, sendChatMessage() {} }, { emitChatFeedback: false });
}

test("C-cmd-1 /tradewars answers with the war list the projection formats", (t) => {
  const { handleTradeWarsCommand } = withCommand(t, { status: {}, flights: [], wars: "1 open trade war. Caldari State vs ...", summary: {} });
  const answer = reply(handleTradeWarsCommand, "status");
  assert.equal(answer.handled, true);
  assert.equal(answer.success, true);
  assert.match(answer.message, /1 open trade war/);
});

test("C-cmd-2 /tradewars stats puts the fight counters beside the war spend", (t) => {
  const { handleTradeWarsCommand } = withCommand(t, {
    status: { conflict: { metrics: { encountersScheduled: 12, encountersResolved: 9, encountersCalledOff: 1,
      responsesDispatched: 14, responsesArrived: 12 },
    campaigns: [{ campaignID: "a", metrics: { shipLosses: 4 } }, { campaignID: "b", metrics: { shipLosses: 2 } }] } },
    flights: [{ family: "police" }, { family: "police" }, { family: "pirate" }, { family: "hauler" }],
    wars: "",
    summary: { warsOpen: 2, warGoods: 40, warSpendISK: 1_234_567, warBudgetISK: 10_000_000, warScoreUnits: 300 },
  });
  const answer = reply(handleTradeWarsCommand, "stats");
  assert.equal(answer.success, true);
  assert.match(answer.message, /12 encounters scheduled, 9 resolved, 1 called off/);
  assert.match(answer.message, /6 hulls lost in fights/, "hull losses are summed from the campaigns");
  assert.match(answer.message, /14 police responses dispatched, 12 arrived/);
  assert.match(answer.message, /2 patrol, 1 pirate hunt/);
  assert.match(answer.message, /2 open, 40 goods/);
  assert.match(answer.message, /1,234,567 of 10,000,000 ISK spent/);
  assert.match(answer.message, /score 300 units/);
});

test("C-cmd-3 an unknown subcommand is refused with the usage line, never silently handled", (t) => {
  const { handleTradeWarsCommand } = withCommand(t, { status: {}, flights: [], wars: "", summary: {} });
  const answer = reply(handleTradeWarsCommand, "buy everything");
  assert.equal(answer.handled, true);
  assert.equal(answer.success, false);
  assert.equal(answer.message, "Usage: /tradewars [status|stats]");
});

test("C-cmd-4 a status walk that fails does not take the war read with it", (t) => {
  const universePath = require.resolve("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const economyPath = require.resolve("../src/space/npc/ambientTraffic/livingEconomyRuntime");
  const realUniverse = require(universePath);
  const realEconomy = require(economyPath);
  require.cache[universePath].exports = Object.create(realUniverse, {
    getStatus: { value: () => { throw new Error("status walk failed"); } },
  });
  require.cache[economyPath].exports = Object.create(realEconomy, {
    getTradeWarSummary: { value: () => ({ warsOpen: 0, warGoods: 0, warSpendISK: 0, warBudgetISK: 0, warScoreUnits: 0 }) },
  });
  try {
    delete require.cache[require.resolve("../src/services/chat/commands/livingUniverse")];
    const { handleTradeWarsCommand } = require("../src/services/chat/commands/livingUniverse");
    const answer = reply(handleTradeWarsCommand, "stats");
    assert.equal(answer.success, false);
    assert.match(answer.message, /combat counters are not: status walk failed/);
  } finally {
    require.cache[universePath].exports = realUniverse;
    require.cache[economyPath].exports = realEconomy;
  }
});
