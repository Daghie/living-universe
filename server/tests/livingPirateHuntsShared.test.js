"use strict";
// b22 B5 item 4 (SPEC r6): discovery side. Rows 8 (plain hunt journey), 12, 13, 14 and the shared start.
const test = require("node:test");
const assert = require("node:assert/strict");
const { createPirateHunts } = require("../src/space/npc/ambientTraffic/livingPirateHunts");
const { createSharedHuntBudget } = require("../src/_secondary/livingCombatPilots/sharedHuntBudget");

const P = 555, SYSTEM = 1;
function world({ scouts = 2, gangs = 0, scoutsBusy = false, budgetConfig = { smallPercent: 100 }, failAssign = () => false, startAllowed } = {}) {
  const actors = {}, flights = {};
  for (let i = 0; i < scouts; i++) {
    actors[`a${i}`] = { actorID: `a${i}`, shipTypeID: 2, corporationID: 10, pilot: {} };
    flights[`s${i}`] = { flightID: `s${i}`, family: "pirate", pirateRole: "scout", currentSystemID: SYSTEM, actorIDs: [`a${i}`], entityIDs: [] };
  }
  for (let i = 0; i < gangs; i++) {
    actors[`g${i}`] = { actorID: `g${i}`, shipTypeID: 2, corporationID: 10, pilot: {} };
    flights[`g${i}`] = { flightID: `g${i}`, family: "pirate", currentSystemID: SYSTEM, actorIDs: [`g${i}`], entityIDs: [] };
  }
  if (scoutsBusy) for (let i = 0; i < scouts; i++) flights[`s${i}`].missionJourney = { ownerID: "busy", kind: "x", status: "outbound", casualties: [] };
  const state = { metrics: {}, actors, flights };
  const shared = { source: "sighting", certainty: "confirmed", observerFlightID: "raider", observedAtMs: 1, expiresAtMs: 600000,
    targetID: 99, targetCharacterID: P, systemID: SYSTEM, typeID: 1, location: { anchorID: 500, position: { x: 0, y: 0, z: 0 } } };
  const anchors = [{ itemID: 500, kind: "stargate", position: { x: 0, y: 0, z: 0 }, destinationSolarSystemID: 2 }];
  const budget = createSharedHuntBudget({ config: () => budgetConfig });
  const spy = { reads: [], assigns: 0 };
  const seams = {
    budget, getCorporationAffiliation: id => ({ factionID: id === 10 ? 500012 : 500001 }),
    readFactionReports: (flight, now) => { spy.reads.push(flight.flightID); return [JSON.parse(JSON.stringify({ ...shared, observedAtMs: now }))]; },
    fleetOf: () => null, bands: { isHuntingGround: () => true },
    huntStartAllowed: startAllowed,
    runtime: { huntBudget: budget, protection: { callManager: { liveCallsAgainst: () => 0 } },
      journeys: { pathTo: (a, b) => (a === b ? [a] : [a, b]),
        assign(id, spec) { spy.assigns++; const f = flights[id];
          if (f.missionJourney || failAssign(spy.assigns)) return { success: false };
          f.missionJourney = { ownerID: spec.ownerID, kind: spec.kind, status: "arrived", home: { systemID: f.currentSystemID }, destination: spec.destination, casualties: [] };
          return { success: true }; },
        divert: () => ({ success: true }),
        returnHome(id) { flights[id].missionJourney.pending = { returning: true }; return { success: true }; } },
      machines: { getCorporationStockLedger: () => ({ deployments: { getIssue: () => null } }), isFlightAssignmentSupplied: () => true,
        isFlightPinnedByCombat: () => false, followFlightHuntGate: () => true },
      persistence: { markFlightDirty() {} }, plan: { getRouteDefinition: () => null }, pass: { open: () => ({ livingState: state }) } },
    world: { getStaticSceneForSystem: () => anchors, getStargatesForSystem: () => anchors, getStationByID: () => null },
    policy: { isHuntingGround: id => Number(id) > 0 }, hunterIntel: { canSee: () => false, fresh: () => [], clear() {} },
    registry: { getControllerByEntityID: () => null }, equipment: { points: () => [], isPoint: () => false },
    orders: { enable() {}, reset() {}, set() {}, get: () => null }, deployments: { permitsHunt: () => true },
    sites: { listLowsecMiningSites: () => [] }, npcEquipment: { resolveNpcHostileModuleDefinition: () => null },
    transition: { promote() {} }, log: { info() {}, warn() {} },
  };
  const space = { scenes: new Map() };
  const hunts = createPirateHunts(seams);
  return { state, flights, budget, spy, hunts, seams, tick: now => hunts.tick({ runtime: space, nowMs: now, pass: new Map([["livingState", state]]) }) };
}

