"use strict";

require("./helpers/testEnv")();

// Scout trips (regional sales, S-3): unsold surplus worth a look sends one
// member, an explorer first, to the closest station of the nearest region the
// corp does not see; landing there marks the region seen and reads its bids;
// a region with no bid for the unsold types cools down for a week.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  SCOUT_COOLDOWN_MS, SCOUT_MAX_JUMPS, SCOUT_MIN_VALUE, SCOUT_NOT_EXPLORER_COST, createScoutWork, iskWords, registerScoutWork,
} = require("../src/_secondary/playerCorporations/market/scoutWork");
const { createMarketSight } = require("../src/_secondary/playerCorporations/market/marketSight");
const { createWorkQueue } = require("../src/_secondary/playerCorporations/jobs/workQueue");
const { createMemberLedger } = require("../src/_secondary/playerCorporations/members/memberLedger");
const { createWorkTrips } = require("../src/_secondary/playerCorporations/members/workTrips");

const CORP = 90000001;
const EXPLORER = 90000002;
const MINER = 90000003;
const ORE = 90000004; // an unsold type
const PART = 90000005; // another
const HAULER = 90000006;
const T0 = 1_000_000_000;

const REGION_A = 10000001; // the HQ's
const REGION_B = 10000002;
const REGION_C = 10000003;
const REGION_D = 10000004; // past SCOUT_MAX_JUMPS

// Systems on a line, by jumps from the HQ system 30000001. Region B's closest
// system holds two stations (the lower ID is its closest station).
const SYSTEMS = {
  30000001: { jumps: 0, region: REGION_A, stations: [60000001] },
  30000002: { jumps: 2, region: REGION_A, stations: [60000002] },
  30000003: { jumps: 3, region: REGION_B, stations: [60000032, 60000031] },
  30000004: { jumps: 5, region: REGION_B, stations: [60000004] },
  30000005: { jumps: 6, region: REGION_C, stations: [] },
  30000006: { jumps: 8, region: REGION_C, stations: [60000006] },
  30000007: { jumps: SCOUT_MAX_JUMPS + 1, region: REGION_D, stations: [60000007] },
};
const HQ = 60000001;
const STATION_SYSTEM = new Map(Object.entries(SYSTEMS).flatMap(([systemID, system]) => system.stations.map((stationID) => [stationID, Number(systemID)])));
const systemOf = (stationID) => STATION_SYSTEM.get(stationID) || 0;
const regionOf = (stationID) => (SYSTEMS[systemOf(stationID)] || {}).region || 0;
const jumpsOf = (systemID) => SYSTEMS[systemID].jumps;
const systemsWithin = (systemID, radius) => Object.keys(SYSTEMS).map(Number)
  .filter((id) => id !== systemID && Math.abs(jumpsOf(id) - jumpsOf(systemID)) <= radius)
  .map((id) => ({ systemID: id, jumps: Math.abs(jumpsOf(id) - jumpsOf(systemID)) }));
const jumpsBetween = (from, to) => (systemOf(from) && systemOf(to) ? Math.abs(jumpsOf(systemOf(from)) - jumpsOf(systemOf(to))) : null);

// Lets the refreshes started without waiting run.
const settle = () => new Promise((resolve) => setImmediate(resolve));

function memRepo() {
  const rows = {};
  return {
    rows,
    read: (table, path) => {
      if (rows[path] !== undefined) return { success: true, data: JSON.parse(JSON.stringify(rows[path])) };
      const data = {};
      for (const [key, value] of Object.entries(rows)) if (key.startsWith(`${path}/`)) data[key.slice(path.length + 1)] = JSON.parse(JSON.stringify(value));
      return { success: true, data };
    },
    write: (table, path, value) => {
      rows[path] = JSON.parse(JSON.stringify(value));
      return { success: true };
    },
    remove: (table, path) => {
      delete rows[path];
      return { success: true };
    },
  };
}

