"use strict";
// b21 collection stall (DIAG-job3-collection-stall-20261107). Fast-lane half; the real-map half is
// livingStationCollectionStallWorld.test.js.
//   - refusal at RESERVATION when the hauler may not fly the route (before any escrow);
//   - a bounded stall deadline that cancels a hung collection through the existing refund paths, exactly once.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const { EMPLOYERS } = require("../src/services/corporation/empireEmployers");
const { createStationExchange } = require("../src/space/npc/ambientTraffic/livingStationExchange");
const { createStationCollection, publicRouteAllowed, COLLECTION_STALL_MS, COLLECTION_UNWATCHED_MS, COLLECTION_PURCHASE_WAIT_MS } = require("../src/space/npc/ambientTraffic/livingStationCollection");
const owner = EMPLOYERS.find(row => row.specialty === "industry");
const home = 60000001, foreign = 60000002;
const MIN = 60_000;

function fixture(overrides = {}) {
  const state = { jobs: {}, stationTrades: {} }, living = { actors: { carrier: { role: "hauler" } }, flights: {
    hauler: { flightID: "hauler", family: "hauler", actorIDs: ["carrier"], phase: "docked", stationID: home,
      currentSystemID: 1, currentNodeIndex: 0, homeCorporationID: owner.corporationID },
  } };
  const flight = living.flights.hauler;
  const funds = { factionID: owner.factionID, cashISK: 100, escrowISK: 0 };
  const credits = new Map(); let fills = 0;
  const world = { getStationByID: id => [home, foreign].includes(id) ? { stationID: id,
    solarSystemID: id === home ? 1 : 2, corporationID: id === home ? owner.corporationID : 1000045 } : null,
    getSolarSystemByID: () => ({ security: 1 }) };
  const routePlanner = { buildRouteSpec: (from, to) => ({ systemIDs: [from.systemID, to.systemID],
    endpointStationIDs: [from.stationID, to.stationID], allowedLogisticsClasses: ["feeder"] }),
    routeSupportsProfile: () => true };
  const pool = { credit: input => { credits.set(input.token, structuredClone(input)); return { success: true }; } };
  const exchange = createStationExchange({ state, checkpoint: () => {}, accountFor: () => funds,
    pool, market: async () => {}, canUseStation: (_, id) => id === home,
    purchase: async row => { fills++; return { quantity: row.quantity, price: row.price }; } });
  const closed = [];
  const make = extra => createStationCollection({ state, world, routePlanner,
    ledger: { factionAccess: { authorize: (_, stationID) => stationID === home } },
    getDockedStationID: f => f.stationID, getFlightLogisticsProfile: () => ({ capacityM3: 20, maximumCargoValueISK: 100 }),
    assignRoute: (f, route, _now, options) => { f.route = route; f.routeID = route.routeID; f.restoreOptions = options; return true; },
    markFlight: () => {}, checkpoint: () => {},
    completeJob: (job, f, status) => { closed.push(status); job.status = status; if (f) f.freightJobID = null; },
    exchange: () => exchange, ...overrides, ...extra });
  const input = { corporationID: owner.corporationID, stationID: foreign, destinationStationID: home,
    quantity: 10, typeID: 34, typeName: "Tritanium", volume: 2, price: 3, orderID: "offer" };
  return { state, living, flight, funds, credits, world, collection: make({}), make, exchange, input, closed,
    get fills() { return fills; } };
}
async function reserve(f, nowMs = 1) {
  const reserved = f.collection.reserve(f.input, f.living, nowMs);
  assert.ok(reserved);
  const row = await f.exchange.buy({ ...f.input, quantity: reserved.quantity, collection: { jobID: reserved.jobID } });
  return { row, job: f.state.jobs[reserved.jobID] };
}
// Reconciles every minute from `from` to `to` (the economy pulses every few seconds; a minute is already sparse).
function watch(f, from, to, service = f.collection) {
  for (let at = from; at <= to; at += MIN) service.reconcile(f.living, at);
}
function assertBalanced(f) {
  assert.equal(f.funds.cashISK, 100, "cash fully restored");
  assert.equal(f.funds.escrowISK, 0, "nothing left in escrow");
}

