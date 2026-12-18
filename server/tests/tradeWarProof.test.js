"use strict";

// TEST-ONLY trade-war proof hook (EVEJS_TEST_TRADE_WAR, b28 lane A): inert unset and in an install; set, the
// trade-war stage books 2 empire-vs-empire engagements for one pair/region at its hourly check, so the normal war
// detection and open rules open a campaign. The booked rows never reach the conflict state.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const proof = require("../src/_secondary/factionMarkets/tradeWarProof");
const campaigns = require("../src/_secondary/factionMarkets/campaigns");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const worldData = require("../src/space/worldData");
const { areFriendly } = require("../src/space/npc/governance/factionFriendship");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-marketCampaigns");

const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = 100 * DAY;
const empires = employers.EMPLOYERS.filter(row => !row.pirate);
const A = empires.slice().sort((x, y) => x.factionID - y.factionID)[0];
const B = empires.slice().sort((x, y) => x.factionID - y.factionID).find(row => !areFriendly(A.factionID, row.factionID));
const REGION = 10000099, SYSTEM = 30009999, OWN_STATION = 60099001, ENEMY_STATION = 60099002, TYPE = 34;
// A normal world: the faction owns a station only at home; the enemy trades only at ITS home.
const REGION_A = 10000097, SYSTEM_A = 30009997, HOME_A = 60099004, REGION_B = 10000098, SYSTEM_B = 30009998, HOME_B = 60099003;

const originalSystemByID = worldData.getSolarSystemByID;
const originalStationByID = worldData.getStationByID;
test.after(() => { worldData.getSolarSystemByID = originalSystemByID; worldData.getStationByID = originalStationByID; });
const FIXTURE_SYSTEMS = { [SYSTEM]: REGION, [SYSTEM_A]: REGION_A, [SYSTEM_B]: REGION_B };
const FIXTURE_STATIONS = { [OWN_STATION]: SYSTEM, [ENEMY_STATION]: SYSTEM, [HOME_A]: SYSTEM_A, [HOME_B]: SYSTEM_B };
worldData.getSolarSystemByID = id => FIXTURE_SYSTEMS[Number(id)]
  ? { solarSystemID: Number(id), regionID: FIXTURE_SYSTEMS[Number(id)] } : originalSystemByID(id);
worldData.getStationByID = id => FIXTURE_STATIONS[Number(id)]
  ? { stationID: Number(id), solarSystemID: FIXTURE_STATIONS[Number(id)], regionID: FIXTURE_SYSTEMS[FIXTURE_STATIONS[Number(id)]] }
  : originalStationByID(id);

function port(state) {
  const stations = [{ stationID: OWN_STATION, factionID: A.factionID, solarSystemID: SYSTEM, regionID: REGION },
    { stationID: ENEMY_STATION, factionID: B.factionID, solarSystemID: SYSTEM, regionID: REGION }];
  const trades = [{ tradeID: "t1", kind: "sell", status: "open", corporationID: B.corporationID, stationID: ENEMY_STATION,
    typeID: TYPE, price: 10, quantity: 100 }];
  return { runtimeState: state, tradeWarsEnabled: () => true, markEconomyMetaDirty: () => {},
    getStationExchange: () => ({ list: () => trades, cancel: async () => {} }),
    accountFor: () => ({ cashISK: 1_000_000_000 }),
    getCorporationStockLedger: () => ({ factionResources: { available: (factionID, typeID, stationID) =>
      factionID === A.factionID && typeID === TYPE && stationID === OWN_STATION ? 500 : 0 } }),
    catalog: { STATIONS: stations, getStation: id => stations.find(row => row.stationID === Number(id)) || null } };
}

test("env: parsed only in a source checkout; a malformed value or an install is refused", () => {
  const warns = [];
  assert.equal(proof.readSpec({ env: { EVEJS_TEST_TRADE_WAR: "auto" }, exists: () => false, warn: line => warns.push(line) }), null);
  assert.match(warns[0], /test-only/);
  assert.deepEqual(proof.readSpec({ env: { EVEJS_TEST_TRADE_WAR: "auto" }, exists: () => true, warn: () => {} }), { auto: true });
  assert.deepEqual(proof.readSpec({ env: { EVEJS_TEST_TRADE_WAR: "500003:500004:10000043" }, exists: () => true, warn: () => {} }),
    { factionID: 500003, enemyFactionID: 500004, regionID: 10000043 });
  for (const bad of ["500003:500004", "500003:500003:1", "a:b:c", "1:2:3:4", "automatic"]) {
    assert.equal(proof.readSpec({ env: { EVEJS_TEST_TRADE_WAR: bad }, exists: () => true, warn: () => {} }), null, bad);
  }
});

