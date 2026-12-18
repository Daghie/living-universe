"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const geography = require("../src/space/npc/ambientTraffic/livingEmpireTerritory");
const data = require("../src/space/npc/ambientTraffic/empireTerritoryAuthority.json");
// These reach the empire planner the way the runtime does, through the composed
// entry point. livingEmpireOutposts.test.js drives it directly.
const { planTerritories: createTerritories } = require("../src/space/npc/ambientTraffic/livingTerritoryPlan");
const population = require("../src/space/npc/ambientTraffic/livingTerritorialPopulation");

function fixture() {
  const factionID = 500001;
  const rows = data.systems.filter(r => r[1] === factionID).slice(0, 8);
  const foreign = data.systems.find(r => r[1] === 500002);
  const systems = [...rows, foreign].map(([solarSystemID, factionID, regionID]) =>
    ({ solarSystemID, factionID, regionID, security: 0.6 }));
  const ids = rows.map(r => r[0]), outside = foreign[0];
  const links = [[ids[0], ids[1]], [ids[1], ids[2]], [ids[0], outside], [outside, ids[2]],
    [ids[2], ids[3]], [ids[4], ids[5]], [ids[6], ids[7]]];
  const stations = ids.map((solarSystemID, i) => ({ stationID: 100 + i, solarSystemID, corporationID: 99 }));
  stations.push({ stationID: 200, solarSystemID: outside, corporationID: 99 });
  const worldData = { getSolarSystems: () => systems, getStations: () => stations,
    getStationFactionID: () => factionID,
    getSolarSystemByID: id => systems.find(s => s.solarSystemID === Number(id)),
    getStationByID: id => stations.find(s => s.stationID === Number(id)),
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })) };
  const corporation = { corporationID: 10, factionID, specialty: "mining", families: ["miner"] };
  const policy = { employerRegistryRevision: 1, empireTerritoryRevision: 1, radius: 1, empireBaseBudget: 8,
    hosting: stations.map(s => ({ corporationID: 10, stationID: s.stationID, ownerCorporationID: 99, reason: "Authorized base" })) };
  const routes = stations.map(s => ({ routeID: `mine_${s.stationID}`, kind: "duty", stationID: s.stationID,
    systemID: s.solarSystemID, systemIDs: [s.solarSystemID] }));
  return { ids, outside, worldData, corporation, policy, routes };
}

test("audited inheritance includes target-build Syndicate and excludes tagged special space", () => {
  assert.deepEqual(data.counts, { 500001: 415, 500002: 278, 500003: 699, 500004: 383 });
  assert.equal(data.systems.filter(r => r[2] === 10000041).length, 106);
  assert.equal(data.excluded.length, 31);
  for (const row of data.excluded) assert.equal(geography.owner(row), 0);
  const [solarSystemID, factionID, regionID] = data.systems[0];
  assert.equal(geography.owner({ solarSystemID, regionID, factionID: 999 }), factionID);
  assert.equal(geography.owner({ solarSystemID, regionID: 999 }), 0);
});

test("path authority refuses foreign intermediate hops, missing gates and typed wormholes", () => {
  const f = fixture(), a = geography.createAuthority(f.worldData);
  assert.equal(a.allows(500001, { systemIDs: [f.ids[0], f.outside, f.ids[2]] }), false);
  assert.equal(a.allows(500001, { systemIDs: [f.ids[0], f.ids[2]] }), false);
  assert.equal(a.allows(500001, { systemIDs: f.ids.slice(0, 3) }), true);
  assert.equal(a.allows(500001, { systemIDs: f.ids.slice(0, 2), typedEdges: [{ kind: "wormhole" }] }), false);
  assert.equal(a.allows(500001, { systemIDs: "corrupt-saved-route" }), false);
  assert.equal(a.allows(500001, { systemIDs: f.ids.slice(0, 2), typedEdges: "corrupt-saved-edges" }), false);
  assert.deepEqual(a.area(500001, f.ids[0], 3).get(f.ids[2]), f.ids.slice(0, 3));
  assert.equal(a.area(500001, f.ids[0], 8).has(f.outside), false);
});