// ---- reservation applies the territory rule runFlight applies --------------------------------------------------------

test("a route the hauler may not fly is refused at reservation: no job, no escrow, a route-unavailable blocker", () => {
  const seen = [];
  const f = fixture({ routeFlyable: (living, flight, route) => { seen.push(route.systemIDs.join(">")); return false; } });
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  assert.equal(notes.blocker, "TRADING_ROUTE_UNAVAILABLE");
  assert.ok(seen.length >= 1);
  assert.deepEqual(f.state.jobs, {});
  assert.equal(f.flight.freightJobID, undefined, "the hauler is not claimed");
  assertBalanced(f);
  assert.equal(f.fills, 0);
});

test("both the outbound and the return route must be flyable", () => {
  const f = fixture({ routeFlyable: (living, flight, route) => route.systemIDs[0] !== 2 });   // return leg starts at the foreign system
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  assert.equal(notes.blocker, "TRADING_ROUTE_UNAVAILABLE");
  assert.deepEqual(f.state.jobs, {});
});

test("a flyable route is reserved as before and no blocker is noted", () => {
  const f = fixture({ routeFlyable: () => true });
  const notes = {};
  assert.ok(f.collection.reserve(f.input, f.living, 1, notes));
  assert.equal(notes.blocker, undefined);
});

test("no hauler at the destination is a capacity refusal, not a route one", () => {
  const f = fixture({ routeFlyable: () => false });
  f.flight.family = "convoy";
  const notes = {};
  assert.equal(f.collection.reserve(f.input, f.living, 1, notes), null);
  assert.equal(notes.blocker, undefined);
});

// ---- bounded stall deadline ------------------------------------------------------------------------------------------

test("the stall deadline is bounded and shorter than two hours", () => {
  assert.ok(Number.isSafeInteger(COLLECTION_STALL_MS) && COLLECTION_STALL_MS >= 10 * MIN && COLLECTION_STALL_MS <= 120 * MIN);
});

test("a hung collection before the purchase is cancelled at the deadline and refunds exactly once", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  assert.equal(f.funds.cashISK, 70);
  f.collection.reconcile(f.living, 2_000);           // hauler assigned, then it never moves again
  watch(f, 2_000 + MIN, 2_000 + COLLECTION_STALL_MS - MIN);
  assert.equal(row.status, "purchasing", "still inside the deadline");
  watch(f, 2_000 + COLLECTION_STALL_MS, 2_000 + COLLECTION_STALL_MS + 4 * MIN);
  assert.equal(job.collectionError, "COLLECTION_STALLED");
  assert.equal(row.status, "rejected");
  assert.equal(row.reason, "collection-lost-before-purchase");
  assertBalanced(f);
  assert.equal(f.fills, 0);
  assert.equal(f.flight.freightJobID, null);
  assert.equal(job.collectionClosed, true);
  assert.equal(f.closed.length, 1, "the job is closed once");
  // A restart: a fresh collection service over the same saved state does nothing more.
  const again = f.make({});
  for (let i = 0; i < 3; i++) again.reconcile(f.living, 2_000 + COLLECTION_STALL_MS + (10 + i) * MIN);
  assertBalanced(f);
  assert.equal(f.closed.length, 1);
});

test("a hung collection after the purchase ends lost through collect(lost) at the deadline, once", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.stationID = foreign; job.status = "delivery_pending";
  f.collection.reconcile(f.living, 3_000);
  await f.exchange.recover();
  assert.equal(row.status, "awaiting_collection");
  f.collection.reconcile(f.living, 4_000);           // return leg begins; then the flight freezes
  assert.equal(job.status, "in_transit");
  const frozenAt = 4_000;
  watch(f, frozenAt + MIN, frozenAt + COLLECTION_STALL_MS - MIN);
  assert.equal(row.status, "awaiting_collection");
  watch(f, frozenAt + COLLECTION_STALL_MS, frozenAt + COLLECTION_STALL_MS + 3 * MIN);
  assert.equal(row.status, "lost");
  assert.equal(f.funds.spentISK, 30, "the goods were paid for and are lost with the hull's cargo, never credited home");
  assert.equal(f.credits.size, 0);
  assert.equal(f.funds.escrowISK, 0);
  assert.equal(f.flight.freightJobID, null);
  assert.equal(f.closed.length, 1);
  const spent = f.funds.spentISK;
  f.make({}).reconcile(f.living, frozenAt + COLLECTION_STALL_MS + 20 * MIN);
  assert.equal(f.funds.spentISK, spent);
  assert.equal(f.credits.size, 0);
});