test("unset: the stage books nothing and opens nothing (no war in the conflict state)", async () => {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  delete process.env.EVEJS_TEST_TRADE_WAR;
  try {
    const state = {};
    await stage.run({ port: port(state), livingState: { encounters: {}, flights: {} }, nowMs: NOW });
    assert.deepEqual(state.factionMarkets.tradeWars.campaigns, {});
    assert.equal(state.factionMarkets.tradeWars.proof, undefined);
  } finally {
    if (saved !== undefined) process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
});

test("auto: the stage books 2 engagements for an empire pair with a basket; the normal rules open ONE campaign there", async () => {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  process.env.EVEJS_TEST_TRADE_WAR = "auto";
  try {
    const state = {};
    const livingState = { encounters: {}, flights: {} };
    await stage.run({ port: port(state), livingState, nowMs: NOW });
    const opened = Object.values(state.factionMarkets.tradeWars.campaigns);
    assert.equal(opened.length, 1);
    assert.equal(opened[0].factionID, A.factionID);
    assert.equal(opened[0].enemyFactionID, B.factionID);
    assert.equal(opened[0].regionID, REGION);
    assert.deepEqual(opened[0].basket, [{ typeID: TYPE, mode: "undercut", enemyAsk: 10 }]);
    assert.deepEqual(state.factionMarkets.tradeWars.proof,
      { factionID: A.factionID, enemyFactionID: B.factionID, regionID: REGION, systemID: SYSTEM }, "the choice is kept");
    assert.deepEqual(livingState, { encounters: {}, flights: {} }, "the booked rows never reach the conflict state");
    // Next sim hour and 3 days on: the kept war is booked again, so the campaign does not end as WAR_ENDED.
    await stage.run({ port: port(state), livingState, nowMs: NOW + 3 * DAY });
    assert.equal(Object.values(state.factionMarkets.tradeWars.campaigns)[0].status, "open");
  } finally {
    if (saved === undefined) delete process.env.EVEJS_TEST_TRADE_WAR; else process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
});

test("explicit pair: no own station in the region -> one log, nothing booked; switch OFF drops the kept choice", async () => {
  const state = {};
  const tw = campaigns.stateOf(state);
  const logs = [];
  const real = { encounters: { x: 1 }, flights: {} };
  const out = await proof.book({ spec: { factionID: A.factionID, enemyFactionID: B.factionID, regionID: 1 }, state: tw, nowMs: NOW,
    ...real, empires: new Set([A.factionID, B.factionID]), friendly: () => false, corpOf: () => 1,
    stationsOf: () => [{ stationID: OWN_STATION, regionID: REGION, solarSystemID: SYSTEM }], enemyRegions: () => new Set(),
    pickBasket: async () => [], log: line => logs.push(line) });
  assert.deepEqual(out, real);
  assert.equal(logs.length, 1);
  const booked = await proof.book({ spec: { factionID: A.factionID, enemyFactionID: B.factionID, regionID: REGION }, state: tw,
    nowMs: NOW, ...real, empires: new Set(), friendly: () => false, corpOf: id => id + 1,
    stationsOf: () => [{ stationID: OWN_STATION, regionID: REGION, solarSystemID: SYSTEM }], enemyRegions: () => new Set(),
    pickBasket: async () => [] });
  assert.equal(Object.keys(booked.encounters).length, 3, "the real row plus 2 booked");
  assert.equal(booked.flights["tw-proof-attacker"].homeCorporationID, A.factionID + 1);
  assert.equal(campaigns.drop(state), true);
  assert.equal(state.factionMarkets.tradeWars, undefined, "OFF drops the kept war with the trade-war state");
});

// b28 follow-up (TO 3 h run: "waiting (tried 0)" for 1 h 50 min on a fresh world): the empires own stations at home and
// trade at home, so no (own station, enemy trades) region existed and auto never even asked for a basket.
function homeWorld(state) {
  const stations = [{ stationID: HOME_A, factionID: A.factionID, solarSystemID: SYSTEM_A, regionID: REGION_A },
    { stationID: HOME_B, factionID: B.factionID, solarSystemID: SYSTEM_B, regionID: REGION_B }];
  const p = port(state);
  p.catalog = { STATIONS: stations, getStation: id => stations.find(row => row.stationID === Number(id)) || null };
  p.getStationExchange = () => ({ list: () => [], cancel: async () => {} });
  p.getCorporationStockLedger = () => ({ factionResources: { available: () => 0 } });
  // The enemy's open procurement bid at its own home station: a premium line for the faction.
  state.procurement = { orders: { o1: { state: "open", corporationID: B.corporationID, stationID: HOME_B, typeID: TYPE,
    remainingQuantity: 1000, price: 5 } } };
  return p;
}

test("auto on a normal world (own station at home only, enemy trades at its home): a pair is found and ONE campaign opens", async () => {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  process.env.EVEJS_TEST_TRADE_WAR = "auto";
  try {
    const state = {};
    const logs = [];
    const logger = require("../src/utils/logger");
    const info = logger.info;
    logger.info = line => { logs.push(String(line)); };
    try { await stage.run({ port: homeWorld(state), livingState: { encounters: {}, flights: {} }, nowMs: NOW }); }
    finally { logger.info = info; }
    const opened = Object.values(state.factionMarkets.tradeWars.campaigns);
    assert.equal(opened.length, 1, logs.join("\n"));
    assert.equal(opened[0].factionID, A.factionID);
    assert.equal(opened[0].enemyFactionID, B.factionID);
    assert.equal(opened[0].regionID, REGION_B, "the enemy's trading region, where the faction owns no station");
    assert.deepEqual(opened[0].basket, [{ typeID: TYPE, mode: "premium" }]);
    assert.equal(state.factionMarkets.tradeWars.proof.systemID, SYSTEM_B);
  } finally {
    if (saved === undefined) delete process.env.EVEJS_TEST_TRADE_WAR; else process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
});

test("auto: the waiting line reports tried N / candidates M once per sim hour, and a restart does not silence it", async () => {
  const tw = campaigns.stateOf({});
  const logs = [];
  const args = nowMs => ({ spec: { auto: true }, state: tw, nowMs, encounters: {}, flights: {},
    empires: new Set([A.factionID, B.factionID]), friendly: () => false, corpOf: id => id,
    stationsOf: () => [], enemyRegions: id => id === B.factionID ? new Map([[REGION_B, SYSTEM_B], [REGION_A, SYSTEM_A], [REGION, SYSTEM]]) : new Map(),
    pickBasket: async () => [], log: line => logs.push(line) });
  await proof.book(args(NOW));
  assert.equal(logs.length, 1);
  assert.match(logs[0], /waiting \(tried 2 \/ candidates 3\)/, "2 tries (per pair cap) of 3 candidates");
  await proof.book(args(NOW + 20 * 60_000));
  assert.equal(logs.length, 1, "not again within the hour");
  await proof.book(args(NOW + HOUR));
  assert.equal(logs.length, 2, "the next sim hour reports again");
  // A state saved by the old code (a once-ever flag) or loaded after a restart still reports at its next check.
  const old = campaigns.stateOf({});
  old.proofWaitLogged = true;
  logs.length = 0;
  await proof.book({ ...args(NOW + 5 * HOUR), state: old });
  assert.equal(logs.length, 1);
});

test("auto: the first pair cannot use every try; a later pair with a basket is still found", async () => {
  const third = empires.find(row => row.factionID !== A.factionID && row.factionID !== B.factionID && !areFriendly(A.factionID, row.factionID));
  const logs = [];
  const asked = [];
  const out = await proof.book({ spec: { auto: true }, state: campaigns.stateOf({}), nowMs: NOW, encounters: {}, flights: {},
    empires: new Set([A.factionID, B.factionID, third.factionID]), friendly: () => false, corpOf: id => id, stationsOf: () => [],
    enemyRegions: id => new Map(Array.from({ length: 30 }, (_, i) => [10000200 + i + (id === third.factionID ? 100 : 0), 30000100 + i])),
    pickBasket: async (a, b, region) => { asked.push([a, b, region]); return b === third.factionID && a === A.factionID ? [{ typeID: 34, mode: "premium" }] : []; },
    log: line => logs.push(line) });
  assert.ok(asked.length <= proof.MAX_AUTO_TRIES);
  assert.ok(asked.some(([a, b]) => a === A.factionID && b === third.factionID), "the pair after the first was reached");
  assert.ok(Object.keys(out.encounters).length >= 2, "its war was booked: " + logs.join(" | "));
});

// Log-only diagnostic (coordinator, 19 Nov): counts from the real detectWars inputs, once per sim hour.
test("detectWars tally counts the real engagements only (theaters, flights, empire pairs); booked proof rows are left out", () => {
  const fl = faction => ({ faction });
  const flights = { a1: fl(1), a2: fl(1), d1: fl(2), p1: fl(900), d2: fl(2) };
  const engagement = (id, extra) => [id, { kind: "regional_campaign_engagement", resolvedAtMs: NOW - HOUR, targetSystemID: SYSTEM, ...extra }];
  const encounters = Object.fromEntries([
    engagement("e1", { campaignID: "tama_border_pressure", attackerFlightIDs: ["a1", "a2"], defenderFlightIDs: ["d1"] }),
    engagement("e2", { campaignID: "black_rise_supply_war", attackerFlightIDs: ["p1"], defenderFlightIDs: ["d2"] }),
    engagement("e3", { campaignID: "tama_border_pressure", attackerFlightIDs: ["a1"], defenderFlightIDs: ["d2"] }),
    engagement("proof", { attackerFlightIDs: ["tw-proof-attacker"], defenderFlightIDs: ["tw-proof-defender"], tradeWarProof: true }),
    ["old", { kind: "regional_campaign_engagement", resolvedAtMs: NOW - 3 * DAY, attackerFlightIDs: ["a1"], defenderFlightIDs: ["d1"], campaignID: "x" }],
    ["other", { kind: "police_interception", resolvedAtMs: NOW - HOUR, attackerFlightIDs: ["a1"], defenderFlightIDs: ["d1"] }],
  ]);
  const tally = {};
  const wars = campaigns.detectWars({ encounters, flights, factionOf: f => f?.faction || 0, friendly: () => false,
    isEmpire: id => id === 1 || id === 2, regionOfSystem: () => REGION, nowMs: NOW, tally });
  assert.deepEqual(tally, { engagements: 3, theaters: 2, taggedFlights: 5, empirePairs: 2 });
  assert.equal(wars.size, 2, "1:2 and 2:1 in the region");
  // Without a tally the answers are what they were.
  assert.equal(campaigns.detectWars({ encounters, flights, factionOf: f => f?.faction || 0, friendly: () => false,
    isEmpire: id => id === 1 || id === 2, regionOfSystem: () => REGION, nowMs: NOW }).size, 2);
});

test("the stage logs one [TradeWars] diag line per sim hour with the counts", async () => {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  delete process.env.EVEJS_TEST_TRADE_WAR;
  const logger = require("../src/utils/logger");
  const info = logger.info, lines = [];
  logger.info = line => { lines.push(String(line)); };
  try {
    const state = {};
    const livingState = { encounters: {}, flights: {} };
    await stage.run({ port: port(state), livingState, nowMs: NOW });
    await stage.run({ port: port(state), livingState, nowMs: NOW + 10 * 60_000 });
    await stage.run({ port: port(state), livingState, nowMs: NOW + HOUR });
  } finally {
    logger.info = info;
    if (saved !== undefined) process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
  const diag = lines.filter(line => line.startsWith("[TradeWars] diag"));
  assert.equal(diag.length, 2, "once per sim hour, not per run: " + diag.join(" | "));
  assert.match(diag[0], /^\[TradeWars\] diag theaters=0 taggedFlights=0 empirePairs=0 wars=0 engagements=0 borderTension=0 presence=0 contested=/);
});

test("explicit pair: a faction with no station in the region is valid when the enemy trades there (empires own stations at home only)", async () => {
  const tw = campaigns.stateOf({});
  const logs = [];
  const args = (nowMs, enemyRegions) => ({ spec: { factionID: A.factionID, enemyFactionID: B.factionID, regionID: REGION_B }, state: tw,
    nowMs, encounters: {}, flights: {}, empires: new Set(), friendly: () => false, corpOf: id => id,
    stationsOf: () => [{ stationID: HOME_A, regionID: REGION_A, solarSystemID: SYSTEM_A }], enemyRegions, pickBasket: async () => [],
    log: line => logs.push(line) });
  // The enemy has no open order there yet: nothing booked, one line per sim hour (also after a restart).
  assert.deepEqual((await proof.book(args(NOW, () => new Map()))).encounters, {});
  await proof.book(args(NOW + 10 * 60_000, () => new Map()));
  assert.equal(logs.length, 1);
  await proof.book(args(NOW + HOUR, () => new Map()));
  assert.equal(logs.length, 2);
  // Its first open order appears: the war is booked in the enemy's system there.
  const booked = await proof.book(args(NOW + 2 * HOUR, () => new Map([[REGION_B, SYSTEM_B]])));
  assert.equal(Object.keys(booked.encounters).length, 2);
  assert.equal(tw.proof.systemID, SYSTEM_B);
  assert.equal(tw.proof.regionID, REGION_B);
});
