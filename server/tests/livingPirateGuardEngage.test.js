"use strict";
// Isolated store: since the W2+W3 merge, engageAttackers loads npcFightFlying (-> gameStore) through heavyArrivalRange.
require("./helpers/isolatedGameStore");
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const { createProtection, POLICY } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createProtectionCombat } = require("../src/space/npc/ambientTraffic/livingProtectionCombat");

// #329 owner rule (27 Oct 2026): a pirate patrol sent to an attacked same-faction
// miner or hauler fights the observed attacker at the attack spot. It does not
// escort or follow the victim, and it stays until the attacker leaves the system,
// docks or dies, or the fifteen-minute call ends.
const GUARD_CORP = 1000127, SISTER_CORP = 1000141, PLAYER_SHIP = 990001, PLAYER_DRONE = 990002, SECOND = 990003;
const factionOf = id => owners.getEmployer(id)?.factionID ?? 600000 + id;

function fixture({ guardCorp = GUARD_CORP, clientCorp = SISTER_CORP, clientRole = "hauler" } = {}) {
  const state = { flights: {}, corporateTerritories: { corporations: [{ corporationID: GUARD_CORP,
    pirateTerritory: { claimedSystemIDs: [1, 2, 3, 4] }, bases: [{ stationID: GUARD_CORP * 10, systemID: 1, operatingSystemIDs: [1, 2, 3, 4] }] },
  { corporationID: SISTER_CORP, pirateTerritory: { claimedSystemIDs: [1, 2, 3, 4] },
    bases: [{ stationID: SISTER_CORP * 10, systemID: 1, operatingSystemIDs: [1, 2, 3, 4] }] }] } };
  for (const corp of [guardCorp, clientCorp]) if (!state.corporateTerritories.corporations.some(c => c.corporationID === corp)) {
    state.corporateTerritories.corporations.push({ corporationID: corp, bases: [{ stationID: corp * 10, systemID: 1, operatingSystemIDs: [1, 2, 3, 4] }] });
  }
  const returns = [], diverts = [], engaged = [];
  // Which attackers each patrol has on its grid.
  const grid = new Map();
  // Attackers in space, by system. Docked, dead or departed ships are absent.
  const space = new Map([[1, new Set([PLAYER_SHIP])]]);
  const journeys = {
    pathTo: (a, b) => a === b ? [a] : [a, b],
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: spec.holdPosition && f.materialized ? "arrived" : "outbound" };
      return { success: true };
    },
    divert(id, ownerID, destination) { diverts.push(id); state.flights[id].missionJourney.destination = destination; return { success: true }; },
    returnHome(id, ownerID) {
      const f = state.flights[id];
      if (f?.missionJourney?.ownerID !== ownerID) return { success: false };
      f.missionJourney.status = "returning"; returns.push(id);
      return { success: true };
    },
  };
  function add(id, family, role, corp, system, extra = {}) {
    return (state.flights[id] = { flightID: id, family, routeID: `route-${id}`, currentSystemID: system,
      homeCorporationID: corp, operationalBaseStationID: corp * 10, actorIDs: [id],
      actors: [{ role, corporationID: corp, factionID: factionOf(corp), homeStationID: corp * 10 }],
      force: 20, phase: family === "police" ? "virtual_transit" : "physical_transit", ...extra });
  }
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    available: f => !f.grounded, system: () => ({ security: -0.3, factionID: 1 }), journeys,
    freightRisk: () => null, hasFreightWork: f => Boolean(f.freightJobID), routeSystems: () => [1, 2],
    // The victim's own next waypoint: following it is exactly the bug.
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 + 1 }),
    attackersPresent: (systemID, ids) => ids.filter(id => space.get(systemID)?.has(id)),
    engageAttackers: (guards, order, targetIDs) => engaged.push({ guards: guards.map(g => g.flightID), targetIDs }),
    meets: (guard, ids) => ids.filter(id => grid.get(guard.flightID)?.has(id)) };
  const p = createProtection(d);
  const guard = add("g1", "police", "police", guardCorp, 3);
  const victim = add("victim", clientRole, clientRole, clientCorp, 1, clientRole === "hauler" ? { freightJobID: "cargo" } : {});
  // A free patrol of the same faction, flying its route in space.
  const patrol = (id, system) => add(id, "police", "police", guardCorp, system, { materialized: true });
  // What the aggression producer files: the attack spot and the observed attacker(s).
  const attack = (now = 1000, attackers = [PLAYER_SHIP], id = "aggression:victim:1") => p.report(victim,
    { id, source: "witness", systemID: 1, anchorID: 1777, strength: 3, attackerEntityIDs: attackers, replace: true,
      lifetimeMs: POLICY.maxAssignmentMs }, now);
  const arrive = () => Object.assign(guard, { currentSystemID: 1, materialized: true,
    missionJourney: { ...guard.missionJourney, status: "arrived" } });
  return { p, d, state, guard, victim, attack, arrive, space, returns, diverts, engaged, grid, patrol };
}