test("a collection that keeps making progress is never cancelled by the deadline", async () => {
  const f = fixture(), { row } = await reserve(f, 0);
  const leg = Math.floor(COLLECTION_STALL_MS * 0.6);
  let at = 0;
  for (let n = 1; n <= 12; n++) {               // 12 legs, each well inside the deadline, together far beyond it
    f.flight.currentNodeIndex = n;
    watch(f, at, at + leg);
    at += leg;
  }
  assert.ok(at > 4 * COLLECTION_STALL_MS);
  assert.equal(row.status, "purchasing");
  assert.equal(f.funds.escrowISK, 30);
});

test("a held flight (no movement) is cancelled even though the hauler keeps being touched every pulse", async () => {
  const f = fixture(), { row, job } = await reserve(f, 0);
  for (let at = 0; at <= COLLECTION_STALL_MS + 5 * MIN; at += MIN) {
    f.flight.lastError = `EMPIRE_TERRITORY_ROUTE_REFUSED@${at}`;       // churn that is not progress
    f.collection.reconcile(f.living, at);
  }
  assert.equal(job.collectionError, "COLLECTION_STALLED");
  assert.equal(row.status, "rejected");
  assertBalanced(f);
});

test("a reservation whose route can never be assigned does not hang: it is cancelled at the deadline", async () => {
  const f = fixture({ assignRoute: () => false });
  const { row, job } = await reserve(f, 0);
  for (let at = MIN; at <= COLLECTION_STALL_MS + 3 * MIN; at += MIN) f.collection.reconcile(f.living, at);
  assert.equal(job.status === "reserving" || job.collectionClosed, true);
  assert.equal(job.collectionError, "COLLECTION_STALLED");
  assert.equal(row.status, "rejected");
  assertBalanced(f);
  assert.equal(f.flight.freightJobID, null);
});

// ---- the world clock keeps running while the server is off ------------------------------------------------------------

test("an in-flight collection is not cancelled by the first reconcile after a long stop; only a full deadline without progress in the new run cancels it", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  watch(f, 2_000, 2_000 + 5 * MIN);                                   // running, then the server stops
  const downFor = 8 * 60 * MIN, back = 2_000 + 5 * MIN + downFor;
  const restarted = f.make({});
  restarted.reconcile(f.living, back);
  assert.equal(job.status, "in_transit", "not cancelled on the first pass after the restart");
  assert.equal(row.status, "purchasing");
  assert.equal(f.funds.escrowISK, 30);
  watch(f, back + MIN, back + COLLECTION_STALL_MS - MIN, restarted);
  assert.equal(row.status, "purchasing", "still inside a full deadline of the new run");
  watch(f, back + COLLECTION_STALL_MS, back + COLLECTION_STALL_MS + 4 * MIN, restarted);
  assert.equal(job.collectionError, "COLLECTION_STALLED");
  assert.equal(row.status, "rejected");
  assertBalanced(f);
});

test("a bought cargo is not written off by a long stop while the hauler is fine", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.stationID = foreign; job.status = "delivery_pending";
  f.collection.reconcile(f.living, 3_000); await f.exchange.recover();
  f.collection.reconcile(f.living, 4_000);                            // returning with the goods
  assert.equal(row.status, "awaiting_collection");
  const back = 4_000 + 8 * 60 * MIN;
  f.make({}).reconcile(f.living, back);
  assert.equal(row.status, "awaiting_collection", "the paid goods are still the hauler's");
  f.flight.stationID = home; job.status = "delivery_pending";
  const restarted = f.make({});
  restarted.reconcile(f.living, back + MIN); restarted.reconcile(f.living, back + 2 * MIN);
  assert.equal(row.status, "settled");
  assert.equal(f.credits.size, 1);
});