test("a shared sighting starts ONE SMALL hunt for P from a scout that never saw him; the others are refused (one hunt per player)", () => {
  const w = world({ scouts: 3 });
  w.tick(10);
  const hunting = Object.values(w.flights).filter(f => f.pirateHunt);
  assert.equal(hunting.length, 1);
  assert.ok(hunting[0].pirateHunt.id.endsWith(":small:"));
  assert.equal(w.budget.get(P).lease, true);
  assert.equal(w.budget.get(P).mode, "small");
});

test("row 13 the shared index is read at most once per faction per pass (and only through the visiting flight)", () => {
  const w = world({ scouts: 6, budgetConfig: { smallPercent: 100 } });
  w.budget.commit({ mode: "small", cfg: w.budget.config() }, { characterID: P, faction: 500012, huntID: "x", leaderFlightID: "none", leaderRole: "scout", leaderGen: 0, now: 0 });
  w.tick(10);
  assert.equal(w.spy.reads.length, 1, `reads ${w.spy.reads.length}`);
  w.spy.reads.length = 0; w.tick(2010);
  assert.equal(w.spy.reads.length, 1);
});

test("row 12 rate guard: checked on the shared evidence, recorded once and only on a successful claim", () => {
  // the first 4 claims fail (journey refuses): a record-before-claim guard would hit its 3-per-hour faction cap and refuse the 5th
  const w = world({ scouts: 8, failAssign: n => n <= 4 });
  for (let t = 0; t < 6; t++) w.tick(10 + t * 2000);
  assert.equal(Object.values(w.flights).filter(f => f.pirateHunt).length, 1, "the 5th attempt got through the guard");
  assert.equal(w.budget.liveLeases(), 1);
});

test("row 14 rotating discovery: every scout is visited within ceil(N/32) passes x3, still <= 32 visits per pass, cursor persists", () => {
  const N = 100, visited = new Map(); let perPass = new Set();
  const w = world({ scouts: N, startAllowed: f => { perPass.add(f.flightID); visited.set(f.flightID, (visited.get(f.flightID) || 0) + 1); return false; } });
  for (let pass = 0; pass < 3 * Math.ceil(N / 32); pass++) { perPass = new Set(); w.tick(10 + pass * 2000); assert.ok(perPass.size <= 32, `visits ${perPass.size}`); }
  assert.equal(visited.size, N, `visited ${visited.size}/${N}`);
});

test("row 8 restart: a saved ':small:' hunt (no lease after a restart) is retired once; an untagged hunt is left alone", () => {
  const w = world({ scouts: 2 });
  const hunt = (id, f) => ({ id, report: { source: "sighting", targetCharacterID: P + f.length, systemID: SYSTEM, expiresAtMs: 600000, observedAtMs: 1, targetID: 5, typeID: 1,
    location: { anchorID: 500, position: { x: 0, y: 0, z: 0 } } }, startedAtMs: 0, untilMs: 300000, supportIDs: [], retries: 0, phase: "stalking", scoutIDs: [], initialHulls: 1, homeSystemID: SYSTEM });
  const a = w.flights.s0, b = w.flights.s1;
  a.pirateHunt = hunt("pirate-hunt:s0:1:small:", "a"); a.huntLeaderID = "s0";
  a.missionJourney = { ownerID: a.pirateHunt.id, kind: "pirate_hunt", status: "arrived", home: { systemID: SYSTEM }, casualties: [], destination: { systemID: SYSTEM, anchorID: 500 } };
  b.pirateHunt = hunt("pirate-hunt:s1:1", "bb"); b.huntLeaderID = "s1";
  b.missionJourney = { ownerID: b.pirateHunt.id, kind: "pirate_hunt", status: "arrived", home: { systemID: SYSTEM }, casualties: [], destination: { systemID: SYSTEM, anchorID: 500 } };
  w.seams.readFactionReports = () => [];
  w.tick(10);
  assert.equal(a.pirateHunt?.phase, "returning", "SMALL hunt retired home");
  assert.deepEqual(a.missionJourney.pending, { returning: true });
  assert.notEqual(b.pirateHunt.phase, "returning", "the untagged hunt resumes as today");
});