// A price board that reads every seen region on refresh: bids
// { [typeID]: [regionID | { regionID, price }] } (price 100 by default).
function fakeBoard(sight, bids = {}) {
  const read = new Set(); // `${regionID}:${typeID}`
  const calls = [];
  return {
    calls,
    bids,
    refresh: async (corpID, typeIDs) => {
      calls.push([...typeIDs]);
      for (const typeID of typeIDs) for (const regionID of sight.seenRegions(corpID)) read.add(`${regionID}:${typeID}`);
      return typeIDs.length;
    },
    checked: (corpID, typeID) => sight.seenRegions(corpID).every((regionID) => read.has(`${regionID}:${typeID}`)),
    best: (corpID, typeID) => (bids[typeID] || []).map((bid) => (typeof bid === "object" ? bid : { regionID: bid, price: 100 }))
      .filter((bid) => read.has(`${bid.regionID}:${typeID}`))
      .map((bid) => ({ regionID: bid.regionID, stationID: 0, price: bid.price, quantity: bid.quantity || 1_000_000 })),
  };
}

// members: { [id]: { career, base } }; unsold: [{ typeID, quantity }] at
// 1,000,000 ISK a unit.
// anchors: { [typeID]: ISK | null } (1,000,000 by default); tax: the sales tax;
// haul: ISK per unit and jump, or null (unknown volume).
function world({ members = {}, unsold = [{ typeID: ORE, quantity: 25 }], bids = {}, anchors = {}, tax = 0, haul = 0, unitNet = null } = {}) {
  const repo = memRepo();
  const clock = { t: T0 };
  const now = () => clock.t;
  const sight = createMarketSight({ repo, now });
  sight.see(CORP, REGION_A); // the HQ's region, seen by the members based there
  const board = fakeBoard(sight, bids);
  const rows = new Map(Object.entries(members).map(([id, spec]) => [Number(id), {
    memberID: Number(id), career: spec.career, base: spec.base, stationID: spec.base, docked: true,
  }]));
  const ledger = createMemberLedger({ repo, now });
  const queue = createWorkQueue({
    repo, ledger, now,
    members: () => [...rows.values()].map((row) => ({ memberID: row.memberID, career: row.career, docked: row.docked, homeStationID: row.stationID, skills: {} })),
  });
  const workTrips = createWorkTrips({
    repo, ledger, now,
    startMove: (characterID, target) => {
      const row = rows.get(characterID);
      row.docked = false;
      row.to = target ? target.stationID : row.base;
      return { success: true };
    },
    whereIs: (characterID) => {
      const row = rows.get(characterID);
      return row ? { docked: row.docked, stationID: row.stationID } : null;
    },
    jumpsBetween,
    systemOf,
    // As the runtime: landing at a trip's stop sees its region.
    onArrive: (corpID, memberID, stationID) => sight.see(corpID, regionOf(stationID)),
  });
  const state = { unsold: unsold.map((line) => ({ ...line })) };
  const haulCalls = [];
  const scouts = createScoutWork({
    sight, board, workTrips, repo, now,
    ...(unitNet ? { unitNet } : {}),
    unsold: () => state.unsold,
    // The anchor estimate (null: none known).
    anchorOf: (corpID, typeID) => (anchors[typeID] !== undefined ? anchors[typeID] : 1_000_000),
    taxRate: () => tax,
    haulFor: (corpID, typeID, jumps) => {
      haulCalls.push([typeID, jumps]);
      return haul === null ? null : haul * jumps;
    },
    hqStationOf: (corpID) => (corpID === CORP ? HQ : 0),
    regionOf, systemOf, systemsWithin,
    stationsInSystem: (systemID) => (SYSTEMS[systemID] ? SYSTEMS[systemID].stations.map((stationID) => ({ stationID })) : []),
    jumpsBetween,
    baseStationOf: (corpID, member) => (rows.get(member.memberID) || {}).base || 0,
    regionName: (regionID) => ({ [REGION_B]: "Region B", [REGION_C]: "Region C", [REGION_D]: "Region D" }[regionID] || `region ${regionID}`),
  });
  const producer = registerScoutWork(queue, scouts);
  const land = (memberID) => {
    const row = rows.get(memberID);
    row.stationID = row.to;
    row.docked = true;
  };
  const scoutOrders = () => queue.describe(CORP).orders.filter((order) => order.type === "scout");
  return { repo, clock, sight, board, rows, queue, workTrips, scouts, producer, state, land, scoutOrders, haulCalls };
}