test("a clock jump inside one run is not a stall either", async () => {
  const f = fixture(), { row } = await reserve(f, 0);
  watch(f, MIN, 6 * MIN);
  f.collection.reconcile(f.living, 6 * MIN + 3 * COLLECTION_STALL_MS);   // the clock moved, no reconcile in between
  assert.equal(row.status, "purchasing");
  assert.ok(COLLECTION_UNWATCHED_MS < COLLECTION_STALL_MS);
});

// ---- a purchase with a live market saga is never cancelled by the deadline ---------------------------------------------

test("a purchase with a live market saga is not cancelled at the deadline; the clock restarts when the saga resolves", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  watch(f, 2_000, 2_000 + 5 * MIN);
  row.marketSaga = { startedAtMs: 2_000 };                              // the purchase is in flight at the market
  const sagaEnds = 2_000 + 5 * MIN + 3 * COLLECTION_STALL_MS;
  watch(f, 2_000 + 6 * MIN, sagaEnds);                                  // far past the deadline
  assert.equal(job.status, "in_transit", "the job is not cancelled while the saga is live");
  assert.equal(row.status, "purchasing");
  assert.equal(f.funds.escrowISK, 30);
  delete row.marketSaga;                                                // resolved without leaving 'purchasing'
  watch(f, sagaEnds + MIN, sagaEnds + COLLECTION_STALL_MS - MIN);
  assert.equal(row.status, "purchasing", "a full deadline starts when the saga is gone");
  watch(f, sagaEnds + COLLECTION_STALL_MS, sagaEnds + COLLECTION_STALL_MS + 3 * MIN);
  assert.equal(job.collectionError, "COLLECTION_STALLED");
  assert.equal(row.status, "rejected");
  assertBalanced(f);
});

test("a saga that goes live just before the deadline protects the job on the very next reconcile", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  watch(f, 2_000, 2_000 + COLLECTION_STALL_MS - MIN);                   // 29 idle minutes: deadline is one minute away
  row.marketSaga = { startedAtMs: 2_000 + COLLECTION_STALL_MS - MIN };  // the purchase starts between two pulses
  f.collection.reconcile(f.living, 2_000 + COLLECTION_STALL_MS + 2 * MIN);
  assert.equal(job.status, "in_transit");
  assert.equal(row.status, "purchasing");
  assert.equal(f.funds.escrowISK, 30);
});

// ---- a stalled hauler goes home, it does not idle -------------------------------------------------------------------

test("a hauler caught mid-route keeps the cancelled job until it docks, so its route stays legal, then returns to normal duty", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "virtual_crossing";                                   // in the air, and stuck
  watch(f, 2_000 + MIN, 2_000 + COLLECTION_STALL_MS + 2 * MIN);
  assert.equal(job.collectionError, "COLLECTION_STALLED");
  assert.equal(row.status, "rejected");
  assertBalanced(f);                                                     // money back already
  assert.equal(f.flight.freightJobID, job.jobID, "still bound, flying out its own route");
  assert.equal(job.collectionClosed, undefined, "not closed while the hauler is away");
  const route = job.routeSpec;
  assert.equal(publicRouteAllowed({ world: f.world, flight: f.flight, route, atWar: () => false }), true,
    "the flight may keep flying a route that runFlight would refuse without the job");
  f.flight.phase = "docked";                                             // it arrived
  watch(f, 2_000 + COLLECTION_STALL_MS + 3 * MIN, 2_000 + COLLECTION_STALL_MS + 5 * MIN);
  assert.equal(f.flight.freightJobID, null, "released at the dock: normal duty");
  assert.equal(job.collectionClosed, true);
  assert.equal(f.closed.length, 1);
  assertBalanced(f);
});

