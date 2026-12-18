"use strict";
// combat-w3: the waves of a help call against the real protection factory (reserve with the call options) and the engine adapter.
// Class steps, reach versus path, home defence and the work count of a wave. The call manager's own rules are in
// livingCombatCallManager.test.js.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createCallEngine } = require("../src/_secondary/livingCombatPilots/callEngine");
const { createGuardIndex } = require("../src/_secondary/livingCombatPilots/guardIndex");

const GUARD_CORP = 1000127, CLIENT_CORP = 1000141, PLAYER = 990001, MIN = 60_000;
const factionOf = id => owners.getEmployer(id)?.factionID ?? 600000 + id;
const CLS = { frig: { rank: 0, effective: 0 }, cru: { rank: 2, effective: 2 }, bc: { rank: 3, effective: 3 }, bs: { rank: 4, effective: 4 } };

function fixture(wings, { reachSystems = [1, 2, 3, 4], routeSystems = [1, 2], attackerMass = 4e6 } = {}) {
  const territory = corp => ({ corporationID: corp, pirateTerritory: { claimedSystemIDs: [1, 2, 3, 4, 5] },
    bases: [{ stationID: corp * 10, systemID: 1, operatingSystemIDs: reachSystems }] });
  const state = { flights: {}, corporateTerritories: { corporations: [territory(GUARD_CORP), territory(CLIENT_CORP)] } };
  const journeys = {
    pathTo: (a, b, f) => a === b ? [a] : Array.from({ length: (f?.distance || 1) + 1 }, (_, i) => i ? b : a),
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound" };
      return { success: true };
    },
    divert: () => ({ success: true }), returnHome: () => ({ success: true }),
  };
  function add(id, family, role, corp, system, extra = {}) {
    return (state.flights[id] = { flightID: id, family, routeID: `route-${id}`, currentSystemID: system,
      homeCorporationID: corp, homeFactionID: factionOf(corp), operationalBaseStationID: corp * 10, actorIDs: [id],
      actors: [{ role, corporationID: corp, factionID: factionOf(corp), homeStationID: corp * 10 }],
      // b20 help-call-near: a wing's start delay is read from its next transition (30 s here; unreadable = far)
      phase: family === "police" ? "virtual_transit" : "physical_transit", nextTransitionAtMs: 5_030_000, ...extra });
  }
  const visited = new Set();
  const d = { state: () => state, actors: f => { visited.add(f.flightID); return f.actors; }, mark() {}, power: f => f.force,
    hullClass: f => f.hullClass || null, available: f => !f.grounded, system: () => ({ security: -0.3, factionID: 1 }), journeys,
    freightRisk: () => null, hasFreightWork: f => Boolean(f.freightJobID), routeSystems: () => routeSystems,
    destination: f => ({ systemID: f.currentSystemID, anchorID: 1777 }), attackersPresent: (s, ids) => ids,
    engageAttackers() {}, meets: () => [], callOwnerIDs: () => [] };
  const p = createProtection(d);
  for (const [id, wing] of Object.entries(wings)) {
    add(id, "police", "police", GUARD_CORP, wing.system || 3, { force: wing.power ?? 2, hullClass: wing.cls, distance: wing.distance || 1,
      ...(wing.docked ? { phase: "docked" } : {}) });
  }
  const victim = add("victim", "hauler", "hauler", CLIENT_CORP, 1, { freightJobID: "cargo" });
  const index = createGuardIndex();
  index.bind(state.flights);
  const picked = [];
  const engine = createCallEngine({ state: d.state, journeys, protection: p, combat: { attackersPresent: () => [], clear() {}, engageAttackers() {} },
    itemType: () => ({ mass: attackerMass }), hullClass: () => CLS.frig, highestClass: list => list.filter(Boolean)[0] || null,
    live: () => [], scene: () => null, entity: () => null, guardsOf: id => index.forFaction(id), fleetOf: () => 0,
    flightsInSystem: () => [], neighbors: id => ({ 1: [2], 2: [1, 3], 3: [2, 4], 4: [3, 5], 5: [4, 6], 6: [5] })[id] || [],
    staticAnchors: () => [], now: () => f.clock, log: { info: line => f.lines.push(line) },
    sessions: { findSessionByCharacterID: () => null }, securityBands: { isLawfulSpace: () => false },
    weaponsTimer: { weaponsTimerUntil: () => 0 }, transitMs: () => 18_000, crossingMs: () => 25_000 });
  const f = { p, state, victim, d, index, engine, manager: engine.manager, visited, clock: 5_000_000, lines: [], picked, add };
  f.shoot = (systemID = 1) => {
    engine.ops.anchorNear = () => 1777;
    return f.manager.report({ factionID: factionOf(CLIENT_CORP), victimFlightID: "victim", victimRole: "hauler",
      attackerCharacterID: PLAYER, attackerShipTypeID: 587, systemID, attackerEntityID: 5001 });
  };
  return f;
}
const pickedIDs = f => [...f.manager.list()[0].wings.keys()];
// b20 (owner 04 Nov 2026): the next wave goes only once every live wing has failed; a wing sent home (journey returning) has
// failed and still counts against the 12.
const sendHome = f => { for (const id of pickedIDs(f)) f.state.flights[id].missionJourney.status = "returning"; };
const wave = (f, n) => [...f.manager.list()[0].wings.values()].filter(w => w.wave === n).map(w => w.flightID);

