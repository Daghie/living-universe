"use strict";

// A grounded pilot fetches a ship from a station of its faction. The deployment
// supply and the world are small fakes here so the trip's rules can be exercised
// at scale and quickly; livingShipFetchWorld.test.js runs the real ledger,
// territories and routes.
//
// World: systems 1..8 in a line, one station per system with the same number.
// Stock is held in `holdings` by station. The fake supply keeps the contract the
// real one has: reserve takes units out of the station's stock under a
// deterministic token, issue turns the reservation into the pilot's ship, cancel
// puts the units back, and every call with the same token is a replay.

const test = require("node:test");
const assert = require("node:assert/strict");
const { createShipFetch, BLOCKED_NO_FIT, BLOCKED_NO_ROUTE, BLOCKED_NO_SURPLUS } = require("../src/space/npc/ambientTraffic/livingShipFetch");
const reach = require("../src/space/npc/ambientTraffic/territoryReach");

const T = 1_700_000_000_000;
const FIT = [{ typeID: 1, quantity: 1 }, { typeID: 2, quantity: 3 }];
const FACTION = 500010;

function neighbours(ids) {
  const graph = new Map(ids.map(id => [id, []]));
  for (let i = 0; i + 1 < ids.length; i += 1) { graph.get(ids[i]).push(ids[i + 1]); graph.get(ids[i + 1]).push(ids[i]); }
  return graph;
}

function scene({ systems = 8, allowedSystems = null, perWave = 24, fitItems = FIT } = {}) {
  const ids = Array.from({ length: systems }, (_, index) => index + 1);
  const graph = neighbours(ids);
  const allowed = allowedSystems || ids;
  const holdings = new Map();                 // `${station}:${type}` -> units
  const reservations = new Map();             // token -> { station, items, status, corporationID }
  const log = { resolve: 0, reserve: 0, cancel: 0, draw: 0, routes: 0 };
  const held = (station, type) => holdings.get(`${station}:${type}`) || 0;
  const put = (station, items, sign) => { for (const item of items) holdings.set(`${station}:${item.typeID}`, held(station, item.typeID) + sign * item.quantity); };
  const stock = (station, copies) => put(station, fitItems, copies);
  const tokenOf = actor => `${actor.actorID}:${actor.stockGeneration || 0}:d`;
  const supply = {
    reserveFit(actor, shipTypeID, options) {
      log.reserve += 1;
      const token = tokenOf(actor), station = options.stationID;
      const replay = reservations.get(token);
      if (replay) return replay.station === station ? { status: "reserved", token } : { status: "refused" };
      if (!fitItems.every(item => held(station, item.typeID) >= item.quantity)) return { status: "refused" };
      put(station, fitItems, -1);
      reservations.set(token, { station, items: fitItems, status: "reserved", corporationID: actor.corporationID });
      return { status: "reserved", token };
    },
    reservedFit(actor) {
      const row = reservations.get(tokenOf(actor));
      return row && row.status === "reserved" ? { corporationID: row.corporationID, token: tokenOf(actor), stationID: row.station } : null;
    },
    cancelFit(actor, heldFit) {
      log.cancel += 1;
      const row = reservations.get(heldFit.token);
      if (!row || row.status !== "reserved") return false;
      put(row.station, row.items, 1); row.status = "cancelled";
      return true;
    },
    draw(actor, shipTypeID, options) {
      log.draw += 1;
      const token = tokenOf(actor), row = reservations.get(token);
      if (!row || row.status !== "reserved" || row.station !== options.stationID) return "refused";
      row.status = "issued";
      actor.stockReservationID = token; actor.stockBaseStationID = row.station;
      actor.stockDrawn = true; actor.awaitingStockShipTypeID = 0;
      return "drawn";
    },
  };
  const state = { actors: {}, flights: {}, metrics: {} };
  const base = { operatingSystemIDs: allowed };
  const territories = { forState: () => ({ present: true, baseFor: () => base, empireCorporation: () => null }) };
  const authority = { graph, area: () => new Map() };
  const worldData = { getStationByID: id => (id >= 1 && id <= systems ? { stationID: id, solarSystemID: id } : null) };
  const allowsRoute = (_state, _flight, route) => route.systemIDs.every(id => allowed.includes(id));
  const stockRows = () => [...holdings].filter(([, units]) => units > 0).map(([key, units]) => {
    const [stationID, typeID] = key.split(":").map(Number);
    return { factionID: FACTION, stationID, typeID, available: units };
  });
  const make = (extra = {}) => createShipFetch({
    deploymentSupply: supply,
    getLedger: () => ({ factionResources: { listBalances: stockRows } }),
    resolveFit: actor => { log.resolve += 1; return { items: fitItems }; },
    worldData, territories, allowsRoute, getAuthority: () => authority,
    reach: { ...reach, reach: (...args) => { log.routes += 1; return reach.reach(...args); } },
    travelMs: jumps => 60_000 * (jumps + 1), boardingMs: 10_000, waveMs: 1000, perWave,
    originStationID: flight => flight.stationID, markActorDirty: () => {}, markMetaDirty: () => {},
    ...extra,
  });
  let counter = 0;
  const pilot = (station, extra = {}) => {
    counter += 1;
    const id = `p${String(counter).padStart(5, "0")}`;
    state.flights[`f${id}`] = { flightID: `f${id}`, phase: "docked", stationID: station, homeCorporationID: 1, operationalBaseStationID: station };
    state.actors[id] = { actorID: id, flightID: `f${id}`, corporationID: 1, factionID: FACTION, shipTypeID: 9, homeStationID: station,
      stockDrawn: false, awaitingStockShipTypeID: 9, stockGeneration: 1, awaitingStockSinceMs: T - 45 * 60_000, ...extra };
    return state.actors[id];
  };
  const unitsOf = type => [...holdings].filter(([key]) => key.endsWith(`:${type}`)).reduce((sum, [, units]) => sum + units, 0) +
    [...reservations.values()].filter(row => row.status === "reserved" || row.status === "issued")
      .reduce((sum, row) => sum + row.items.filter(item => item.typeID === type).reduce((s, item) => s + item.quantity, 0), 0);
  return { state, stock, supply, reservations, holdings, held, log, pilot, make, unitsOf, graph };
}

