"use strict";

// b33 "proven market switches ON" (owner order 50: owner features default ON once proven; plan b33 Fri 4 Dec, coord go 23 Nov):
// trade wars (livingEconomyTradeWarsEnabled, #580 border tension feeds it) ship ON. The hostile-wing player hunt
// (livingUniverseGankEnabled) ALSO ships ON now (OWNER DECISIONS 2 Dec 2026: gank ALWAYS ON), with the combat probes
// removed: the wing searches with the previous hunt logic and there is no probe layer left to remove. A fresh server has
// NO settings file: every key is its schema default, so these rows read the shipped defaults, not a test override. Low-sec
// common markets are not in dev (no key), so they are not part of this change.

require("./helpers/testEnv")();

const test = require("node:test");
const assert = require("node:assert/strict");

const gates = require("../src/config/subsystemGates");
const schema = require("../src/config/schema/xeve.js");
const campaigns = require("../src/_secondary/factionMarkets/campaigns");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const worldData = require("../src/space/worldData");
const { areFriendly } = require("../src/space/npc/governance/factionFriendship");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-marketCampaigns");
const proof = require("../src/_secondary/factionMarkets/tradeWarProof");
const gankModule = require("../src/space/npc/ambientTraffic/livingModules/gank");

// What a server with no settings file runs: every schema key at its default.
const FRESH = Object.fromEntries(schema.map((entry) => [entry.key, entry.defaultValue]));
// The same server with the hunt switched OFF by its owner.
const GANK_OFF = { ...FRESH, livingUniverseGankEnabled: false };

test("b33 defaults: trade wars and its border tension are ON in the shipped schema and gates (with their chain); the hostile-wing hunt is ON too", () => {
  for (const key of ["livingEconomyTradeWarsEnabled", "livingEconomyTradeWarBorderTensionEnabled"]) {
    assert.equal(FRESH[key], true, `${key} schema default`);
  }
  assert.equal(gates.isEnabled("livingEconomy.tradeWars", FRESH), true, "trade wars: stationTrading and surplus sales are on too");
  assert.equal(gates.isEnabled("livingEconomy.tradeWars", {}), true, "an absent key resolves to the shipped default");
  assert.equal(FRESH.livingUniverseGankEnabled, true, "owner decision 2 Dec 2026: gank default ALWAYS ON");
  assert.equal(gates.isEnabled("livingUniverse.gank", FRESH), true);
  assert.equal(gates.isEnabled("livingUniverse.gank", {}), true);
  assert.equal(FRESH[gankModule.gateKey], true, "the gank module host reads the same key (config[gateKey] === true)");
});

// Owner 9 Dec 2026 12:09-12:11 (order 50): the market lane B widening set and lane C's war notices ship ON; the combat
// sample is a diagnostic and ships OFF (ON only in a measurement run).
const LANE_B_WIDENING = ["livingEconomyTradeWarEconomicTriggerEnabled", "livingEconomyTradeWarColdStartEnabled",
  "livingEconomyTradeWarBasketGrowthEnabled", "livingEconomyTradeWarTwoCampaignsEnabled",
  "livingEconomyTradeWarOrderLanesEnabled", "livingEconomyTradeWarShipsEnabled", "livingEconomyTradeWarPhantomBidFloorEnabled"];
test("b33 lane B widening switches and lane C notices ship ON; the combat sample stays OFF", () => {
  for (const key of [...LANE_B_WIDENING, "livingEconomyTradeWarNoticesEnabled"]) {
    assert.equal(FRESH[key], true, `${key} schema default`);
  }
  assert.equal(FRESH.livingEconomyTradeWarCombatSampleEnabled, false, "diagnostic: off unless a measurement run turns it on");
  assert.equal(gates.isEnabled("livingEconomy.tradeWarNotices", FRESH), true, "notices gate on with trade wars on");
  assert.equal(gates.isEnabled("livingEconomy.tradeWarNotices", {}), true, "an absent key resolves to the shipped default (gate table)");
  assert.equal(gates.isEnabled("livingEconomy.tradeWarCombatSample", {}), false);
  assert.equal(gates.isEnabled("livingEconomy.tradeWarNotices", { ...FRESH, livingEconomyTradeWarsEnabled: false }), false, "notices need trade wars");
});

