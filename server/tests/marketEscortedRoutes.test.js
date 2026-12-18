"use strict";
// b26 Card 1: escorted LOW-SEC market pick-ups (DESIGN-b26-escorted-routes-20261116, VERDICT-b26-escorted-routes-design).
//   - route rule: own high-sec + low-sec, never null-sec, <= 12 jumps, NPC stations; the mark is the job ID prefix;
//   - reserve: switch, empire only, seller system not red, cap per faction, a free escort wing, price + 1%/jump;
//   - give-up: watched wait at home for the escort, one refund; 0 = for ever; the stall clock is paused meanwhile;
//   - every check after reserve keys on the job mark, never the switch (switch OFF mid-flight finishes the pick-up);
//   - runFlight lets the hauler stand in low-sec only on its own escorted route.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const escorted = require("../src/_secondary/marketEscortedRoutes");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createStationCollection, publicRouteAllowed, COLLECTION_STALL_MS } = require("../src/space/npc/ambientTraffic/livingStationCollection");
const { createShipmentEscort } = require("../src/_secondary/shipmentEscort");

const owner = EMPLOYERS.find(row => row.specialty === "industry" && row.factionID === 500001);
const escortCorp = EMPLOYERS.find(row => row.specialty === "escort" && row.factionID === 500001);
const otherEscort = EMPLOYERS.find(row => row.specialty === "escort" && row.factionID === 500002);
const home = 60000001, low = 60000002, nul = 60000003, high2 = 60000004;
const MIN = 60_000;
const ON = { giveUpMs: 30 * MIN, perFaction: 2 };

function fixture({ settings = ON, haulers = 1, wings = 1, ...overrides } = {}) {
  const state = { jobs: {}, stationTrades: {} };
  const living = { actors: {}, flights: {} };
  for (let i = 0; i < haulers; i++) {
    living.actors[`carrier${i}`] = { role: "hauler" };
    living.flights[`hauler${i}`] = { flightID: `hauler${i}`, family: "hauler", actorIDs: [`carrier${i}`], phase: "docked",
      stationID: home, currentSystemID: 1, currentNodeIndex: 0, homeCorporationID: owner.corporationID };
  }
  for (let i = 0; i < wings; i++) {
    living.flights[`wing${i}`] = { flightID: `wing${i}`, family: "escort", actorIDs: [`guard${i}`], phase: "docked",
      stationID: home, currentSystemID: 1, homeCorporationID: escortCorp.corporationID };
  }
  const flight = living.flights.hauler0;
  const funds = { factionID: owner.factionID, cashISK: 100, escrowISK: 0 };
  let fills = 0;
  const systems = { 1: 1.0, 2: 0.3, 3: -0.3, 4: 0.8 };
  const stationSystem = { [home]: 1, [low]: 2, [nul]: 3, [high2]: 4 };
  const world = { getStationByID: id => stationSystem[id] ? { stationID: id, solarSystemID: stationSystem[id],
    corporationID: id === home ? owner.corporationID : 1000045 } : null,
    getSolarSystemByID: id => systems[id] === undefined ? null : { solarSystemID: Number(id), security: systems[id] } };
  const routePlanner = { buildRouteSpec: (from, to) => ({ systemIDs: [from.systemID, to.systemID],
    endpointStationIDs: [from.stationID, to.stationID], allowedLogisticsClasses: ["feeder"] }),
    routeSupportsProfile: () => true };
  const pool = { credit: () => ({ success: true }) };
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => funds,
    pool, market: async () => {}, canUseStation: (_, id) => id === home,
    purchase: async row => { fills++; return { quantity: row.quantity, price: row.price }; } });
  const closed = [], logs = [];
  const make = extra => createStationCollection({ state, world, routePlanner,
    ledger: { factionAccess: { authorize: (_, stationID) => stationID === home } },
    getDockedStationID: f => f.phase === "docked" ? f.stationID : 0,
    getFlightLogisticsProfile: () => ({ capacityM3: 20, maximumCargoValueISK: 100 }),
    assignRoute: (f, route) => { f.route = route; f.routeID = route.routeID; return true; },
    markFlight: () => {}, checkpoint: () => {},
    completeJob: (job, f, status) => { closed.push(status); job.status = status; if (f) f.freightJobID = null; },
    exchange: () => exchange, routeFlyable: () => true, escortedRoutes: () => settings, dangerRed: () => false,
    // #594: the fixture world has no territory map; every high-sec system counts as the faction's own here.
    ownHighsec: () => true,
    log: line => logs.push(line), ...overrides, ...extra });
  const input = { corporationID: owner.corporationID, stationID: low, destinationStationID: home,
    quantity: 10, typeID: 34, typeName: "Tritanium", volume: 2, price: 3, orderID: "offer", priceLimit: 10 };
  return { state, living, flight, funds, world, collection: make({}), make, exchange, input, closed, logs,
    get fills() { return fills; } };
}
async function reserveAndBuy(f, nowMs = 1_000, service = f.collection) {
  const notes = {};
  const reserved = service.reserve(f.input, f.living, nowMs, notes);
  assert.ok(reserved, `reserved (${notes.escortBlocker || notes.blocker || "no blocker"})`);
  const { priceLimit, ...buy } = f.input;
  void priceLimit;
  const row = await f.exchange.buy({ ...buy, quantity: reserved.quantity, collection: { jobID: reserved.jobID } });
  return { row, job: f.state.jobs[reserved.jobID], reserved };
}
function watch(f, from, to, service = f.collection) {
  for (let at = from; at <= to; at += MIN) service.reconcile(f.living, at);
}
const balanced = f => { assert.equal(f.funds.cashISK, 100, "cash restored"); assert.equal(f.funds.escrowISK, 0, "no escrow left"); };

