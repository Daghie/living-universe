"use strict";
require("./helpers/testEnv")();
const reference = require("./helpers/referenceData").linkWorldData();
// b29 #580 (B-lite): on the real map, two non-friendly empires with armed patrols in one border region at two hourly
// checks open a trade-war campaign WITHOUT the proof hook (EVEJS_TEST_TRADE_WAR unset). Before: nothing could.
const test = require("node:test"), assert = require("node:assert/strict");
const worldData = require("../src/space/worldData");
const employers = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const proof = require("../src/_secondary/factionMarkets/tradeWarProof");
const territory = require("../src/space/npc/ambientTraffic/livingEmpireTerritory");
const { areFriendly } = require("../src/space/npc/governance/factionFriendship");
const stage = require("../src/space/npc/ambientTraffic/livingEconomyPulseStages/21-marketCampaigns");
const borderTension = require("../src/_secondary/factionMarkets/borderTension");
const securityBands = require("../src/space/securityBands");

const skip = reference.available ? false : reference.reason;
const HOUR = 3_600_000, NOW = 100 * 24 * HOUR, TYPE = 34, STATION = 60099777;
const empires = employers.EMPLOYERS.filter(row => !row.pirate);
const empireIDs = new Set(empires.map(row => Number(row.factionID)));
const corpOf = faction => empires.find(row => Number(row.factionID) === faction).corporationID;

function realBorder() {
  const authority = territory.forWorld(worldData);
  const map = borderTension.buildBorders({ systems: worldData.getSolarSystems(), ownerOf: s => territory.owner(s),
    neighbours: id => authority.graph.get(Number(id)), friendly: (a, b) => areFriendly(a, b), isEmpire: id => empireIDs.has(Number(id)),
    isLowsec: id => securityBands.classifySystem(worldData.getSolarSystemByID(Number(id))) === "lowsec" });
  // The first hostile pair with a counting low-sec gate.
  for (const pair of [...map.values()].sort((x, y) => x.a - y.a || x.b - y.b)) {
    if (pair.edges.length === 0) continue;
    const [x, y] = pair.edges.find(([p, q]) => p !== q) || pair.edges[0];
    const regionSystems = new Map();
    for (const [system, regionID] of pair.systems) if (!regionSystems.has(regionID)) regionSystems.set(regionID, system);
    return { map, pair, systemID: x, otherEnd: y, regionID: pair.systems.get(x), regions: [...regionSystems.keys()].sort((p, q) => p - q), regionSystems };
  }
  return { map, pair: null };
}

function fixture(state, border, { armedB = true } = {}) {
  // An enemy bid in every region the zone touches, so whichever war region wins can fill a basket.
  const stationOfRegion = new Map(border.regions.map((regionID, index) => [regionID, STATION + index]));
  const stations = [...stationOfRegion].map(([regionID, stationID]) => ({ stationID, factionID: border.pair.b, solarSystemID: border.regionSystems.get(regionID), regionID }));
  const original = worldData.getStationByID;
  worldData.getStationByID = id => stations.find(row => row.stationID === Number(id)) || original(id);
  state.procurement = { orders: Object.fromEntries(stations.map((row, index) => [`o${index}`, { state: "open", corporationID: corpOf(border.pair.b),
    stationID: row.stationID, typeID: TYPE, remainingQuantity: 1000, price: 5 }])) };
  const flight = (id, faction, system) => [id, { flightID: id, family: "police", homeCorporationID: corpOf(faction), currentSystemID: system,
    actorIDs: [id + "-a"] }];
  const living = { encounters: {}, flights: Object.fromEntries([flight("pa", border.pair.a, border.systemID),
    ...(armedB ? [flight("pb", border.pair.b, border.otherEnd)] : [])]), actors: {} };
  const port = { runtimeState: state, tradeWarsEnabled: () => true, markEconomyMetaDirty: () => {},
    getStationExchange: () => ({ list: () => [], cancel: async () => {} }),
    accountFor: () => ({ cashISK: 1_000_000_000 }),
    getCorporationStockLedger: () => ({ factionResources: { available: () => 0 } }),
    catalog: { STATIONS: stations, getStation: id => stations.find(row => row.stationID === Number(id)) || null } };
  return { port, living, restore: () => { worldData.getStationByID = original; } };
}