test("the assigned wing is sent to the attack spot, not to the victim's next waypoint", () => {
  const f = fixture();
  f.attack();
  f.victim.currentSystemID = 2; // the hauler has already jumped out before the call is answered
  f.p.tick(2000);
  assert.deepEqual(f.victim.securityAssignment?.flightIDs, ["g1"]);
  assert.deepEqual(f.guard.missionJourney.destination, { systemID: 1, anchorID: 1777 },
    "warp to where the attack happened, not where the victim is going");
  assert.deepEqual(f.victim.securityAssignment.engage.attackerEntityIDs, [PLAYER_SHIP]);
});

test("a fleeing victim is not followed: the wing keeps its attack-spot destination and fights there", () => {
  const f = fixture();
  f.attack(); f.p.tick(2000);
  f.victim.currentSystemID = 2; f.victim.phase = "gate_dwell";
  f.p.tick(3000);
  assert.equal(f.p.hold(f.victim, 3000), false, "the victim is free to flee; it never waits for these guards");
  assert.deepEqual(f.diverts, [], "no divert after the victim");
  assert.deepEqual(f.guard.missionJourney.destination, { systemID: 1, anchorID: 1777 });
  f.arrive(); f.p.tick(4000);
  assert.ok(f.victim.securityAssignment, "the call continues while the attacker is still in the system");
  assert.deepEqual(f.engaged.at(-1), { guards: ["g1"], targetIDs: [PLAYER_SHIP] });
});

test("the victim docking, dying or timing out its own trip does not end the fight", () => {
  for (const [name, end] of [
    ["docked", (f, now) => { f.victim.phase = "docked"; f.p.release(f.victim, now, "operation-docked"); }],
    ["killed", f => { f.victim.actors = []; f.victim.materialized = false; }],
    ["crew timeout", (f, now) => f.p.release(f.victim, now, "capsuleer-crew-timeout")],
    ["safe return", (f, now) => f.p.release(f.victim, now, "noncombat-safe-return")],
  ]) {
    const f = fixture();
    f.attack(); f.p.tick(2000); f.arrive();
    end(f, 3000);
    f.p.tick(3000);
    assert.ok(f.victim.securityAssignment, `${name}: guards keep fighting`);
    assert.deepEqual(f.returns, [], name);
    assert.deepEqual(f.engaged.at(-1)?.targetIDs, [PLAYER_SHIP], name);
  }
});

// Owner rule 27 Oct 22:45: no fifteen-minute stop while an attacker is still in the system.
test("the fight never times out while the attacker is in the system", () => {
  const f = fixture();
  f.attack(); f.p.tick(2000); f.arrive();
  f.p.tick(2000 + POLICY.maxAssignmentMs);
  f.p.tick(2000 + 3 * POLICY.maxAssignmentMs);
  assert.ok(f.victim.securityAssignment, "still fighting after 45 minutes");
  assert.deepEqual(f.returns, []);
  assert.deepEqual(f.engaged.at(-1).targetIDs, [PLAYER_SHIP]);
});

test("the call ends when the attacker leaves the system, docks or dies; the wing returns to its duties", () => {
  const f = fixture();
  f.attack(); f.p.tick(2000); f.arrive();
  f.space.get(1).delete(PLAYER_SHIP);
  f.p.tick(3000);
  assert.equal(f.victim.securityAssignment, null);
  assert.deepEqual(f.returns, ["g1"]);
});

