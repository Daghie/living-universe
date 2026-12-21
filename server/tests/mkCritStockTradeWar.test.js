"use strict";

// 1.0.1 MK-1 + MK-6 (owner CRITICAL 18 Dec).
//  MK-1: a stockRefresh that throws after the stock cache was built no longer stalls every stockMap consumer;
//        the pulse carries on with the last real stock and the failure shows on the stage's Monitor row.
//  MK-6: a trade war with no faction pilot to speak it is logged once and handled, not retried every pulse.
// RED on an earlier commit: stockRefresh rethrows (MK1-a), and the no-speaker campaign is trade-walked every pulse (MK6-a).

require(require("path").join(__dirname, "helpers/isolatedGameStore"));

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const AMBIENT = path.join(__dirname, "../src/space/npc/ambientTraffic");
const logger = require("../src/utils/logger");
const { pendingError } = require("../src/_secondary/persistencePending");
const isolation = require("../src/_secondary/economyFailureIsolation");

function fresh(rel) {
  const p = require.resolve(path.join(AMBIENT, rel));
  delete require.cache[p];
  return require(p);
}

function stockCtx({ readError, lastGood }) {
  const values = new Map();
  const state = {};
  const warnings = [];
  const ctx = {
    port: {
      runtimeState: state,
      readPilotStock: async () => { throw readError; },
      ...(lastGood === undefined ? {} : { lastGoodStock: () => lastGood }),
    },
    pass: { set: (k, v) => values.set(k, v) },
    nowMs: 5_000, workBudget: {},
    reportFailure: (stage, item, error) => {
      isolation.recordFailure(state, stage, item, error, 5_000, line => warnings.push(line));
    },
  };
  return { ctx, values, state, warnings };
}

test("MK1-a a failing refresh carries on with the last good stock and records the stage warning", async () => {
  const stage = fresh("livingEconomyPulseStages/02-stockRefresh");
  const lastGood = new Map([["60000001:34", { quantity: 5 }]]);
  const { ctx, values, state, warnings } = stockCtx({ readError: new Error("database is locked"), lastGood });
  await stage.run(ctx);
  assert.equal(values.get("stockMap"), lastGood, "the pulse gets the last stock the cache really held");
  assert.equal(state.stageFailures.stockRefresh.failures, 1, "the Monitor's stage row carries the failure");
  assert.match(state.stageFailures.stockRefresh.lastFailure.error, /database is locked/);
  assert.match(warnings.join("\n"), /STALLED stage=stockRefresh.*database is locked/, "the log warning is raised");
});

test("MK1-b before the cache exists there is no stock to carry on with: the stage still fails", async () => {
  const stage = fresh("livingEconomyPulseStages/02-stockRefresh");
  const { ctx, values } = stockCtx({ readError: new Error("database is locked"), lastGood: null });
  await assert.rejects(() => stage.run(ctx), /database is locked/);
  assert.equal(values.has("stockMap"), false, "no invented stock");
  const noPort = stockCtx({ readError: new Error("boom") });
  await assert.rejects(() => stage.run(noPort.ctx), /boom/);
});

test("MK1-c a pending save fence and a paused production circuit are never swallowed", async () => {
  const stage = fresh("livingEconomyPulseStages/02-stockRefresh");
  const lastGood = new Map();
  await assert.rejects(() => stage.run(stockCtx({ readError: pendingError({ pending: true }), lastGood }).ctx),
    /DURABLE_FLUSH_PENDING/);
  const paused = Object.assign(new Error("paused"), { xEveProductionPaused: true });
  await assert.rejects(() => stage.run(stockCtx({ readError: paused, lastGood }).ctx), /paused/);
});

test("MK1-d the runtime port exposes lastGoodStock: null before the cache is ready", () => {
  const economy = require(path.join(AMBIENT, "livingEconomyRuntime")).createLivingEconomyRuntime();
  const port = economy._testing.buildPulsePort ? economy._testing.buildPulsePort() : null;
  assert.ok(port, "the test hook builds the pulse port");
  assert.equal(typeof port.lastGoodStock, "function");
  assert.equal(port.lastGoodStock(), null, "cache not ready: nothing to carry on with");
});

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = 100 * DAY;
const REGION = 10000002, SYSTEM = 30000001;
const campaign = (id, status = "open", closeReason = null) => ({ id, factionID: 500001, enemyFactionID: 500002,
  regionID: REGION, basket: [{ typeID: 34, mode: "undercut" }], budgetCents: 100_000_000, spentCents: 35_000_000,
  openedAtMs: NOW - DAY, endsAtMs: NOW + DAY, status, closeReason });

test("MK6-a no speaker: logged once, not trade-walked every pulse, and announced once a pilot exists", async (t) => {
  const stage = fresh("livingEconomyPulseStages/21-tradeWarNotices");
  const chatPath = require.resolve("../src/_secondary/chat/chatRuntime");
  const savedChat = require.cache[chatPath];
  const sent = [];
  require.cache[chatPath] = { id: chatPath, filename: chatPath, loaded: true, exports: {
    broadcastSyntheticLocalMessage(pilot, message) { sent.push(message); return true; } } };
  const info = logger.info, lines = [];
  logger.info = line => { lines.push(String(line)); };
  t.after(() => {
    if (savedChat) require.cache[chatPath] = savedChat; else delete require.cache[chatPath];
    logger.info = info;
  });

  const scene = { factionMarkets: { tradeWars: { checkedAtMs: NOW, campaigns: { "tw:one": campaign("tw:one") } } } };
  let trades = 0;
  const walked = {};
  Object.defineProperty(scene, "stationTrades", { configurable: true, get() { trades += 1; return walked; } });
  const port = { runtimeState: scene, tradeWarNoticesEnabled: () => true,
    catalog: { STATIONS: [{ stationID: 60000001, regionID: REGION, regionName: "The Forge", systemID: SYSTEM }] } };
  const none = { flights: {}, actors: {} };

  await stage.run({ port, livingState: none, nowMs: NOW }); // baseline
  scene.factionMarkets.tradeWars.campaigns["tw:two"] = campaign("tw:two");
  trades = 0;
  for (let step = 1; step <= 4; step += 1) await stage.run({ port, livingState: none, nowMs: NOW + step * 15_000 });
  assert.equal(sent.length, 0, "no faction pilot: nothing is made up in Local");
  assert.equal(lines.filter(line => line.includes("tw:two") && line.includes("no faction pilot")).length, 1,
    "the server log says so exactly once");
  assert.equal(trades, 0, `no speaker: the campaign is never trade-walked (walks=${trades})`);

  const speaking = { flights: { f1: { homeFactionID: 500001, currentSystemID: SYSTEM, actorIDs: ["a1"] } },
    actors: { a1: { pilot: { characterID: 101, characterName: "War Herald" }, corporationID: 1000001 } } };
  await stage.run({ port, livingState: speaking, nowMs: NOW + 120_000 });
  assert.equal(sent.length, 1, "the kept change is announced once a pilot can speak it");
  assert.match(sent[0], /opens a trade war/);
});
