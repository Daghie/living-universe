"use strict";

require("./helpers/testEnv")();

// Where a surplus line sells best (regional sales S-4): the region the goods
// sit in, or a seen region whose bid nets more after the haul there and back.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  CARGO_CACHE_MS, SALE_HAUL_ISK_PER_JUMP, SALE_ROUTE_CARGO_M3, SALE_TAX_RATE, createSaleRoute, haulCost,
} = require("../src/_secondary/playerCorporations/market/saleRoute");

const CORP = 90000001;
const COMPRESSED = 90000011; // a compressed ore: 0.044 m3 a unit
const RAW = 90000012; // its raw ore: 0.1 m3 a unit
const UNKNOWN = 90000013; // no volume known
const T0 = 1_000_000_000;

const REGION_HOME = 10000001;
const REGION_B = 10000002;
const REGION_C = 10000003;

// A small map: the home system 30000001, and gates to the others with the
// jumps given. Each system has a security; the route never looks at it.
const SYSTEMS = {
  30000001: { jumps: 0, region: REGION_HOME, security: 0.9, stations: [60000001] },
  30000002: { jumps: 5, region: REGION_B, security: 0.2, stations: [60000002] }, // low-sec, the short way
  30000003: { jumps: 9, region: REGION_B, security: 1.0, stations: [60000003] }, // high-sec, the long way
  30000004: { jumps: 20, region: REGION_C, security: 0.5, stations: [60000004] },
};
const HOME = 60000001;
const STATION_SYSTEM = new Map(Object.entries(SYSTEMS).flatMap(([systemID, system]) => system.stations.map((stationID) => [stationID, Number(systemID)])));
const systemOf = (stationID) => STATION_SYSTEM.get(stationID) || 0;
const regionOf = (stationID) => (SYSTEMS[systemOf(stationID)] || {}).region || 0;
// Jumps from the home system (only walks from home are asked for here).
const systemsWithin = (systemID, radius) => Object.entries(SYSTEMS)
  .filter(([id, system]) => Number(id) !== systemID && system.jumps <= radius)
  .map(([id, system]) => ({ systemID: Number(id), jumps: system.jumps }));

function route({ bids = {}, cargoM3, taxRate, volumes = { [COMPRESSED]: 0.044, [RAW]: 0.1 }, clock = { t: T0 } } = {}) {
  const calls = { cargo: 0 };
  return {
    calls,
    clock,
    route: createSaleRoute({
      board: { best: (corpID, typeID) => (bids[typeID] || []).map(([regionID, price]) => ({ regionID, price, stationID: 0 })) },
      regionOf, systemOf, systemsWithin,
      stationsInSystem: (systemID) => (SYSTEMS[systemID] ? SYSTEMS[systemID].stations.map((stationID) => ({ stationID })) : []),
      volumeOf: (typeID) => volumes[typeID] || 0,
      ...(taxRate !== undefined ? { taxRate: () => taxRate } : {}),
      ...(cargoM3 !== undefined ? { cargoM3: () => { calls.cargo += 1; return cargoM3; } } : {}),
      now: () => clock.t,
    }),
  };
}

test("the haul cost: there and back, per jump, by the unit's share of the cargo", () => {
  assert.equal(SALE_HAUL_ISK_PER_JUMP, 50_000);
  assert.equal(haulCost(5, 0.1, 5_000), (2 * 5 * 50_000 * 0.1) / 5_000);
  assert.equal(haulCost(5, 0.1, 0), haulCost(5, 0.1, SALE_ROUTE_CARGO_M3), "no cargo known: an industrial's hold");
  assert.equal(haulCost(0, 0.1, 5_000), 0);
});

test("compressed ore goes to the region that nets more after the haul", () => {
  // Live prices of the plan: compressed Bistot 3,783 at home, 4,074 elsewhere.
  const { route: r } = route({ bids: { [COMPRESSED]: [[REGION_B, 4_074]] }, cargoM3: 5_000 });
  const homeNet = 3_783 * (1 - SALE_TAX_RATE);
  const choice = r.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet });
  assert.equal(choice.home, false);
  assert.equal(choice.regionID, REGION_B);
  assert.equal(choice.stationID, 60000002);
  assert.equal(choice.jumps, 5);
  assert.equal(choice.bid, 4_074);
  const haul = (2 * 5 * 50_000 * 0.044) / 5_000;
  assert.ok(Math.abs(choice.haulCost - haul) < 1e-9);
  assert.ok(Math.abs(choice.net - (4_074 * 0.92 - haul)) < 1e-9);
  assert.ok(choice.net > homeNet);
});

test("raw ore stays: the haul eats the better bid", () => {
  // Raw ore: 15 ISK at home, 17 elsewhere; 0.1 m3 a unit is 10 ISK of haul.
  const { route: r } = route({ bids: { [RAW]: [[REGION_B, 17]] }, cargoM3: 5_000 });
  const choice = r.choose(CORP, { typeID: RAW, fromStationID: HOME, homeNet: 15 * 0.92 });
  assert.deepEqual(choice, { home: true, net: 15 * 0.92 });
});