// ---- route rule --------------------------------------------------------------------------------------------------

test("route rule: own high-sec and low-sec pass; null-sec, unknown, wormhole, foreign high-sec and > 12 jumps fail", () => {
  const { world } = fixture();
  const own = id => Number(id) !== 4;
  assert.equal(escorted.systemsAllowed(world, [1, 2], own), true);
  assert.equal(escorted.systemsAllowed(world, [1, 2, 3], own), false, "null-sec");
  assert.equal(escorted.systemsAllowed(world, [1, 99], own), false, "unknown system");
  assert.equal(escorted.systemsAllowed(world, [1, 4, 2], own), false, "another empire's high-sec");
  assert.equal(escorted.systemsAllowed(world, [1, 4, 2]), true, "the public test (no owner function) admits any high-sec");
  const wormholeWorld = { getSolarSystemByID: id => ({ solarSystemID: Number(id), security: 0.3 }) };
  assert.equal(escorted.systemsAllowed(wormholeWorld, [31000005]), false, "wormhole");
  assert.equal(escorted.systemsAllowed(world, Array(13).fill(2)), true, "12 jumps");
  assert.equal(escorted.systemsAllowed(world, Array(14).fill(2)), false, "13 jumps");
});

test("the mark is the job ID prefix; only empires may use it (Card 2 seam)", () => {
  assert.equal(escorted.isEscortedJobID(`${escorted.JOB_PREFIX}abc`), true);
  assert.equal(escorted.isEscortedJobID("station-collection:abc"), false);
  assert.equal(escorted.isEscortedRoute({ collectionJobID: `${escorted.JOB_PREFIX}x` }), true);
  assert.equal(escorted.isEscortedRoute(null), false);
  assert.equal(escorted.factionAllowed(owner), true);
  assert.equal(escorted.factionAllowed({ ...owner, pirate: true }), false);
  assert.equal(escorted.factionAllowed({ factionID: 500010 }), false, "a pirate faction ID");
  assert.equal(escorted.factionAllowed(null), false);
});

test("settings fall back to their defaults outside the range", () => {
  assert.equal(escorted.giveUpMinutes(undefined), 30);
  assert.equal(escorted.giveUpMinutes(0), 0);
  assert.equal(escorted.giveUpMinutes(1440), 1440);
  assert.equal(escorted.giveUpMinutes(1441), 30);
  assert.equal(escorted.giveUpMinutes(2.5), 30);
  assert.equal(escorted.pickupsPerFaction(undefined), 2);
  assert.equal(escorted.pickupsPerFaction(0), 2);
  assert.equal(escorted.pickupsPerFaction(8), 8);
  assert.equal(escorted.pickupsPerFaction(9), 2);
  assert.equal(escorted.deliveredPrice(100, 5), 105);
});

test("publicRouteAllowed: an escorted route may cross low-sec, never null-sec; a plain one stays high-sec only", () => {
  const f = fixture();
  const route = id => ({ collectionJobID: id, systemIDs: [1, 2], endpointStationIDs: [home, low] });
  const id = `${escorted.JOB_PREFIX}x`;
  const flight = { ...f.flight, freightJobID: id };
  assert.equal(publicRouteAllowed({ world: f.world, flight, route: route(id), atWar: () => false }), true);
  assert.equal(publicRouteAllowed({ world: f.world, flight: { ...f.flight, freightJobID: "station-collection:x" },
    route: route("station-collection:x"), atWar: () => false }), false, "unmarked low-sec route");
  assert.equal(publicRouteAllowed({ world: f.world, flight, atWar: () => false,
    route: { collectionJobID: id, systemIDs: [1, 2, 3], endpointStationIDs: [home, nul] } }), false, "null-sec");
  assert.equal(publicRouteAllowed({ world: f.world, flight, route: route(id), atWar: () => true }), false, "war");
  assert.equal(publicRouteAllowed({ world: f.world, flight: { ...flight, freightJobID: "other" }, route: route(id),
    atWar: () => false }), false, "the job no longer owns the hauler");
});

// ---- reserve ------------------------------------------------------------------------------------------------------

test("OFF: a low-sec offer is refused exactly as before (no job, no escrow, no escort blocker, no flight or job pass)", () => {
  let asked = 0;
  const f = fixture({ settings: null, employerOf: () => { asked++; return null; } });
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  // b29 #594: no blocker, only the diagnostic reason (notes.miss) the silent refusal now carries.
  assert.deepEqual(notes, { miss: "ROUTE_NOT_PUBLIC" });
  assert.deepEqual(f.state.jobs, {});
  assert.equal(f.flight.freightJobID, undefined);
  assert.equal(asked, 0, "off: no census pass");
  // A high-sec pick-up is unchanged: plain ID, no escort fields.
  const g = fixture({ settings: null });
  g.input.stationID = high2;
  const reserved = g.collection.reserve(g.input, g.living, 1);
  assert.ok(reserved);
  assert.equal(escorted.isEscortedJobID(reserved.jobID), false);
  assert.equal(reserved.escorted, undefined);
  const job = g.state.jobs[reserved.jobID];
  assert.equal(job.marketEscort, undefined);
  assert.equal(job.riskBand, undefined);
});