test("no scout order while the next batch is worth less than the minimum on a fresh curve", async () => {
  // 1,000,000 ISK anchor: 20 units net 19.9M on the curve, 21 net 20.9M.
  const w = world({ unsold: [{ typeID: ORE, quantity: 20 }] });
  assert.equal(SCOUT_MIN_VALUE, 20_000_000);
  assert.deepEqual(w.scouts.orders(CORP), [], "under 20M ISK: no scout");
  w.state.unsold[0].quantity = 21;
  assert.equal(w.scouts.orders(CORP).length, 1, "over the minimum a scout goes");
  w.state.unsold = [];
  assert.deepEqual(w.scouts.orders(CORP), [], "nothing unsold, no scout");
});

test("a type with no anchor estimate is worth nothing: no scout for goods nobody trades", async () => {
  const w = world({ unsold: [{ typeID: ORE, quantity: 100_000 }], anchors: { [ORE]: null } });
  assert.deepEqual(w.scouts.orders(CORP), []);
});

test("the batch is valued along the curve, not units times the anchor", async () => {
  // 2,000 units at 1M ISK: 2B at the anchor, 1.43B along the curve (depth 1B ISK).
  const w = world({ unsold: [{ typeID: ORE, quantity: 2000 }] });
  assert.equal(w.scouts.orders(CORP)[0].reason, "scout Region B for buyers (1 unsold line, 1.4B ISK)");
});

test("tax comes off the fresh curve's revenue", async () => {
  const w = world({ unsold: [{ typeID: ORE, quantity: 25 }], tax: 0.2 }); // 24.7M, 19.8M after tax
  assert.deepEqual(w.scouts.orders(CORP), []);
});

test("the haul there and back is priced at the target region's jumps, and an unknown haul values the line at nothing", async () => {
  const w = world({ unsold: [{ typeID: ORE, quantity: 25 }], haul: 100_000 }); // Region B is 3 jumps: 7.5M off 24.7M
  assert.deepEqual(w.scouts.orders(CORP), []);
  assert.deepEqual(w.haulCalls, [[ORE, 3]]);
  const unknown = world({ unsold: [{ typeID: ORE, quantity: 25 }], haul: null });
  assert.deepEqual(unknown.scouts.orders(CORP), []);
});

test("a line's unit cost comes off what a fresh region would pay: only profit counts", async () => {
  const w = world({ unsold: [{ typeID: ORE, quantity: 25, unitCost: 400_000 }] }); // 24.7M less 10M
  assert.deepEqual(w.scouts.orders(CORP), []);
  w.state.unsold[0].unitCost = 100_000; // 24.7M less 2.5M
  assert.equal(w.scouts.orders(CORP).length, 1);
});