test("a tie stays home; a region must net more than nothing", () => {
  const { route: r } = route({ bids: { [COMPRESSED]: [[REGION_B, 1_000]] }, cargoM3: 5_000, taxRate: 0 });
  const haul = (2 * 5 * 50_000 * 0.044) / 5_000;
  assert.equal(r.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 1_000 - haul }).home, true, "equal nets: home");
  assert.equal(r.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 1_000 - haul - 0.01 }).home, false, "a cent more: the run");
  const { route: poor } = route({ bids: { [COMPRESSED]: [[REGION_B, 1]] }, cargoM3: 5_000, taxRate: 0 });
  assert.equal(poor.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0 }).home, true, "nobody buys at home, but the haul costs more than the bid");
});

test("the sale station is the region's closest station by jumps, whatever the security", () => {
  const { route: r } = route();
  assert.deepEqual(r.saleStation(HOME, REGION_B), { stationID: 60000002, jumps: 5 }, "the 0.2 system 5 jumps away, not the 1.0 one at 9");
  assert.deepEqual(r.saleStation(HOME, REGION_HOME), { stationID: HOME, jumps: 0 });
  assert.equal(r.saleStation(HOME, 10000099), null, "a region past the map");
});

test("the better region wins between two; the hold line counts out of a floor sale", () => {
  const { route: r } = route({ bids: { [COMPRESSED]: [[REGION_C, 5_000], [REGION_B, 4_500]] }, cargoM3: 5_000, taxRate: 0 });
  const best = r.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0 });
  assert.equal(best.regionID, REGION_C, "20 jumps cost 17.6 ISK a unit: C still nets more");
  assert.equal(r.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0, holdBelow: 4_800 }).regionID, REGION_C);
  assert.equal(r.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0, holdBelow: 6_000 }).home, true, "no bid reaches the hold line");
  assert.equal(r.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0, holdBelow: 6_000, urgent: true }).regionID, REGION_C, "a floor sale takes any bid");
});

test("a bid in the goods' own region is the home trade, and a type of unknown volume is never hauled", () => {
  const { route: r } = route({ bids: { [COMPRESSED]: [[REGION_HOME, 9_999]], [UNKNOWN]: [[REGION_B, 9_999]] } });
  assert.equal(r.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0 }).home, true);
  assert.equal(r.choose(CORP, { typeID: UNKNOWN, fromStationID: HOME, homeNet: 0 }).home, true);
});

test("the corp's cargo is read at most every ten minutes", () => {
  const w = route({ bids: { [COMPRESSED]: [[REGION_B, 4_074]] }, cargoM3: 2_500 });
  w.route.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0 });
  w.route.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0 });
  assert.equal(w.calls.cargo, 1);
  w.clock.t += CARGO_CACHE_MS;
  const choice = w.route.choose(CORP, { typeID: COMPRESSED, fromStationID: HOME, homeNet: 0 });
  assert.equal(w.calls.cargo, 2);
  assert.ok(Math.abs(choice.haulCost - (2 * 5 * 50_000 * 0.044) / 2_500) < 1e-9, "a smaller hold costs more a unit");
});

test("markets: every other seen region's curve for sale jobs, with the haul from the goods; the home region is left out (V-8)", () => {
  const { route: r } = route({ bids: { [COMPRESSED]: [[REGION_HOME, 5_000], [REGION_B, 4_074], [REGION_C, 4_500]] }, cargoM3: 5_000 });
  const markets = r.markets(CORP, { typeID: COMPRESSED, fromStationID: HOME });
  assert.deepEqual(markets.map((market) => [market.regionID, market.stationID, market.jumps, market.anchor, market.pressure]),
    [[REGION_B, 60000002, 5, 4_074, 0], [REGION_C, 60000004, 20, 4_500, 0]]);
  assert.ok(Math.abs(markets[1].haulCost - (2 * 20 * 50_000 * 0.044) / 5_000) < 1e-9);
  assert.deepEqual(r.markets(CORP, { typeID: UNKNOWN, fromStationID: HOME }), [], "a type of unknown volume is never hauled");
});

test("haulFor: a type's haul over some jumps at the corp's cargo, null with no volume (V-8)", () => {
  const { route: r } = route({ cargoM3: 5_000 });
  assert.ok(Math.abs(r.haulFor(CORP, COMPRESSED, 4) - (2 * 4 * 50_000 * 0.044) / 5_000) < 1e-9);
  assert.equal(r.haulFor(CORP, UNKNOWN, 4), null);
});

test("a region farther than the corp's stance lets sale runs fly is no candidate (V-9)", () => {
  // Region C (20 jumps) bids far more than region B (5 jumps).
  const routeWithin = (jumps) => createSaleRoute({
    board: { best: () => [{ regionID: REGION_C, price: 9_000, stationID: 0 }, { regionID: REGION_B, price: 4_100, stationID: 0 }] },
    regionOf, systemOf, systemsWithin,
    stationsInSystem: (systemID) => (SYSTEMS[systemID] ? SYSTEMS[systemID].stations.map((stationID) => ({ stationID })) : []),
    volumeOf: () => 0.044,
    cargoM3: () => 5_000,
    runJumps: () => jumps,
    now: () => T0,
  });
  const request = { typeID: COMPRESSED, fromStationID: HOME, homeNet: 3_000 };
  assert.equal(routeWithin(30).choose(CORP, request).regionID, REGION_C);
  assert.equal(routeWithin(15).choose(CORP, request).regionID, REGION_B);
  assert.deepEqual(routeWithin(15).markets(CORP, { typeID: COMPRESSED, fromStationID: HOME }).map((market) => market.regionID), [REGION_B]);
});
