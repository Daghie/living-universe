"use strict";

// Market lane C: the two new pulse stages run when their switch is on and do nothing when it is off.
// livingEconomyPulseStages.test.js proves the registry loads every file and every port member exists;
// it never runs the two new stages. These rows do: registration at the exact order the code declares,
// switch OFF = no state read and no output, switch ON = the notice announced once per transition with
// a real faction pilot (never a fabricated one), and the combat sample once per sim hour, not per pulse.
//
// RED on dev before this lane: the stage files do not exist there, so this file cannot load.

require(require("path").join(__dirname, "helpers/isolatedGameStore"));

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const economy = require(path.join(AMBIENT, "livingEconomyRuntime")).createLivingEconomyRuntime();
const stages = economy._testing.getPulseRegistry().list();
const worldData = require("../src/space/worldData");
const logger = require("../src/utils/logger");

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = 100 * DAY;
const REGION = 10000002, SYSTEM = 30000001;

// Any read of the runtime state (or living state) under an OFF switch means the stage did work anyway;
// the proxy turns that into a failure with the name of the read.
function throwingTarget(name) {
  return new Proxy({}, {
    get(_target, key) { throw new Error(`${name} was read with the switch OFF: ${String(key)}`); },
  });
}

function campaign(id, status = "open", closeReason = null) {
  return { id, factionID: 500001, enemyFactionID: 500002, regionID: REGION,
    basket: [{ typeID: 34, mode: "undercut" }], budgetCents: 100_000_000, spentCents: 35_000_000,
    openedAtMs: NOW - DAY, endsAtMs: NOW + DAY, status, closeReason };
}

function stateWith(...rows) {
  return { factionMarkets: { tradeWars: { checkedAtMs: NOW,
    campaigns: Object.fromEntries(rows.map(row => [row.id, row])) } } };
}

function noticesPort(gate, runtimeState) {
  return { runtimeState, tradeWarNoticesEnabled: () => gate,
    catalog: { STATIONS: [{ stationID: 60000001, regionID: REGION, regionName: "The Forge", systemID: SYSTEM }] } };
}