test("specialty bases span disconnected clusters without supply routes or the old three-base cap", () => {
  const f = fixture();
  const inputs = { ...f, corporations: [f.corporation], getRegionalFaction: () => ({ factionID: 500001 }) };
  const result = createTerritories(inputs);
  const corp = result.audit.corporations[0];
  assert.ok(corp.bases.length > 3);
  assert.ok(corp.bases.every(b => !b.supportStationID && !b.supportPath.length));
  assert.ok(corp.rejected.some(r => r.stationID === 200 && /Outside audited/.test(r.reason)));
  assert.deepEqual(createTerritories({ ...inputs, routes: [...f.routes].reverse(),
    worldData: { ...f.worldData, getStations: () => [...f.worldData.getStations()].reverse() } }).audit, result.audit);
  assert.equal(createTerritories({ ...inputs, policy: { ...f.policy, empireBaseBudget: 1 } }).audit.corporations[0].bases.length, 1);
  assert.throws(() => createTerritories({ ...inputs, policy: { ...f.policy, empireBaseBudget: 65 } }), /budget/);
  const noResources = createTerritories({ ...inputs, routes: [] }).audit.corporations[0];
  assert.equal(noResources.bases.length, 0);
  assert.ok(noResources.rejected.some(r => /No suitable mining work/.test(r.reason)));
});

test("saved routes and journeys are held before movement without discarding cargo or custody", () => {
  const f = fixture(), base = { stationID: 100, systemID: f.ids[0], operatingSystemIDs: f.ids.slice(0, 4) };
  const state = { corporateTerritories: { rules: f.policy, corporations: [{ ...f.corporation, bases: [base] }] } };
  const flight = { homeCorporationID: 10, operationalBaseStationID: 100, currentSystemID: f.ids[0],
    stockReservationID: "reserved-hull", miningManifest: { ore: [{ quantity: 77 }] } };
  const route = { systemIDs: f.ids.slice(0, 3) };
  let ran = 0, held = 0;
  const tick = () => population.runFlight(state, flight, route, f.worldData, 100, () => ran++, () => held++);
  tick(); assert.equal(ran, 1);
  flight.missionJourney = { systemIDs: [f.ids[0], f.outside, f.ids[2]], cursor: 0 };
  tick(); assert.equal(held, 1); assert.equal(ran, 1);
  assert.equal(flight.stockReservationID, "reserved-hull"); assert.equal(flight.miningManifest.ore[0].quantity, 77);
  delete flight.missionJourney;
  flight.dynamicRouteSpec = { systemIDs: [f.ids[0], f.ids[2]] };
  tick(); assert.equal(held, 2);
  delete flight.dynamicRouteSpec;
  assert.deepEqual(population.pathFor(state, flight, f.ids[0], f.ids[2], f.worldData, () => { throw Error("unrestricted path"); }), f.ids.slice(0, 3));
  assert.equal(population.researchBase(state, { corporationID: 10 }, 100, route, f.worldData).operationalBaseStationID, 100);
  assert.equal(population.researchBase(state, { corporationID: 10 }, 101, route, f.worldData), null);
  assert.equal(population.researchBase(state, { corporationID: 10 }, 100, { systemIDs: [f.ids[0], f.outside] }, f.worldData), null);
  f.worldData.getStationByID(100).corporationID = 123;
  tick(); assert.equal(held, 3);
  f.worldData.getStationByID(100).corporationID = 99;
  flight.missionJourney = { systemIDs: {} };
  tick(); assert.equal(held, 4);
});