// "contested=500001/500002=1;500001/500004=0;..." -> the part after contested=
const contestedOf = line => /contested=(\S+)/.exec(line)?.[1] || "";

async function runTwoChecks(border, options = {}, portExtra = {}) {
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  delete process.env.EVEJS_TEST_TRADE_WAR;
  const logger = require("../src/utils/logger");
  const info = logger.info, lines = [];
  logger.info = line => { lines.push(String(line)); };
  const state = {};
  const f = fixture(state, border, options);
  Object.assign(f.port, portExtra);
  try {
    await stage.run({ port: f.port, livingState: f.living, nowMs: NOW });
    await stage.run({ port: f.port, livingState: f.living, nowMs: NOW + HOUR });
  } finally {
    logger.info = info; f.restore();
    if (saved !== undefined) process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
  return { state, lines, campaigns: Object.values(state.factionMarkets?.tradeWars?.campaigns || {}) };
}

test("#580 the real map: hostile low-sec gates per pair (listed), hostile high-sec gates only counted as skipped", { skip }, t => {
  const border = realBorder();
  for (const pair of border.map.values()) {
    t.diagnostic(`pair ${pair.a}:${pair.b} low-sec gates both ends=${pair.bothEnds} fallback=${pair.fallback} counting gates=${pair.edges.length} regions=${new Set(pair.systems.values()).size} skipped high-sec gates=${pair.highsecEdges.length}`);
    for (const system of pair.systems.keys()) {
      assert.equal(securityBands.classifySystem(worldData.getSolarSystemByID(system)), "lowsec", `counting end ${system} is low-sec`);
    }
    for (const [x, y] of pair.highsecEdges) {
      assert.ok(securityBands.classifySystem(worldData.getSolarSystemByID(x)) !== "lowsec" || securityBands.classifySystem(worldData.getSolarSystemByID(y)) !== "lowsec");
    }
  }
  assert.ok(border.pair, "a hostile pair with a counting low-sec gate");
  assert.ok([...border.map.values()].some(pair => pair.bothEnds > 0), "real both-ends low-sec gates exist");
  assert.ok([...border.map.values()].some(pair => pair.highsecEdges.length > 0), "the real map has hostile high-sec borders (skipped)");
});

test("#580 two empires' armed patrols at a low-sec gate at two checks open a campaign without the proof hook", { skip }, async () => {
  const border = realBorder();
  const run = await runTwoChecks(border);
  assert.equal(run.campaigns.length, 1, run.lines.join("\n"));
  assert.equal(run.campaigns[0].factionID, border.pair.a);
  assert.equal(run.campaigns[0].enemyFactionID, border.pair.b);
  assert.ok(border.regions.includes(run.campaigns[0].regionID));
  assert.deepEqual(run.campaigns[0].basket, [{ typeID: TYPE, mode: "premium" }]);
  const diag = run.lines.filter(line => line.startsWith("[TradeWars] diag"));
  assert.equal(diag.length, 2);
  assert.match(diag[0], /borderTension=0 presence=[1-9]\d* contested=\S+ skippedHighsec=0$/, "first check only notes the tension");
  assert.match(contestedOf(diag[0]), /=[1-9]/, "one gate contested");
  assert.match(diag[1], /borderTension=[1-9]\d* presence=[1-9]\d* contested=\S+ skippedHighsec=0$/);
  assert.match(contestedOf(diag[1]), /=[1-9]/);
  assert.match(diag[1], /engagements=0/, "no real engagement was involved");
  assert.ok(run.lines.some(line => line.startsWith("[TradeWars] opened campaign=")));
});

// Found from the territory table alone (no borderTension code), so this test fails by ASSERTION, not by a missing API,
// on a version that books high-sec gates.
function hostileHighsecGate() {
  const authority = territory.forWorld(worldData);
  const systems = new Map(worldData.getSolarSystems().map(s => [Number(s.solarSystemID), s]));
  const isHigh = id => securityBands.classifySystem(systems.get(id)) === "highsec";
  const ownerOf = id => { const o = Number(territory.owner(systems.get(id))); return empireIDs.has(o) ? o : 0; };
  for (const id of [...systems.keys()].sort((x, y) => x - y)) {
    if (!isHigh(id) || !ownerOf(id)) continue;
    for (const next of authority.graph.get(id) || []) {
      if (next > id && isHigh(next) && ownerOf(next) && ownerOf(next) !== ownerOf(id) && !areFriendly(ownerOf(id), ownerOf(next))) {
        return { a: Math.min(ownerOf(id), ownerOf(next)), b: Math.max(ownerOf(id), ownerOf(next)), x: id, y: next };
      }
    }
  }
  return null;
}

test("#580 OWNER RULE: armed patrols of both empires at a HIGH-SEC border gate open nothing and are counted as skipped", { skip }, async () => {
  const gate = hostileHighsecGate();
  assert.ok(gate, "the real map has a hostile high-sec gate");
  const regionOf = id => worldData.getSolarSystemByID(id).regionID;
  const high = { pair: { a: gate.a, b: gate.b }, systemID: gate.x, otherEnd: gate.y, regionID: regionOf(gate.x), regions: [regionOf(gate.x)],
    regionSystems: new Map([[regionOf(gate.x), gate.x]]) };
  const run = await runTwoChecks(high);
  assert.equal(run.campaigns.length, 0, run.lines.join("\n"));
  assert.match(run.lines.filter(line => line.startsWith("[TradeWars] diag")).at(-1), /borderTension=0 presence=0 contested=\S* skippedHighsec=[1-9]/);
});

test("#580 one side missing, or the setting off: no campaign (the old behaviour)", { skip }, async () => {
  const border = realBorder();
  assert.equal((await runTwoChecks(border, { armedB: false })).campaigns.length, 0, "one side alone");
  const off = await runTwoChecks(border, {}, { tradeWarBorderTensionEnabled: () => false });
  assert.equal(off.campaigns.length, 0, "setting off");
  assert.match(off.lines.filter(line => line.startsWith("[TradeWars] diag")).at(-1), /borderTension=0 presence=0 contested=none skippedHighsec=0$/);
});

// R6 MUST 2: presence that never stops must not give back-to-back wars. 20 sim days of hourly checks with both patrols
// always there: a campaign lasts 7 days, the pair then rests 3 days, so 2 campaigns open in 20 days (3 without the rest).
test("#580 steady presence for 20 sim days: about one war per 10 days per pair, not back to back", { skip, timeout: 300_000 }, async () => {
  const border = realBorder();
  proof._resetForTest();
  const saved = process.env.EVEJS_TEST_TRADE_WAR;
  delete process.env.EVEJS_TEST_TRADE_WAR;
  const logger = require("../src/utils/logger");
  const info = logger.info, lines = [];
  logger.info = line => { lines.push(String(line)); };
  const state = {};
  const f = fixture(state, border);
  try {
    for (let hour = 0; hour <= 20 * 24; hour += 1) await stage.run({ port: f.port, livingState: f.living, nowMs: NOW + hour * HOUR });
  } finally {
    logger.info = info; f.restore();
    if (saved !== undefined) process.env.EVEJS_TEST_TRADE_WAR = saved;
    proof._resetForTest();
  }
  const opened = lines.filter(line => line.startsWith("[TradeWars] opened campaign="));
  const closed = lines.filter(line => line.startsWith("[TradeWars] closed campaign="));
  assert.equal(opened.length, 2, `wars opened in 20 days: ${opened.length} (${(opened.length / 20).toFixed(2)} per day)\n${opened.join("\n")}`);
  assert.equal(closed.length, 2, "both ended by time (7 sim days each) inside the 20 days");
  for (const line of closed) assert.match(line, /reason=TIME/);
});