test("C-stage-21 tradeWarNotices: order 217 in the code and the registry; OFF reads nothing; ON announces each transition once", async (t) => {
  const stagePath = require.resolve(path.join(AMBIENT, "livingEconomyPulseStages/21-tradeWarNotices"));
  const declared = require(stagePath);
  assert.equal(declared.id, "tradeWarNotices");
  assert.equal(declared.order, 217, "order pinned from the code: 217 (not 214)");
  assert.ok(declared.requires.includes("tradeWarNoticesEnabled"), "the stage declares its gate port member");
  assert.ok(declared.requires.includes("runtimeState"), "the stage declares the state it reads");
  const registered = stages.find(stage => stage.id === "tradeWarNotices");
  assert.ok(registered, "the pulse registry registered 21-tradeWarNotices");
  assert.equal(registered.order, 217, "the registry runs it at order 217");
  assert.deepEqual(registered.requires, declared.requires, "registry and file declare the same port members");

  // Fresh module state: the stage keeps its seen map at module scope, so a run row starts from a boot.
  delete require.cache[stagePath];
  const stage = require(stagePath);
  assert.notEqual(stage, declared, "a fresh stage instance for the run rows");

  const chatPath = require.resolve("../src/_secondary/chat/chatRuntime");
  const savedChat = require.cache[chatPath];
  const sent = [];
  require.cache[chatPath] = { id: chatPath, filename: chatPath, loaded: true, exports: {
    broadcastSyntheticLocalMessage(pilot, message, options) { sent.push({ pilot, message, options }); return true; },
  } };
  const originalSystemByID = worldData.getSolarSystemByID;
  worldData.getSolarSystemByID = id => (Number(id) === SYSTEM
    ? { solarSystemID: SYSTEM, regionID: REGION } : originalSystemByID(id));
  t.after(() => {
    if (savedChat) require.cache[chatPath] = savedChat; else delete require.cache[chatPath];
    worldData.getSolarSystemByID = originalSystemByID;
  });

  const livingState = {
    flights: { f1: { flightID: "f1", homeFactionID: 500001, currentSystemID: SYSTEM, actorIDs: ["a1"] } },
    actors: { a1: { pilot: { characterID: 101, characterName: "War Herald" }, corporationID: 1000001 } },
  };

  // Switch OFF: no state, no flight, no chat work at all.
  await stage.run({ port: noticesPort(false, throwingTarget("runtimeState")),
    livingState: throwingTarget("livingState"), nowMs: NOW });
  assert.equal(sent.length, 0, "switch OFF: no chat line");

  // Switch ON: the first run is a silent baseline.
  const scene = stateWith(campaign("tw:one"));
  const port = noticesPort(true, scene);
  await stage.run({ port, livingState, nowMs: NOW });
  assert.equal(sent.length, 0, "the first ON run takes a baseline silently (a restart repeats no notice)");
  await stage.run({ port, livingState, nowMs: NOW + 15_000 });
  assert.equal(sent.length, 0, "nothing changed: the 15 s pulse is silent");

  // A campaign first seen open is news, exactly once.
  scene.factionMarkets.tradeWars.campaigns["tw:two"] = campaign("tw:two");
  await stage.run({ port, livingState, nowMs: NOW + 30_000 });
  assert.equal(sent.length, 1, "a campaign first seen open is announced");
  assert.equal(sent[0].message, "[Trade war] Caldari State opens a trade war on Minmatar Republic in " +
    "The Forge: 1 goods contested, 35% of its budget committed.");
  assert.equal(sent[0].pilot.characterName, "War Herald", "a faction pilot speaks it");
  assert.equal(sent[0].options.solarSystemID, SYSTEM, "in the war region's system");
  await stage.run({ port, livingState, nowMs: NOW + 45_000 });
  assert.equal(sent.length, 1, "a repeat transition is silent");

  // Open -> closed is news, exactly once.
  scene.factionMarkets.tradeWars.campaigns["tw:two"] = campaign("tw:two", "closed", "BUDGET");
  await stage.run({ port, livingState, nowMs: NOW + 60_000 });
  assert.equal(sent.length, 2);
  assert.equal(sent[1].message, "[Trade war] Caldari State's trade war in The Forge has ended (budget). " +
    "0 units moved by the market.");
  await stage.run({ port, livingState, nowMs: NOW + 75_000 });
  assert.equal(sent.length, 2, "the close is announced once");

  // No pilot of the faction: no notice and no fabricated character; the transition is announced when one exists.
  scene.factionMarkets.tradeWars.campaigns["tw:one"] = campaign("tw:one", "closed", "BUDGET");
  await stage.run({ port, livingState: { flights: {}, actors: {} }, nowMs: NOW + 90_000 });
  assert.equal(sent.length, 2, "no faction pilot: no line, never a made-up speaker");
  await stage.run({ port, livingState, nowMs: NOW + 105_000 });
  assert.equal(sent.length, 3, "the kept transition is announced once a pilot exists");

  // OFF clears the seen map: the next ON run takes a fresh baseline, so a change made while off is not news.
  await stage.run({ port: noticesPort(false, throwingTarget("runtimeState")),
    livingState: throwingTarget("livingState"), nowMs: NOW + 120_000 });
  scene.factionMarkets.tradeWars.campaigns["tw:three"] = campaign("tw:three");
  await stage.run({ port, livingState, nowMs: NOW + 135_000 });
  assert.equal(sent.length, 3, "OFF -> ON resets the baseline: no notice for a war opened while off");
  await stage.run({ port, livingState, nowMs: NOW + 150_000 });
  assert.equal(sent.length, 3);
});