test("haulers have one 45-minute window for the whole fit, including a partly delivered or assigned load", () => {
  const s = scene();
  s.stock(3, 2);
  const p = s.pilot(1, { awaitingStockSinceMs: T });
  const d = demands({ [p.actorID]: { demandID: "LER-clock", status: "pending", inProgress: true } });
  const fetch = s.make({ replacementDemands: d.api });
  fetch.wave(s.state, T);
  assert.equal(p.fetch, undefined, "the hauler goes first");
  assert.equal(s.log.reserve, 0, "remote stock stays available for hauling during the wait");
  s.holdings.set("1:1", 1); // a hull arrives, but its three modules have not
  fetch.wave(s.state, T + 45 * 60_000 - 1, { force: true });
  assert.equal(p.fetch, undefined, "a partial fit does not complete or restart the clock");
  fetch.wave(s.state, T + 45 * 60_000, { force: true });
  assert.equal(p.fetch.sourceStationID, 3, "assigned but late uses the same deadline");
  assert.equal(p.awaitingStockSinceMs, T);
});

test("a complete home fit wins over fetching, irrespective of replacement demand status", () => {
  const s = scene();
  s.stock(1, 1); s.stock(2, 1);
  const p = s.pilot(1);
  s.make().wave(s.state, T);
  assert.equal(p.fetch, undefined, "the normal home stock draw owns this fit");
  assert.equal(s.log.reserve, 0);
});

test("a complete home fit resets the continuous missing-fit clock", () => {
  const s = scene(); s.stock(2, 2);
  const p = s.pilot(1, { awaitingStockSinceMs: T });
  const fetch = s.make();
  fetch.wave(s.state, T);
  s.stock(1, 1);
  fetch.wave(s.state, T + 20 * 60_000, { force: true });
  assert.equal(p.awaitingStockSinceMs, 0);
  s.stock(1, -1);
  fetch.wave(s.state, T + 30 * 60_000, { force: true });
  assert.equal(p.awaitingStockSinceMs, T + 30 * 60_000);
  fetch.wave(s.state, T + 45 * 60_000, { force: true });
  assert.equal(p.fetch, undefined);
  fetch.wave(s.state, T + 75 * 60_000, { force: true });
  assert.ok(p.fetch);
});

test("a refused departure checkpoint keeps the one committed reservation for retry", () => {
  const s = scene(); s.stock(2, 1);
  const p = s.pilot(1);
  const fetch = s.make({ checkpoint: () => false });
  assert.throws(() => fetch.wave(s.state, T), /SHIP_FETCH_DEPARTURE_CHECKPOINT_PENDING/);
  assert.ok(p.fetch);
  assert.equal(s.log.reserve, 1);
  const token = p.fetch.token;
  s.make().wave(s.state, T + 1000);
  assert.equal(p.fetch.token, token);
  assert.equal(s.log.reserve, 1);
});