test("realMarket.averageSeen: the last 30-day average read, never the catalog price", async () => {
  const { createRealMarket } = require("../src/_secondary/playerCorporations/market/realMarket");
  const history = { [ORE]: [{ day: "2026-11-01", avg_price: 90, low_price: 80 }, { day: "2026-11-02", avg_price: 110, low_price: 100 }] };
  const market = createRealMarket({
    marketDaemon: { call: async (method, params) => (method === "GetHistory" ? { rows: history[params.type_id] || [] } : null) },
    topology: {},
    getStationByID: () => null,
    catalogPrice: () => 7_500,
  });
  assert.equal(market.averageSeen(ORE), null, "not read yet: nothing, and a read starts");
  assert.equal(market.averageSeen(PART), null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(market.averageSeen(ORE), 100);
  assert.equal(market.averageSeen(PART), null, "no history: null, not the catalog's 7,500");
  assert.equal(market.estimate(PART), 7_500, "estimate keeps its catalog fallback for other uses");
});

test("realMarket.averageSeen with the daemon down: asked once, not on every call", async () => {
  const { createRealMarket } = require("../src/_secondary/playerCorporations/market/realMarket");
  let asked = 0;
  const market = createRealMarket({
    marketDaemon: { call: async () => { asked += 1; return null; } },
    topology: {},
    getStationByID: () => null,
    now: () => T0,
  });
  assert.equal(market.averageSeen(ORE), null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(market.averageSeen(ORE), null);
  assert.equal(market.averageSeen(ORE), null);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(asked, 1);
});

test("the nearest unseen region is chosen, with its closest station to the HQ as the stop", () => {
  const w = world({ unsold: [{ typeID: ORE, quantity: 30 }, { typeID: PART, quantity: 15 }] });
  const [order] = w.scouts.orders(CORP);
  assert.equal(order.orderID, `scout:${REGION_B}`);
  assert.equal(order.type, "scout");
  assert.equal(order.priority, "low");
  assert.deepEqual(order.payload, { regionID: REGION_B, stationID: 60000031, jumps: 3, wants: { [ORE]: 0, [PART]: 0 }, units: { [ORE]: 30, [PART]: 15 } });
  assert.equal(order.label, "Scout Region B");
  assert.equal(order.reason, "scout Region B for buyers (2 unsold lines, 45M ISK)");
  assert.deepEqual(w.scouts.regionsNear(HQ).map((entry) => [entry.regionID, entry.stationID, entry.jumps]),
    [[REGION_B, 60000031, 3], [REGION_C, 60000006, 8]], "the HQ's own region and one past SCOUT_MAX_JUMPS are left out; C's nearest system has no station");
});

test("seen and cooled-down regions are skipped; none left within range: no order", async () => {
  const w = world();
  w.sight.see(CORP, REGION_B);
  const [order] = w.scouts.orders(CORP);
  assert.equal(order.payload.regionID, REGION_C, "B is seen: C, the next nearest");
  // C scouted with no bid for the unsold types: cooled by the next pass.
  w.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_C, wants: { [ORE]: 0 } }, { stationID: 60000006 });
  await settle();
  assert.deepEqual(w.scouts.orders(CORP), [], "B and C are seen now");
  assert.equal(w.scouts.cooling(CORP, REGION_C), true);
  w.clock.t = T0 + 25 * 60 * 60 * 1000; // a day on: B and C are no longer seen
  assert.equal(w.sight.isSeen(CORP, REGION_C), false);
  assert.equal(w.scouts.orders(CORP)[0].payload.regionID, REGION_B, "B is unseen again; C is still cooling");
  w.sight.see(CORP, REGION_B);
  assert.deepEqual(w.scouts.orders(CORP), [], "D is past SCOUT_MAX_JUMPS: nothing left to scout");
  w.clock.t = T0 + SCOUT_COOLDOWN_MS + 1;
  assert.equal(w.scouts.cooling(CORP, REGION_C), false);
  assert.equal(w.scouts.orders(CORP)[0].payload.regionID, REGION_B, "a week on, B (not seen now) and C may be scouted again");
});

test("one scout at a time: nothing new is published while a scout trip is under way", async () => {
  const w = world({ members: { [EXPLORER]: { career: "explorer", base: HQ } } });
  await w.producer.tick(CORP);
  assert.deepEqual(w.scoutOrders().map((order) => order.orderID), [`scout:${REGION_B}`], "B and C are unseen, one order only");
  const pass = await w.queue.dispatch(CORP);
  assert.equal(pass.assigned.length, 1);
  assert.equal(w.workTrips.tripOf(CORP, EXPLORER).toStationID, 60000031);
  w.sight.see(CORP, REGION_B); // a member elsewhere happens to see B meanwhile
  await w.producer.tick(CORP);
  assert.deepEqual(w.scoutOrders().map((order) => [order.orderID, order.state]), [[`scout:${REGION_B}`, "assigned"]], "no order for C while the scout is out");
});

test("an explorer is preferred over a closer member of another career", async () => {
  assert.ok(SCOUT_NOT_EXPLORER_COST > SCOUT_MAX_JUMPS);
  const w = world({ members: { [MINER]: { career: "miner", base: 60000002 }, [EXPLORER]: { career: "explorer", base: HQ } } });
  const order = w.scouts.orders(CORP)[0];
  const miner = w.scouts.fit(CORP, order, { memberID: MINER, career: "miner" });
  const explorer = w.scouts.fit(CORP, order, { memberID: EXPLORER, career: "explorer" });
  assert.equal(miner.cost, 1 + SCOUT_NOT_EXPLORER_COST);
  assert.equal(explorer.cost, 3);
  await w.producer.tick(CORP);
  await w.queue.dispatch(CORP);
  assert.ok(w.workTrips.tripOf(CORP, EXPLORER), "the explorer flies");
  assert.equal(w.workTrips.tripOf(CORP, MINER), null);
});