test("C-stage-22 tradeWarCombatSample: order 225 in the code and the registry; OFF reads nothing; ON logs one sample per sim hour", async (t) => {
  const stagePath = require.resolve(path.join(AMBIENT, "livingEconomyPulseStages/22-tradeWarCombatSample"));
  const declared = require(stagePath);
  assert.equal(declared.id, "tradeWarCombatSample");
  assert.equal(declared.order, 225, "order pinned from the code: 225");
  assert.ok(declared.requires.includes("tradeWarCombatSampleEnabled"), "the stage declares its gate port member");
  assert.ok(declared.requires.includes("runtimeState"), "the stage declares the state it reads");
  const registered = stages.find(stage => stage.id === "tradeWarCombatSample");
  assert.ok(registered, "the pulse registry registered 22-tradeWarCombatSample");
  assert.equal(registered.order, 225, "the registry runs it at order 225");
  assert.deepEqual(registered.requires, declared.requires, "registry and file declare the same port members");

  delete require.cache[stagePath];
  const stage = require(stagePath);
  assert.notEqual(stage, declared, "a fresh stage instance for the run rows");

  const info = logger.info, lines = [];
  logger.info = line => lines.push(String(line));
  t.after(() => { logger.info = info; });

  // Switch OFF: no state, no flight, no log work at all.
  await stage.run({ port: { tradeWarCombatSampleEnabled: () => false, runtimeState: throwingTarget("runtimeState") },
    livingState: throwingTarget("livingState"), nowMs: NOW });
  assert.equal(lines.length, 0, "switch OFF: no sample line");

  const livingState = {
    flights: { p1: { family: "police" }, p2: { family: "police" }, h1: { family: "pirate" }, x: { family: "hauler" } },
    metrics: { encountersScheduled: 11, encountersResolved: 7, encountersCalledOff: 1,
      responsesDispatched: 9, responsesArrived: 8, campaigns: { a: { shipLosses: 3 }, b: { shipLosses: 2 } } },
  };
  const scene = stateWith(campaign("tw:one"));
  const port = { tradeWarCombatSampleEnabled: () => true, runtimeState: scene };

  await stage.run({ port, livingState, nowMs: NOW });
  assert.equal(lines.length, 1, "the first ON pulse samples");
  const row = JSON.parse(lines[0].replace(/^\[TradeWarCombat] /, ""));
  assert.equal(row.warsOpen, 1, "the war side is read from the campaign state");
  assert.equal(row.warGoods, 1);
  assert.equal(row.warSpendISK, 350_000);
  assert.equal(row.warBudgetISK, 1_000_000);
  assert.equal(row.encountersScheduled, 11, "the fight counters are read from the conflict state");
  assert.equal(row.shipLosses, 5);
  assert.equal(row.patrolFlights, 2);
  assert.equal(row.huntFlights, 1);

  await stage.run({ port, livingState, nowMs: NOW + 15_000 });
  assert.equal(lines.length, 1, "the next 15 s pulse is inside the hour: no second sample");
  await stage.run({ port, livingState, nowMs: NOW + HOUR - 1 });
  assert.equal(lines.length, 1);
  await stage.run({ port, livingState, nowMs: NOW + HOUR });
  assert.equal(lines.length, 2, "one line per sim hour, not per pulse");
  await stage.run({ port, livingState, nowMs: NOW + HOUR + 15_000 });
  assert.equal(lines.length, 2);

  // OFF clears the clock, so the next ON run samples immediately rather than a stale hour later.
  await stage.run({ port: { tradeWarCombatSampleEnabled: () => false, runtimeState: throwingTarget("runtimeState") },
    livingState: throwingTarget("livingState"), nowMs: NOW + HOUR + 30_000 });
  await stage.run({ port, livingState, nowMs: NOW + HOUR + 45_000 });
  assert.equal(lines.length, 3, "OFF -> ON samples at the next pulse");
});