test("empire mission permissions leave pirate and legacy journey policy intact", () => {
  const f = fixture();
  const state = { corporateTerritories: { rules: f.policy, corporations: [{ corporationID: 20, pirateFactionKey: "pirate" }] } };
  const flight = { homeCorporationID: 20 };
  const path = [f.ids[0], f.outside];
  assert.equal(population.allowsMissionRoute(state, flight, path, f.worldData), true);
  assert.deepEqual(population.pathFor(state, flight, path[0], path[1], f.worldData, () => path), path);
});

test("empire bases and routes reject lowsec, nullsec and missing security", () => {
  for (const security of [0.449, 0, -0.4, null, undefined, NaN]) {
    const f = fixture();
    f.worldData.getSolarSystemByID(f.ids[1]).security = security;
    const authority = geography.createAuthority(f.worldData);
    assert.equal(authority.permits(500001, f.ids[1]), false);
    assert.equal(authority.allows(500001, { systemIDs: f.ids.slice(0, 3) }), false);
    const plan = createTerritories({ ...f, corporations: [f.corporation] });
    assert.ok(plan.audit.corporations[0].bases.every(b => b.systemID !== f.ids[1] && !b.operatingSystemIDs.includes(f.ids[1])));
  }
  const f = fixture();
  f.worldData.getSolarSystemByID(f.ids[0]).security = 0.45;
  assert.equal(geography.createAuthority(f.worldData).permits(500001, f.ids[0]), true);
});

test("hosting cannot authorize another faction's station inside highsec territory", () => {
  const f = fixture();
  f.worldData.getStationFactionID = station => station.stationID === 100 ? 500002 : 500001;
  const plan = createTerritories({ ...f, corporations: [f.corporation] });
  assert.ok(!plan.audit.corporations[0].bases.some(b => b.stationID === 100));
  const state = { corporateTerritories: { rules: f.policy,
    corporations: [{ ...f.corporation, bases: [{ stationID: 100, systemID: f.ids[0], operatingSystemIDs: f.ids }] }] } };
  assert.equal(population.allowsRoute(state, { homeCorporationID: 10, operationalBaseStationID: 100 },
    { systemIDs: f.ids.slice(0, 2) }, f.worldData), false);
});

// ---- b22 B3 (#390): a refused saved route is re-planned or sent home, never held for ever ----------------------------

function refusedFixture(count = 1) {
  const f = fixture(), base = { stationID: 100, systemID: f.ids[0], operatingSystemIDs: f.ids.slice(0, 4) };
  const state = { corporateTerritories: { rules: f.policy, corporations: [{ ...f.corporation, bases: [base] }] } };
  const flights = Array.from({ length: count }, (_, i) => ({ flightID: `f${i}`, routeID: "saved", homeCorporationID: 10,
    operationalBaseStationID: 100, currentSystemID: f.ids[0],
    dynamicRouteSpec: { systemIDs: [f.ids[0], f.ids[2]] } }));                        // refused: no gate between them
  return { f, state, flights, route: { systemIDs: f.ids.slice(0, 3) } };
}
function checks(x, flight, recover, n) {
  const seen = { ran: 0, held: 0 };
  for (let i = 0; i < n && flight.routeID === "saved"; i++)
    population.runFlight(x.state, flight, x.route, x.f.worldData, 100 + i * 60_000, () => seen.ran++, () => seen.held++, recover);
  return seen;
}

test("b30: a refused collection route names its job and whether the flight still holds it (the counted reason stays route)", () => {
  for (const [freightJobID, owned] of [[null, "n"], ["station-collection:j1", "y"]]) {
    const x = refusedFixture(), [flight] = x.flights, logs = [], reasons = [];
    delete flight.dynamicRouteSpec;
    flight.freightJobID = freightJobID;
    const route = { collectionJobID: "station-collection:j1", routeID: "station_collection_j1", systemIDs: x.f.ids.slice(0, 3),
      endpointStationIDs: [100, 100] };
    const recover = { log: (line, _flight, _atMs, reason) => { logs.push(line); reasons.push(reason); }, goHome: () => false };
    let ran = 0;
    population.runFlight(x.state, flight, route, x.f.worldData, 100, () => ran++, () => {}, recover);
    assert.equal(ran, 0, "still refused (behaviour unchanged)");
    assert.deepEqual(reasons, ["route"]);
    assert.equal(logs.length, 1);
    assert.ok(logs[0].includes(`failed: route job=station-collection:j1 job_owned=${owned} freight_job=${freightJobID || "none"}, system `),
      logs[0]);
  }
});