test("with no explorer, any free member scouts, the closest first", async () => {
  const w = world({ members: { [MINER]: { career: "miner", base: 60000002 }, [HAULER]: { career: "industrialist", base: HQ } } });
  await w.producer.tick(CORP);
  await w.queue.dispatch(CORP);
  assert.ok(w.workTrips.tripOf(CORP, MINER), "the miner, one jump from B's closest station");
});

test("landing marks the region seen and reads its bids for the unsold types at once; home ends the order", async () => {
  const w = world({ members: { [EXPLORER]: { career: "explorer", base: HQ } }, unsold: [{ typeID: ORE, quantity: 30 }, { typeID: PART, quantity: 100_000 }], bids: { [PART]: [REGION_B] } });
  await w.producer.tick(CORP);
  await w.queue.dispatch(CORP);
  await w.workTrips.tick(CORP);
  assert.equal(w.sight.isSeen(CORP, REGION_B), false, "still flying");
  w.land(EXPLORER);
  await w.workTrips.tick(CORP);
  assert.equal(w.sight.isSeen(CORP, REGION_B), true, "seen on arrival");
  assert.deepEqual(w.board.calls, [[ORE, PART]], "the board was asked for the unsold types at once");
  assert.equal(w.workTrips.tripOf(CORP, EXPLORER).stage, "home", "the trip did not wait for the board");
  await settle();
  await w.producer.tick(CORP);
  assert.equal(w.scouts.cooling(CORP, REGION_B), false, "B buys one of them: no cooldown");
  assert.equal(w.repo.rows[`/scoutCooldown/${CORP}`], undefined, "judged and let go");
  w.land(EXPLORER);
  await w.workTrips.tick(CORP);
  await w.queue.dispatch(CORP);
  assert.equal(w.workTrips.tripOf(CORP, EXPLORER), null);
  await w.producer.tick(CORP);
  assert.deepEqual(w.scoutOrders().map((order) => order.orderID), [`scout:${REGION_C}`], "the B order closed; C is next");
});

test("a scouted region with no bid for any unsold type cools down for a week, saved per corp", async () => {
  const w = world({ members: { [EXPLORER]: { career: "explorer", base: HQ } }, bids: { [PART]: [REGION_C] } });
  await w.producer.tick(CORP);
  await w.queue.dispatch(CORP);
  w.land(EXPLORER);
  await w.workTrips.tick(CORP);
  assert.deepEqual(w.repo.rows[`/scoutCooldown/${CORP}`], { [REGION_B]: { scoutedAtMs: T0, wants: { [ORE]: 0 }, units: { [ORE]: 25 }, jumps: 3 } }, "saved as scouted, to judge");
  await settle();
  w.clock.t = T0 + 1000;
  await w.producer.tick(CORP);
  assert.equal(w.scouts.cooling(CORP, REGION_B), true);
  assert.deepEqual(w.repo.rows[`/scoutCooldown/${CORP}`], { [REGION_B]: { atMs: T0 + 1000 } });
});

test("a held type's bid under its hold line does not count as a buyer", async () => {
  const w = world({ unsold: [{ typeID: ORE, quantity: 30, minPrice: 500 }], bids: { [ORE]: [{ regionID: REGION_B, price: 400 }] } });
  assert.deepEqual(w.scouts.orders(CORP)[0].payload.wants, { [ORE]: 500 });
  w.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_B, wants: { [ORE]: 500 } }, { stationID: 60000031 });
  await settle();
  w.scouts.orders(CORP);
  assert.equal(w.scouts.cooling(CORP, REGION_B), true, "400 is under the 500 hold line");

  const high = world({ unsold: [{ typeID: ORE, quantity: 30, minPrice: 500 }], bids: { [ORE]: [{ regionID: REGION_B, price: 600 }] } });
  high.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_B, wants: { [ORE]: 500 } }, { stationID: 60000031 });
  await settle();
  high.scouts.orders(CORP);
  assert.equal(high.scouts.cooling(CORP, REGION_B), false, "600 clears the hold line");
});