// Per faction / per side (owner 9 Dec 2026 12:11): the stage's sample line carries ships destroyed per
// faction and per trade-war side (from the runtime's ship-loss log) and fights per game hour. RED on the
// base d8fabf376: the line has none of these fields.
test("C-stage-22b tradeWarCombatSample: per-faction / per-side losses and fights per hour; OFF samples nothing", async (t) => {
  const stagePath = require.resolve(path.join(AMBIENT, "livingEconomyPulseStages/22-tradeWarCombatSample"));
  delete require.cache[stagePath];
  const stage = require(stagePath);
  const info = logger.info, lines = [];
  logger.info = line => lines.push(String(line));
  t.after(() => { logger.info = info; });
  const lost = (factionID, atMs, n) => ({ lostAtMs: atMs, actorID: `a${n}`, factionID, cause: "conflict", encounterID: `e${n}` });
  const living = { flights: {}, shipLossLog: [lost(500003, NOW - 5 * HOUR, 0)],
    metrics: { encountersResolved: 10, campaigns: {} } };
  const port = { tradeWarCombatSampleEnabled: () => true, runtimeState: stateWith(campaign("tw:one")) };
  const parse = line => JSON.parse(String(line).replace(/^\[TradeWarCombat] /, ""));

  await stage.run({ port, livingState: living, nowMs: NOW });
  assert.deepEqual(parse(lines[0]).lossesBySide, { warAttacker: 0, warDefender: 0, notInWar: 0 },
    "the log backlog is only the baseline");

  // attacker 500001 loses 3, defender 500002 loses 2, bystander 500003 loses 1; 6 fights resolve.
  living.shipLossLog = [lost(500003, NOW + 50 * 60_000, 6), lost(500002, NOW + 40 * 60_000, 5), lost(500002, NOW + 30 * 60_000, 4),
    lost(500001, NOW + 20 * 60_000, 3), lost(500001, NOW + 10 * 60_000, 2), lost(500001, NOW + 5 * 60_000, 1), ...living.shipLossLog];
  living.metrics.encountersResolved = 16;
  await stage.run({ port, livingState: living, nowMs: NOW + HOUR });
  assert.equal(lines.length, 2);
  const row = parse(lines[1]);
  assert.deepEqual(row.lossesBySide, { warAttacker: 3, warDefender: 2, notInWar: 1 });
  assert.deepEqual(row.lossesByFaction, { 500001: 3, 500002: 2, 500003: 1 });
  assert.equal(row.fightsPerHour, 6);
  assert.equal(row.encountersResolved, 16, "the old fields are still there, unchanged");

  // OFF: no state read, no line, and the tracker restarts (the next ON run baselines again).
  await stage.run({ port: { tradeWarCombatSampleEnabled: () => false, runtimeState: throwingTarget("runtimeState") },
    livingState: throwingTarget("livingState"), nowMs: NOW + 2 * HOUR });
  assert.equal(lines.length, 2, "switch OFF: no sampling");
  await stage.run({ port, livingState: living, nowMs: NOW + 2 * HOUR + 15_000 });
  assert.deepEqual(parse(lines[2]).lossesBySide, { warAttacker: 0, warDefender: 0, notInWar: 0 });
});

// The FINAL review (Opus, 8 Dec 2026) proved stage 21 re-walked every station trade and procurement
// receipt for every campaign on EVERY 15 s pulse (93-104 ms at 16 campaigns x 20k trades; 342-478 ms at
// 16x60k) only to see whether a status had changed. Trade wars ship ON in 1.0, so the ON path must be
// cheap: a pulse that sees no change must read the campaign statuses only and never open the trades.
// The getters below are the cost bound: they count every enumeration of stationTrades / procurement.
test("C-stage-21 F1: no transition walks no trades; a transition scores that campaign once", async (t) => {
  const stagePath = require.resolve(path.join(AMBIENT, "livingEconomyPulseStages/21-tradeWarNotices"));
  delete require.cache[stagePath];
  const stage = require(stagePath);

  const chatPath = require.resolve("../src/_secondary/chat/chatRuntime");
  const savedChat = require.cache[chatPath];
  const sent = [];
  require.cache[chatPath] = { id: chatPath, filename: chatPath, loaded: true, exports: {
    broadcastSyntheticLocalMessage(pilot, message, options) { sent.push({ pilot, message, options }); return true; },
  } };
  t.after(() => {
    if (savedChat) require.cache[chatPath] = savedChat; else delete require.cache[chatPath];
  });

  const scene = stateWith(campaign("tw:one"), campaign("tw:two"));
  scene.stationTrades = {
    // 60 units sold for tw:one, 4 for tw:two; the walk must never run for the unchanged campaign.
    t1: { kind: "sell", typeID: 34, tradeWarCampaignID: "tw:one", quantity: 100, remainingQuantity: 40 },
    t2: { kind: "sell", typeID: 35, tradeWarCampaignID: "tw:two", quantity: 10, remainingQuantity: 6 },
  };
  scene.procurement = { orders: {
    o1: { typeID: 35, tradeWar: { campaignID: "tw:two" },
      fillReceipts: { r1: { state: "settled", quantity: 7 } } },
    o2: { typeID: 34, tradeWar: { campaignID: "tw:one" },
      fillReceipts: { r1: { state: "settled", quantity: 3 } } },
  } };
  const walks = { trades: 0, orders: 0 };
  const trades = scene.stationTrades, orders = scene.procurement.orders;
  const procurement = {};
  Object.defineProperty(scene, "stationTrades", { configurable: true,
    get() { walks.trades += 1; return trades; } });
  // collectMoves reads `root.procurement.orders` once per campaign: count that read, not the wrapper.
  Object.defineProperty(procurement, "orders", { configurable: true,
    get() { walks.orders += 1; return orders; } });
  scene.procurement = procurement;

  const livingState = {
    flights: { f1: { homeFactionID: 500001, currentSystemID: SYSTEM, actorIDs: ["a1"] } },
    actors: { a1: { pilot: { characterID: 101, characterName: "War Herald" }, corporationID: 1000001 } },
  };
  const port = noticesPort(true, scene);

  await stage.run({ port, livingState, nowMs: NOW }); // silent baseline
  walks.trades = 0; walks.orders = 0;
  for (let step = 1; step <= 3; step += 1) {
    await stage.run({ port, livingState, nowMs: NOW + step * 15_000 });
  }
  assert.equal(walks.trades, 0, "no transition: the pulse never enumerates stationTrades");
  assert.equal(walks.orders, 0, "no transition: the pulse never opens procurement orders");
  assert.equal(sent.length, 0);

  // One campaign closes: exactly that campaign is scored, once, and the line still carries the score.
  scene.factionMarkets.tradeWars.campaigns["tw:two"] = campaign("tw:two", "closed", "BUDGET");
  await stage.run({ port, livingState, nowMs: NOW + 60_000 });
  assert.equal(walks.trades, 1, "one changed campaign: one stationTrades walk, not one per campaign");
  assert.equal(walks.orders, 1, "one changed campaign: one procurement walk");
  assert.equal(sent.length, 1, "the close is announced once");
  assert.equal(sent[0].message, "[Trade war] Caldari State's trade war in The Forge has ended (budget). " +
    "11 units moved by the market.", "the close line is unchanged: 4 sold + 7 bid units for that campaign");
  await stage.run({ port, livingState, nowMs: NOW + 75_000 });
  assert.equal(walks.trades, 1, "the announced campaign is not walked again on the next pulse");
  assert.equal(sent.length, 1);
});