test("b22 B3: a flight whose saved route is refused goes home within N checks and logs the reason once", () => {
  const x = refusedFixture(), [flight] = x.flights, logs = [];
  let homed = 0;
  const recover = { log: line => logs.push(line), goHome: fl => {
    homed++; fl.routeID = "home";
    // the route it is sent onto must pass the same legality check that refused the old one
    assert.equal(population.allowsRoute(x.state, fl, { systemIDs: x.f.ids.slice(0, 3) }, x.f.worldData), true);
    return true; } };
  const seen = checks(x, flight, recover, 10);
  assert.equal(homed, 1);
  assert.equal(seen.held, population.TERRITORY_REFUSAL_LIMIT - 1, "held only while the refusal might clear");
  assert.equal(seen.ran, 0, "the refused route never flies");
  assert.equal(flight.routeID, "home");
  assert.equal(logs.length, 1, "reason logged once");
  assert.match(logs[0], /territory-hold-needs-legal-route/);
  assert.equal(flight.territoryRefusals, 0);
});

test("b22 B3: 80 frozen haulers all leave the hold within N checks", () => {
  const x = refusedFixture(80), logs = [];
  const recover = { log: line => logs.push(line), goHome: fl => { fl.routeID = "home"; return true; } };
  for (const flight of x.flights) checks(x, flight, recover, population.TERRITORY_REFUSAL_LIMIT);
  assert.equal(x.flights.filter(fl => fl.routeID === "home").length, 80);
  assert.equal(logs.length, 80, "one line per flight, not per check");
});

test("b22 B3: with no legal way home the flight stays held and is sent home again on every later check", () => {
  const x = refusedFixture(), [flight] = x.flights;
  let tries = 0;
  const seen = checks(x, flight, { goHome: () => { tries++; return false; } }, 6);
  assert.equal(seen.ran, 0);
  assert.equal(seen.held, 6);
  assert.equal(tries, 6 - (population.TERRITORY_REFUSAL_LIMIT - 1));
});

test("b22 B3 control: a legal saved route flies unchanged and never asks to go home", () => {
  const x = refusedFixture(), [flight] = x.flights;
  delete flight.dynamicRouteSpec;
  let asked = 0;
  const seen = checks(x, flight, { log: () => asked++, goHome: () => { asked++; return true; } }, 5);
  assert.deepEqual(seen, { ran: 5, held: 0 });
  assert.equal(asked, 0);
  assert.equal(flight.routeID, "saved");
  assert.equal(flight.territoryRefusals, undefined);
});

test("b22 B3: a refusal that clears resets the count, so two separate refusals are not added together", () => {
  const x = refusedFixture(), [flight] = x.flights;
  let homed = 0;
  const recover = { goHome: () => { homed++; return true; } };
  const spec = flight.dynamicRouteSpec;
  checks(x, flight, recover, population.TERRITORY_REFUSAL_LIMIT - 1);
  delete flight.dynamicRouteSpec;
  checks(x, flight, recover, 1);
  flight.dynamicRouteSpec = spec;
  checks(x, flight, recover, population.TERRITORY_REFUSAL_LIMIT - 1);
  assert.equal(homed, 0);
});

// ---- b22 B3 ruling 1b: where a refused flight goes (livingTerritoryGoHome) ----------------------------------------------