test("BIG gate is asked with the report's own data: low/null AND (class >= cruiser OR fleet of 2+); one fleet lookup", () => {
  let fleets = 0;
  const w = world({ scouts: 1, budgetConfig: { smallPercent: 0 } });
  w.seams.fleetOf = () => { fleets++; return { members: new Map([[1, 1], [2, 2]]) }; };
  const w2 = world({ scouts: 1, budgetConfig: { smallPercent: 0 } });
  w2.seams.fleetOf = w.seams.fleetOf;
  // own-sighting start: give the scout an own huntReport for a player
  const own = { source: "sighting", observerFlightID: "s0", observedAtMs: 1, expiresAtMs: 600000, targetID: 99, targetCharacterID: P, systemID: SYSTEM, typeID: 1,
    location: { anchorID: 500, position: { x: 0, y: 0, z: 0 } } };
  w2.flights.s0.huntReport = own;
  w2.seams.readFactionReports = () => [];
  w2.tick(10);
  assert.equal(w2.budget.get(P).mode, "big", "frigate on the report but a fleet of 2 players in lowsec");
  assert.ok(fleets <= 2);
});

test("row 14 (CPL): ONE rotating population of scouts AND ordinary gangs; a non-scout gang is visited and starts a shared SMALL while scouts exist", () => {
  const N = 100, visited = new Set(); let perPass = new Set();
  const w = world({ scouts: 40, gangs: 60, startAllowed: f => { perPass.add(f.flightID); visited.add(f.flightID); return false; } });
  for (let pass = 0; pass < 3 * Math.ceil(N / 32); pass++) { perPass = new Set(); w.tick(10 + pass * 2000); assert.ok(perPass.size <= 32, `visits ${perPass.size}`); }
  assert.equal(visited.size, N, `visited ${visited.size}/${N}`);
  assert.ok([...visited].some(id => id.startsWith("g")) && [...visited].some(id => id.startsWith("s")), "neither role starved");
  // the scouts are all busy; an ordinary gang takes the shared sighting
  const x = world({ scouts: 3, gangs: 3, scoutsBusy: true });
  for (let pass = 0; pass < 3; pass++) x.tick(10 + pass * 2000);
  const lead = Object.values(x.flights).find(f => f.pirateHunt);
  assert.ok(lead && lead.flightID.startsWith("g"), "a non-scout gang led the shared SMALL hunt");
  assert.ok(lead.pirateHunt.id.endsWith(":small:"));
});

test("a new living state is a new world: the RUNTIME's leases are cleared; an injected budget is left alone (world files share one runtime)", () => {
  const lease = w => { const p = w.budget.prepare({ characterID: P + 1, faction: 500012, reportID: "r", own: false, now: 0 });
    w.budget.commit(p, { characterID: P + 1, faction: 500012, huntID: "old", leaderFlightID: "gone", leaderRole: "scout", leaderGen: {}, now: 0 }); };
  const owned = world({ scouts: 1 });                 // budget reached through runtime.huntBudget, as in production
  owned.seams.budget = undefined; owned.hunts = createPirateHunts(owned.seams);
  owned.tick(10);                                     // first state
  lease(owned);
  assert.equal(owned.budget.get(P + 1).lease, true);
  owned.state = { ...owned.state, flights: owned.flights };   // a different state object = a rebuilt world
  owned.hunts.tick({ runtime: { scenes: new Map() }, nowMs: 2010, pass: new Map([["livingState", owned.state]]) });
  assert.notEqual(owned.budget.get(P + 1)?.huntID, "old", "the old world lease is gone");
  const injected = world({ scouts: 1 });
  injected.tick(10); lease(injected);
  injected.hunts.tick({ runtime: { scenes: new Map() }, nowMs: 2010, pass: new Map([["livingState", { ...injected.state }]]) });
  assert.equal(injected.budget.get(P + 1).huntID, "old", "an injected budget belongs to its caller");
});

