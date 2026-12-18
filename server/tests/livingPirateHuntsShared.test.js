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