test("a confirmed capsule death releases only its reserved fit and restarts the home wait", () => {
  const s = scene(); s.stock(2, 1);
  const p = s.pilot(1);
  const fetch = s.make();
  fetch.wave(s.state, T);
  const generation = p.stockGeneration;
  assert.equal(s.held(2, 1), 0);
  assert.equal(fetch.capsuleLost(s.state, p, T + 1000), true);
  assert.equal(p.fetch, undefined);
  assert.equal(p.stockDrawn, false);
  assert.equal(p.currentSystemID, 1);
  assert.equal(p.awaitingStockSinceMs, T + 1000);
  assert.equal(p.stockGeneration, generation + 1, "the cancelled fit advances before the new wait can be captured");
  assert.equal(s.held(2, 1), 1);
  assert.equal(fetch.capsuleLost(s.state, p, T + 2000), false);
  assert.equal(p.stockGeneration, generation + 1, "replay cannot advance the fit generation twice");
  fetch.wave(s.state, T + 2000, { force: true });
  assert.equal(p.fetch, undefined);
});

test("a pilot may take another station's spare after the wait, using only its exact fit", () => {
  const s = scene();
  s.stock(2, 2);
  s.pilot(2, { stockDrawn: true, stockReservationID: "lender" });
  const p = s.pilot(1);
  s.make().wave(s.state, T);
  assert.equal(p.fetch.sourceStationID, 2, "spares are available to a grounded faction pilot");
  assert.equal(s.held(2, 1), 1);
  assert.equal(s.held(2, 2), 3);
});

test("a confirmed loss of the pilot's freight permits fetching before 45 minutes", () => {
  const s = scene();
  s.stock(3, 1);
  const p = s.pilot(1, { awaitingStockSinceMs: T, fetchFreightLostAtMs: T + 1000 });
  s.make().wave(s.state, T + 1000);
  assert.equal(p.fetch.sourceStationID, 3);
});

test("a missing wait timestamp starts one clock and survives reconstruction", () => {
  const s = scene();
  s.stock(2, 1);
  const p = s.pilot(1, { awaitingStockSinceMs: 0 });
  s.make().wave(s.state, T);
  assert.equal(p.awaitingStockSinceMs, T);
  assert.equal(p.fetch, undefined);
  s.make().wave(s.state, T + 45 * 60_000 - 1);
  assert.equal(p.fetch, undefined);
  s.make().wave(s.state, T + 45 * 60_000);
  assert.ok(p.fetch);
});

test("a pending native custody return cannot reserve another fit through fetching", () => {
  const s = scene(); s.stock(2, 1);
  const p = s.pilot(1);
  s.make({ isPending: actor => actor === p }).wave(s.state, T);
  assert.equal(p.fetch, undefined);
  assert.equal(s.log.reserve, 0);
  assert.equal(s.held(2, 1), 1);
});

test("a saved virtual fetch keeps its original deadlines without restarting native travel", () => {
  const s = scene(); s.stock(2, 1);
  const p = s.pilot(1);
  s.make().wave(s.state, T);
  delete p.fetch.nativeTravel; // the exact pre-#295 saved trip shape
  const trip = p.fetch;
  const unexpected = () => assert.fail("legacy virtual trip entered the native travel owner");
  const fetch = s.make({ travel: { tick() {}, recover: unexpected, track: unexpected,
    advance: unexpected, boarded: unexpected, cleanup: unexpected } });
  fetch.wave(s.state, trip.arriveAtMs - 1);
  assert.equal(p.fetch.phase, "outbound");
  fetch.wave(s.state, trip.arriveAtMs + 1000);
  assert.equal(p.fetch.phase, "returning");
  fetch.wave(s.state, p.fetch.returnAtMs + 1000);
  assert.equal(p.fetch, undefined);
  assert.equal(s.log.draw, 1);
});

test("unreachable stock logs the pilot, exact ship, both locations and the route refusal once", () => {
  const s = scene({ systems: 6, allowedSystems: [1, 2, 3] });
  s.stock(5, 1);
  const p = s.pilot(1, { pilot: { name: "Waiting Pilot" }, shipName: "Role ship" });
  const warnings = [];
  const fetch = s.make({ warn: line => warnings.push(line) });
  fetch.wave(s.state, T);
  fetch.wave(s.state, T + 2000);
  assert.equal(warnings.length, 1, "an unchanged blocker does not flood the log");
  for (const fact of [p.actorID, "Waiting Pilot", "Role ship", "9", "station 1", "station 5", "NO_LEGAL_ROUTE_TO_STOCK"]) {
    assert.ok(warnings[0].includes(fact), fact);
  }
});

test("a route rejected by the final travel authority names the stock location in the warning", () => {
  const s = scene(); s.stock(2, 1);
  const p = s.pilot(1), warnings = [];
  s.make({ allowsRoute: () => false, warn: line => warnings.push(line) }).wave(s.state, T);
  assert.equal(p.fetch, undefined);
  assert.equal(s.log.reserve, 0);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /station 2.*travel authority refused/);
});

