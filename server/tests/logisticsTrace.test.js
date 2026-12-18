"use strict";
require("./helpers/testEnv")();
const test = require("node:test"), assert = require("node:assert/strict");
const { createLogisticsTrace, DEFAULT_INTERVAL_MS } = require("../src/_secondary/logisticsTrace");
const { fixture, employer, NOW } = require("./helpers/factoryFreight");
const logistics = require("../src/space/npc/ambientTraffic/livingFactionLogistics");
const factionID = employer.factionID;
function offer(source, jumps, extra = {}) {
  return { factionLogistics: true, factionID, sourceStation: { stationID: source, name: `dock-${source}` },
    destinationStation: { stationID: 30, name: "factory" }, good: { typeID: 34, name: "Tritanium" },
    sourceAvailable: 100, destinationNeeded: 50, factoryInputNeeded: 50, jumps, quantity: 5, ...extra };
}
// Gate map: each station's own system sits `jumps` gates from destination 30.
function world(jumps) {
  const links = new Map(), link = (a, b) => {
    for (const [x, y] of [[a, b], [b, a]]) { if (!links.has(x)) links.set(x, []); links.get(x).push(y); }
  };
  for (const [id, count] of Object.entries(jumps)) {
    let at = 30;
    for (let i = 1; i < count; i++) { link(at, Number(id) * 1000 + i); at = Number(id) * 1000 + i; }
    if (count > 0) link(at, Number(id));
  }
  const map = { reads: 0, station: id => ({ systemID: jumps[id] === 0 ? 30 : Number(id), name: `dock-${id}` }),
    gates: system => { map.reads++; return links.get(system) || []; } };
  return map;
}
function clocked(options = {}, map = world({})) {
  let now = 0; const lines = [];
  const trace = createLogisticsTrace({ write: line => lines.push(line), clock: () => now,
    itemName: id => id === 34 ? "Tritanium" : String(id), station: map.station, gates: map.gates, ...options });
  return { trace, lines, time: value => { now = value; } };
}
const holders = rows => new Map([[`${factionID}:34`, rows.map(([stationID, surplus, factorySurplus = surplus]) =>
  ({ factionID, stationID, typeID: 34, surplus, factorySurplus }))]]);

test("ten online minutes per faction; exact medians, largest jumps and at most three samples", () => {
  const f = clocked({}, world({ 10: 1, 42: 2, 44: 4, 46: 6, 48: 8, 50: 10 }));
  function round(jumps) {
    const r = f.trace.beginRound(), near = offer(10, 1), far = offer(40 + jumps, jumps, { repositionJumps: jumps + 1 });
    r.index([near, far]); r.observe(near, "value/hold cap"); r.assigned({}, far); r.finish();
  }
  for (const jumps of [2, 4, 6]) round(jumps);
  f.time(DEFAULT_INTERVAL_MS - 1); round(8); assert.deepEqual(f.lines, []);
  f.time(DEFAULT_INTERVAL_MS); round(10);
  assert.equal(f.lines.length, 5);
  assert.match(f.lines[0], /trips=5; jumps median\/largest crew\/source=7\/11 source\/destination=6\/10/);
  assert.match(f.lines[0], /farther than nearest holder=5 of 5; reasons=value\/hold cap=5/);
  assert.equal(f.lines.filter(line => line.startsWith("[LogisticsTrace] pickup sample")).length, 3);
  assert.ok(f.lines.slice(2).every(line => line.includes("Tritanium x5") && line.includes("dock-10:1j value/hold cap")));
  round(2); assert.equal(f.lines.length, 5, "a flushed window must start a new clock");
  f.time(2 * DEFAULT_INTERVAL_MS); round(2); assert.match(f.lines[5], /trips=2/);
});

test("factory gauges count stations once, held units once, free crews, half and unmet requests", () => {
  const f = clocked({ intervalMs: 100 }); let r = f.trace.beginRound();
  r.freeCrew(factionID); r.finish(); f.time(100); r = f.trace.beginRound();
  for (const quantity of [80, 40]) r.bill({ factionID }, { station: { stationID: 10 } }, { typeID: 34, quantity });
  r.balance({ factionID, stationID: 10, typeID: 34, available: 100 });
  r.freeCrew(factionID); r.freeCrew(factionID); r.freeCrew(factionID); r.inputShare(factionID, 2);
  r.offeredInputFirst(factionID, { flightID: "a" }); r.offeredInputFirst(factionID, { flightID: "a" });
  const row = offer(20, 2); r.index([row]);
  r.request({ factionID, stationID: 30, typeID: 34, factoryNeed: 50 });
  r.observe(row, "no reachable crew"); r.finish();
  assert.match(f.lines[1], /protected factories=1; held=Tritanium=100; offers=1; free crews=3; half=2; offered first=1; took inputs=0/);
  assert.match(f.lines[1], /requests without crew=no reachable crew=1/);
});