test("LU: a region whose bids buy too little for one sale run cools down too, even at a good price", async () => {
  // 30 units at 1,000 ISK pay 27,600 after tax: no run would carry them for that.
  const thin = world({ unsold: [{ typeID: ORE, quantity: 30 }], bids: { [ORE]: [{ regionID: REGION_B, price: 1_000 }] } });
  thin.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_B, wants: { [ORE]: 0 }, units: { [ORE]: 30 } }, { stationID: 60000031 });
  await settle();
  thin.scouts.orders(CORP);
  assert.equal(thin.scouts.cooling(CORP, REGION_B), true, "thin: not scouted again every day");
  // The bid's own volume caps it as well: 10 of the 100,000 unsold.
  const shallow = world({ unsold: [{ typeID: ORE, quantity: 100_000 }], bids: { [ORE]: [{ regionID: REGION_B, price: 1_000, quantity: 10 }] } });
  shallow.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_B, wants: { [ORE]: 0 }, units: { [ORE]: 100_000 } }, { stationID: 60000031 });
  await settle();
  shallow.scouts.orders(CORP);
  assert.equal(shallow.scouts.cooling(CORP, REGION_B), true, "a 10-unit bid makes no run");
  // Enough units at that bid for a run: let go, no cooldown.
  const deep = world({ unsold: [{ typeID: ORE, quantity: 10_000 }], bids: { [ORE]: [{ regionID: REGION_B, price: 1_000 }] } });
  deep.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_B, wants: { [ORE]: 0 }, units: { [ORE]: 10_000 } }, { stationID: 60000031 });
  await settle();
  deep.scouts.orders(CORP);
  assert.equal(deep.scouts.cooling(CORP, REGION_B), false, "9.2M ISK after tax: worth a run");
  assert.equal(deep.repo.rows[`/scoutCooldown/${CORP}`], undefined);
});

test("LU: a region whose bids clear minPrice but not the goods' unit cost cools down; the cost travels in the order and the record", async () => {
  const unitNet = (corpID, typeID, price) => price * 0.92;
  // 100,000 units bid at 1,000 ISK: 92M ISK net, but each unit cost 950 to make.
  const costly = world({ unsold: [{ typeID: PART, quantity: 100_000, minPrice: 0, unitCost: 950 }], bids: { [PART]: [{ regionID: REGION_B, price: 1_000 }] }, unitNet, anchors: { [PART]: 1_200 } });
  const [order] = costly.scouts.orders(CORP);
  assert.deepEqual(order.payload.costs, { [PART]: 950 }, "the order carries the unit cost");
  costly.scouts.arrive(CORP, { memberID: EXPLORER }, order.payload, { stationID: 60000002 });
  assert.deepEqual(costly.repo.rows[`/scoutCooldown/${CORP}`][order.payload.regionID].costs, { [PART]: 950 });
  await settle();
  costly.scouts.orders(CORP);
  assert.equal(costly.scouts.cooling(CORP, order.payload.regionID), true, "under cost after tax: no run would pay, cooled");
  // The same bid for goods that cost 500: 420 ISK a unit, a run pays.
  const cheap = world({ unsold: [{ typeID: PART, quantity: 100_000, minPrice: 0, unitCost: 500 }], bids: { [PART]: [{ regionID: REGION_B, price: 1_000 }] }, unitNet, anchors: { [PART]: 1_200 } });
  const [again] = cheap.scouts.orders(CORP);
  cheap.scouts.arrive(CORP, { memberID: EXPLORER }, again.payload, { stationID: 60000002 });
  await settle();
  cheap.scouts.orders(CORP);
  assert.equal(cheap.scouts.cooling(CORP, again.payload.regionID), false, "worth a run: let go");
});