const { createTerritoryGoHome } = require("../src/space/npc/ambientTraffic/livingTerritoryGoHome");
function goHomeFixture({ base = { stationID: 100, systemID: 7, routeIDs: ["legal"] }, legal = true, journeyHome = false } = {}) {
  const calls = { cleanup: 0, returnHome: 0, dirty: 0, scheduled: 0 };
  const flight = { flightID: "f", routeID: "saved", phase: "virtual_crossing", currentSystemID: 9, currentNodeIndex: 3,
    direction: -1, virtualTravel: { x: 1 }, materialized: false };
  const actor = {};
  const goHome = createTerritoryGoHome({
    returnHome: () => { calls.returnHome++; return { success: journeyHome }; },
    baseFor: () => base, routeByID: id => id === "legal" ? { routeID: "legal", systemIDs: [7, 8] } : null,
    allowsRoute: () => legal, dockedPhase: "docked", dwellMs: () => 5_000, actors: () => [actor],
    syncActorSystem: () => {}, markDirty: () => calls.dirty++, schedule: () => calls.scheduled++,
    cleanupPhysicalFlight: () => calls.cleanup++ });
  return { goHome, flight, calls, actor };
}

test("b22 B3 (a): no legal home route but a base exists -> virtual dock at the base, route id kept, not held in space", () => {
  const x = goHomeFixture({ legal: false });
  assert.equal(x.goHome(x.flight, 1000), true);
  assert.equal(x.flight.phase, "docked");
  assert.equal(x.flight.currentSystemID, 7);
  assert.equal(x.flight.routeID, "saved", "route id kept");
  assert.equal(x.actor.stockLocationStationID, 100);
  assert.equal(x.flight.nextTransitionAtMs, 6000);
  assert.equal(x.calls.scheduled, 1);
  const y = goHomeFixture();
  assert.equal(y.goHome(y.flight, 1000), true);
  assert.equal(y.flight.routeID, "legal", "a legal planned base route is taken when there is one");
});

test("b22 B3 (a) through runFlight: by check N the flight is docked at base, logged once", () => {
  const x = refusedFixture(), [flight] = x.flights, logs = [], g = goHomeFixture({ legal: false });
  Object.assign(flight, { phase: "virtual_crossing", materialized: false });
  const seen = checks(x, flight, { log: l => logs.push(l), goHome: fl => g.goHome(fl, 1) }, population.TERRITORY_REFUSAL_LIMIT);
  assert.equal(flight.phase, "docked");
  assert.equal(seen.held, population.TERRITORY_REFUSAL_LIMIT - 1);
  assert.equal(logs.length, 1);
});

test("b22 B3 (b): no base at all -> held, counted, logged once, never moved", () => {
  const x = refusedFixture(), [flight] = x.flights, logs = [], g = goHomeFixture({ base: null });
  const seen = checks(x, flight, { log: l => logs.push(l), goHome: fl => g.goHome(fl, 1) }, 6);
  assert.equal(seen.held, 6);
  assert.equal(flight.territoryRefusals, 6);
  assert.equal(logs.length, 1);
  assert.equal(g.flight.phase, "virtual_crossing");
});

test("b22 B3 (c): a materialized flight is never cleaned off the grid; with a journey it flies home, without one it holds until virtual", () => {
  const x = goHomeFixture();
  x.flight.materialized = true;
  assert.equal(x.goHome(x.flight, 1), false, "holds");
  assert.equal(x.calls.cleanup, 0, "no cleanupPhysicalFlight");
  assert.equal(x.flight.phase, "virtual_crossing");
  x.flight.missionJourney = { ownerID: "o", status: "travel" };
  const y = goHomeFixture({ journeyHome: true });
  y.flight.materialized = true; y.flight.missionJourney = { ownerID: "o", status: "travel" };
  assert.equal(y.goHome(y.flight, 1), true, "flown returnHome");
  assert.equal(y.calls.returnHome, 1);
  assert.equal(y.calls.cleanup, 0);
  assert.equal(y.flight.phase, "virtual_crossing", "still flying home, not teleported");
  x.flight.materialized = false;                                          // it went virtual: now it goes home
  x.flight.missionJourney = null;
  assert.equal(x.goHome(x.flight, 2), true);
  assert.equal(x.flight.phase, "docked");
  assert.equal(x.calls.cleanup, 0);
});