// C-W2: the budget is memory only; a restart rebuilds it from the saved hunt rows.
const savedHunt = (id, extra = {}) => ({ id, report: { source: "sighting", targetCharacterID: P, systemID: SYSTEM, expiresAtMs: 600000,
  observedAtMs: 1, targetID: 99, typeID: 1, location: { anchorID: 500, position: { x: 0, y: 0, z: 0 } } }, startedAtMs: 0, untilMs: 300000,
  supportIDs: [], retries: 0, phase: "stalking", scoutIDs: [], initialHulls: 1, homeSystemID: SYSTEM, ...extra });
function out(w, id, extra, flightID = "s0") {
  const f = w.flights[flightID];
  f.pirateHunt = savedHunt(id, extra); f.huntLeaderID = flightID;
  f.missionJourney = { ownerID: id, kind: "pirate_hunt", status: "arrived", home: { systemID: SYSTEM }, casualties: [],
    destination: { systemID: SYSTEM, anchorID: 500 } };
  return f;
}

test("C-W2: a saved BIG hunt gets its lease back, and its end leaves the BIG cooldown", () => {
  const w = world({ scouts: 2, budgetConfig: { smallPercent: 100, bigCooldownMs: 1000000 } });
  // the saved row holds another ship of P than the shared sighting (99): only the lease can refuse a second hunt
  out(w, "pirate-hunt:s0:1", { report: { ...savedHunt("x").report, targetID: 98 } });
  w.tick(10);
  assert.equal(w.budget.get(P).lease, true);
  assert.equal(w.budget.get(P).mode, "big");
  assert.equal(w.budget.get(P).huntID, "pirate-hunt:s0:1");
  assert.equal(w.flights.s1.pirateHunt, undefined, "no second hunt on the same player");
  w.flights.s0.missionJourney = null;
  w.tick(2010);
  assert.ok(w.budget.get(P).bigUntil >= 1000000, "the BIG cooldown runs from the end");
});

test("C-W2: an ended hunt's cooldown is back after a restart, from the time it turned home, and no longer", () => {
  for (const [id, field, minutes] of [["pirate-hunt:s0:1:small:", "smallUntil", 30], ["pirate-hunt:s0:1", "bigUntil", 60]]) {
    const w = world({ scouts: 2 });
    w.flights.s0.lastPirateHunt = savedHunt(id, { phase: "returning", changedAtMs: 5000 });
    w.seams.readFactionReports = () => [];
    w.tick(10000);
    assert.equal(w.budget.get(P)?.[field], 5000 + minutes * 60000, field);
    assert.equal(w.budget.liveLeases(), 0);
    const late = world({ scouts: 2 });
    late.flights.s0.lastPirateHunt = savedHunt(id, { phase: "returning", changedAtMs: 5000 });
    late.seams.readFactionReports = () => [];
    late.tick(5000 + minutes * 60000);
    assert.equal(late.budget.get(P), undefined, "a cooldown already over leaves nothing");
  }
});

test("C-W2: the SMALL hunt retired on restart leaves its cooldown: the player is not hunted again at once", () => {
  const w = world({ scouts: 2 });
  out(w, "pirate-hunt:s0:1:small:");
  w.tick(10);
  assert.equal(w.flights.s0.pirateHunt.phase, "returning");
  assert.equal(w.budget.get(P).smallUntil, 10 + 30 * 60000);
  assert.equal(w.flights.s1.pirateHunt, undefined);
});

const NOW = 1000000000, MINUTE = 60000, YEAR = 365 * 24 * 60 * MINUTE;
const freshReports = w => {
  const report = w.seams.readFactionReports;
  w.seams.readFactionReports = (f, now) => report(f, now).map(r => ({ ...r, expiresAtMs: now + 600000 }));
};

test("C-W2: a finished hunt saved without id and times leaves no lease: the player is hunted again", () => {
  const w = world({ scouts: 2 });
  freshReports(w);
  const row = savedHunt("x", { phase: "returning" });
  delete row.id; delete row.startedAtMs;
  w.flights.s0.lastPirateHunt = row;
  w.tick(NOW);
  assert.equal(Object.values(w.flights).filter(f => f.pirateHunt).length, 1, "hunted again");
  assert.ok(w.budget.get(P).huntID, "the lease belongs to the new hunt");
});