test("claims, ties, usable alternatives, protected stock and the four-alternative sample cap", () => {
  const f = clocked({ intervalMs: 1 }, world({ 10: 1, 11: 2, 20: 2, 12: 4, 13: 5, 14: 6, 99: 3 }));
  let r = f.trace.beginRound(); r.freeCrew(factionID); r.finish(); f.time(1);
  r = f.trace.beginRound(); const near = offer(10, 1), same = offer(11, 2), chosen = offer(20, 2);
  r.bill({ factionID }, { station: { stationID: 99 } }, { typeID: 34, quantity: 100 });
  r.balance({ factionID, stationID: 99, typeID: 34, available: 100 });
  r.index([near, same, chosen, offer(12, 4), offer(13, 5), offer(14, 6)]);
  r.observe(near, "no reachable crew"); r.observe(near, "usable");
  const remaining = new Map([[near, { ...near, sourceAvailable: 0 }]]);
  r.assigned({}, chosen, remaining); r.finish(remaining);
  assert.match(f.lines[0], /farther than nearest holder=1 of 1; reasons=already claimed=1/);
  assert.match(f.lines[2], /others=dock-10:1j already claimed \| dock-11:2j other \| dock-12:4j other \| dock-13:5j other \| dock-99:3j protected$/);
});

test("nearest compares every holder with enough lendable stock, including one the planner never checked", () => {
  const map = world({ 10: 3, 15: 2, 16: 1, 20: 4 }), f = clocked({ intervalMs: 1 }, map);
  let r = f.trace.beginRound(); r.freeCrew(factionID); r.finish(); f.time(1);
  r = f.trace.beginRound();
  const checked = offer(10, 3), chosen = offer(20, 4);
  // 15 lends only to factory bills and was never checked; 16 holds less than the load.
  r.holders(holders([[10, 100], [15, 0, 100], [16, 4], [20, 100], [30, 100]]));
  r.index([checked, chosen]); r.observe(checked, "value/hold cap"); r.assigned({}, chosen);
  const ordinary = offer(20, 4, { factoryInputNeeded: 0, destinationStation: { stationID: 30, name: "factory" } });
  r.index([ordinary]); r.assigned({}, ordinary);
  assert.equal(map.reads, 0, "planning rounds search no gates");
  r.finish();
  assert.ok(map.reads > 0);
  assert.match(f.lines[0], /farther than nearest holder=2 of 2; reasons=not checked=1,value\/hold cap=1/);
  assert.match(f.lines[2], /source=dock-20; crew\/source=0j source\/destination=4j; others=dock-15:2j not checked \| dock-10:3j value\/hold cap$/);
  assert.match(f.lines[3], /others=dock-10:3j value\/hold cap$/, "ordinary loads ignore factory-only stock and short holders");
});

test("fully protected sources show their gate distance, marked protected, outside the nearest comparison", () => {
  const f = clocked({ intervalMs: 1 }, world({ 20: 4, 99: 1 })); let r = f.trace.beginRound(); r.freeCrew(factionID); r.finish(); f.time(1);
  r = f.trace.beginRound();
  const chosen = offer(20, 4);
  r.bill({ factionID }, { station: { stationID: 99 } }, { typeID: 34, quantity: 100 });
  r.balance({ factionID, stationID: 99, typeID: 34, available: 100 });
  r.holders(holders([[20, 100], [99, 0]]));
  r.index([chosen]); r.assigned({}, chosen); r.finish();
  assert.match(f.lines[0], /farther than nearest holder=0 of 1; reasons=none/);
  assert.match(f.lines[2], /others=dock-99:1j protected$/);
  assert.ok(!f.lines[2].includes("?j"));
});

test("one gate search per destination per summary; unknown systems stay unmeasured", () => {
  const map = world({ 10: 1, 20: 2 }), f = clocked({ intervalMs: 1 }, { ...map, station: id => id === 77 ? null : map.station(id) });
  let r = f.trace.beginRound(); r.freeCrew(factionID); r.finish(); f.time(1);
  r = f.trace.beginRound();
  for (let i = 0; i < 5; i++) { const row = offer(20, 2); r.index([offer(10, 1), row]); r.assigned({}, row); }
  r.assigned({}, offer(20, 2, { destinationStation: { stationID: 77, name: "lost" } }));
  r.finish();
  assert.equal(map.reads, 4, "each of the four systems is read once for the whole summary");
  assert.match(f.lines[0], /farther than nearest holder=5 of 5 \(unmeasured 1\); reasons=other=5/);
});

test("disabled trace allocates no round and logs no rare events; logging failure cannot stop work", () => {
  const f = clocked({ enabled: false });
  assert.equal(f.trace.beginRound(), null); f.trace.capsule({}, {}, "started");
  f.trace.hull({ role: "hauler", haulerMixVersion: 1, haulerSmallDoctrineID: "small", doctrineID: "big" }, 10, "issue");
  assert.deepEqual(f.lines, []);
  const bad = createLogisticsTrace({ write: () => { throw Error("log unavailable"); } });
  assert.doesNotThrow(() => bad.capsule({}, {}, "started"));
});