test("b22 B3: three refuse/dock cycles log the territory refusal once; a legal pass re-arms the log", () => {
  const x = refusedFixture(), [flight] = x.flights, logs = [];
  const recover = { log: l => logs.push(l), goHome: () => true };       // docks, but keeps the refused route id
  for (let cycle = 0; cycle < 3; cycle++) checks(x, flight, recover, population.TERRITORY_REFUSAL_LIMIT);
  assert.equal(logs.length, 1, "one WARN, not one per dock cycle");
  const spec = flight.dynamicRouteSpec;
  delete flight.dynamicRouteSpec;
  checks(x, flight, recover, 1);                                         // legal: runs
  flight.dynamicRouteSpec = spec;
  checks(x, flight, recover, 1);
  assert.equal(logs.length, 2, "a new refusal after a legal pass is logged again");
});

// ---- b29 (FIND health warnings, 20 Nov): refusals are INFO; one summary a minute, a WARN only if it sent a flight home --
// 27-28 refusal WARN lines an hour at 10k. Log only: the check, the limit and the go-home above are unchanged.

const { createTerritoryRefusalLog, routeKind } = require("../src/space/npc/ambientTraffic/livingTerritoryRefusalLog");
function refusalLog() {
  let now = 0; const lines = [];
  const log = { info: line => lines.push({ level: "info", line }), warn: line => lines.push({ level: "warn", line }) };
  return { lines, log: createTerritoryRefusalLog({ log, nowMs: () => now }), at: ms => { now = ms; } };
}
const recoverWith = (r, goHome) => ({ log: r.log.refused, sentHome: r.log.sentHome, goHome });

test("b29: the route kind is the leading words of the route id", () => {
  assert.equal(routeKind("living_faction_500004_60009550_60009499"), "living_faction");
  assert.equal(routeKind("mining_region_10000002_3"), "mining_region");
  assert.equal(routeKind("empire_patrol_98190404_60009700_30003029"), "empire_patrol");
  assert.equal(routeKind("station_collection_station-collection:1e45e78a-e817-4132-b939-bb0d42bbb615_60000682_60000277"),
    "station_collection", "the 10k runs' collection route ids");
  assert.equal(routeKind("saved"), "saved");
  assert.equal(routeKind(undefined), "unknown");
});

test("b29: through runFlight a refusal is one INFO line naming the failed test; the send-home is a WARN only in the minute summary", () => {
  const x = refusedFixture(), [flight] = x.flights, r = refusalLog();
  let homed = 0;
  const seen = checks(x, flight, recoverWith(r, fl => { homed++; fl.routeID = "home"; return true; }), 10);
  assert.equal(homed, 1);
  assert.equal(seen.held, population.TERRITORY_REFUSAL_LIMIT - 1, "held as before");
  assert.equal(seen.ran, 0);
  assert.equal(r.lines.length, 2, "the refusal line and the summary of its minute (written by the send-home a minute on)");
  assert.ok(r.lines.every(row => row.level === "info"));
  assert.equal(r.lines[0].line, `[LivingUniverse] flight f0 route saved refused by the territory check ` +
    `(territory-hold-needs-legal-route; failed: dynamic-route, system ${x.f.ids[0]}); re-plan or go home after 3 checks`);
  assert.match(r.lines[1].line, /territory check: 1 flight\(s\) refused, 0 sent home in the last 2 min \(reasons: dynamic-route 1; route kinds: saved 1; factions: unknown 1\)$/);
  assert.equal(r.log.flush(100 + 2 * 60_000 + 30_000), false, "the minute of the send-home is not over yet");
  assert.equal(r.log.flush(100 + 3 * 60_000), true);
  assert.equal(r.lines.length, 3);
  assert.equal(r.lines[2].level, "warn");
  assert.match(r.lines[2].line, /: 0 flight\(s\) refused, 1 sent home in the last 1 min .*; sent home: f0 \(top reason dynamic-route 1\)$/);
  assert.equal(r.log.tracked(), 0, "the flight's reason is dropped once it went home");
});