// Owner order 50 (lane A kinds, owner OK 9 Dec 2026 16:42): gas and PI/salvage surplus listing ship ON, so
// a trade-war ask can be placed for those kinds; the market line (production) stays OFF.
test("b33 lane A gas and PI/salvage surplus switches ship ON; the market production line stays OFF", () => {
  for (const key of ["livingEconomyMarketGasSurplusEnabled", "livingEconomyMarketPiSalvageSurplusEnabled"]) {
    assert.equal(FRESH[key], true, `${key} schema default`);
  }
  assert.equal(gates.isEnabled("livingEconomy.marketGasSurplus", {}), true, "gas surplus gate default (absent key)");
  assert.equal(gates.isEnabled("livingEconomy.marketPiSalvageSurplus", {}), true, "PI/salvage surplus gate default (absent key)");
  assert.equal(gates.isEnabled("livingEconomy.marketGasSurplus", { ...FRESH, livingEconomyMarketGasSurplusEnabled: false }), false, "switch works both ways");
  assert.equal(gates.isEnabled("livingEconomy.marketPiSalvageSurplus", { ...FRESH, livingEconomyFactionSurplusSalesEnabled: false }), false, "needs surplus sales");
  assert.equal(FRESH.livingEconomyMarketProductionEnabled, false, "the market production line stays OFF");
});

// The shipped config/xeve.json overrides schema defaults, so the flip must also be in the LOADED config (the real loader, as the server
// boots): a schema-only flip leaves a shipped tree OFF (RV 9 Dec, branch B).
test("b33 lane A gas and PI/salvage surplus switches are ON in the LOADED config (config/xeve.json), gates open; production line OFF", () => {
  const loaded = require("../src/config");
  for (const key of ["livingEconomyMarketGasSurplusEnabled", "livingEconomyMarketPiSalvageSurplusEnabled"]) {
    assert.equal(loaded[key], true, `${key} in the loaded config`);
  }
  assert.equal(gates.isEnabled("livingEconomy.marketGasSurplus", loaded), true, "gas surplus gate on the loaded config");
  assert.equal(gates.isEnabled("livingEconomy.marketPiSalvageSurplus", loaded), true, "PI/salvage surplus gate on the loaded config");
  assert.equal(loaded.livingEconomyMarketProductionEnabled, false, "the market production line stays OFF in the loaded config");
});

test("b33 the switches work both ways (trade wars off by setting; the hunt off by setting)", () => {
  assert.equal(gates.isEnabled("livingEconomy.tradeWars", { ...FRESH, livingEconomyTradeWarsEnabled: false }), false);
  assert.equal(gates.isEnabled("livingEconomy.tradeWars", { ...FRESH, livingEconomyFactionSurplusSalesEnabled: false }), false, "needs surplus sales");
  assert.equal(gates.isEnabled("livingUniverse.gank", GANK_OFF), false, "an owner who switches it off gets no hunt");
  assert.equal(gankModule.gateKey, "livingUniverseGankEnabled");
});

// ---- the campaign stage with the SHIPPED default: a war opens a campaign (same harness as tradeWarProof.test.js) -------------------------
const HOUR = 3_600_000, DAY = 24 * HOUR, NOW = 100 * DAY;
const empires = employers.EMPLOYERS.filter((row) => !row.pirate);
const A = empires.slice().sort((x, y) => x.factionID - y.factionID)[0];
const B = empires.slice().sort((x, y) => x.factionID - y.factionID).find((row) => !areFriendly(A.factionID, row.factionID));
const REGION = 10000099, SYSTEM = 30009999, OWN_STATION = 60099001, ENEMY_STATION = 60099002, TYPE = 34;
const originalSystemByID = worldData.getSolarSystemByID;
const originalStationByID = worldData.getStationByID;
test.after(() => { worldData.getSolarSystemByID = originalSystemByID; worldData.getStationByID = originalStationByID; });
const FIXTURE_STATIONS = { [OWN_STATION]: SYSTEM, [ENEMY_STATION]: SYSTEM };
worldData.getSolarSystemByID = (id) => (Number(id) === SYSTEM ? { solarSystemID: SYSTEM, regionID: REGION } : originalSystemByID(id));
worldData.getStationByID = (id) => (FIXTURE_STATIONS[Number(id)]
  ? { stationID: Number(id), solarSystemID: SYSTEM, regionID: REGION } : originalStationByID(id));