test("pilots leave nearest first, a bounded number per wave, and never share a fit", () => {
  const s = scene({ perWave: 4 });
  s.stock(2, 3); s.stock(4, 10);                 // three fits one jump away, plenty three jumps away
  const pilots = Array.from({ length: 9 }, () => s.pilot(1));
  const before = [s.unitsOf(1), s.unitsOf(2)];
  const fetch = s.make();

  let summary = fetch.wave(s.state, T);
  assert.equal(summary.dispatched, 4, "the wave is capped");
  const first = pilots.filter(p => p.fetch);
  assert.deepEqual(first.map(p => p.actorID), pilots.slice(0, 4).map(p => p.actorID), "ties broken by actor number");
  assert.deepEqual(first.map(p => p.fetch.sourceStationID), [2, 2, 2, 4], "the nearest station until its fits run out");
  assert.equal(s.held(2, 1), 0);
  assert.equal(new Set(first.map(p => p.fetch.token)).size, 4, "one reservation per pilot");

  summary = fetch.wave(s.state, T + 2000);
  assert.equal(summary.dispatched, 4);
  summary = fetch.wave(s.state, T + 4000);
  assert.equal(summary.dispatched, 1, "the last pilot leaves when the earlier waves' trips are counted");
  assert.equal(pilots.filter(p => p.fetch).length, 9);
  assert.equal(s.state.metrics.fetchDispatched, 9);
  assert.deepEqual([s.unitsOf(1), s.unitsOf(2)], before, "reserved units are still the same units");
});

test("a pilot boards at the station that holds the fit, flies it home, and only then is the flight free of it", () => {
  const s = scene();
  s.stock(3, 1);
  const p = s.pilot(1);
  const released = [];
  const fetch = s.make({ onReleased: actor => released.push(actor.actorID) });
  fetch.wave(s.state, T);
  assert.equal(p.fetch.phase, "outbound");
  assert.equal(p.fetch.jumps, 2);
  assert.equal(fetch.busy(p), true);
  assert.equal(p.stockDrawn, false);

  fetch.wave(s.state, T + 10_000);                       // still travelling
  assert.equal(p.fetch.phase, "outbound");
  fetch.wave(s.state, T + p.fetch.arriveAtMs - T + 1000);
  assert.equal(p.fetch.phase, "returning");
  assert.equal(p.stockDrawn, true);
  assert.equal(p.stockReservationID, `${p.actorID}:1:d`);
  assert.equal(p.stockBaseStationID, 3, "issued at the station that held it");
  assert.equal(fetch.busy(p), true, "still flying home");

  fetch.wave(s.state, p.fetch.returnAtMs + 1000);
  assert.equal(p.fetch, undefined);
  assert.equal(fetch.busy(p), false);
  assert.deepEqual(released, [p.actorID]);
  assert.equal(s.state.metrics.fetchCompleted, 1);
  assert.equal(s.state.metrics.stockGroundedPilotsReleased, 1);
  assert.equal(s.held(3, 1), 0);
});

test("no legal route, or no complete fit anywhere, leaves the pilot grounded with the reason", () => {
  const s = scene({ systems: 6, allowedSystems: [1, 2, 3] });
  s.stock(5, 2);                                          // a fit exists, but outside the pilot's space
  const blocked = s.pilot(1);
  const fetch = s.make();
  fetch.wave(s.state, T);
  assert.equal(blocked.fetch, undefined);
  assert.equal(blocked.fetchBlocked, BLOCKED_NO_ROUTE);
  assert.equal(s.state.metrics.fetchBlockedNoRoute, 1);
  assert.equal(s.held(5, 1), 2, "nothing was reserved");

  const empty = scene();
  const nobody = empty.pilot(1);
  const other = empty.make();
  other.wave(empty.state, T);
  assert.equal(nobody.fetchBlocked, BLOCKED_NO_FIT);
  assert.equal(empty.state.metrics.fetchBlockedNoFit, 1);

  // A fit appears inside the pilot's space: the reason clears and the trip starts.
  s.stock(3, 1);
  fetch.wave(s.state, T + 2000);
  assert.ok(blocked.fetch);
  assert.equal(blocked.fetchBlocked, undefined);
});