test("b29: a held flight that cannot go home writes no WARN and no line on each re-hold", () => {
  const x = refusedFixture(), [flight] = x.flights, r = refusalLog();
  const seen = checks(x, flight, recoverWith(r, () => false), 6);
  assert.equal(seen.held, 6);
  r.log.flush(100 + 7 * 60_000);
  assert.deepEqual(r.lines.map(row => row.level), ["info", "info"], "its refusal line and one INFO summary");
});

test("b29: one summary a minute: counts, top reasons, route kinds and factions; WARN with capped flight ids when it sent flights home", () => {
  const r = refusalLog();
  const routes = ["living_faction_500004_1_2", "living_faction_500004_3_4", "living_faction_500002_5_6",
    "mining_region_7", "station_collection_8", "station_collection_9", "empire_patrol_10"];
  for (let i = 0; i < 10; i++) {
    r.at(i * 4_000);
    r.log.refused(`refused ${i}`, { flightID: `f${i}`, routeID: routes[i % routes.length], homeFactionID: i < 6 ? 500004 : 500001 },
      undefined, i < 7 ? "current-system-outside-faction" : "route");
  }
  r.at(45_000);
  for (let i = 0; i < 10; i++) r.log.sentHome({ flightID: `f${i}` }, { checks: 3 });
  assert.equal(r.lines.filter(row => /territory check:/.test(row.line)).length, 0, "nothing inside the minute");
  assert.equal(r.log.flush(61_000), true);
  const summary = r.lines.at(-1);
  assert.equal(summary.level, "warn");
  assert.equal(summary.line, "[LivingUniverse] territory check: 10 flight(s) refused, 10 sent home in the last 1 min " +
    "(reasons: current-system-outside-faction 7, route 3; route kinds: living_faction 6, station_collection 2, empire_patrol 1; " +
    "factions: 500004 6, 500001 4); sent home: f0, f1, f2, f3, f4, f5, f6, f7 (+2 more) " +
    "(top reason current-system-outside-faction 7)");
  assert.equal(r.lines.filter(row => row.level === "info").length, 10, "the per-flight lines");
  // A quiet minute writes nothing; a minute of refusals without a send-home is INFO.
  assert.equal(r.log.flush(130_000), false);
  r.at(131_000); r.log.refused("late", { flightID: "g", routeID: "mining_region_1" }, undefined, "off-path");
  assert.equal(r.log.flush(195_000), true);
  assert.equal(r.lines.at(-1).level, "info");
  assert.match(r.lines.at(-1).line, /1 flight\(s\) refused, 0 sent home .*reasons: off-path 1/);
});

test("b29: the per-flight reasons are capped", () => {
  const r = refusalLog();
  for (let i = 0; i < 2_000; i++) r.log.refused("x", { flightID: `f${i}` }, i, "route");
  assert.equal(r.log.tracked(), 512);
});

test("b29: the runtime hands the territory check the refusal log and flushes it on each scheduled entry", () => {
  const text = require("node:fs").readFileSync(require("node:path").join(__dirname,
    "../src/space/npc/ambientTraffic/livingUniverseRuntime.js"), "utf8");
  assert.match(text, /log: territoryRefusalLog\.refused, sentHome: territoryRefusalLog\.sentHome/);
  assert.match(text, /territoryRefusalLog\.flush\(nowMs\);[^\n]*\r?\n\s*return territorialPopulation\.runFlight\(/);
  assert.doesNotMatch(text, /\{ log: line => log\.warn\(line\), goHome: \(\) => sendRefusedFlightHome/);
});