test("LU: a region a run would not pay to haul to cools down: bulky ore far away, however much of it sells there", async () => {
  const { createSaleRoute } = require("../src/_secondary/playerCorporations/market/saleRoute");
  const BULKY = ORE; // 16 m3 a unit, raw ore
  const DENSE = PART; // 0.01 m3 a unit, compressed
  const volumes = { [BULKY]: 16, [DENSE]: 0.01 };
  const route = createSaleRoute({
    board: { best: () => [] }, regionOf, systemOf, systemsWithin,
    stationsInSystem: (systemID) => (SYSTEMS[systemID] ? SYSTEMS[systemID].stations.map((stationID) => ({ stationID })) : []),
    volumeOf: (typeID) => volumes[typeID] || 0,
    taxRate: () => 0.08,
    cargoM3: () => 5_000,
  });
  const unitNet = (corpID, typeID, price, jumps) => route.unitNet(corpID, typeID, price, jumps);
  // Region C is 8 jumps out: 2 x 8 x 50,000 x 16 / 5,000 = 2,560 ISK a unit to haul, over a 1,000 ISK bid.
  const bulky = world({ unsold: [{ typeID: BULKY, quantity: 100_000 }], bids: { [BULKY]: [{ regionID: REGION_C, price: 1_000 }] }, unitNet });
  bulky.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_C, wants: { [BULKY]: 0 }, units: { [BULKY]: 100_000 }, jumps: 8 }, { stationID: 60000006 });
  assert.equal(bulky.repo.rows[`/scoutCooldown/${CORP}`][REGION_C].jumps, 8, "the trip's jumps are kept to judge with");
  await settle();
  bulky.scouts.orders(CORP);
  assert.equal(bulky.scouts.cooling(CORP, REGION_C), true, "92M ISK of bids, but no run would carry it there: cooled");
  // The same bid for compressed ore: the haul is 1.6 ISK a unit, a run pays.
  const dense = world({ unsold: [{ typeID: DENSE, quantity: 100_000 }], bids: { [DENSE]: [{ regionID: REGION_C, price: 1_000 }] }, unitNet });
  dense.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_C, wants: { [DENSE]: 0 }, units: { [DENSE]: 100_000 }, jumps: 8 }, { stationID: 60000006 });
  await settle();
  dense.scouts.orders(CORP);
  assert.equal(dense.scouts.cooling(CORP, REGION_C), false, "worth a run: let go");
});

test("LU: a scouted record saved before units and jumps: each bid's whole volume, and the region's jumps from the HQ now", async () => {
  const hauls = [];
  const unitNet = (corpID, typeID, price, jumps) => { hauls.push(jumps); return price * 0.92; };
  const legacy = (bidQuantity) => {
    const w = world({ unsold: [{ typeID: ORE, quantity: 100_000 }], bids: { [ORE]: [{ regionID: REGION_B, price: 1_000, quantity: bidQuantity }] }, unitNet });
    w.sight.see(CORP, REGION_B);
    w.repo.rows[`/scoutCooldown/${CORP}`] = { [REGION_B]: { scoutedAtMs: T0, wants: { [ORE]: 0 } } };
    return w;
  };
  const deep = legacy(1_000_000);
  deep.scouts.orders(CORP); // not read yet: the board is asked
  await settle();
  deep.scouts.orders(CORP);
  assert.equal(deep.scouts.cooling(CORP, REGION_B), false, "the bid's 1,000,000 units count: let go");
  assert.equal(deep.repo.rows[`/scoutCooldown/${CORP}`], undefined);
  assert.deepEqual(hauls, [3], "judged at region B's 3 jumps from the HQ");
  const thin = legacy(10);
  thin.scouts.orders(CORP);
  await settle();
  thin.scouts.orders(CORP);
  assert.equal(thin.scouts.cooling(CORP, REGION_B), true, "a 10-unit bid makes no run");
});

test("a board that cannot read the region cools nothing, asks again each pass, and lets it go after the sight window", async () => {
  const w = world();
  w.board.refresh = async (corpID, typeIDs) => {
    w.board.calls.push([...typeIDs]);
    return 0; // the daemon is down: nothing read
  };
  const result = w.scouts.arrive(CORP, { memberID: EXPLORER }, { regionID: REGION_B, wants: { [ORE]: 0 } }, { stationID: 60000031 });
  assert.equal(result.success, true);
  await settle();
  w.scouts.orders(CORP);
  assert.equal(w.scouts.cooling(CORP, REGION_B), false);
  assert.equal(w.board.calls.length, 2, "asked on arrival and again by the pass");
  w.clock.t = T0 + 24 * 60 * 60 * 1000;
  w.scouts.orders(CORP);
  assert.equal(w.repo.rows[`/scoutCooldown/${CORP}`], undefined, "never read within the day: let go, not cooled");
});

test("ISK words", () => {
  assert.equal(iskWords(45_000_000), "45M ISK");
  assert.equal(iskWords(1_250_000_000), "1.3B ISK");
  assert.equal(iskWords(900), "900 ISK");
  assert.equal(iskWords(999_600_000), "1B ISK", "rounded up past a billion: not 1,000M");
  assert.equal(iskWords(999_600), "1M ISK", "rounded up past a million: not 999,600 ISK");
});