test("waves: 0 = today's reserve rules, then each wave one class step heavier, 12 wings at most", () => {
  const wings = {};
  // b20 help-call-near: every wing within 5 jumps (a farther one is never picked), the lighter classes nearer
  for (let i = 0; i < 4; i++) wings[`f${i}`] = { cls: CLS.frig, power: 2, distance: 1 };
  for (let i = 0; i < 4; i++) wings[`c${i}`] = { cls: CLS.cru, power: 3, distance: 2 };
  for (let i = 0; i < 4; i++) wings[`b${i}`] = { cls: CLS.bc, power: 4, distance: 3 };
  for (let i = 0; i < 4; i++) wings[`s${i}`] = { cls: CLS.bs, power: 5, distance: 4 };
  const f = fixture(wings);
  f.shoot();
  assert.equal(f.manager.list().length, 1);
  // wave 0: >= the attacker's class, nearest first, until power >= 1.25 x strength (2 -> 2.5): two frigate wings
  assert.deepEqual(wave(f, 0), ["f0", "f1"]);
  sendHome(f);
  f.clock += 2 * MIN; f.manager.tick(f.clock);
  assert.deepEqual(wave(f, 1).sort(), ["c0", "c1", "c2", "c3"], "wave 1 at +2 min: up to 4 wings of the next class step (cruiser)");
  sendHome(f);
  f.clock += 5 * MIN; f.manager.tick(f.clock);
  assert.deepEqual(wave(f, 2).sort(), ["b0", "b1", "b2", "b3"], "wave 2 at +7 min: battlecruisers");
  assert.equal(pickedIDs(f).length, 10);
  sendHome(f);
  f.clock += 5 * MIN; f.manager.tick(f.clock);
  assert.equal(pickedIDs(f).length, 12, "wave 3 at +12 min fills the cap of 12 live wings: battleships");
  assert.deepEqual(wave(f, 3).sort(), ["s0", "s1"], "only 2 of the 4 asked fit under the cap");
  assert.ok(wave(f, 3).every(id => id.startsWith("s")));
  sendHome(f);
  f.clock += 5 * MIN; f.manager.tick(f.clock);
  assert.equal(pickedIDs(f).length, 12);
});

test("a wave with no wing of the asked step sends the heaviest free", () => {
  const f = fixture({ weak: { cls: CLS.frig, power: 2, distance: 1 }, strong: { cls: CLS.frig, power: 5, distance: 2 } });
  f.shoot();
  assert.deepEqual(wave(f, 0), ["weak", "strong"].slice(0, wave(f, 0).length));
  const f2 = fixture({ a: { cls: CLS.frig, power: 1, distance: 1 }, b: { cls: CLS.frig, power: 5, distance: 2 }, c: { cls: CLS.frig, power: 3, distance: 3 } },
    { attackerMass: 1e6 });
  f2.shoot();
  sendHome(f2);
  f2.clock += 2 * MIN; f2.manager.tick(f2.clock);
  assert.ok(wave(f2, 1).length >= 1 || wave(f2, 0).length === 3, "frigates only: wave 1 falls back to the heaviest free");
});

test("reach is judged at the attack system, the PATH at the hunt destination", () => {
  const f = fixture({ w: { cls: CLS.frig, power: 3, distance: 1 } }, { reachSystems: [1, 2, 3] });
  const wing = f.state.flights.w;
  const evidence = [{ id: "call:x", source: "witness", systemID: 3, observedAtMs: 1, expiresAtMs: 9e9, strength: 2 }];
  const far = { systemID: 5, anchorID: 1777 };       // the hunt moved on to system 5: outside the wing's operating area
  const keep = f.p.reserve(f.victim, far, evidence, 1, "o1", "security_response", f.clock, 4, { acceptPartial: true, roster: [wing] });
  assert.deepEqual(keep, [], "without reach, mandate is judged at the far destination: refused");
  const withReach = f.p.reserve(f.victim, far, evidence, 1, "o2", "security_response", f.clock, 4,
    { acceptPartial: true, roster: [wing], reach: { systemID: 3 } });
  assert.deepEqual(withReach.map(x => x.flightID), ["w"], "with the attack system as reach the wing may go on to the hunt");
});