test("planner adapters forward existing calls and observe route refusals without querying routes", () => {
  const f = clocked({ intervalMs: 1 }, world({ 10: 1, 20: 4 })); let r = f.trace.beginRound(); r.freeCrew(factionID); r.finish(); f.time(1);
  r = f.trace.beginRound();
  const spec = {}, near = offer(10, 1, { routeSpec: spec }), chosen = offer(20, 4);
  const calls = [], planner = r.planner({
    chooseForFlight(...args) { calls.push(args); args[4](near, "usable"); return null; },
    chooseRepositionForFlight(...args) { calls.push(args); assert.equal(args[4].maximumOpportunities, 7); return chosen; },
  });
  r.index([near, chosen]);
  assert.equal(planner.chooseForFlight({}, 30, [near], {}), null);
  assert.equal(planner.chooseRepositionForFlight({}, 30, [chosen], {}, { maximumOpportunities: 7 }), chosen);
  assert.equal(calls.length, 2);
  r.refusedRoute(spec); r.assigned({}, chosen); r.finish();
  assert.match(f.lines[0], /farther than nearest holder=1 of 1; reasons=other=1/,
    "a usable crew keeps an earlier or later route refusal from mislabelling the source");
});

test("real dispatch preserves assignments, custody and route/read counts with tracing on or off", async t => {
  t.mock.method(Date, "now", () => NOW);
  async function run(enabled) {
    const f = fixture(4), lines = []; let clock = 0, reads = 0, routes = 0;
    f.credit(10, 34, 1000); f.credit(20, 34, 1000);
    f.services.requirements = () => [f.request()];
    f.services.factoryBatches = () => [f.batch(20, 100, [[34, 100]])];
    const list = f.pool.listBalances, build = f.routePlanner.buildRouteSpec;
    f.pool.listBalances = (...args) => { reads++; return list(...args); };
    f.routePlanner.buildRouteSpec = (...args) => { routes++; return build(...args); };
    const trace = createLogisticsTrace({ enabled, clock: () => clock, intervalMs: 1, write: line => lines.push(line) });
    // Rebuild the port between rounds, as the production economy does.
    f.services.trace = trace;
    await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW);
    clock = 1;
    await logistics.createFactionLogistics(f.services).plan(f.livingState, NOW + 1);
    return { jobs: f.state.jobs, population: f.livingState, stock: [...f.rows], reads, routes, lines };
  }
  const off = await run(false), on = await run(true);
  assert.ok(on.lines.some(line => line.startsWith("[LogisticsTrace] factory")));
  assert.deepEqual({ ...on, lines: [] }, { ...off, lines: [] });
});

test("capsule outcome logs distinguish boarding, arriving home, cancellation and destruction", () => {
  const { createShipFetch } = require("../src/space/npc/ambientTraffic/livingShipFetch");
  const f = clocked(), pilot = { actorID: "pilot", flightID: "flight", pilot: { name: "Pilot" },
    fetch: { phase: "outbound", originStationID: 10, sourceStationID: 20, arriveAtMs: 1, travelMs: 1 } };
  const state = { actors: { pilot }, flights: { flight: {} } };
  const fetch = createShipFetch({ trace: f.trace, deploymentSupply: { draw: () => "drawn", cancelFit: () => true },
    worldData: { getStationByID: () => ({ solarSystemID: 1 }) } });
  fetch.advance(state, pilot, 1); assert.deepEqual(f.lines, [], "boarding is not home arrival");
  fetch.advance(state, pilot, 2); assert.match(f.lines[0], /from=10; to=20; outcome=home with ship/);
  const trip = { phase: "outbound", originStationID: 10, sourceStationID: 20 };
  pilot.fetch = { ...trip }; assert.equal(fetch.cancel(state, pilot, 3), true);
  pilot.fetch = { ...trip }; assert.equal(fetch.capsuleLost(state, pilot, 4), true);
  assert.match(f.lines[1], /outcome=cancelled/); assert.match(f.lines[2], /outcome=capsule lost/);
});

test("larger hauler issues identify the hull and berth; the smallest issue stays quiet", () => {
  const f = clocked(), actor = { role: "hauler", haulerMixVersion: 1, haulerSmallDoctrineID: "small",
    doctrineID: "small", shipTypeID: 34, pilot: { name: "Pilot\nName" } };
  f.trace.hull(actor, 10, "issue"); assert.deepEqual(f.lines, []);
  actor.doctrineID = "large"; f.trace.hull(actor, 10, "issue");
  assert.match(f.lines[0], /pilot=Pilot Name; hull=Tritanium; station=10/);
  assert.ok(!f.lines[0].includes("\n"));
});