test("ON: a high-sec pick-up is still the plain path (the escorted mark is only used when the high-sec rule refuses)", () => {
  const f = fixture();
  f.input.stationID = high2;
  const reserved = f.collection.reserve(f.input, f.living, 1);
  assert.ok(reserved);
  assert.equal(escorted.isEscortedJobID(reserved.jobID), false);
  assert.equal(f.state.jobs[reserved.jobID].marketEscort, undefined);
});

test("ON: a low-sec offer with a free wing is reserved under the escorted mark", () => {
  const f = fixture();
  const reserved = f.collection.reserve(f.input, f.living, 1);
  assert.ok(reserved);
  assert.ok(escorted.isEscortedJobID(reserved.jobID));
  assert.deepEqual(reserved.escorted, { jumps: 1, lowsecSystems: 1 });
  const job = f.state.jobs[reserved.jobID];
  assert.deepEqual(job.marketEscort, { giveUpMs: 30 * MIN, waitMs: 0, lowsecSystems: 1 });
  assert.equal(job.riskBand, "lowsec");
  assert.equal(job.routeSpec.collectionJobID, reserved.jobID);
  assert.equal(job.returnRouteSpec.collectionJobID, reserved.jobID);
  assert.equal(f.flight.freightJobID, reserved.jobID);
});

test("ON: a null-sec seller is refused (escortRoute), nothing reserved", () => {
  const f = fixture();
  f.input.stationID = nul;
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_ROUTE");
  assert.deepEqual(f.state.jobs, {});
});

test("ON: a route over 12 jumps is refused", () => {
  const f = fixture({ routePlanner: { routeSupportsProfile: () => true, buildRouteSpec: (from, to) => ({
    systemIDs: [from.systemID, ...Array(12).fill(2), to.systemID], endpointStationIDs: [from.stationID, to.stationID] }) } });
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_ROUTE");
});

test("ON: no free escort wing -> nothing reserved, nothing in escrow (escortNoWing)", () => {
  for (const setup of [
    f => { delete f.living.flights.wing0; },
    f => { f.living.flights.wing0.missionJourney = { ownerID: "protection:x" }; },
    f => { f.living.flights.wing0.securityAssignment = { ownerID: "x" }; },
    f => { f.living.flights.wing0.phase = "warping"; },
    f => { f.living.flights.wing0.homeCorporationID = otherEscort.corporationID; },
  ]) {
    const f = fixture();
    setup(f);
    const notes = {};
    assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
    assert.equal(notes.escortBlocker, "TRADING_ESCORT_NO_WING");
    assert.deepEqual(f.state.jobs, {});
    assert.equal(f.flight.freightJobID, undefined);
    balanced(f);
  }
});

test("ON: a wing is counted once: a second pick-up waits for a second wing (same pulse, memo updated)", () => {
  const f = fixture({ haulers: 2, wings: 1 });
  assert.ok(f.collection.reserve(f.input, f.living, 5));
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 5, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_NO_WING");
  const g = fixture({ haulers: 2, wings: 2 });
  assert.ok(g.collection.reserve(g.input, g.living, 5));
  assert.ok(g.collection.reserve(g.input, g.living, 5));
});

test("ON: the cap of open low-sec pick-ups per faction holds (escortCap), also within one pulse", () => {
  const f = fixture({ settings: { ...ON, perFaction: 1 }, haulers: 2, wings: 3 });
  assert.ok(f.collection.reserve(f.input, f.living, 5));
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 5, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_CAP");
  // A later pulse counts the open job from state.
  const later = {};
  assert.equal(f.collection.reserve(f.input, f.living, 6, later), null);
  assert.equal(later.escortBlocker, "TRADING_ESCORT_CAP");
});

test("ON: the census walks flights once per pulse, not once per reserve call", () => {
  let walks = 0;
  // b27: employerOf takes the flight (the shipment call's escort predicate).
  const protection = require("../src/space/npc/ambientTraffic/livingSpecialtyProtection");
  const f = fixture({ employerOf: flight => { walks++; return protection.employer(flight); } });
  f.input.stationID = nul;   // refused after the census, so the call repeats
  for (let i = 0; i < 5; i++) f.collection.reserve({ ...f.input, stationID: low, priceLimit: 1 }, f.living, 7);
  const perPass = Object.keys(f.living.flights).length;
  assert.equal(walks, perPass, "one flights pass for five calls in one pulse");
  f.collection.reserve({ ...f.input, stationID: low, priceLimit: 1 }, f.living, 8);
  assert.equal(walks, 2 * perPass, "a new pulse counts again");
});