test("an attacker that left before the call is answered draws no wing, and no call loop", () => {
  const f = fixture();
  f.attack(); f.space.get(1).clear();
  f.p.tick(2000); f.p.tick(17_000);
  assert.equal(f.victim.securityAssignment, undefined);
  assert.equal(f.guard.missionJourney, undefined);
});

test("several attackers: the wing fights every one still present and ends only when all are gone", () => {
  const f = fixture();
  f.space.get(1).add(SECOND);
  f.attack(1000, [PLAYER_SHIP, SECOND]); f.p.tick(2000); f.arrive();
  f.space.get(1).delete(PLAYER_SHIP);
  f.p.tick(3000);
  assert.ok(f.victim.securityAssignment);
  assert.deepEqual(f.engaged.at(-1).targetIDs, [SECOND]);
  // A later attacker joins the same report and the same fight.
  f.space.get(1).add(PLAYER_DRONE);
  f.attack(3500, [PLAYER_SHIP, SECOND, PLAYER_DRONE]);
  f.p.tick(4000);
  assert.deepEqual(f.engaged.at(-1).targetIDs, [SECOND, PLAYER_DRONE]);
  f.space.get(1).clear();
  f.p.tick(5000);
  assert.equal(f.victim.securityAssignment, null);
});

test("a drone's owning ship stays the target after the drones are recalled", () => {
  const f = fixture();
  f.space.get(1).add(PLAYER_DRONE);
  // The presence lookup names the controlling ship of a drone it can still see.
  f.d.attackersPresent = (systemID, ids) => [...new Set(ids.flatMap(id =>
    id === PLAYER_DRONE && f.space.get(systemID).has(id) ? [PLAYER_SHIP] : f.space.get(systemID).has(id) ? [id] : []))];
  f.space.get(1).add(PLAYER_SHIP);
  f.attack(1000, [PLAYER_DRONE]); f.p.tick(2000); f.arrive();
  f.p.tick(2500);
  f.space.get(1).delete(PLAYER_DRONE);
  f.p.tick(3000);
  assert.ok(f.victim.securityAssignment, "the ship that launched the drones is still here");
  assert.deepEqual(f.engaged.at(-1).targetIDs, [PLAYER_SHIP]);
});

test("a report without observed attackers keeps the old cover call", () => {
  const f = fixture();
  f.p.report(f.victim, { id: "old", source: "witness", systemID: 1, strength: 3 }, 1000);
  f.p.tick(2000);
  assert.equal(f.victim.securityAssignment.engage, undefined);
  assert.deepEqual(f.guard.missionJourney.destination, { systemID: 1, anchorID: 1001 });
});

function combatFixture() {
  const ships = [
    { itemID: 2, kind: "ship", nativeNpc: true, position: { x: 0, y: 0, z: 0 } },
    { itemID: PLAYER_SHIP, kind: "ship", position: { x: 60_000, y: 0, z: 0 } },
    { itemID: PLAYER_DRONE, kind: "drone", controllerID: PLAYER_SHIP, position: { x: 50_000, y: 0, z: 0 } },
  ];
  const controllers = new Map([[2, {}]]);
  const orders = [];
  const npc = { getControllerByEntityID: id => controllers.get(id),
    issueManualOrder(id, spec) {
      orders.push({ id, ...spec });
      controllers.get(id).manualOrder = { ...spec, orderID: orders.length };
      return { success: true, orderID: orders.length };
    } };
  const guard = { flightID: "g1", currentSystemID: 1, materialized: true, entityIDs: [2],
    missionJourney: { status: "arrived" } };
  const byID = id => ships.find(e => e.itemID === id);
  const combat = createProtectionCombat({ npc: () => npc, scene: () => ({ getEntityByID: byID }),
    live: f => f.entityIDs.map(byID), entity: (_f, id) => byID(id), sceneOf: () => ({ getEntityByID: byID }) });
  return { combat, guard, ships, orders };
}