// The same review: a throwing chat stub failed the whole economy pulse on 10/10 pulses on 16f419db3,
// because a row is only marked announced after a successful send. A news line must never fail a pulse.
test("C-stage-21 F2: a throwing chat send cannot fail the pulse and is not retried every pulse", async (t) => {
  const stagePath = require.resolve(path.join(AMBIENT, "livingEconomyPulseStages/21-tradeWarNotices"));
  delete require.cache[stagePath];
  const stage = require(stagePath);

  const chatPath = require.resolve("../src/_secondary/chat/chatRuntime");
  const savedChat = require.cache[chatPath];
  let throws = 0;
  require.cache[chatPath] = { id: chatPath, filename: chatPath, loaded: true, exports: {
    broadcastSyntheticLocalMessage() { throws += 1; throw new Error("chat stub down"); },
  } };
  const warn = logger.warn, warnings = [];
  logger.warn = line => warnings.push(String(line));
  t.after(() => {
    if (savedChat) require.cache[chatPath] = savedChat; else delete require.cache[chatPath];
    logger.warn = warn;
  });

  const livingState = {
    flights: { f1: { homeFactionID: 500001, currentSystemID: SYSTEM, actorIDs: ["a1"] } },
    actors: { a1: { pilot: { characterID: 101, characterName: "War Herald" }, corporationID: 1000001 } },
  };
  const scene = stateWith(campaign("tw:one"));
  const port = noticesPort(true, scene);
  await stage.run({ port, livingState, nowMs: NOW }); // silent baseline
  scene.factionMarkets.tradeWars.campaigns["tw:two"] = campaign("tw:two");

  assert.doesNotThrow(() => stage.run({ port, livingState, nowMs: NOW + 15_000 }),
    "a throwing chat send must not fail the pulse");
  assert.equal(throws, 1, "the send was attempted once");
  await stage.run({ port, livingState, nowMs: NOW + 30_000 });
  assert.equal(throws, 1, "a failed line is not retried on every 15 s pulse");
  assert.equal(warnings.filter(line => line.includes("tw:two")).length, 1,
    "one warning names the failed campaign");

  // A later transition of the same campaign is attempted again, and is still warned about once.
  scene.factionMarkets.tradeWars.campaigns["tw:two"] = campaign("tw:two", "closed", "BUDGET");
  await stage.run({ port, livingState, nowMs: NOW + 45_000 });
  assert.equal(throws, 2, "a new transition is attempted again");
  assert.equal(warnings.filter(line => line.includes("tw:two")).length, 1,
    "the warning is once per campaign id");
});
