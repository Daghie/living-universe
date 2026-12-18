"use strict";
// b23 C2 F13: GET /market carries phantomBids.follow, built by a real phantom scheduler (the b22 R2 lesson:
// a runtime test alone missed a Monitor drop, so this goes through the HTTP route).
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("path");
const service = require("../../server/src/_secondary/luMonitor/server");
const { handleRequest, setBridgeTokenForTest, invalidateMarketCache } = service.__testing;
const { makeUniverse, makeStations, makeDaemon, makeMemoryRepo } = require("../../server/tests/helpers/phantomBidsFixture");

const base = path.join(__dirname, "../../server/src/_secondary/phantomBids");
const { normalizePolicy } = require(path.join(base, "policy"));
const { createPhantomState } = require(path.join(base, "state"));
const { createBudgetLedger } = require(path.join(base, "budgets"));
const { createUniverse } = require(path.join(base, "universe"));
const { createScheduler } = require(path.join(base, "scheduler"));
const { buildPhantomBlock } = require(path.join(base, "snapshot"));
const { readFollowConfig } = require(path.join(base, "follow"));

const TOKEN = "f".repeat(64);
const T0 = 100 * 86_400_000;
const silent = { info() {}, warn() {}, err() {}, debug() {} };

async function phantomBlock(followOn) {
  const policy = normalizePolicy({ enabled: true, maxRollsPerTick: 50, rollSpacingMs: 0, cohortCount: 1, cohortStaggerMs: 1_000,
    pActive: { high: 1, low: 1, null: 1 }, follow: readFollowConfig({ phantomBidsPriceFollowEnabled: followOn, phantomBidsFollowMinDepthIsk: 0 }) });
  const state = createPhantomState({ repo: makeMemoryRepo() });
  const ledger = createBudgetLedger({ policy, state });
  const daemon = makeDaemon();
  const universe = createUniverse(makeUniverse());
  const stations = makeStations(7);
  const scheduler = createScheduler({ sleep: async () => {}, policy, state, ledger, daemon, log: silent, universe, stations,
    localRangeIDsFor: () => new Set(), newSalt: () => "ab".repeat(16) });
  await scheduler.initialize(T0);
  await scheduler.tick(T0 + 1_000);
  const [stationID, entry] = [...daemon.rowsByStation.entries()][0];
  const regionID = stations.find((s) => s.stationID === stationID).regionID;
  const row = entry.rows[0];
  daemon.best.set(`${regionID}:${row.type_id}`, { bid: row.price });
  scheduler.noteOrderWrite("PlaceOrder", { bid: true, price: row.price, quantity: 1e6, source: "player" }, { region_id: regionID, type_id: row.type_id });
  await scheduler.tick(T0 + 6_000);
  return buildPhantomBlock({ scheduler, ledger, state, policy, universe, nowMs: T0 + 6_000 });
}

function get(seams, url) {
  return new Promise((resolve) => {
    const response = {
      writeHead(code) { this.code = code; },
      end(body) { resolve({ code: this.code, body: JSON.parse(body.toString("utf8")) }); },
    };
    handleRequest(seams, { method: "GET", url, headers: { authorization: `Bearer ${TOKEN}` } }, response);
  });
}

function seamsWith(block) {
  return { config: {}, livingEconomy: { getMarketSnapshot: (options) => ({ running: true, nowMs: options.nowMs, sources: {},
    snapshot: { schemaVersion: 3, asOfMs: 1, summary: {}, items: [], limits: {}, completeFitDepth: {}, stations: [],
      concentration: { factions: [] }, phantomBids: block } }) } };
}

test("F13: GET /market carries phantomBids.follow with the live counters", async () => {
  setBridgeTokenForTest(TOKEN);
  invalidateMarketCache();
  const answer = await get(seamsWith(await phantomBlock(true)), "/market?factionID=500001");
  assert.equal(answer.code, 200);
  const follow = answer.body.market.phantomBids.follow;
  for (const key of ["enabled", "dirty", "dirtyDropped", "callsToday", "rowsCapped", "rowsWithdrawn", "refusedUpdating", "lastCheckAtMs", "errors"]) {
    assert.ok(key in follow, `follow.${key} reaches the panel`);
  }
  assert.equal(follow.enabled, true);
  assert.ok(follow.rowsCapped >= 1, "a capped row is counted");
  assert.ok(follow.callsToday >= 1);
});

test("F11/F13: with the switch off the follow block says only enabled: false", async () => {
  setBridgeTokenForTest(TOKEN);
  invalidateMarketCache();
  const answer = await get(seamsWith(await phantomBlock(false)), "/market");
  assert.deepEqual(answer.body.market.phantomBids.follow, { enabled: false });
});