test("on grid the wing attacks the attacker; across the system it warps after him", () => {
  const f = combatFixture();
  f.combat.engageAttackers([f.guard], { ownerID: "protection:hauler:1" }, [PLAYER_SHIP], 1000);
  assert.equal(f.orders.at(-1).type, "attack");
  assert.equal(f.orders.at(-1).targetID, PLAYER_SHIP);
  f.ships[1].position.x = 5e9; // the attacker warped to a planet in the same system
  f.combat.engageAttackers([f.guard], { ownerID: "protection:hauler:1" }, [PLAYER_SHIP], 2000);
  assert.equal(f.orders.at(-1).type, "follow");
  assert.equal(f.orders.at(-1).targetID, PLAYER_SHIP);
  assert.ok(f.orders.at(-1).warpFollowRangeMeters > 0, "a follow order that warps: pursue inside the system");
});

test("presence: a drone resolves to its owning ship; absent ships are gone", () => {
  const f = combatFixture();
  assert.deepEqual(f.combat.attackersPresent(1, [PLAYER_DRONE]), [PLAYER_SHIP]);
  assert.deepEqual(f.combat.attackersPresent(1, [PLAYER_SHIP, 4242]), [PLAYER_SHIP]);
  f.ships.splice(1, 2);
  assert.deepEqual(f.combat.attackersPresent(1, [PLAYER_SHIP, PLAYER_DRONE]), []);
});

test("the aggression report records the attack spot once; later attackers keep it", () => {
  const { createPirateProtectionAggression } = require("../src/_secondary/pirateProtectionAggression");
  const flight = { flightID: "hauler", homeCorporationID: SISTER_CORP, currentSystemID: 1, materialized: true,
    phase: "physical_transit", actorIDs: ["a"] };
  const state = { flights: { hauler: flight }, actors: { a: { actorID: "a", flightID: "hauler", role: "hauler",
    corporationID: SISTER_CORP, factionID: factionOf(SISTER_CORP), liveEntityID: 7 } } };
  let anchor = 1777;
  const reports = [];
  const aggression = createPirateProtectionAggression({ enabled: () => true, state: () => state,
    factionID: factionOf, itemType: () => ({ mass: 1_000_000 }), lifetimeMs: POLICY.maxAssignmentMs,
    anchor: () => anchor,
    report(f, event) { reports.push(event); f.securityReports = [{ ...event, expiresAtMs: Infinity }]; return true; } });
  const target = { itemID: 7, systemID: 1, livingUniverseFlightID: "hauler", livingUniverseActorID: "a" };
  aggression(target, { itemID: PLAYER_SHIP, typeID: 1 }, 1000);
  anchor = 2001; // the victim turned for another gate
  aggression(target, { itemID: SECOND, typeID: 1 }, 2000);
  assert.deepEqual(reports.map(r => r.anchorID), [1777, 1777]);
  assert.deepEqual(reports[1].attackerEntityIDs, [PLAYER_SHIP, SECOND]);
});

// Owner rule 27 Oct 22:45: an attacker who escapes is marked for fifteen minutes.
// Any patrol of that faction that meets him fights him under the same rules, and
// every new escape restarts the fifteen minutes.
function escaped(f, at = 3000) {
  f.attack(); f.p.tick(2000); f.arrive();
  f.space.get(1).delete(PLAYER_SHIP);
  f.p.tick(at);
  assert.equal(f.victim.securityAssignment, null, "escape ends the first fight");
}

test("another patrol of the faction that meets the escaped attacker within fifteen minutes attacks him", () => {
  const f = fixture();
  escaped(f);
  const other = f.patrol("g2", 2);
  f.p.tick(60_000);
  assert.equal(other.securityAssignment, undefined, "not on its grid: nothing happens");
  f.space.set(2, new Set([PLAYER_SHIP])); f.grid.set("g2", new Set([PLAYER_SHIP]));
  f.p.tick(120_000);
  assert.deepEqual(other.securityAssignment?.engage?.attackerEntityIDs, [PLAYER_SHIP], "the met patrol takes up the fight");
  assert.equal(other.missionJourney.holdPosition, true, "it fights where it met him");
  assert.deepEqual(other.missionJourney.destination.systemID, 2);
  assert.deepEqual(f.engaged.at(-1), { guards: ["g2"], targetIDs: [PLAYER_SHIP] });
  f.p.tick(120_000 + 2 * POLICY.maxAssignmentMs);
  assert.ok(other.securityAssignment, "same rules: no time limit while he stays");
  f.space.get(2).clear(); f.grid.get("g2").clear();
  f.p.tick(130_000 + 2 * POLICY.maxAssignmentMs);
  assert.equal(other.securityAssignment, null, "he left: the patrol stands down");
  assert.ok(f.returns.includes("g2"), "and returns to its patrol");
});