test("a restart mid-trip continues the same trip, and a reservation with no trip record is released", () => {
  const s = scene();
  s.stock(2, 2);
  const a = s.pilot(1), b = s.pilot(1);
  const total = () => [s.unitsOf(1), s.unitsOf(2)];
  const before = total();
  s.make().wave(s.state, T);
  assert.ok(a.fetch && b.fetch);
  assert.deepEqual(total(), before);
  const tokens = [a.fetch.token, b.fetch.token];

  // A fresh coordinator (a restart) over the same persisted actors and ledger.
  const restarted = s.make();
  restarted.wave(s.state, T + 1000);
  assert.deepEqual([a.fetch.token, b.fetch.token], tokens, "the trip is not re-dispatched");
  assert.equal(s.log.reserve, 2, "no second reservation");
  restarted.wave(s.state, a.fetch.arriveAtMs + 1000);
  restarted.wave(s.state, a.fetch.returnAtMs + 1000);
  assert.equal(a.fetch, undefined); assert.equal(b.fetch, undefined);
  assert.equal(s.log.draw, 2);
  assert.deepEqual(total(), before, "two complete fits, two ships, nothing created");

  // A crash between the ledger write and the actor write: the reservation exists,
  // the trip record does not. The next coordinator gives it back.
  const c = scene();
  c.stock(2, 1);
  const lost = c.pilot(1);
  c.make().wave(c.state, T);
  assert.ok(lost.fetch);
  delete lost.fetch;
  const cBefore = [c.unitsOf(1), c.unitsOf(2)];
  const again = c.make();
  const summary = again.wave(c.state, T + 1000);
  assert.equal(summary.recovered, 1, "the stale reservation was released");
  assert.equal(c.log.cancel >= 1, true);
  assert.ok(lost.fetch, "and the pilot is sent again from a clean state");
  assert.deepEqual([c.unitsOf(1), c.unitsOf(2)], cBefore);
});

test("a trip whose flight is retired before boarding gives the fit back", () => {
  const s = scene();
  s.stock(2, 1);
  const p = s.pilot(1);
  const fetch = s.make();
  fetch.wave(s.state, T);
  assert.equal(s.held(2, 1), 0);
  s.state.flights[p.flightID].retirementOperationID = "op-1";
  fetch.wave(s.state, T + 2000);
  assert.equal(p.fetch, undefined);
  assert.equal(s.held(2, 1), 1, "released where it was held");
  assert.equal(s.state.metrics.fetchCancelled, 1);
});

test("a flight retired while its pilot is flying the issued ship home lets the trip finish instead of holding retirement forever", () => {
  const s = scene();
  s.stock(2, 1);
  const p = s.pilot(1);
  const fetch = s.make();
  fetch.wave(s.state, T);
  fetch.wave(s.state, p.fetch.arriveAtMs + 1000);
  assert.equal(p.fetch.phase, "returning");
  assert.equal(p.stockDrawn, true);

  s.state.flights[p.flightID].retirementOperationID = "op-1";
  fetch.wave(s.state, p.fetch.boardedAtMs + 2000);
  assert.equal(p.fetch.phase, "returning", "the ship is already issued: it is not cancelled or re-reserved");
  assert.equal(s.state.metrics.fetchCancelled, undefined);

  fetch.wave(s.state, p.fetch.returnAtMs + 1000);
  assert.equal(p.fetch, undefined, "arrival clears the trip so the retirement blocker can clear");
  assert.equal(p.stockDrawn, true, "the issued ship stays with the pilot for the retirement to return");
  assert.equal(s.state.metrics.fetchCompleted, 1);
  assert.equal(s.state.metrics.fetchCancelled, undefined);
});

test("the stations holding a fit are searched once per faction and fit in a wave, not per grounded pilot", () => {
  const passes = pilots => {
    const s = scene({ perWave: 1 });
    s.stock(2, 5);
    for (let i = 0; i < pilots; i += 1) s.pilot(1);
    let walks = 0;
    const items = new Proxy([...FIT], { get(target, key, receiver) { if (key === Symbol.iterator) walks += 1; return Reflect.get(target, key, receiver); } });
    s.make({ resolveFit: () => ({ items }) }).wave(s.state, T);
    return walks;
  };
  assert.equal(passes(30), passes(3), "the fit is walked the same number of times for 30 grounded pilots as for 3");
});

test("planning 5,000 pilots with 1,650 grounded resolves each distinct fit once, searches once per berth, and sends a bounded wave", () => {
  const s = scene({ systems: 8, perWave: 24 });
  // Stations 1-6 are berths with pilots based at them, whose own spares are kept;
  // 7 and 8 hold surplus only.
  for (const station of [7, 8]) s.stock(station, 1000);
  let grounded = 0;
  for (let index = 0; index < 5000; index += 1) {
    const berth = 1 + (index % 6);                        // six berths
    if (index < 1650) { s.pilot(berth); grounded += 1; }
    else s.pilot(berth, { stockDrawn: true, awaitingStockShipTypeID: 0, stockReservationID: `x${index}` });
  }
  const fetch = s.make();
  const started = process.hrtime.bigint();
  const summary = fetch.wave(s.state, T);
  const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
  assert.equal(summary.grounded, grounded);
  assert.equal(summary.dispatched, 24);
  assert.equal(s.log.resolve, 1, "pilots of one doctrine share one resolution");
  assert.equal(s.log.routes, 6, "one route search per distinct berth, not per pilot");
  assert.equal(s.log.reserve, 24);
  assert.ok(elapsedMs < 1500, `the wave took ${elapsedMs} ms`);
  // Waves keep going until everybody is dispatched; the per-wave bound never moves.
  let waves = 1;
  while (Object.values(s.state.actors).some(actor => !actor.stockDrawn && !actor.fetch && waves < 100)) {
    const next = fetch.wave(s.state, T + waves * 2000);
    assert.ok(next.dispatched <= 24);
    waves += 1;
  }
  assert.equal(Object.values(s.state.actors).filter(actor => actor.fetch).length, 1650);
});