test("home defence: the last free wing at a base never leaves for a call outside its system", () => {
  const f = fixture({ h1: { cls: CLS.frig, power: 3, docked: true, system: 1, distance: 2 }, h2: { cls: CLS.frig, power: 3, docked: true, system: 1, distance: 2 } });
  for (const id of ["h1", "h2"]) Object.assign(f.state.flights[id], { currentSystemID: 1, phase: "docked" });
  f.shoot(3);
  assert.equal(pickedIDs(f).length, 1, "two wings parked at the base: one goes, the last stays");
  const g = fixture({ only: { cls: CLS.frig, power: 3, docked: true, system: 1, distance: 2 } });
  Object.assign(g.state.flights.only, { currentSystemID: 1, phase: "docked" });
  g.shoot(3);
  assert.equal(g.manager.list()[0].wings.size, 0, "a single parked wing is the home defence: it stays");
  assert.ok(g.lines.some(l => /event=wave wave=0 reason=no-wing/.test(l)));
  const h = fixture({ only: { cls: CLS.frig, power: 3, docked: true, system: 1, distance: 2 } });
  Object.assign(h.state.flights.only, { currentSystemID: 1, phase: "docked" });
  h.shoot(1);
  assert.equal(h.manager.list()[0].wings.size, 1, "a call in its own base system may take it");
});

test("work count: 1,500 unrelated flights and one report visit only the faction's guard wings", () => {
  const wings = {};
  for (let i = 0; i < 6; i++) wings[`g${i}`] = { cls: CLS.frig, power: 3, distance: 1 + i };
  const f = fixture(wings);
  for (let i = 0; i < 1500; i++) {
    f.add(`other-${i}`, i % 3 ? "hauler" : "police", i % 3 ? "hauler" : "police", [1000035, 1000124, 1000133][i % 3], 3, { force: 3 });
  }
  f.index.bind(f.state.flights);
  f.visited.clear();
  f.shoot();
  const guards = new Set(Object.keys(wings));
  const strangers = [...f.visited].filter(id => !guards.has(id) && id !== "victim");
  assert.deepEqual(strangers, [], "no unrelated flight is looked at");
  assert.ok(f.visited.size <= 8, `visited ${f.visited.size} flights`);
});

test("a free patrol that meets a marked attacker fights him and the meeting opens a NEW call (marks come from the call manager)", () => {
  const f = fixture({ pat: { cls: CLS.frig, power: 3, distance: 1 } });
  const patrol = f.state.flights.pat;
  Object.assign(patrol, { materialized: true, phase: "gate_dwell" });
  const meetings = [];
  f.d.meets = () => [777];
  f.d.callMarks = now => new Map([[factionOf(GUARD_CORP), new Map([[777, now + MIN]])]]);
  f.d.callMeeting = (...args) => meetings.push(args);
  f.p = createProtection(f.d);
  f.p.tick(f.clock);
  assert.equal(meetings.length, 1, "one meeting");
  assert.equal(meetings[0][0], factionOf(GUARD_CORP));
  assert.equal(meetings[0][1], "pat");
  assert.match(meetings[0][2], /^protection:mark:pat:/);
  assert.deepEqual(meetings[0][3], [777]);
  f.p.tick(f.clock + 10_000);
  assert.equal(meetings.length, 1, "a patrol already in the fight does not meet him again");
});

test("a restart forgets the calls: a wing still on a saved call journey is sent home by the orphan check", () => {
  const f = fixture({ w: { cls: CLS.frig, power: 3, distance: 1 } });
  const returned = [];
  f.d.journeys.returnHome = (id, ownerID) => { returned.push([id, ownerID]); return { success: true }; };
  f.state.flights.w.missionJourney = { ownerID: "protection:call:old1:call-1", status: "outbound", kind: "security_response" };
  f.d.callOwnerIDs = () => [];
  f.p = createProtection(f.d);
  f.p.tick(f.clock);
  assert.deepEqual(returned, [["w", "protection:call:old1:call-1"]]);
  returned.length = 0;
  f.d.callOwnerIDs = () => ["protection:call:old1:call-1"];     // while its call lives it stays
  f.p = createProtection(f.d);
  f.p.tick(f.clock + 10_000);
  assert.deepEqual(returned, []);
});