test("each new escape restarts the fifteen minutes; after them nobody attacks", () => {
  const f = fixture();
  escaped(f, 3000);
  const second = f.patrol("g2", 2), third = f.patrol("g3", 3), late = f.patrol("g4", 4);
  // Met and escaped again ten minutes later: a fresh fifteen minutes from there.
  f.space.set(2, new Set([PLAYER_SHIP])); f.grid.set("g2", new Set([PLAYER_SHIP]));
  f.p.tick(603_000);
  assert.ok(second.securityAssignment);
  f.space.get(2).clear(); f.grid.get("g2").clear();
  f.p.tick(604_000);
  assert.equal(second.securityAssignment, null);
  // 14 minutes after the second escape (24 after the first): still marked.
  f.space.set(3, new Set([PLAYER_SHIP])); f.grid.set("g3", new Set([PLAYER_SHIP]));
  f.p.tick(604_000 + 14 * 60_000);
  assert.ok(third.securityAssignment, "the second escape restarted the timer");
  f.space.get(3).clear(); f.grid.get("g3").clear();
  const thirdEscape = 605_000 + 14 * 60_000;
  f.p.tick(thirdEscape);
  assert.equal(third.securityAssignment, null);
  // More than fifteen minutes after the last escape: unmarked.
  f.space.set(4, new Set([PLAYER_SHIP])); f.grid.set("g4", new Set([PLAYER_SHIP]));
  f.p.tick(thirdEscape + POLICY.markedAttackerMs + 1);
  assert.equal(late.securityAssignment, undefined, "no attack after the fifteen minutes");
  assert.equal(late.missionJourney, undefined);
});

test("a marked attacker is not attacked by another faction's patrol, nor by a busy one", () => {
  const f = fixture();
  escaped(f);
  const angel = f.patrol("angel", 2);
  angel.homeCorporationID = 1000133; angel.actors[0].corporationID = 1000133; angel.actors[0].factionID = factionOf(1000133);
  const busy = f.patrol("busy", 2, { missionJourney: { ownerID: "elsewhere", status: "outbound" } });
  busy.missionJourney = { ownerID: "elsewhere", kind: "traffic_escort", status: "outbound", destination: { systemID: 3, anchorID: 3 } };
  f.space.set(2, new Set([PLAYER_SHIP]));
  f.grid.set("angel", new Set([PLAYER_SHIP])); f.grid.set("busy", new Set([PLAYER_SHIP]));
  f.p.tick(60_000);
  assert.equal(angel.securityAssignment, undefined);
  assert.equal(busy.securityAssignment, undefined);
});