test("two pilots contend for one fit: one gets it, the other waits with a reason and never receives a copy", () => {
  const s = scene();
  s.stock(3, 1);
  const first = s.pilot(1), second = s.pilot(1);
  const before = s.unitsOf(1);
  const fetch = s.make();
  fetch.wave(s.state, T);
  assert.ok(first.fetch, "the lower actor number is served first");
  assert.equal(second.fetch, undefined);
  assert.equal(second.fetchBlocked, BLOCKED_NO_SURPLUS, "the fit it could have had went to the pilot ahead of it");
  assert.equal(s.unitsOf(1), before);
  // The winner boards and is home; the loser still has nothing, and the fit exists exactly once.
  fetch.wave(s.state, first.fetch.arriveAtMs + 1000);
  fetch.wave(s.state, first.fetch.returnAtMs + 1000);
  assert.equal(first.stockDrawn, true);
  assert.equal(second.stockDrawn, false);
  assert.equal(s.unitsOf(1), before);
  // A fit returned to the pool later is fetched by the second pilot.
  s.stock(2, 1);
  fetch.wave(s.state, first.fetch?.returnAtMs ?? T + 10_000_000);
  assert.ok(second.fetch);
  assert.equal(second.fetch.sourceStationID, 2);
});

// A pilot based at a station has that station's two complete spare fits; a station
// lends only what is above them and above what open replacements still want.
function basedPilot(s, station) {
  return s.pilot(station, { stockDrawn: true, awaitingStockShipTypeID: 0, stockReservationID: `held:${station}:${Math.random()}` });
}

test("fetching may use both local spares but never creates a third", () => {
  const s = scene();
  s.stock(2, 2);                                   // exactly the spares of the one pilot based at 2
  basedPilot(s, 2);
  const walker = s.pilot(1);
  const fetch = s.make();
  fetch.wave(s.state, T);
  assert.ok(walker.fetch, "owner #295 permits taking a spare");
  assert.equal(walker.fetch.sourceStationID, 2);
  assert.equal(s.held(2, 1), 1, "one complete spare remains");
  assert.equal(walker.fetchBlocked, undefined);

  const other = s.pilot(1);
  fetch.wave(s.state, T + 4000);
  assert.equal(other.fetch.sourceStationID, 2);
  assert.equal(s.held(2, 1), 0);
  const third = s.pilot(1);
  fetch.wave(s.state, T + 6000);
  assert.equal(third.fetch, undefined);
  assert.equal(third.fetchBlocked, BLOCKED_NO_FIT);
});

test("home boarding and open replacement stock gaps do not reserve every remote spare", () => {
  const s = scene();
  s.stock(2, 3);
  const local = s.pilot(2);                        // grounded, based at 2: two spares plus its own fit are kept
  const walker = s.pilot(1);
  const fetch = s.make();
  fetch.wave(s.state, T);
  assert.equal(walker.fetch.sourceStationID, 2);
  assert.equal(local.fetch, undefined, "a complete local fit is left to home boarding");
  assert.equal(s.held(2, 1), 2);

  const t = scene();
  t.stock(2, 2);
  const walker2 = t.pilot(1);
  const open = [{ factionID: FACTION, stationID: 2, typeID: 2, quantity: 4 }];   // an open replacement wants 4 of item 2 there
  const g = t.make({ replacementDemands: { snapshot: () => new Map(), closeForFetch: () => ({ action: "none" }), openNeeds: () => open } });
  g.wave(t.state, T);
  assert.equal(walker2.fetch.sourceStationID, 2, "an open gap is not an issued fit");
  assert.equal(t.held(2, 1), 1);
  assert.equal(t.held(2, 2), 3);
  assert.equal(open.length, 1, "the source's request stays open for haulers and factories");
});