function port(state, config) {
  const stations = [{ stationID: OWN_STATION, factionID: A.factionID, solarSystemID: SYSTEM, regionID: REGION },
    { stationID: ENEMY_STATION, factionID: B.factionID, solarSystemID: SYSTEM, regionID: REGION }];
  const trades = [{ tradeID: "t1", kind: "sell", status: "open", corporationID: B.corporationID, stationID: ENEMY_STATION,
    typeID: TYPE, price: 10, quantity: 100 }];
  return { runtimeState: state, tradeWarsEnabled: () => gates.isEnabled("livingEconomy.tradeWars", config), markEconomyMetaDirty: () => {},
    getStationExchange: () => ({ list: () => trades, cancel: async () => {} }),
    accountFor: () => ({ cashISK: 1_000_000_000 }),
    getCorporationStockLedger: () => ({ factionResources: { available: (factionID, typeID, stationID) =>
      factionID === A.factionID && typeID === TYPE && stationID === OWN_STATION ? 500 : 0 } }),
    catalog: { STATIONS: stations, getStation: (id) => stations.find((row) => row.stationID === Number(id)) || null } };
}

async function runStageWithProofWar(config) {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  process.env.EVEJS_TEST_TRADE_WAR = "auto";
  try {
    const state = {};
    await stage.run({ port: port(state, config), livingState: { encounters: {}, flights: {} }, nowMs: NOW });
    return state;
  } finally {
    if (saved === undefined) delete process.env.EVEJS_TEST_TRADE_WAR; else process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
}

test("b33 trade wars on a fresh server: the stage opens ONE campaign for a war, with no setting changed; switched off it opens nothing", async () => {
  const on = await runStageWithProofWar(FRESH);
  const opened = Object.values((on.factionMarkets && on.factionMarkets.tradeWars && on.factionMarkets.tradeWars.campaigns) || {});
  assert.equal(opened.length, 1, "one campaign");
  assert.equal(opened[0].factionID, A.factionID);
  assert.equal(opened[0].enemyFactionID, B.factionID);
  const off = await runStageWithProofWar({ ...FRESH, livingEconomyTradeWarsEnabled: false });
  assert.equal(off.factionMarkets && off.factionMarkets.tradeWars, undefined, "off: no trade-war state, no campaign");
  assert.equal(typeof campaigns.createTradeWars, "function");
});

// ---- restart rows: the shipped default must not lose or double work across a server restart --------------------------------------------
test("b33 trade wars restart: a saved open campaign survives the next run and is never opened twice (next hour, then 3 days on)", async () => {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  process.env.EVEJS_TEST_TRADE_WAR = "auto";
  try {
    const state = {};
    const livingState = { encounters: {}, flights: {} };
    await stage.run({ port: port(state, FRESH), livingState, nowMs: NOW });
    const first = Object.values(state.factionMarkets.tradeWars.campaigns);
    assert.equal(first.length, 1);
    const id = Object.keys(state.factionMarkets.tradeWars.campaigns)[0];
    const saveAndLoad = JSON.parse(JSON.stringify(state)); // what a restart reads back
    proof._resetForTest(); // a new process
    await stage.run({ port: port(saveAndLoad, FRESH), livingState, nowMs: NOW + HOUR + 1000 });
    await stage.run({ port: port(saveAndLoad, FRESH), livingState, nowMs: NOW + 3 * DAY });
    const after = saveAndLoad.factionMarkets.tradeWars.campaigns;
    assert.equal(Object.keys(after).length, 1, "still exactly one campaign");
    assert.ok(after[id], "the saved campaign (same id) is the one that continues");
    assert.equal(after[id].status, "open");
  } finally {
    if (saved === undefined) delete process.env.EVEJS_TEST_TRADE_WAR; else process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
});

// Hunt: the live set is rebuilt from the saved ops (gankRuntime.js: "a restart keeps saved ops"). Same
// wiring-free runtime as gankRuntime.test.js, with the SHIPPED default settings, restarted in the hidden
// phase, then searching with the previous logic (no probes) and committing on a sighting.
const { createGankRuntime } = require("../src/_secondary/livingGank/gankRuntime");
const { settingsFromConfig } = require("../src/_secondary/livingGank/gankRules");

test("b33 hunt restart: an op saved in its hidden phase continues in a NEW runtime on the shipped default (search, then sighting)", () => {
  const MIN = 60_000;
  const flight = { flightID: "w" };
  const player = { characterID: 7, shipID: 70, systemID: 100, present: true, docked: false, cloaked: false, capsule: false,
    position: { x: 0, y: 0, z: 0 }, bubbleID: "b1", warping: false };
  const calls = { scans: 0, engage: 0 };
  const settings = settingsFromConfig({ livingUniverseGankRollDebounceMinutes: 0 });
  const make = (state, theFlight) => createGankRuntime({
    settings: () => settings, enabled: () => gates.isEnabled("livingUniverse.gank", FRESH), rng: () => 0, band: () => "low",
    player: (id) => (id === 7 ? player : null), wings: () => [{ flight: theFlight }], allFlights: () => [theFlight],
    stateKey: () => state, claim: () => true, release: () => {}, mark: () => {}, log: () => {},
    scan: () => { calls.scans += 1; return [{ anchorID: 11, position: { x: 1000, y: 0, z: 0 }, kind: "asteroidBelt" }]; },
    moveTo: () => true, wingAt: () => true, sighted: () => true,
    engage: () => { calls.engage += 1; }, disengage: () => {}, engaging: () => true, allowPod: () => {},
  });
  const first = make({}, flight);
  first.checkPlayer({ characterID: 7 }, 0);
  const before = flight.gankOp;
  assert.ok(before, "an op was rolled on the shipped chances");
  assert.equal(before.phase, "hidden");
  // restart: only what a save holds - the flight as JSON - reaches a NEW runtime on a new state object
  const loaded = JSON.parse(JSON.stringify(flight));
  assert.notEqual(loaded, flight);
  assert.deepEqual(loaded.gankOp, before, "the saved op round-trips whole (phase, timers, target)");
  const second = make({}, loaded);
  second.tick(5 * MIN);
  assert.equal(loaded.gankOp.phase, "hidden", "adopted, not restarted");
  assert.equal(loaded.gankOp.searchStartsAtMs, before.searchStartsAtMs, "same schedule as before the restart");
  second.tick(10 * MIN);
  assert.equal(loaded.gankOp.phase, "searching", "the previous hunt scan ran; no probe ran");
  assert.equal(calls.scans, 1);
  second.tick(10 * MIN + 1000);
  assert.equal(loaded.gankOp.phase, "engaging", "sighted and committed");
  assert.equal(calls.engage, 1, "engaged once");
  assert.equal(second.describe().live, 1);
});

test("b33 hunt switched off (config false) ends a running op", () => {
  const flight = { flightID: "w" };
  const player = { characterID: 7, shipID: 70, systemID: 100, present: true, docked: false, cloaked: false, capsule: false,
    position: { x: 0, y: 0, z: 0 }, bubbleID: "b1", warping: false };
  let config = FRESH;
  const settings = settingsFromConfig({ livingUniverseGankRollDebounceMinutes: 0 });
  const runtime = createGankRuntime({
    settings: () => settings, enabled: () => gates.isEnabled("livingUniverse.gank", config), rng: () => 0, band: () => "low",
    player: (id) => (id === 7 ? player : null), wings: () => [{ flight }], allFlights: () => [flight], stateKey: () => ({}),
    claim: () => true, release: () => {}, mark: () => {}, log: () => {},
    scan: () => [{ anchorID: 11, position: { x: 1000, y: 0, z: 0 }, kind: "asteroidBelt" }],
    moveTo: () => true, wingAt: () => true, sighted: () => false,
    engage: () => {}, disengage: () => {}, engaging: () => true, allowPod: () => {},
  });
  runtime.checkPlayer({ characterID: 7 }, 0);
  assert.ok(flight.gankOp);
  config = GANK_OFF;
  runtime.cleanup(1000);
  assert.equal(flight.gankOp, undefined, "the op is gone");
  assert.equal(runtime.active.size, 0);
});