test("empire guards follow the same rules for an attacked empire miner", () => {
  const EMPIRE_DEFENCE = 98190103, EMPIRE_MINING = 98190101;
  const f = fixture({ guardCorp: EMPIRE_DEFENCE, clientCorp: EMPIRE_MINING, clientRole: "miner" });
  // Empire defence wings answer from their home dock, supplied.
  Object.assign(f.guard, { family: "police", currentSystemID: 1, phase: "docked" });
  f.attack(); f.p.tick(2000);
  assert.deepEqual(f.victim.securityAssignment?.flightIDs, ["g1"], "the empire defence wing is sent");
  assert.equal(f.victim.securityAssignment.kind, "security_response");
  assert.deepEqual(f.guard.missionJourney.destination, { systemID: 1, anchorID: 1777 }, "to the attack spot");
  f.arrive();
  f.victim.phase = "docked"; f.p.release(f.victim, 3000, "operation-docked");
  f.p.tick(2000 + 2 * POLICY.maxAssignmentMs);
  assert.ok(f.victim.securityAssignment, "no fifteen-minute stop, victim docked");
  assert.deepEqual(f.engaged.at(-1).targetIDs, [PLAYER_SHIP]);
  f.space.get(1).delete(PLAYER_SHIP);
  const at = 3000 + 2 * POLICY.maxAssignmentMs;
  f.p.tick(at);
  assert.equal(f.victim.securityAssignment, null);
  // An empire police patrol of the same faction meets him within the window.
  const patrol = f.patrol("navy", 2);
  Object.assign(patrol, { homeCorporationID: 98190105 });
  Object.assign(patrol.actors[0], { corporationID: 98190105, factionID: factionOf(98190105) });
  f.space.set(2, new Set([PLAYER_SHIP])); f.grid.set("navy", new Set([PLAYER_SHIP]));
  f.p.tick(at + 60_000);
  assert.deepEqual(patrol.securityAssignment?.engage?.attackerEntityIDs, [PLAYER_SHIP]);
});

test("an empire worker corporation's hauler also files the attack report; a non-worker corporation does not", () => {
  const { createPirateProtectionAggression } = require("../src/_secondary/pirateProtectionAggression");
  const { protectedFactionID } = require("../src/space/npc/ambientTraffic/livingSpecialtyProtection");
  assert.equal(protectedFactionID(98190102), 500001, "Caldari industry employer");
  assert.equal(protectedFactionID(SISTER_CORP), factionOf(SISTER_CORP));
  assert.equal(protectedFactionID(1000035), 0, "a plain NPC corporation has no LU workers to protect");
  for (const [corp, expected] of [[98190102, 1], [1000035, 0]]) {
    const flight = { flightID: "h", homeCorporationID: corp, currentSystemID: 1, materialized: true, phase: "physical_transit", actorIDs: ["a"] };
    const state = { flights: { h: flight }, actors: { a: { actorID: "a", flightID: "h", role: "hauler",
      corporationID: corp, factionID: 500001, liveEntityID: 7 } } };
    const reports = [];
    createPirateProtectionAggression({ enabled: () => true, state: () => state, factionID: protectedFactionID,
      itemType: () => ({ mass: 1_000_000 }), lifetimeMs: POLICY.maxAssignmentMs, anchor: () => 1777,
      report(f, event) { reports.push(event); return true; } })(
      { itemID: 7, systemID: 1, livingUniverseFlightID: "h", livingUniverseActorID: "a" }, { itemID: PLAYER_SHIP, typeID: 1 }, 1000);
    assert.equal(reports.length, expected, String(corp));
  }
});

test("meeting: only a marked ship on this patrol's grid, not warping or cloaked", () => {
  const f = combatFixture();
  assert.deepEqual(f.combat.meets(f.guard, [PLAYER_SHIP]), [PLAYER_SHIP]);
  f.ships[1].position.x = 5e9;
  assert.deepEqual(f.combat.meets(f.guard, [PLAYER_SHIP]), [], "same system, other grid: not met");
  f.ships[1].position.x = 60_000; f.ships[1].cloaked = 1;
  assert.deepEqual(f.combat.meets(f.guard, [PLAYER_SHIP]), []);
  assert.deepEqual(f.combat.meets(f.guard, [4242]), [], "not in this system");
});

test("work count: with no marks no patrol is checked; with marks only free materialized patrols of that faction", () => {
  const f = fixture();
  const calls = [];
  f.d.meets = (guard, ids) => { calls.push(guard.flightID); return []; };
  for (let i = 0; i < 50; i++) f.patrol(`p${i}`, 2);
  for (let i = 0; i < 50; i++) f.patrol(`v${i}`, 2).materialized = false;
  f.p.tick(1000);
  assert.equal(calls.length, 0, "no marked attacker: no meeting checks");
  escaped(f);
  calls.length = 0;
  f.p.tick(60_000);
  assert.equal(calls.length, 50, "one check per free materialized patrol, none for virtual ones");
});