function demands(initial) {
  const table = new Map(Object.entries(initial));
  const closed = [];
  let failNext = 0;
  return { table, closed,
    failClose(times) { failNext = times; },
    api: {
      snapshot: () => new Map([...table].filter(([, row]) => ["pending", "fulfilled"].includes(row.status))),
      openNeeds: () => [],
      closeForFetch: details => {
        if (failNext > 0) { failNext -= 1; throw new Error("ECONOMY_DOWN"); }
        const row = [...table].find(([, demand]) => demand.demandID === details.demandID);
        if (!row || row[1].status !== "pending") return { action: "none" };
        if (row[1].inProgress) return { action: "kept", demandID: details.demandID };
        row[1].status = "cancelled"; closed.push(details.demandID);
        return { action: "closed", demandID: details.demandID };
      },
    } };
}

test("a fetched ship closes the replacement its loss raised, unless that replacement is already being built", () => {
  const s = scene();
  s.stock(3, 2);
  const untouched = s.pilot(1), building = s.pilot(1);
  const d = demands({ [untouched.actorID]: { demandID: "LER-1", status: "pending", inProgress: false },
    [building.actorID]: { demandID: "LER-2", status: "pending", inProgress: true } });
  const fetch = s.make({ replacementDemands: d.api });
  fetch.wave(s.state, T);
  assert.ok(untouched.fetch && building.fetch, "both fetch: a running replacement does not stop the pilot");
  assert.deepEqual(d.closed, [], "nothing is closed before the pilot has its ship");
  fetch.wave(s.state, untouched.fetch.arriveAtMs + 1000);
  assert.deepEqual(d.closed, ["LER-1"], "the idle replacement is closed at boarding");
  assert.equal(d.table.get(building.actorID).status, "pending", "the running one is left to finish into stock");
  fetch.wave(s.state, untouched.fetch.returnAtMs + 1000);
  assert.deepEqual(d.closed, ["LER-1"], "closing is idempotent");
  assert.equal(s.state.metrics.fetchDemandsClosed, 1);
  assert.equal(building.stockDrawn, true);
  assert.equal(untouched.stockDrawn, true);
});

test("a pilot whose replacement has been delivered does not fetch, and a failed close is retried on arrival", () => {
  const s = scene();
  s.stock(3, 3);
  const delivered = s.pilot(4), loser = s.pilot(1);
  s.stock(4, 1);
  const d = demands({ [delivered.actorID]: { demandID: "LER-7", status: "fulfilled", inProgress: true },
    [loser.actorID]: { demandID: "LER-8", status: "pending", inProgress: false } });
  const fetch = s.make({ replacementDemands: d.api });
  fetch.wave(s.state, T);
  assert.equal(delivered.fetch, undefined, "it will draw its delivered replacement at home");
  assert.equal(delivered.fetchBlocked, undefined, "and is not reported blocked");
  assert.ok(loser.fetch);

  // The close fails at boarding (the economy is down, or the process died here): the
  // ship is still issued, nothing is undone, and arrival home closes the demand once.
  d.failClose(1);
  fetch.wave(s.state, loser.fetch.arriveAtMs + 1000);
  assert.equal(loser.stockDrawn, true);
  assert.equal(loser.fetch.phase, "returning");
  assert.deepEqual(d.closed, []);
  assert.equal(s.state.metrics.fetchDemandCloseFailures, 1);
  fetch.wave(s.state, loser.fetch.returnAtMs + 1000);
  assert.deepEqual(d.closed, ["LER-8"]);
  fetch.wave(s.state, loser.fetch?.returnAtMs ?? T + 99_000_000);
  assert.deepEqual(d.closed, ["LER-8"], "closed exactly once");
});

test("an older replacement request fetches before a nearer younger requester", () => {
  const s = scene();
  s.stock(4, 1);
  const young = s.pilot(3), old = s.pilot(1);
  const d = demands({ [young.actorID]: { demandID: "young", status: "pending", createdAtMs: T + 200 },
    [old.actorID]: { demandID: "old", status: "pending", createdAtMs: T + 100 } });
  s.make({ replacementDemands: d.api }).wave(s.state, T + 300);
  assert.equal(old.fetch.sourceStationID, 4, "age comes before route length and actor number");
  assert.equal(young.fetch, undefined);
  assert.equal(young.fetchBlocked, BLOCKED_NO_SURPLUS);
});

// The stock ledger's commit: the moves are made first, then saved; `failures` saves are refused. Nothing moved, nothing saved.
function commit(s, failures) {
  const listBalances = () => [...s.holdings].filter(([, units]) => units > 0).map(([key, units]) => {
    const [stationID, typeID] = key.split(":").map(Number);
    return { factionID: FACTION, stationID, typeID, available: units };
  });
  const log = { commits: 0 }, moves = () => s.log.reserve + s.log.cancel + s.log.draw;
  return { log, getLedger: () => ({ factionResources: { listBalances, transaction(run) {
    const before = moves(), result = run();
    if (moves() === before) return result;
    log.commits += 1;
    if (failures > 0) { failures -= 1; throw new Error("SAVE_REFUSED"); }
    return result;
  } } }) };
}