test("a hauler that cannot move is released after one more deadline so the collection slot is not held for ever", async () => {
  const f = fixture(), { job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.phase = "virtual_crossing";
  const cancelledAt = 2_000 + COLLECTION_STALL_MS;
  watch(f, 2_000 + MIN, cancelledAt + 2 * MIN);
  assert.equal(f.flight.freightJobID, job.jobID);
  watch(f, cancelledAt + 3 * MIN, cancelledAt + COLLECTION_STALL_MS - MIN);
  assert.equal(job.collectionClosed, undefined, "still inside the extra deadline");
  watch(f, cancelledAt + COLLECTION_STALL_MS, cancelledAt + COLLECTION_STALL_MS + 4 * MIN);
  assert.equal(job.collectionClosed, true);
  assert.equal(f.flight.freightJobID, null);
  assert.equal(f.closed.length, 1);
  assertBalanced(f);
});

test("a slow fill after the deadline is not lost: the order is never cancelled under the buyer and the goods are collected", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.stationID = foreign; job.status = "delivery_pending";
  f.collection.reconcile(f.living, 3_000);                              // arrived at the market, purchase ready
  row.marketSaga = { startedAtMs: 3_000 };                              // the fill is slow: the saga is live
  const filled = 3_000 + COLLECTION_STALL_MS + 15 * MIN;                // 45 minutes later
  watch(f, 3_000 + MIN, filled);
  assert.equal(job.collectionError, undefined, "never marked stalled while the fill can still land");
  assert.equal(row.status, "purchasing");
  delete row.marketSaga;
  await f.exchange.recover();                                           // the fill lands
  assert.equal(f.fills, 1);
  assert.equal(row.status, "awaiting_collection");
  f.collection.reconcile(f.living, filled + MIN);                       // return leg starts
  f.flight.stationID = home; job.status = "delivery_pending";
  f.collection.reconcile(f.living, filled + 2 * MIN); f.collection.reconcile(f.living, filled + 3 * MIN);
  assert.equal(row.status, "settled", "delivered, not lost");
  assert.equal(f.credits.size, 1);
});

test("no stall clock while the purchase step owns the trade: a saga live for 2 h, then completing, ends delivered", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.stationID = foreign; job.status = "delivery_pending";
  f.collection.reconcile(f.living, 3_000);
  row.marketSaga = { startedAtMs: 3_000 };
  const done = 3_000 + 120 * MIN;
  watch(f, 3_000 + MIN, done);
  assert.equal(job.collectionError, undefined);
  assert.equal(row.status, "purchasing");
  delete row.marketSaga;
  await f.exchange.recover();
  assert.equal(row.status, "awaiting_collection");
  f.collection.reconcile(f.living, done + MIN);
  f.flight.stationID = home; job.status = "delivery_pending";
  f.collection.reconcile(f.living, done + 2 * MIN); f.collection.reconcile(f.living, done + 3 * MIN);
  assert.equal(row.status, "settled", "never collect(lost)");
  assert.equal(f.credits.size, 1);
});

test("docked at the market with the purchase not yet recorded is not a stall either (no refund racing a fill on its way)", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  f.collection.reconcile(f.living, 2_000);
  f.flight.stationID = foreign; job.status = "delivery_pending";
  f.collection.reconcile(f.living, 3_000);                              // arrived; the exchange has not started the saga
  watch(f, 3_000 + MIN, 3_000 + 3 * COLLECTION_STALL_MS);
  assert.equal(job.collectionError, undefined);
  assert.equal(row.status, "purchasing");
  assert.equal(f.funds.escrowISK, 30);
  await f.exchange.recover();                                           // the purchase proceeds normally afterwards
  assert.equal(f.fills, 1);
  assert.equal(row.status, "awaiting_collection");
});

// ---- an unstarted purchase at the market is bounded by 2 h of WATCHED time ------------------------------------------

function atMarket(f, job) {                    // arrived; the exchange has not recorded a saga
  f.collection.reconcile(f.living, 2_000);
  f.flight.stationID = foreign; job.status = "delivery_pending";
  f.collection.reconcile(f.living, 3_000);
}