test("ON: ask + 1% per jump must fit the price limit; no limit named = no escorted pick-up", () => {
  const f = fixture();
  const notes = {};
  assert.equal(f.collection.reserve({ ...f.input, priceLimit: 3.02 }, f.living, 1, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_PRICE");
  const none = {};
  const { priceLimit, ...noLimit } = f.input;
  void priceLimit;
  assert.equal(f.collection.reserve(noLimit, f.living, 1, none), null);
  assert.equal(none.escortBlocker, "TRADING_ESCORT_PRICE");
  assert.ok(f.collection.reserve({ ...f.input, priceLimit: 3.03 }, f.living, 1), "exactly at the limit");
  // Boundary rows in whole cents (ask 3, 1 jump -> delivered 3.03): just under the delivered price is refused,
  // just over it passes; float noise never decides.
  assert.equal(escorted.withinPriceLimit(3, 1, 3.03), true, "at");
  assert.equal(escorted.withinPriceLimit(3, 1, 3.02), false, "limit one cent under the delivered price");
  assert.equal(escorted.withinPriceLimit(3, 1, 3.04), true, "limit one cent over the delivered price");
  assert.equal(escorted.withinPriceLimit(0.1, 2, 0.102), true, "0.1 x 1.02 at its limit");
  assert.equal(escorted.withinPriceLimit(3, 1, undefined), false, "no limit");
  assert.equal(escorted.withinPriceLimit(3, 1, Number.NaN), false, "bad limit");
});

test("ON: a seller system red on the danger map is not bought from (escortDanger)", () => {
  const seen = [];
  const f = fixture({ dangerRed: (factionID, systemID) => { seen.push([factionID, systemID]); return true; } });
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_DANGER");
  assert.deepEqual(seen, [[owner.factionID, 2]]);
});

// ---- give-up -------------------------------------------------------------------------------------------------------

test("give-up: a wing free at reserve then taken; after the limit of watched wait the pick-up refunds exactly once", async () => {
  const f = fixture({ settings: { ...ON, giveUpMs: 60 * MIN } });
  const { row, job } = await reserveAndBuy(f, 1_000);
  assert.equal(f.funds.cashISK, 70);
  f.living.flights.wing0.missionJourney = { ownerID: "protection:other" };   // the wing went elsewhere
  f.collection.reconcile(f.living, 2_000);                                   // route assigned; hauler stays docked at home
  assert.equal(job.status, "in_transit");
  watch(f, 2_000 + MIN, 2_000 + 45 * MIN);
  assert.equal(row.status, "purchasing", "the 30-min stall clock does not run while waiting for the escort");
  assert.notEqual(job.collectionError, "COLLECTION_STALLED");
  watch(f, 2_000 + 46 * MIN, 2_000 + 62 * MIN);
  assert.equal(job.collectionError, "COLLECTION_ESCORT_TIMEOUT");
  assert.equal(row.status, "rejected");
  balanced(f);
  assert.equal(f.fills, 0);
  assert.equal(f.flight.freightJobID, null);
  assert.equal(f.closed.length, 1);
  assert.equal(f.logs.filter(line => line.startsWith("[MarketEscort] give-up")).length, 1);
  assert.match(f.logs.find(line => line.startsWith("[MarketEscort] give-up")), /refund=once/);
  const again = f.make({});
  watch(f, 2_000 + 70 * MIN, 2_000 + 75 * MIN, again);
  balanced(f);
  assert.equal(f.closed.length, 1, "a restart closes nothing twice");
});

test("give-up 0 = wait for ever: no give-up and no stall while the hauler waits at home", async () => {
  const f = fixture({ settings: { ...ON, giveUpMs: 0 } });
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  watch(f, 2_000 + MIN, 2_000 + 3 * 60 * MIN);
  assert.equal(row.status, "purchasing");
  assert.equal(job.status, "in_transit");
  assert.equal(job.collectionError, undefined);
  assert.equal(f.funds.cashISK, 70);
});

test("give-up: server-off time does not count", async () => {
  const f = fixture();
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  watch(f, 2_000 + MIN, 2_000 + 10 * MIN);
  const waited = job.marketEscort.waitMs;
  const back = 2_000 + 10 * MIN + 6 * 60 * MIN;
  watch(f, back, back + 5 * MIN);
  assert.equal(job.marketEscort.waitMs, waited + 5 * MIN, "the six-hour gap is not counted");
  assert.equal(row.status, "purchasing");
});

test("same pulse: the escort arrives on the limit pulse -> exactly one of (left, no refund) or (refund once, no job)", async () => {
  // a) The hauler undocked before the reconcile that reaches the limit: it leaves, no refund.
  const a = fixture({ settings: { ...ON, giveUpMs: 10 * MIN } });
  const left = await reserveAndBuy(a, 1_000);
  a.collection.reconcile(a.living, 2_000);
  watch(a, 2_000 + MIN, 2_000 + 9 * MIN);
  a.flight.phase = "warping";
  watch(a, 2_000 + 10 * MIN, 2_000 + 12 * MIN);
  assert.equal(left.row.status, "purchasing");
  assert.equal(left.job.status, "in_transit");
  assert.ok(left.job.marketEscort.departedAtMs > 0);
  assert.equal(a.flight.freightJobID, left.job.jobID);
  assert.equal(a.funds.cashISK, 70);
  assert.equal(a.logs.filter(line => line.startsWith("[MarketEscort] departed")).length, 1);
  // b) Still docked on the limit pulse: one refund and the job releases the hauler in the same synchronous step, so the
  // escorted route no longer belongs to it (runFlight and allowsRoute refuse it).
  const b = fixture({ settings: { ...ON, giveUpMs: 10 * MIN } });
  const stayed = await reserveAndBuy(b, 1_000);
  b.collection.reconcile(b.living, 2_000);
  watch(b, 2_000 + MIN, 2_000 + 11 * MIN);
  assert.equal(stayed.row.status, "rejected");
  balanced(b);
  assert.equal(b.flight.freightJobID, null);
  assert.equal(publicRouteAllowed({ world: b.world, flight: b.flight, route: stayed.job.routeSpec, atWar: () => false }), false);
  b.flight.phase = "warping";
  watch(b, 2_000 + 12 * MIN, 2_000 + 14 * MIN);
  balanced(b);
  assert.equal(b.closed.length, 1);
});

// ---- switch OFF mid-flight: everything keys on the job mark -------------------------------------------------------

test("switch OFF while waiting at home: the open pick-up still gives up at its own limit and refunds once", async () => {
  const f = fixture();
  const { row, job } = await reserveAndBuy(f, 1_000);
  const off = f.make({ escortedRoutes: () => null });
  off.reconcile(f.living, 2_000);
  watch(f, 2_000 + MIN, 2_000 + 32 * MIN, off);
  assert.equal(job.collectionError, "COLLECTION_ESCORT_TIMEOUT");
  assert.equal(row.status, "rejected");
  balanced(f);
});

test("switch OFF while in low-sec: the route is still its own, it goes home and is credited once", async () => {
  const f = fixture();
  const { row, job } = await reserveAndBuy(f, 1_000);
  const off = f.make({ escortedRoutes: () => null });
  off.reconcile(f.living, 2_000);
  f.flight.phase = "warping"; f.flight.currentSystemID = 2;
  off.reconcile(f.living, 3_000);
  assert.equal(publicRouteAllowed({ world: f.world, flight: f.flight, route: job.routeSpec, atWar: () => false }), true,
    "the escorted rule keys on the job mark, not on the switch");
  f.flight.phase = "docked"; f.flight.stationID = low;
  off.reconcile(f.living, 4_000);
  await f.exchange.recover();
  assert.equal(row.status, "awaiting_collection");
  off.reconcile(f.living, 5_000);
  assert.equal(job.status, "in_transit");
  assert.equal(f.flight.route, job.returnRouteSpec);
  f.flight.phase = "warping";
  off.reconcile(f.living, 6_000);
  f.flight.phase = "docked"; f.flight.stationID = home;
  off.reconcile(f.living, 7_000);
  assert.deepEqual(f.closed, ["delivered"]);
  assert.equal(f.fills, 1);
  // b29: the trip's arrival and end are named once each (pirate pick-up proof needs the end line).
  assert.equal(f.logs.filter(line => /^\[MarketEscort\] arrived .*kind=lowsec pirate=0 .*seller_station=60000002$/.test(line)).length, 1);
  assert.equal(f.logs.filter(line => /^\[MarketEscort\] delivered .*kind=lowsec pirate=0 .*home_station=60000001 seller_station=60000002 type=34 quantity=\d+ goods=yes trip_min=\d+$/.test(line)).length, 1);
});

// ---- abort away from home ------------------------------------------------------------------------------------------

test("cancelled while docked at the low-sec station: refund once, sent home on its return route, released at home", async () => {
  const f = fixture();
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "warping";
  f.collection.reconcile(f.living, 3_000);
  f.flight.phase = "docked"; f.flight.stationID = low;
  job.status = "cancelled";                          // e.g. a stall decided elsewhere, before the purchase started
  f.collection.reconcile(f.living, 4_000);
  assert.equal(row.status, "rejected");
  balanced(f);
  assert.equal(f.flight.route, job.returnRouteSpec, "sent home on the saved return route");
  assert.equal(f.flight.freightJobID, job.jobID, "the job still owns the hauler in low-sec");
  assert.equal(f.closed.length, 0);
  f.collection.reconcile(f.living, 5_000);
  assert.equal(f.closed.length, 0, "still away from home");
  f.flight.stationID = home;
  f.collection.reconcile(f.living, 6_000);
  assert.deepEqual(f.closed, ["lost"]);
  balanced(f);
});

test("an escorted hauler that cannot get home is released after one more stall period, not held for ever", async () => {
  const f = fixture({ assignRoute: (fl, route) => { fl.route = route; fl.routeID = route.routeID; return true; } });
  const { job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "warping";
  f.collection.reconcile(f.living, 3_000);
  f.flight.phase = "docked"; f.flight.stationID = low;
  job.status = "cancelled";
  f.collection.reconcile(f.living, 4_000);
  watch(f, 4_000 + MIN, 4_000 + COLLECTION_STALL_MS + 2 * MIN);
  assert.deepEqual(f.closed, ["lost"]);
  balanced(f);
});

// ---- restart -------------------------------------------------------------------------------------------------------

test("restart mid-wait: the saved job keeps its wait and limit; one refund", async () => {
  const f = fixture();
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  watch(f, 2_000 + MIN, 2_000 + 20 * MIN);
  f.state.jobs = JSON.parse(JSON.stringify(f.state.jobs));
  const saved = f.state.jobs[job.jobID];
  assert.equal(saved.marketEscort.giveUpMs, 30 * MIN);
  assert.equal(saved.marketEscort.waitMs, 20 * MIN);
  const restarted = f.make({ escortedRoutes: () => ({ ...ON, giveUpMs: 5 * 60 * MIN }) });
  watch(f, 2_000 + 21 * MIN, 2_000 + 33 * MIN, restarted);
  assert.equal(saved.collectionError, "COLLECTION_ESCORT_TIMEOUT", "the snapshotted limit, not the new setting");
  assert.equal(row.status, "rejected");
  balanced(f);
});

// ---- escort start --------------------------------------------------------------------------------------------------

test("shipmentEscort: an escorted market pick-up takes its mandatory wing before the empty outbound leg", () => {
  const plan = { requiresEscort: true, sourceStationID: 1, sourceSystemID: 1, sourceNodeIndex: 0, returnRouteSpec: null };
  const build = risk => {
    const f = { phase: "docked", currentSystemID: 1, currentNodeIndex: 0, routeID: "out", freightJobID: "j" };
    const escort = createShipmentEscort({ risk: () => risk, tripPlan: () => plan, route: () => ({ systemIDs: [1, 2] }),
      hauler: () => true, hasCargo: () => false, homeTrip: () => false, mark() {}, job: () => ({ status: "in_transit" }),
      dockedStation: () => 1 });
    return { f, escort };
  };
  const pickup = build({ jobID: "j", sourceStationID: 1, destinationStationID: 2, riskBand: "lowsec", marketPickup: true });
  assert.equal(pickup.escort.sync(pickup.f, 1), true);
  assert.equal(pickup.f.shipmentEscort.requiresEscort, true);
  assert.equal(pickup.f.shipmentEscort.departed, false);
  const plain = build({ jobID: "j", sourceStationID: 1, destinationStationID: 2, riskBand: "highsec" });
  assert.equal(plain.escort.sync(plain.f, 1), false, "an empty unmarked leg starts no trip, as before");
  assert.equal(plain.f.shipmentEscort, undefined);
});

// ---- danger detour -------------------------------------------------------------------------------------------------

test("danger detour: an escorted route's own rule replaces the empire territory test", () => {
  const danger = require("../src/_secondary/livingDangerMap");
  const planner = require("../src/space/npc/ambientTraffic/livingEconomyRoutePlanner");
  const asked = [];
  danger.setSharedForTests({ planRoute: ({ accepts, systemIDs }) => {
    asked.push(accepts([systemIDs[0], 30099001, systemIDs.at(-1)]));
    return { systemIDs, detoured: false };
  } });
  try {
    planner.planAroundDanger(500001, false, [1, 2, 3], 1, path => path.includes(30099001), true);
    assert.deepEqual(asked, [true], "own rule only: no territory test on top");
  } finally { danger.setSharedForTests(null); }
});

// ---- b25 imports area --------------------------------------------------------------------------------------------

test("imports: with escorted routes on, the 12-jump area includes low-sec (separate cache entry); off: the old area", () => {
  const imports = require("../src/_secondary/factionMarkets/imports");
  imports.resetForTests();
  const calls = [];
  const reach = (factionID, systemID, lowsec) => { calls.push(lowsec); return new Map([[1, 0], ...(lowsec ? [[2, 1]] : [])]); };
  const make = lowsec => imports.createMarketImports({ state: {}, onlineMs: 0, getFactionID: () => 500001, reach,
    regionOf: id => id, stationSystemOf: () => 2, ...(lowsec ? { lowsec: true } : {}) });
  const offEntry = make(false).candidates(500001, 1, 1);
  assert.equal(make(false).jumpsTo(offEntry, { station_id: low }), null);
  const onEntry = make(true).candidates(500001, 1, 1);
  assert.equal(make(true).jumpsTo(onEntry, { station_id: low }), 1);
  assert.deepEqual(calls, [undefined, true]);
  imports.resetForTests();
});

// ---- coordinator ruling 16 Nov: low-sec price band and loss cool-off -----------------------------------------------

test("price band and cool-off settings fall back to their defaults outside the range", () => {
  assert.equal(escorted.priceLimitFactor(undefined), 1.1);
  assert.equal(escorted.priceLimitFactor(1), 1);
  assert.equal(escorted.priceLimitFactor(1.5), 1.5);
  assert.equal(escorted.priceLimitFactor(1.6), 1.1);
  assert.equal(escorted.priceLimitFactor(0.9), 1.1);
  assert.equal(escorted.cooloffHours(undefined), 24);
  assert.equal(escorted.cooloffHours(0), 0);
  assert.equal(escorted.cooloffHours(168), 168);
  assert.equal(escorted.cooloffHours(169), 24);
});

test("a killed pick-up hauler: refund once before purchase, loss noted once, no pick-up at that station for the cool-off", async () => {
  const H = 3_600_000;
  const f = fixture({ settings: { ...ON, cooloffMs: 24 * H }, haulers: 2, wings: 2 });
  const { row, job } = await reserveAndBuy(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "warping";
  f.collection.reconcile(f.living, 3_000);
  delete f.living.flights.hauler0;                       // destroyed in low-sec, before the purchase
  f.collection.reconcile(f.living, 4_000);
  f.collection.reconcile(f.living, 5_000);
  assert.equal(row.status, "rejected");
  balanced(f);
  assert.equal(f.state.factionMarkets.escortLosses[`${owner.factionID}:${low}`], 4_000);
  assert.equal(f.logs.filter(line => line.startsWith("[MarketEscort] hauler-lost")).length, 1);
  assert.equal(job.marketEscort.lossNotedAtMs, 4_000);
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 4_000 + 23 * H, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_COOLOFF");
  assert.ok(f.collection.reserve(f.input, f.living, 4_000 + 24 * H), "after the cool-off the station is used again");
});

test("cool-off 0 = none; the loss table stays bounded", () => {
  const state = {};
  for (let i = 0; i < escorted.MAX_LOSS_ROWS + 10; i++) escorted.noteLoss(state, 500001, 60000000 + i, i);
  assert.equal(Object.keys(state.factionMarkets.escortLosses).length, escorted.MAX_LOSS_ROWS);
  assert.equal(state.factionMarkets.escortLosses["500001:60000000"], undefined, "the oldest row went first");
  assert.equal(escorted.coolingOff(state, 500001, 60000000 + escorted.MAX_LOSS_ROWS + 9, 1_000, 0), false);
  assert.equal(escorted.coolingOff(state, 500001, 60000000 + escorted.MAX_LOSS_ROWS + 9, 1_000, 5_000), true);
});

// ---- runFlight: an empire hauler may stand in low-sec only on its own escorted route ------------------------------

test("runFlight: own escorted route runs in low-sec (switch not read); unmarked, null-sec, released or journey -> held", () => {
  const data = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");
  const population = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");
  // Territory ownership reads the real region of each authored system (authority row: [id, faction, region]).
  const rows = data.systems.filter(r => r[1] === 500001).slice(0, 3);
  const ids = rows.map(r => r[0]);
  const LOW = 30099001, NUL = 30099002;
  const systems = [...rows.map(([solarSystemID, factionID, regionID]) => ({ solarSystemID, factionID, regionID, security: 0.6 })),
    { solarSystemID: LOW, regionID: 1, security: 0.3 }, { solarSystemID: NUL, regionID: 1, security: -0.3 }];
  const stations = [{ stationID: 60000100, solarSystemID: ids[0], corporationID: owner.corporationID },
    { stationID: 60000101, solarSystemID: ids[1], corporationID: 1000045 },
    { stationID: 60000900, solarSystemID: LOW, corporationID: 1000045 },
    { stationID: 60000901, solarSystemID: NUL, corporationID: 1000045 }];
  const links = [[ids[0], ids[1]], [ids[0], LOW], [LOW, NUL]];
  const world = { getSolarSystems: () => systems, getStations: () => stations, getStationFactionID: () => 500001,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })) };
  const policy = { employerRegistryRevision: 1, empireTerritoryRevision: 1, radius: 1, empireBaseBudget: 8, hosting: [] };
  const base = { stationID: 60000100, systemID: ids[0], operatingSystemIDs: ids };
  const state = { corporateTerritories: { rules: policy, corporations: [{ corporationID: owner.corporationID, factionID: 500001,
    specialty: "industry", families: ["hauler", "convoy"], bases: [base] }] } };
  const escortedID = `${escorted.JOB_PREFIX}t`;
  const run = (flight, route) => {
    let ran = 0, held = 0;
    population.runFlight(state, flight, route, world, 100, () => ran++, () => held++);
    return ran ? "ran" : held ? "held" : "none";
  };
  const hauler = extra => ({ flightID: "h", family: "hauler", actorIDs: ["c"], homeCorporationID: owner.corporationID,
    operationalBaseStationID: 60000100, ...extra });
  // Control: an ordinary high-sec collection inside own territory runs (the fixture is a legal world).
  assert.equal(run(hauler({ currentSystemID: ids[0], freightJobID: "station-collection:p" }),
    { collectionJobID: "station-collection:p", systemIDs: [ids[0], ids[1]], endpointStationIDs: [60000100, 60000101] }), "ran");
  const lowRoute = id => ({ collectionJobID: id, systemIDs: [ids[0], LOW], endpointStationIDs: [60000100, 60000900] });
  assert.equal(run(hauler({ currentSystemID: LOW, freightJobID: escortedID }), lowRoute(escortedID)), "ran");
  assert.equal(run(hauler({ currentSystemID: ids[0], freightJobID: escortedID }), lowRoute(escortedID)), "ran", "at home");
  assert.equal(run(hauler({ currentSystemID: LOW, freightJobID: "station-collection:p" }), lowRoute("station-collection:p")), "held",
    "an unmarked collection never stands in low-sec");
  assert.equal(run(hauler({ currentSystemID: LOW, freightJobID: null }), lowRoute(escortedID)), "held",
    "a released hauler (give-up / closed job) no longer owns the route");
  assert.equal(run(hauler({ currentSystemID: NUL, freightJobID: escortedID }),
    { collectionJobID: escortedID, systemIDs: [ids[0], LOW, NUL], endpointStationIDs: [60000100, 60000901] }), "held", "null-sec");
  assert.equal(run(hauler({ currentSystemID: LOW, freightJobID: escortedID, missionJourney: { systemIDs: [LOW] } }),
    lowRoute(escortedID)), "held", "another journey owns the flight");
  assert.equal(population.collectionRouteFlyable(state, hauler({ freightJobID: escortedID }), lowRoute(escortedID), world), true);
  assert.equal(population.collectionRouteFlyable(state, hauler({ freightJobID: "station-collection:p" }),
    lowRoute("station-collection:p"), world), false);
});

test("loss cool-off also when the flight record survives the kill (convoy-loss, hauler actor gone); a give-up is no loss", async () => {
  const convoy = fixture();
  const a = await reserveAndBuy(convoy, 1_000);
  convoy.collection.reconcile(convoy.living, 2_000);
  convoy.flight.phase = "warping";
  convoy.collection.reconcile(convoy.living, 3_000);
  a.job.status = "lost"; a.job.failureReason = "convoy-loss";       // the economy's freight-loss path
  convoy.collection.reconcile(convoy.living, 4_000);
  assert.equal(convoy.state.factionMarkets?.escortLosses?.[`${owner.factionID}:${low}`], 4_000);
  assert.equal(a.row.status, "rejected");
  balanced(convoy);

  const crew = fixture();
  const b = await reserveAndBuy(crew, 1_000);
  crew.collection.reconcile(crew.living, 2_000);
  crew.flight.phase = "warping";
  crew.collection.reconcile(crew.living, 3_000);
  crew.living.actors.carrier0.role = "casualty";                    // the hauler hull is gone, the flight remains
  crew.collection.reconcile(crew.living, 4_000);
  assert.equal(b.job.collectionError, "HAULER_REQUIRED");
  assert.equal(crew.state.factionMarkets?.escortLosses?.[`${owner.factionID}:${low}`], 4_000);
  assert.equal(b.job.marketEscort.lossNotedAtMs, 4_000);
  balanced(crew);

  const gaveUp = fixture({ settings: { ...ON, giveUpMs: 5 * MIN } });
  await reserveAndBuy(gaveUp, 1_000);
  gaveUp.collection.reconcile(gaveUp.living, 2_000);
  watch(gaveUp, 2_000 + MIN, 2_000 + 8 * MIN);
  balanced(gaveUp);
  assert.equal(gaveUp.state.factionMarkets?.escortLosses, undefined, "our own cancel is not a hauler loss");
  assert.equal(gaveUp.logs.filter(line => line.startsWith("[MarketEscort] hauler-lost")).length, 0);
});

test("a refused escorted route is final for the call: the two routes are built once, not once per docked hauler", () => {
  let builds = 0;
  const f = fixture({ haulers: 3, routePlanner: { routeSupportsProfile: () => true, buildRouteSpec: (from, to) => {
    builds++; return { systemIDs: [from.systemID, 3, to.systemID], endpointStationIDs: [from.stationID, to.stationID] }; } } });
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_ROUTE");
  assert.equal(builds, 4, "plain pair + escorted pair, for the first hauler only");
});

// b28 lane A item 2 (diag C): an escorted skip carries what decided it (jumps / limit / wings), and the stage writes
// at most one '[MarketEscort] skip' line per faction, type and reason per sim hour (process memory, bounded).
test("b28: escorted skips carry their numbers; the skip line is throttled per faction:type:reason per sim hour", () => {
  const f = fixture();
  const notes = {};
  assert.equal(f.collection.reserve({ ...f.input, priceLimit: 3.02 }, f.living, 1, notes), null);
  assert.equal(notes.escortBlocker, "TRADING_ESCORT_PRICE");
  assert.deepEqual(notes.escortDetail, { jumps: 1, limit: 3.02 });
  escorted._resetSkipLinesForTest();
  const row = { factionID: owner.factionID, stationID: 60003760, typeID: 34, reason: "escortPrice", sourceStationID: 60002000,
    price: 3, detail: notes.escortDetail };
  assert.equal(escorted.skipLine(row, 1_000), `[MarketEscort] skip faction=${owner.factionID} station=60003760 type=34 ` +
    "reason=escortPrice source_station=60002000 ask=3 delivered=3.03 limit=3.02 jumps=1");
  assert.equal(escorted.skipLine(row, 1_000 + 59 * MIN), null, "same key within the hour");
  assert.ok(escorted.skipLine({ ...row, reason: "escortRoute", detail: { jumps: 14 } }, 2_000), "another reason logs");
  assert.match(escorted.skipLine(row, 1_000 + 61 * MIN), /reason=escortPrice/, "next hour logs again");
  assert.match(escorted.skipLine({ ...row, typeID: 35, reason: "escortNoWing", detail: { free: 1, waiting: 1 } }, 3_000),
    /reason=escortNoWing source_station=60002000 ask=3 free=1 waiting=1$/);
});

// b29 tidy: a skip-line table full of live keys never evicts one (an evicted key would log again at once, so
// more than 512 live keys per hour turned the one-line-per-hour throttle into spam). A new key is dropped
// (not logged, not stored) until a slot frees; keys past their hour are released from the front first.
test("b29 tidy: a skip-line table full of live keys drops the new key instead of evicting a live one", () => {
  escorted._resetSkipLinesForTest();
  const row = typeID => ({ factionID: 500001, stationID: 60003760, typeID, reason: "escortRoute", sourceStationID: 60002000,
    price: 3, detail: { jumps: 14 } });
  for (let typeID = 1; typeID <= 512; typeID += 1) assert.ok(escorted.skipLine(row(typeID), 1_000 + typeID), `key ${typeID} logs once`);
  const notice = escorted.skipLine(row(513), 2_000);
  assert.match(notice, /^\[MarketEscort\] skip table full \(512 live keys\): faction=500001 .* type=513 reason=escortRoute not logged until a slot frees; dropped=1$/,
    "key 513 arrives with 512 live keys: it is not logged as a skip line, but one 'table full' notice names it; nothing is evicted");
  assert.equal(escorted.skipLine(row(1), 2_001), null, "the oldest live key is still throttled (it was not evicted)");
  assert.equal(escorted.skipLine(row(512), 2_002), null, "the newest live key is still throttled");
  assert.equal(escorted.skipLine(row(513), 2_003), null, "the dropped key stays silent while the table is full of live keys (one notice per hour)");
  assert.equal(escorted.skipLine(row(514), 2_004), null, "a second dropped key adds no second notice in the same hour");
  assert.equal(escorted._skipLineStats().dropped, 3, "dropped new keys are counted");
  // keys past their hour are released oldest-first, so the dropped key can log once a slot frees.
  assert.ok(escorted.skipLine(row(513), 1_000 + 3_600_000 + 5), "an expired key's slot is reused");
  assert.equal(escorted.skipLine(row(513), 1_000 + 3_600_000 + 6), null, "and it is throttled again at once");
  assert.ok(escorted._skipLineStats().size <= 512, "the table never grows past its cap");
});