test("ships set aside by a departure whose save failed are given back by a later wave of the same server", () => {
  const s = scene();
  s.stock(2, 2);
  const pilots = [s.pilot(1), s.pilot(1)], units = [s.unitsOf(1), s.unitsOf(2)];
  const ledger = commit(s, 2), fetch = s.make(ledger);
  assert.throws(() => fetch.wave(s.state, T), /SAVE_REFUSED/);
  assert.deepEqual(pilots.map(p => p.fetch), [undefined, undefined]);
  assert.equal([...s.reservations.values()].filter(row => row.status === "reserved").length, 2, "set aside without a trip");
  for (const p of pilots) p.awaitingStockSinceMs = T; // no new trip in the waves below
  assert.throws(() => fetch.wave(s.state, T + 1000), /SAVE_REFUSED/, "the release itself is not saved yet");
  assert.equal(fetch.wave(s.state, T + 2000).recovered, 0, "tried again; the ledger already has both back");
  assert.deepEqual([...s.reservations.values()].map(row => row.status), ["cancelled", "cancelled"]);
  assert.deepEqual([s.held(2, 1), s.held(2, 2)], [2, 6]);
  assert.deepEqual([s.unitsOf(1), s.unitsOf(2)], units);
  assert.equal(fetch.wave(s.state, T + 3000).recovered, undefined, "and never again");
  assert.equal(ledger.log.commits, 2, "both releases are one commit");
});

test("one pilot whose left-over ship cannot be released is named and stops no other", () => {
  const s = scene();
  s.stock(2, 3);
  const pilots = [s.pilot(1), s.pilot(1), s.pilot(1)];
  s.make().wave(s.state, T);
  for (const p of pilots) { assert.ok(p.fetch); delete p.fetch; p.awaitingStockSinceMs = T; }
  const cancel = s.supply.cancelFit, warnings = [];
  s.supply.cancelFit = (actor, ...rest) => { if (actor === pilots[0]) throw new Error("BROKEN_RECORD"); return cancel(actor, ...rest); };
  const next = s.make({ warn: message => warnings.push(message) });
  assert.equal(next.wave(s.state, T + 1000).recovered, 2);
  assert.equal(next.wave(s.state, T + 2000).recovered, undefined);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], new RegExp(`${pilots[0].actorID}.*BROKEN_RECORD`));
});

test("a first release that cannot be saved is tried again without taking up the flying trips a second time", () => {
  const s = scene();
  s.stock(2, 3);
  const [flying, waiting] = [s.pilot(1), s.pilot(1)];
  s.make().wave(s.state, T);
  assert.ok(flying.fetch && waiting.fetch);
  flying.fetch.nativeTravel = true;
  delete waiting.fetch; waiting.awaitingStockSinceMs = T;
  const taken = [];
  const fetch = s.make({ ...commit(s, 1), travel: { tick() {}, track() {}, advance: () => false, recover: actor => taken.push(actor.actorID) } });
  assert.throws(() => fetch.wave(s.state, T + 1000), /SAVE_REFUSED/);
  fetch.wave(s.state, T + 2000);
  assert.deepEqual(taken, [flying.actorID]);
  assert.equal(fetch.wave(s.state, T + 3000).recovered, undefined);
});

test("one saved trip that cannot be taken up stops no other", () => {
  const s = scene();
  s.stock(2, 3);
  const pilots = [s.pilot(1), s.pilot(1)], taken = [], warnings = [];
  s.make().wave(s.state, T);
  for (const p of pilots) p.fetch.nativeTravel = true;
  const fetch = s.make({ warn: message => warnings.push(message), travel: { tick() {}, track() {}, advance: () => false, recover: actor => {
    if (actor === pilots[0]) throw new Error("BROKEN_TRIP");
    taken.push(actor.actorID);
  } } });
  assert.equal(fetch.wave(s.state, T + 1000).moving, 2);
  assert.deepEqual(taken, [pilots[1].actorID]);
  assert.match(warnings.join(), new RegExp(`${pilots[0].actorID}.*BROKEN_TRIP`));
});

test("a release the ledger puts off ends the wave and is tried again", () => {
  const s = scene();
  s.stock(2, 1);
  const p = s.pilot(1);
  s.make().wave(s.state, T);
  delete p.fetch; p.awaitingStockSinceMs = T;
  const cancel = s.supply.cancelFit;
  let owed = true;
  s.supply.cancelFit = (...args) => {
    if (owed) { owed = false; throw Object.assign(new Error("STOCK_FENCE_OWED"), { pending: true }); }
    return cancel(...args);
  };
  const next = s.make();
  assert.throws(() => next.wave(s.state, T + 1000), /STOCK_FENCE_OWED/);
  assert.equal(next.wave(s.state, T + 2000).recovered, 1);
});