test("b30: a purchase that waited out its 2 h at the market writes one cancelled line naming the wait", async () => {
  const f = fixture(), logs = [], collection = f.make({ log: line => logs.push(line) });
  const { job } = await reserve(f, 1_000);
  collection.reconcile(f.living, 2_000);
  f.flight.stationID = foreign; job.status = "delivery_pending";
  collection.reconcile(f.living, 3_000);
  watch(f, 3_000 + MIN, 3_000 + COLLECTION_PURCHASE_WAIT_MS + 5 * MIN, collection);
  assert.equal(job.collectionError, "COLLECTION_PURCHASE_TIMEOUT");
  const lines = logs.filter(line => line.startsWith("[StationCollection] "));
  assert.equal(lines.length, 1);
  assert.ok(lines[0].startsWith(`[StationCollection] cancelled job=${job.jobID} `), lines[0]);
  assert.match(lines[0], / flight=hauler phase=\S+ system=\S+ error=COLLECTION_PURCHASE_TIMEOUT purchase_wait_min=1[2-3]\d$/);
});

test("an unstarted purchase at the market is refunded exactly once after 2 h watched, and the slot is freed", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  atMarket(f, job);
  watch(f, 3_000 + MIN, 3_000 + COLLECTION_PURCHASE_WAIT_MS - 2 * MIN);
  assert.equal(row.status, "purchasing", "still inside the cap");
  assert.equal(f.funds.escrowISK, 30);
  watch(f, 3_000 + COLLECTION_PURCHASE_WAIT_MS - MIN, 3_000 + COLLECTION_PURCHASE_WAIT_MS + 5 * MIN);
  assert.equal(job.collectionError, "COLLECTION_PURCHASE_TIMEOUT");
  assert.equal(row.status, "rejected");
  assertBalanced(f);
  assert.equal(f.fills, 0);
  assert.equal(job.collectionClosed, true, "slot freed");
  assert.equal(f.flight.freightJobID, null);
  assert.equal(f.closed.length, 1);
  watch(f, 3_000 + COLLECTION_PURCHASE_WAIT_MS + 6 * MIN, 3_000 + COLLECTION_PURCHASE_WAIT_MS + 9 * MIN, f.make({}));
  assertBalanced(f);
  assert.equal(f.closed.length, 1, "no second refund after a restart");
  assert.equal(Object.values(f.state.jobs).filter(j => j.stationCollection &&
    ["reserving", "in_transit", "delivery_pending"].includes(j.status)).length, 0, "no active collection holds a slot");
});

test("downtime does not count towards the 2 h cap", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  atMarket(f, job);
  const stop = 3_000 + 60 * MIN;
  watch(f, 3_000 + MIN, stop);                                           // one hour watched, then the server stops
  const back = stop + 10 * 60 * MIN;
  const restarted = f.make({});
  watch(f, back, back + 55 * MIN, restarted);                             // 55 more minutes: 1 h 55 m watched in all
  assert.equal(row.status, "purchasing", "ten hours of downtime are not waiting");
  assert.equal(f.funds.escrowISK, 30);
  watch(f, back + 56 * MIN, back + 70 * MIN, restarted);                 // now past 2 h watched
  assert.equal(row.status, "rejected");
  assertBalanced(f);
});

test("a saga that appears at 1 h 59 m means no refund, and the count starts over when it resolves", async () => {
  const f = fixture(), { row, job } = await reserve(f, 1_000);
  atMarket(f, job);
  watch(f, 3_000 + MIN, 3_000 + 119 * MIN);
  assert.equal(row.status, "purchasing");
  row.marketSaga = { startedAtMs: 3_000 + 119 * MIN };
  const sagaEnds = 3_000 + 119 * MIN + 5 * 60 * MIN;
  watch(f, 3_000 + 120 * MIN, sagaEnds);                                  // 5 h with the saga live
  assert.equal(row.status, "purchasing");
  assert.equal(f.funds.escrowISK, 30);
  delete row.marketSaga;                                                  // resolved, still purchasing
  watch(f, sagaEnds + MIN, sagaEnds + 119 * MIN);
  assert.equal(row.status, "purchasing", "a full 2 h again, not the old 1 h 59 m");
  watch(f, sagaEnds + 120 * MIN, sagaEnds + 125 * MIN);
  assert.equal(row.status, "rejected");
  assertBalanced(f);
});