test("C-W2: an end time ahead of the clock blocks shared SMALL and BIG only for the normal cooldown", () => {
  const ahead = { phase: "returning", changedAtMs: NOW + YEAR };
  const small = world({ scouts: 2 });
  freshReports(small);
  small.flights.s0.lastPirateHunt = savedHunt("pirate-hunt:s0:1:small:", ahead);
  small.tick(NOW);
  assert.equal(small.budget.get(P).smallUntil, NOW + 30 * MINUTE);
  small.tick(NOW + 30 * MINUTE);
  assert.equal(small.budget.get(P).lease, true, "shared SMALL possible again");
  const big = world({ scouts: 2, budgetConfig: { smallPercent: 0 } });
  big.flights.s0.lastPirateHunt = savedHunt("pirate-hunt:s0:1", ahead);
  big.seams.readFactionReports = () => [];
  big.tick(NOW);
  assert.equal(big.budget.get(P).bigUntil, NOW + 60 * MINUTE);
  assert.equal(big.budget.prepare({ characterID: P, reportID: "r", own: true, bigGate: () => true, now: NOW + 60 * MINUTE }).mode, "big");
});

test("C-W2: a saved BIG hunt's extra scout targets get their secondary lease back", () => {
  const w = world({ scouts: 2 });
  out(w, "pirate-hunt:s0:1", { scoutTargets: { s1: { ...savedHunt("x").report, targetCharacterID: P + 1, targetID: 98 } } });
  w.tick(10);
  assert.equal(w.budget.get(P + 1)?.lease, true);
  assert.equal(w.budget.get(P + 1).mode, "secondary");
  assert.equal(w.budget.get(P + 1).huntID, "pirate-hunt:s0:1");
});

test("C-W2: with several finished hunts on one player an older row does not shorten the cooldown", () => {
  for (const [tag, field, minutes] of [[":small:", "smallUntil", 30], ["", "bigUntil", 60]]) {
    const w = world({ scouts: 2 });
    w.flights.s0.lastPirateHunt = savedHunt(`pirate-hunt:s0:1${tag}`, { phase: "returning", changedAtMs: 5000 });
    w.flights.s1.lastPirateHunt = savedHunt(`pirate-hunt:s1:1${tag}`, { phase: "returning", changedAtMs: 1000 });
    w.seams.readFactionReports = () => [];
    w.tick(10000);
    assert.equal(w.budget.get(P)[field], 5000 + minutes * MINUTE, field);
  }
});

test("C-W2: two saved BIG hunts on one player: the first lease is not overwritten", () => {
  const w = world({ scouts: 2 });
  out(w, "pirate-hunt:s0:1");
  out(w, "pirate-hunt:s1:1", {}, "s1");
  w.seams.readFactionReports = () => [];
  w.tick(10);
  assert.equal(w.budget.get(P).huntID, "pirate-hunt:s0:1");
  assert.equal(w.budget.get(P).leaderFlightID, "s0");
  assert.equal(w.budget.liveLeases(), 1);
});

test("C-W2 x C32: a saved BIG hunt whose road crosses high-sec ends after load and leaves its cooldown (M: no budget rebuild on load)", () => {
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  const securities = [-0.5, 0.3, 0.7];   // 1 null (home) - 3 HIGH - 2 low: the only road
  const systems = securities.map((security, i) => ({ solarSystemID: i + 1, solarSystemName: `S${i + 1}`, regionID: 10000001, security }));
  const links = [[1, 3], [3, 2]];
  const road = corridors.createAuthority({ world: { getSolarSystems: () => systems, getStations: () => [], getStationByID: () => null,
    getSolarSystemByID: id => systems[id - 1],
    getStargatesForSystem: id => links.filter(e => e.includes(id)).map(e => ({ destinationSolarSystemID: e.find(n => n !== id) })) } });
  const w = world({ scouts: 1 });
  w.seams.runtime.journeys.piratePathTo = (a, b) => road.piratePath(a, b);
  w.seams.readFactionReports = () => [];
  out(w, "pirate-hunt:s0:1", { report: { ...savedHunt("x").report, systemID: 2 } });
  w.tick(10);
  assert.equal(w.flights.s0.pirateHunt.phase, "returning", "no legal road: the hunt ends");
  assert.ok(w.budget.get(P).bigUntil > 10, "and the player keeps the cooldown");
});
