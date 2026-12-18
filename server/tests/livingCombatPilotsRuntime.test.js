"use strict";
// The engine side of C1 on fakes (combat-w1): work counts, idempotent wake, no growth, the pirate start rule.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const policy = require("../src/space/npc/npcEngagementPolicy");
const transition = require("../src/space/npc/livingCombatTransition");
const { createCombatPilotsRuntime } = require("../src/space/npc/ambientTraffic/livingCombatPilotsRuntime");

const MASS = { 603: 997_000, 12015: 11_000_000, 642: 98_100_000 };
function world({ pirates = null, role = "combat", posture = null } = {}) {
  const w = { flightsBySystem: new Map(), flights: {}, scenes: new Map(), controllers: new Map(), listCalls: [],
    logs: [], infos: [], escapes: [], distress: [], clock: 1_000_000, nextID: 1000,
    orderTimes: [], nudgeTimes: [], distressTimes: [], endHunts: [], calls: [] };
  w.addFlight = (systemID, hulls, extra = {}) => {
    const flightID = `f${w.nextID++}`;
    const flight = { flightID, materialized: true, currentSystemID: systemID, homeFactionID: 10, entityIDs: [], ...extra };
    if (!w.scenes.has(systemID)) w.scenes.set(systemID, { entities: new Map(), sessions: new Map(),
      getEntityByID(id) { return this.entities.get(id) || null; },
      getShipEntityForSession(session) { return this.entities.get(session._space?.shipID) || null; },
      // b21 #354: releaseCombat clears the released hull's own locks through the NPC scene port (scene.clearTargets).
      cleared: [],
      clearTargets(session, options) { this.cleared.push({ shipID: session._space?.shipID, options }); } });
    for (let i = 0; i < hulls; i += 1) {
      const itemID = w.nextID++;
      const entity = { itemID, systemID, livingUniverseFlightID: flightID, npcRole: role, warFactionID: 10, typeID: 603,
        conditionState: { damage: 0, armorDamage: 0 }, ...(posture ? { npcEngagementPosture: posture } : {}) };
      w.scenes.get(systemID).entities.set(itemID, entity);
      w.controllers.set(itemID, { entityID: itemID, systemID, runtimeKind: "nativeAmbient", behaviorOverrides: {} });
      flight.entityIDs.push(itemID);
    }
    w.flights[flightID] = flight;
    if (!w.flightsBySystem.has(systemID)) w.flightsBySystem.set(systemID, []);
    w.flightsBySystem.get(systemID).push(flight);
    return flight;
  };
  w.addPlayer = (systemID, characterID, typeID = 12015) => {
    const sc = w.scenes.get(systemID);
    const ship = { itemID: 50_000_000 + characterID, systemID, typeID, session: { characterID }, conditionState: { damage: 0, armorDamage: 0 } };
    sc.entities.set(ship.itemID, ship);
    sc.sessions.set(characterID, { characterID, _space: { shipID: ship.itemID } });
    return ship;
  };
  const escape = { active: id => w.escapes.includes(id), order: (f, nowMs) => { if (w.escapes.includes(f.flightID)) return false; w.escapes.push(f.flightID); w.orderTimes.push(nowMs); return true; },
    cancel: id => { w.escapes = w.escapes.filter(x => x !== id); }, };
  w.timerHostile = new Set();
  w.engine = createCombatPilotsRuntime({
    policy, transition, escape, pirates,
    hostility: { isAggressionHostile: (c) => w.timerHostile.has(c) },
    npc: () => ({ getControllerByEntityID: id => w.controllers.get(id) || null,
      setBehaviorOverrides: (id, o) => { w.controllers.get(id).behaviorOverrides = { ...o }; return { success: true }; } }),
    scene: id => w.scenes.get(id) || null,
    listFlights: id => { w.listCalls.push(id); return w.flightsBySystem.get(id) || []; },
    flight: id => w.flights[id] || null, flightFactionID: f => f.homeFactionID,
    entitySystemID: e => e.systemID,
    itemType: id => ({ mass: MASS[id] }), hullClass: () => null,
    fleetOf: () => 0, friendly: () => false,
    endHunt: (flight, reason, stillHopeless) => { w.endHunts.push([flight.flightID, reason]); w.stillHopeless = stillHopeless; },
    reportDistress: (flight, event, now) => { w.distress.push(event); w.distressTimes.push(now); },
    fighterCall: (flight, ctx, systemID) => { w.calls.push({ flightID: flight.flightID, ctx, systemID }); return null; },
    clearThreats: c => { c.threatsCleared = true; },
    nudge: (flight, nowMs) => { w.nudgeTimes.push(nowMs); }, wallNow: () => w.clock, log: f => w.logs.push(f), info: l => w.infos.push(l), warn: () => {},
    schedule: () => () => {},
    onFlightArrived: () => () => {}, onPlayerLanded: () => () => {}, onPlayerLeft: () => () => {},
  });
  return w;
}
const hit = (w, systemID, flight, ship, ownerID = 777) => w.engine.onHit(w.scenes.get(systemID).entities.get(flight.entityIDs[0]),
  ship.itemID, w.clock, ownerID);
// A pirate hunt's staged backup: a support wing in another system, on the hunt's own journey (still coming).
function addBackup(w, leader, extra = {}) {
  const support = w.addFlight(6, 1, { huntLeaderID: leader.flightID, phase: "gate_dwell", materialized: false,
    missionJourney: { ownerID: leader.pirateHunt.id, kind: "pirate_hunt_support", status: "active" }, ...extra });
  leader.pirateHunt.supportIDs.push(support.flightID);
  w.backupID = support.flightID;
  return support;
}

test("work count: 1,500 unrelated flights and one hit visit only the hit grid's hulls", () => {
  const w = world();
  for (let i = 0; i < 1500; i += 1) w.addFlight(2000 + (i % 300), 2);
  const wing = w.addFlight(5, 2), friend = w.addFlight(5, 3);
  const prey = w.addPlayer(5, 777);
  w.timerHostile.add(777);
  hit(w, 5, wing, prey);
  assert.deepEqual([...new Set(w.listCalls)], [5], "only the hit system's flights were listed");
  assert.ok(w.engine.counters.hullVisits <= 2 * (2 + 3), `hulls visited: ${w.engine.counters.hullVisits}`);
});

test("idempotent wake: fifty hits inside the window wake the flight once and assess the group once", () => {
  const w = world();
  const wing = w.addFlight(5, 2);
  const prey = w.addPlayer(5, 777);
  for (let i = 0; i < 50; i += 1) { w.clock += 30; hit(w, 5, wing, prey); }
  assert.equal(w.engine.counters.wakes, 1);
  assert.equal(w.engine.brain.counters.assess, 1);
  assert.equal(w.infos.filter(l => l.includes("[LivingRetaliation]")).length, 1);
  assert.equal(w.logs.filter(l => l.to === "awake").length, 2, "one dormant->awake line per hull");
  w.clock += 5_000; hit(w, 5, wing, prey);
  assert.equal(w.engine.counters.wakes, 2, "a shot after a pause wakes again (and checks again)");
});

test("a hull already awake (promoted by presence) is still woken on the first shot (R1)", () => {
  const w = world();
  const wing = w.addFlight(5, 2);
  const prey = w.addPlayer(5, 777);
  for (const id of wing.entityIDs) w.controllers.get(id).runtimeKind = "nativeCombat";
  hit(w, 5, wing, prey);
  assert.equal(w.engine.counters.wakes, 1);
  assert.ok(w.infos.some(l => l.includes("[LivingRetaliation]")));
  for (const id of wing.entityIDs) assert.equal(w.controllers.get(id).preferredTargetID, prey.itemID, "aimed at the shooter");
});

test("leave verdict: 2 Merlins vs a Muninn run (escape ordered once, distress filed), 4 fight", () => {
  const weak = world();
  const wing = weak.addFlight(5, 2);
  const prey = weak.addPlayer(5, 777);
  hit(weak, 5, wing, prey);
  assert.equal(weak.engine.brain.verdictOf(5, 10), "leave");
  assert.deepEqual(weak.escapes, [wing.flightID]);
  assert.equal(weak.distress.length, 1);
  assert.ok(weak.logs.some(l => l.to === "leave" && l.reason === "assess" && l.extra.n === 1));
  for (const id of wing.entityIDs) assert.equal(weak.scenes.get(5).entities.get(id).combatEscape, true);
  const strong = world();
  const four = strong.addFlight(5, 4);
  hit(strong, 5, four, strong.addPlayer(5, 777));
  assert.equal(strong.engine.brain.verdictOf(5, 10), "fight");
  assert.equal(strong.escapes.length, 0);
  assert.equal(strong.scenes.get(5).entities.get(four.entityIDs[0]).npcEngagementPosture, policy.POSTURE.RESPONDER);
});

test("a hull under a manual (help-call) order never leaves", () => {
  const w = world();
  const wing = w.addFlight(5, 2);
  for (const id of wing.entityIDs) w.controllers.get(id).manualOrder = { type: "attack" };
  hit(w, 5, wing, w.addPlayer(5, 777));
  assert.equal(w.escapes.length, 0);
  assert.equal(w.distress.length, 0);
});

test("no growth: 100 grids opened and closed leave every cache empty", () => {
  const w = world();
  for (let i = 1; i <= 100; i += 1) {
    const wing = w.addFlight(i, 2);
    hit(w, i, wing, w.addPlayer(i, 777));
    w.engine.dropGrid(i);
  }
  assert.deepEqual(w.engine.sizes(), { groups: 0, wakes: 0, aggressors: 0, aggressorOf: 0 });
});

test("pirates: the start rule (off by default, on in the deps) refuses a NEW target an outmatched gang cannot beat", () => {
  const off = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const gangOff = off.addFlight(5, 2);
  off.addPlayer(5, 777);
  assert.equal(off.engine.startAllowed(off.scenes.get(5).entities.get(gangOff.entityIDs[0]), off.clock), true, "default: today's behaviour");

  const on = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR, pirates: { start: true, leave: true } });
  const gang = on.addFlight(5, 2);
  on.addPlayer(5, 777, 12015);
  on.timerHostile.add(777);       // (a unit-test system id counts as lawful space: only a player with a timer is hostile)
  const hull = on.scenes.get(5).entities.get(gang.entityIDs[0]);
  // The lawful-space test: a unit-test system id is not high security, so every player counts.
  assert.equal(on.engine.startAllowed(hull, on.clock), false, "2 frigates do not start on a cruiser");
  const small = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR, pirates: { start: true } });
  const gang2 = small.addFlight(5, 2);
  small.addPlayer(5, 777, 603);
  small.timerHostile.add(777);
  assert.equal(small.engine.startAllowed(small.scenes.get(5).entities.get(gang2.entityIDs[0]), small.clock), true, "against a frigate they do");
  const hunters = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR, pirates: { start: true } });
  const scouts = hunters.addFlight(5, 1, { pirateHunt: { phase: "staging" } });
  hunters.addPlayer(5, 777, 12015);
  hunters.timerHostile.add(777);
  assert.equal(hunters.engine.startAllowed(hunters.scenes.get(5).entities.get(scouts.entityIDs[0]), hunters.clock), true, "the leader of an active hunt is exempt");
});

test("escort: when its client is no longer on its grid the escort stops fighting (client-gone) and one that is still with it fights on", () => {
  const w = world({ role: "escort" });
  const escort = w.addFlight(5, 2);
  const prey = w.addPlayer(5, 777);
  hit(w, 5, escort, prey);                                   // shot: awake and fighting (C1: 2 frigates vs a cruiser -> they leave)
  for (const id of escort.entityIDs) { const c = w.controllers.get(id); c.runtimeKind = "nativeCombat"; c.currentTargetID = prey.itemID; }
  const client = { flightID: "client", materialized: true, currentSystemID: 5 };
  assert.equal(w.engine.escortClientGone([escort], client), 0, "client still on the grid: nothing happens");
  client.materialized = false;                               // it docked / jumped / warped away
  assert.equal(w.engine.escortClientGone([escort], client), 2);
  for (const id of escort.entityIDs) {
    const c = w.controllers.get(id);
    assert.equal(c.runtimeKind, "nativeAmbient");
    assert.equal(c.currentTargetID, 0);
    assert.equal(c.threatsCleared, true);
  }
  assert.equal(w.logs.filter(l => l.to === "released" && l.reason === "client-gone").length, 2);
  assert.deepEqual(w.scenes.get(5).cleared.map(c => c.shipID).sort(), [...escort.entityIDs].sort(), "b21 #354: each released hull's own locks went through clearTargets");
  assert.ok(w.scenes.get(5).cleared.every(c => c.options && c.options.notifyTarget === true && c.options.notifySelf === false), "with the normal notifications");
  assert.equal(w.engine.escortClientGone([escort], client), 0, "idempotent: nothing left to release");
});

test("pirates: a roaming gang shot by a stronger ship leaves; a hunt scout is exempt (hunt-exempt); after the hunt cleared it leaves", () => {
  const gangWorld = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const gang = gangWorld.addFlight(5, 2);
  gangWorld.timerHostile.add(777);
  hit(gangWorld, 5, gang, gangWorld.addPlayer(5, 777, 12015));
  assert.equal(gangWorld.engine.brain.verdictOf(5, 10), "leave");
  assert.deepEqual(gangWorld.escapes, [gang.flightID], "the gang's flight is ordered out");
  for (const id of gang.entityIDs) {
    const e = gangWorld.scenes.get(5).entities.get(id);
    assert.equal(e.combatEscape, true);
    assert.equal(e.npcEngagementPosture, policy.POSTURE.PREDATOR, "a pirate keeps its posture and guns while its flight leaves");
  }

  const hunt = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const scout = hunt.addFlight(5, 1, { pirateHunt: { id: "h1", phase: "committed", supportIDs: [] } });
  addBackup(hunt, scout);       // its staged backup is still coming (owner answer 30 Oct: hold while backup comes)
  hunt.timerHostile.add(777);
  const prey = hunt.addPlayer(5, 777, 12015);
  hit(hunt, 5, scout, prey);
  assert.equal(hunt.escapes.length, 0, "an active hunt's hull does not leave");
  assert.ok(hunt.logs.some(l => l.reason === "hunt-exempt"), "reason=hunt-exempt is logged");
  assert.equal(hunt.logs.filter(l => l.reason === "hunt-exempt").length, 1, "once per verdict");

  // The hunt cleared; a new fight a quiet minute later is judged like any gang's.
  delete scout.pirateHunt;
  hunt.clock += 120_000;
  hit(hunt, 5, scout, prey);
  assert.deepEqual(hunt.escapes, [scout.flightID]);
  assert.equal(hunt.engine.huntExempt(scout), false);
  scout.pirateHunt = { id: "h1", phase: "staging", supportIDs: [hunt.backupID] };
  assert.equal(hunt.engine.huntExempt(scout), true);
});

// Owner answer 30 Oct 2026 (HOLD, LEAVE IF HOPELESS): an active pirate hunt's scout/support holds only while its staged backup is
// still coming; with none staged, or the backup gone, the normal C1 check runs.
function huntShot(phase, backup) {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const scout = w.addFlight(5, 1, { pirateHunt: { id: "h1", phase, supportIDs: [] } });
  const support = backup === "none" ? null : addBackup(w, scout);
  if (backup === "destroyed") support.phase = "destroyed";
  if (backup === "cancelled") support.missionJourney = null;
  if (backup === "lost") support.missionJourney.status = "lost";
  if (backup === "gone") delete w.flights[support.flightID];
  w.timerHostile.add(777);
  hit(w, 5, scout, w.addPlayer(5, 777, 12015));
  return { w, scout, support };
}
for (const phase of ["stalking", "committed"]) {
  test(`hunt scout (${phase}) shot by a stronger prey with NO backup staged leaves (hunt-no-backup), not hunt-exempt`, () => {
    const { w, scout } = huntShot(phase, "none");
    assert.equal(w.engine.brain.verdictOf(5, 10), "leave");
    assert.deepEqual(w.escapes, [scout.flightID], "the normal C1 leave: the flight is ordered out");
    assert.ok(w.logs.some(l => l.to === "leave" && l.reason === "hunt-no-backup"), "reason=hunt-no-backup is logged");
    assert.ok(!w.logs.some(l => l.reason === "hunt-exempt"), "not exempt");
    assert.equal(w.engine.huntExempt(scout), false);
  });
  test(`hunt scout (${phase}) with its staged backup still coming holds (hunt-exempt)`, () => {
    const { w, scout } = huntShot(phase, "coming");
    assert.equal(w.escapes.length, 0);
    assert.ok(w.logs.some(l => l.reason === "hunt-exempt"));
    assert.ok(!w.logs.some(l => l.reason === "hunt-no-backup"));
    assert.equal(w.engine.huntExempt(scout), true);
  });
}
for (const how of ["destroyed", "cancelled", "lost", "gone"]) {
  test(`hunt scout whose staged backup was ${how} leaves like any gang`, () => {
    const { w, scout } = huntShot("stalking", how);
    assert.deepEqual(w.escapes, [scout.flightID]);
    assert.ok(w.logs.some(l => l.to === "leave" && l.reason === "hunt-no-backup"));
    assert.equal(w.engine.huntExempt(scout), false);
  });
}
test("hunt backup that has already landed on the grid is counted in the group, not 'coming': the group is weighed normally", () => {
  const stage = (backupHulls) => {
    const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
    const scout = w.addFlight(5, 1, { pirateHunt: { id: "h1", phase: "committed", supportIDs: [] } });
    const support = addBackup(w, scout);
    // the support wing lands on the scout's grid (same system, materialised) with its hulls
    w.flightsBySystem.get(6).splice(0);
    Object.assign(support, { currentSystemID: 5, materialized: true, entityIDs: [] });
    w.flightsBySystem.get(5).push(support);
    for (let i = 0; i < backupHulls; i += 1) {
      const itemID = w.nextID++;
      const entity = { itemID, systemID: 5, livingUniverseFlightID: support.flightID, npcRole: "highsec_pirate", warFactionID: 10, typeID: 603,
        conditionState: { damage: 0, armorDamage: 0 }, npcEngagementPosture: policy.POSTURE.PREDATOR };
      w.scenes.get(5).entities.set(itemID, entity);
      w.controllers.set(itemID, { entityID: itemID, systemID: 5, runtimeKind: "nativeAmbient", behaviorOverrides: {} });
      support.entityIDs.push(itemID);
    }
    w.timerHostile.add(777);
    hit(w, 5, scout, w.addPlayer(5, 777, 12015));
    return w;
  };
  const weak = stage(1);           // 2 frigates vs a cruiser: the landed backup does not make the scout hold
  assert.equal(weak.engine.brain.verdictOf(5, 10), "leave");
  assert.ok(weak.logs.some(l => l.to === "leave" && l.reason === "hunt-no-backup"));
  assert.ok(!weak.logs.some(l => l.reason === "hunt-exempt"));
  const strong = stage(3);         // 4 frigates vs a cruiser: the normal check says fight
  assert.equal(strong.engine.brain.verdictOf(5, 10), "fight");
  assert.equal(strong.escapes.length, 0);
});
// Owner rule 'leave if hopeless' must be physically true (860f03ab, 31 Oct): a leave verdict for a hunt hull with no backup coming
// ENDS the hunt through its coordinator (phase returning, the existing return journey home) and takes the hull's guns/point off.
test("hunt hull with no backup coming: the leave verdict ends the hunt (once) and the hull stops predating", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const scout = w.addFlight(5, 1, { pirateHunt: { id: "h1", phase: "stalking", supportIDs: [] } });
  w.timerHostile.add(777);
  hit(w, 5, scout, w.addPlayer(5, 777, 12015));
  assert.deepEqual(w.endHunts, [[scout.flightID, "hopeless-no-backup"]]);
  const entity = w.scenes.get(5).entities.get(scout.entityIDs[0]);
  assert.equal(entity.npcEngagementPosture, policy.POSTURE.BYSTANDER, "no longer a predator: guns and point off");
  assert.deepEqual(w.controllers.get(entity.itemID).behaviorOverrides, policy.getLeaveOverrides());
});
test("the end request carries a re-check: a hunt that gained backup between the request and the hunt tick is not ended", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const scout = w.addFlight(5, 1, { pirateHunt: { id: "h1", phase: "stalking", supportIDs: [] } });
  w.timerHostile.add(777);
  hit(w, 5, scout, w.addPlayer(5, 777, 12015));
  assert.equal(typeof w.stillHopeless, "function");
  assert.equal(w.stillHopeless(), true, "no backup yet: still hopeless at the tick");
  addBackup(w, scout);                       // backup staged before the tick serves the request
  assert.equal(w.stillHopeless(), false, "backup coming now: the tick must not end the hunt");
  scout.pirateHunt = null;                   // the hunt ended by itself in the meantime
  assert.equal(w.stillHopeless(), false);
});
test("hunt hull with backup coming: the hunt is not ended and the hull keeps predating", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const scout = w.addFlight(5, 1, { pirateHunt: { id: "h1", phase: "stalking", supportIDs: [] } });
  addBackup(w, scout);
  w.timerHostile.add(777);
  hit(w, 5, scout, w.addPlayer(5, 777, 12015));
  assert.deepEqual(w.endHunts, []);
  assert.equal(w.scenes.get(5).entities.get(scout.entityIDs[0]).npcEngagementPosture, policy.POSTURE.PREDATOR);
});
test("a support wing that is the last one and is shot ends the hunt through its LEADER", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const leader = w.addFlight(6, 1, { pirateHunt: { id: "h1", phase: "committed", supportIDs: [] } });
  const only = w.addFlight(5, 1, { huntLeaderID: leader.flightID, missionJourney: { ownerID: "h1", kind: "pirate_hunt_support", status: "arrived" } });
  leader.pirateHunt.supportIDs.push(only.flightID);
  w.timerHostile.add(777);
  hit(w, 5, only, w.addPlayer(5, 777, 12015));
  assert.deepEqual(w.endHunts, [[leader.flightID, "hopeless-no-backup"]]);
});
test("a roaming pirate gang that leaves does not end any hunt", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const gang = w.addFlight(5, 2);
  w.timerHostile.add(777);
  hit(w, 5, gang, w.addPlayer(5, 777, 12015));
  assert.deepEqual(w.endHunts, []);
});

test("a hunt that is returning is not an active hunt: its scout leaves by the normal check", () => {
  const { w, scout } = huntShot("returning", "coming");
  assert.deepEqual(w.escapes, [scout.flightID]);
  assert.ok(!w.logs.some(l => l.reason === "hunt-exempt"));
});
test("hunt support wing: exempt while a peer support is still coming, leaves when it is the last one", () => {
  const peers = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const leader = peers.addFlight(6, 1, { pirateHunt: { id: "h1", phase: "committed", supportIDs: [] } });
  const mine = peers.addFlight(5, 1, { huntLeaderID: leader.flightID,
    missionJourney: { ownerID: "h1", kind: "pirate_hunt_support", status: "arrived" } });
  leader.pirateHunt.supportIDs.push(mine.flightID);
  addBackup(peers, leader);                                   // a second support wing is still on its way
  peers.timerHostile.add(777);
  hit(peers, 5, mine, peers.addPlayer(5, 777, 12015));
  assert.equal(peers.escapes.length, 0, "a peer is coming: hold");
  assert.ok(peers.logs.some(l => l.reason === "hunt-exempt"));

  const last = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const leader2 = last.addFlight(6, 1, { pirateHunt: { id: "h1", phase: "committed", supportIDs: [] } });
  const only = last.addFlight(5, 1, { huntLeaderID: leader2.flightID,
    missionJourney: { ownerID: "h1", kind: "pirate_hunt_support", status: "arrived" } });
  leader2.pirateHunt.supportIDs.push(only.flightID);
  last.timerHostile.add(777);
  hit(last, 5, only, last.addPlayer(5, 777, 12015));
  assert.ok(last.logs.some(l => l.to === "leave" && l.reason === "hunt-no-backup"), "nobody else is coming: normal check, leave");
});

// The clock rule (LU Logic, 31 Oct 2026): off-grid deadlines (distress report expiry, escape-order and flight schedule times) are
// world time; the on-grid fight timing (quiet window, coalescing, wake window) stays real time.
// A world clock one hour ahead of the wall, as a Gridcheck /clock/advance leaves it (the real clock module on a fake store).
function withWarpedClock(run) {
  const { createLivingSimClock, setDefaultLivingSimClock } = require("../src/space/npc/ambientTraffic/livingSimClock");
  const rows = { livingSimClock: { e2eWorld: true, offsetMs: 0 } };
  const store = {
    read: (table, pth) => { const key = pth.replace(/^\//, ""); return key in rows ? { success: true, data: rows[key] } : { success: false, errorMsg: "ENTRY_NOT_FOUND", data: null }; },
    write: (table, pth, value) => { rows[pth.replace(/^\//, "")] = value; return { success: true }; },
  };
  const clock = createLivingSimClock({ store });
  setDefaultLivingSimClock(clock);
  try { clock.advance(3_600_000); return run(clock); } finally { setDefaultLivingSimClock(null); }
}
test("clock: a leave files its distress report and orders its escape on world time (simNow), not wall time", () => withWarpedClock(clock => {
  const w = world();
  const wing = w.addFlight(5, 2);
  w.timerHostile.add(777);
  hit(w, 5, wing, w.addPlayer(5, 777, 12015));
  assert.equal(w.engine.brain.verdictOf(5, 10), "leave");
  const ahead = t => t - Date.now() > 3_500_000 && t - Date.now() < 3_700_000;   // an hour ahead of the real clock
  assert.ok(w.orderTimes.length >= 1 && w.orderTimes.every(ahead), `escape order times: ${w.orderTimes}`);
  assert.ok(w.nudgeTimes.length >= 1 && w.nudgeTimes.every(ahead), `flight schedule times: ${w.nudgeTimes}`);
  assert.ok(w.distress.length >= 1 && w.distressTimes.every(ahead), `distress report time: ${w.distressTimes}`);
  void clock;
}));
test("clock: the on-grid fight windows stay on real time whatever the world clock does", () => withWarpedClock(() => {
  const w = world();
  const wing = w.addFlight(5, 2);
  const prey = w.addPlayer(5, 777);
  for (let i = 0; i < 50; i += 1) { w.clock += 30; hit(w, 5, wing, prey); }   // 1.5 s of real time, an hour of world time
  assert.equal(w.engine.counters.wakes, 1, "still one wake inside the real 2 s window");
  assert.equal(w.logs.filter(l => l.reason === "quiet").length, 0, "no quiet window ended on the world clock");
}));

test("an escort never leaves because it is outmatched; a journey flight leaves the old way (no flight-level plan)", () => {
  const e = world({ role: "escort" });
  const escort = e.addFlight(5, 2);
  hit(e, 5, escort, e.addPlayer(5, 777));
  assert.equal(e.escapes.length, 0, "2 frigates escorting vs a cruiser: still fights");
  assert.ok(e.logs.some(l => l.reason === "escort" && l.to === "fight"));
  const j = world({ role: "combat" });
  const wing = j.addFlight(5, 2, { missionJourney: { kind: "security_response", status: "arrived" } });
  hit(j, 5, wing, j.addPlayer(5, 777));
  assert.equal(j.engine.brain.verdictOf(5, 10), "leave");
  assert.equal(j.escapes.length, 0, "no flight-level plan for a flight missionJourneys owns");
  for (const id of wing.entityIDs) assert.equal(j.scenes.get(5).entities.get(id).combatEscape, false, "hull-level flee stays on");
  assert.equal(j.distress.length, 1);
});

test("expedition escort: its miner left the grid -> combat released, journey fields untouched; miner still there -> nothing", () => {
  const w = world({ role: "escort" });
  const miner = w.addFlight(5, 1, { family: "miner", lowsecExpedition: { ownerID: "op1", status: "mining", minerFlightID: null } });
  const escort = w.addFlight(5, 2, { missionJourney: { kind: "mining_escort", status: "arrived", ownerID: "op1" },
    lowsecExpedition: { ownerID: "op1", status: "mining", minerFlightID: miner.flightID, escortFlightID: "x" } });
  for (const id of escort.entityIDs) { const c = w.controllers.get(id); c.runtimeKind = "nativeCombat"; c.currentTargetID = 99; }
  const journey = JSON.stringify(escort.missionJourney), op = JSON.stringify(escort.lowsecExpedition);
  assert.equal(w.engine.expeditionEscortTick(escort), 0, "miner is on the grid: the escort keeps fighting");
  miner.phase = "docked";
  assert.equal(w.engine.expeditionEscortTick(escort), 2, "miner docked: released");
  assert.equal(JSON.stringify(escort.missionJourney), journey);
  assert.equal(JSON.stringify(escort.lowsecExpedition), op);
  const ended = world({ role: "escort" });
  const e2 = ended.addFlight(5, 1, { lowsecExpedition: { ownerID: "op1", status: "returning", minerFlightID: "gone" } });
  ended.controllers.get(e2.entityIDs[0]).runtimeKind = "nativeCombat";
  assert.equal(ended.engine.expeditionEscortTick(e2), 0, "a closed expedition is left to today's returnHome path");
});

// combat-w4 4b: with the default deps the start check is ON for camps and roaming gangs (a flight with a roaming group) and OFF for
// everything else a pirate flies (a hunt scout picks its first mark outmatched, before any hunt marker exists).
test("pirates: default start check applies to roaming/camp gangs only, not to a lone scout", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const camp = w.addFlight(5, 2, { roamingGroupID: "roam_1", roamingPhase: "camping" });
  const scout = w.addFlight(5, 1);
  w.addPlayer(5, 777, 12015);
  w.timerHostile.add(777);
  assert.equal(w.engine.startAllowed(w.scenes.get(5).entities.get(camp.entityIDs[0]), w.clock), false, "2 camping frigates do not start on a cruiser");
  assert.equal(w.engine.startAllowed(w.scenes.get(5).entities.get(scout.entityIDs[0]), w.clock), true, "a scout without a roaming group does");
});

// Live finding (Gridcheck c1-* on 76fe46d2, 31 Oct 2026): the first assess counted EVERY materialised patrol flight of the faction in the
// system (nine more wings parked at the station, 30 hulls, own=87.9) as 'the group on this grid'. The owner rule is: own side = the
// same-faction armed hulls ON THE GRID (this scene bubble), hostile side = the hostile players ON THE GRID.
const GRID_FAR = 3_000_000_000;          // 3,000,000 km: another part of the system (a station, a far gate)
const at = (entity, x, extra = {}) => Object.assign(entity, { position: { x, y: 0, z: 0 }, ...extra });
function placeFlight(w, flight, x, extra = {}) {
  for (const id of flight.entityIDs) at(w.scenes.get(flight.systemID ?? flight.currentSystemID).entities.get(id), x, extra);
  return flight;
}

test("grid scope (live numbers): 3 hulls on the grid + 9 wings parked at a station weigh ~3 against a battleship, not ~88", () => {
  const w = world({ role: "police" });
  const wing = w.addFlight(5, 3);
  const parked = Array.from({ length: 9 }, () => w.addFlight(5, 3));
  const prey = w.addPlayer(5, 777, 642);
  placeFlight(w, wing, 1_700); at(prey, 0);
  parked.forEach(f => placeFlight(w, f, GRID_FAR));
  hit(w, 5, wing, prey);
  const own = w.logs.filter(l => l.to === "leave" && l.reason === "assess");
  assert.equal(w.engine.brain.verdictOf(5, 10), "leave", "3 frigates are outweighed by a battleship");
  assert.equal(own.length, 3, "only the three hulls on the grid take the verdict");
  assert.equal(own[0].extra.own, "3.0");
  assert.equal(own[0].extra.hostile, "9.9");
  assert.deepEqual(w.escapes, [wing.flightID], "the parked wings are not sent out of the system");
  for (const f of parked) for (const id of f.entityIDs) assert.equal(w.controllers.get(id).runtimeKind, "nativeAmbient", "parked hulls are not woken");
  assert.ok(!w.logs.some(l => parked.some(f => f.flightID === l.flightID)), "no pilot-log line for a hull that was not there");
});

test("grid scope: a wing that landed on the grid IS counted with the hit wing (friends on the grid fight together)", () => {
  const w = world({ role: "police" });
  const wing = w.addFlight(5, 3), friends = w.addFlight(5, 3), far = w.addFlight(5, 9);
  const prey = w.addPlayer(5, 777, 642);
  placeFlight(w, wing, 2_000); placeFlight(w, friends, 15_000); placeFlight(w, far, GRID_FAR); at(prey, 0);
  hit(w, 5, wing, prey);
  assert.equal(w.engine.brain.verdictOf(5, 10), "leave", "6 frigates (~6) lose to ~9.9");
  assert.equal(w.logs.filter(l => l.to === "leave")[0].extra.own, "6.0");
  // (a leave verdict sends away the flights that are in the fight - the one shot or awake already; an idle friend is only counted)
  assert.deepEqual(w.escapes, [wing.flightID]);
  assert.ok(!w.logs.some(l => l.flightID === far.flightID), "the wing 3,000,000 km away is neither counted nor told anything");
});

test("grid scope: a hostile player on another part of the system is not on this grid", () => {
  const w = world({ role: "police" });
  const wing = w.addFlight(5, 4);
  const prey = w.addPlayer(5, 777), bystander = w.addPlayer(5, 888, 642);   // a battleship 3,000,000 km away, nothing to do with the fight
  w.timerHostile.add(777); w.timerHostile.add(888);   // both hold an aggression timer vs the faction; only one is on the grid
  placeFlight(w, wing, 1_000); at(prey, 0); at(bystander, GRID_FAR);
  hit(w, 5, wing, prey);
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight", "4 frigates (~4) vs the near cruiser (~3.3): the far battleship does not count");
  assert.equal(w.logs.find(l => l.to === "fight" && l.reason === "assess").extra.n, 1);
});

test("grid scope: another bubble is another grid even at the same coordinates", () => {
  const w = world({ role: "police" });
  const wing = w.addFlight(5, 3), other = w.addFlight(5, 3);
  const prey = w.addPlayer(5, 777, 642);
  placeFlight(w, wing, 0, { bubbleID: 7 }); placeFlight(w, other, 0, { bubbleID: 8 }); at(prey, 0, { bubbleID: 7 });
  hit(w, 5, wing, prey);
  assert.equal(w.logs.find(l => l.to === "leave").extra.own, "3.0");
});

test("grid scope: a stronger ship LANDING on the grid flips fight -> leave; one landing elsewhere in the system does not", () => {
  const w = world({ role: "police" });
  const wing = w.addFlight(5, 4);
  const prey = w.addPlayer(5, 777);
  w.timerHostile.add(777);
  placeFlight(w, wing, 1_000); at(prey, 0);
  hit(w, 5, wing, prey);
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight", "4 frigates vs a frigate-sized player");
  const ally = w.addPlayer(5, 888, 642);
  w.timerHostile.add(888);
  at(ally, GRID_FAR);
  w.clock += 3_000; w.engine.landing(5, w.clock);
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight", "the battleship landed 3,000,000 km away: not this grid");
  at(ally, 20_000);
  w.clock += 3_000; w.engine.landing(5, w.clock);
  assert.equal(w.engine.brain.verdictOf(5, 10), "leave", "it landed on the grid: the group re-thinks and leaves");
  assert.ok(w.logs.some(l => l.from === "fight" && l.to === "leave"));
});

test("grid scope: a hunt backup that is in the system but not on the grid yet is still coming", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const scout = w.addFlight(5, 1, { pirateHunt: { id: "h1", phase: "committed", supportIDs: [] } });
  const support = w.addFlight(5, 2, { huntLeaderID: scout.flightID, phase: "warping",
    missionJourney: { ownerID: "h1", kind: "pirate_hunt_support", status: "active" } });
  scout.pirateHunt.supportIDs.push(support.flightID);
  const prey = w.addPlayer(5, 777, 12015);
  w.timerHostile.add(777);
  placeFlight(w, scout, 0); placeFlight(w, support, GRID_FAR); at(prey, 0);
  hit(w, 5, scout, prey);
  assert.equal(w.escapes.length, 0, "backup is on its way, only not here yet: the scout holds");
  assert.ok(w.logs.some(l => l.reason === "hunt-exempt"));
  assert.ok(!w.logs.some(l => l.reason === "hunt-no-backup"));
});

test("grid scope: the pirate start check weighs the gang on its own grid only", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR, pirates: { start: true, leave: true } });
  const gang = w.addFlight(5, 2), farGang = w.addFlight(5, 8);
  const prey = w.addPlayer(5, 777, 12015);
  w.timerHostile.add(777);
  placeFlight(w, gang, 0); placeFlight(w, farGang, GRID_FAR); at(prey, 5_000);
  assert.equal(w.engine.startAllowed(w.scenes.get(5).entities.get(gang.entityIDs[0]), w.clock), false,
    "2 frigates on this grid do not start on a cruiser; 8 more far away do not help");
});

// ---- Owner finding F1 (3 Nov 2026, SPEC-wing-cohesion-F1 fix 2, row U2): a fight verdict never installs a flee table ----------
// A roaming highsec_pirate wing in a system it may not hunt flies the BYSTANDER posture; C1's fight woke it with the bystander
// promotion table (movementMode flee) and three hulls flee-warped off the fight. Fighting hulls take the responder set; the
// claim keeps the hull's own set, so the end of the fight hands back exactly what it had.
function pirateWing(posture, { awake = false } = {}) {
  const w = world({ role: "highsec_pirate", posture });
  const wing = w.addFlight(5, 4);
  const own = { autoAggro: false, autoActivateWeapons: false, movementMode: "orbit", orbitDistanceMeters: 4_321 };
  for (const id of wing.entityIDs) {
    w.scenes.get(5).entities.get(id).livingUniversePirate = true;
    const c = w.controllers.get(id);
    c.behaviorOverrides = { ...own };
    // Woken by presence (the hostility sync: promote, arm false) before the shot.
    if (awake) transition.promote({ controller: c, entity: w.scenes.get(5).entities.get(id), arm: false,
      setBehaviorOverrides: (eid, o) => { w.controllers.get(eid).behaviorOverrides = { ...o }; return { success: true }; } });
  }
  return { w, wing, own };
}
for (const [posture, awake] of [["bystander", false], ["bystander", true], ["predator", false], ["predator", true]]) {
  test(`U2: C1 fight on a ${posture} pirate hull (${awake ? "woken by presence" : "asleep"}): guns on, no flee; release hands back its own set and posture`, () => {
    const { w, wing, own } = pirateWing(posture, { awake });
    hit(w, 5, wing, w.addPlayer(5, 777, 603));
    assert.equal(w.engine.brain.verdictOf(5, 10), "fight", "4 frigates against 1");
    for (const id of wing.entityIDs) {
      const o = w.controllers.get(id).behaviorOverrides;
      assert.notEqual(o.movementMode, "flee", `hull ${id} must not take the flee table on a fight verdict`);
      assert.equal(o.autoActivateWeapons, true);
      assert.equal(w.scenes.get(5).entities.get(id).npcEngagementPosture, posture, "the posture is not changed by the fight");
    }
    w.clock += 120_000;
    for (const id of wing.entityIDs) {
      const c = w.controllers.get(id), entity = w.scenes.get(5).entities.get(id);
      c.lastAggressedAtMs = 0;
      assert.equal(transition.release({ controller: c, entity, scene: null, nowMs: w.clock }), true, "the claim releases");
      assert.deepEqual(c.behaviorOverrides, own, "its own overrides are back");
      assert.equal(entity.npcEngagementPosture, posture);
      assert.notEqual(entity.c1Fight, true, "no fight flag after the fight");
    }
  });
}
test("U2 controls: role combat fights as a responder; a leave verdict still runs guns-off", () => {
  const c = world({ role: "combat" });
  const wing = c.addFlight(5, 4);
  hit(c, 5, wing, c.addPlayer(5, 777, 603));
  assert.equal(c.engine.brain.verdictOf(5, 10), "fight");
  for (const id of wing.entityIDs) {
    assert.equal(c.scenes.get(5).entities.get(id).npcEngagementPosture, policy.POSTURE.RESPONDER);
    assert.equal(c.controllers.get(id).behaviorOverrides.movementMode, "orbit");
  }
  const l = world({ role: "police" });
  const lone = l.addFlight(5, 1);
  hit(l, 5, lone, l.addPlayer(5, 777, 12015));
  assert.equal(l.engine.brain.verdictOf(5, 10), "leave");
  assert.deepEqual(l.controllers.get(lone.entityIDs[0]).behaviorOverrides, policy.getLeaveOverrides());
  assert.notEqual(l.scenes.get(5).entities.get(lone.entityIDs[0]).c1Fight, true, "a leaving hull carries no fight flag");
});

// ---- SPEC-wing-cohesion-F1 ADDENDUM 2 (coordinator 3 Nov: pirate gangs call help too), row U9 -------------------------------------
// A pirate gang whose C1 verdict is leave asks its faction for help like a police/combat wing: ONE fighterCall per flight per
// leave, plus distress, then it leaves by its escape plan. A hunt hull that holds (hunt-exempt) or gives up (hunt-no-backup) never calls.
for (const posture of ["bystander", "predator"]) {
  test(`U9: a ${posture} pirate gang that leaves calls its faction once (one fighterCall per flight) and files distress`, () => {
    const w = world({ role: "highsec_pirate", posture });
    const gang = w.addFlight(5, 2);
    for (const id of gang.entityIDs) w.scenes.get(5).entities.get(id).livingUniversePirate = true;
    w.timerHostile.add(777);
    hit(w, 5, gang, w.addPlayer(5, 777, 12015));
    assert.equal(w.engine.brain.verdictOf(5, 10), "leave");
    assert.deepEqual(w.escapes, [gang.flightID], "the gang leaves by its escape plan");
    assert.deepEqual(w.calls.map(c => c.flightID), [gang.flightID], "one help call for the flight");
    assert.equal(w.calls[0].ctx.attackerOwnerID, 777, "the call names the attacker");
    assert.equal(w.calls[0].systemID, 5);
    assert.equal(w.distress.length, 1, "distress filed once");
  });
}
test("U9 controls: a hunt hull that holds (hunt-exempt) or gives up (hunt-no-backup) never calls", () => {
  const exempt = huntShot("committed", "coming").w;
  assert.ok(exempt.logs.some(l => l.reason === "hunt-exempt"));
  assert.deepEqual(exempt.calls, [], "hunt-exempt: no call");
  const gaveUp = huntShot("stalking", "none").w;
  assert.ok(gaveUp.logs.some(l => l.reason === "hunt-no-backup"));
  assert.deepEqual(gaveUp.calls, [], "hunt-no-backup: no call");
  assert.equal(gaveUp.distress.length, 0, "hunt-no-backup: no distress");
});

// ---- SPEC-wing-reassess-F1c: the damage re-judge on the engine (U11 line, U12 exempt controls) ------------------------------------
const wear = (w, systemID, flight, damage) => { for (const id of flight.entityIDs) w.scenes.get(systemID).entities.get(id).conditionState = { damage, armorDamage: 0 }; };
test("U11 (engine): a police wing worn down below its attacker leaves with trigger=damage, calls once and files distress", () => {
  const w = world({ role: "police" });
  const wing = w.addFlight(5, 4);
  const ship = w.addPlayer(5, 777, 12015);
  hit(w, 5, wing, ship);
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight");
  wear(w, 5, wing, 0.5);
  w.clock += 10_000; hit(w, 5, wing, ship);
  assert.equal(w.engine.brain.verdictOf(5, 10), "leave");
  const leaves = w.logs.filter(l => l.to === "leave");
  assert.ok(leaves.length > 0 && leaves.every(l => l.extra?.trigger === "damage"), "leave line carries trigger=damage");
  assert.deepEqual(w.escapes, [wing.flightID], "the wing leaves by its escape plan");
  assert.deepEqual(w.calls.map(c => c.flightID), [wing.flightID], "one help call");
  assert.equal(w.distress.length, 1);
});
test("U12 (engine): a help-call wing and a hunt-exempt hull worn down below the attacker never leave on this path", () => {
  const c = world({ role: "police" });
  const wing = c.addFlight(5, 4);
  for (const id of wing.entityIDs) c.controllers.get(id).manualOrder = { kind: "call" };
  const ship = c.addPlayer(5, 777, 12015);
  hit(c, 5, wing, ship);
  wear(c, 5, wing, 0.5);
  c.clock += 10_000; hit(c, 5, wing, ship);
  assert.deepEqual(c.escapes, [], "a help-call wing never leaves");
  assert.ok(!c.logs.some(l => l.to === "leave"));

  const h = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const scout = h.addFlight(5, 4, { pirateHunt: { id: "h1", phase: "committed", supportIDs: [] } });
  addBackup(h, scout);
  h.timerHostile.add(777);
  const prey = h.addPlayer(5, 777, 12015);
  hit(h, 5, scout, prey);
  assert.equal(h.engine.brain.verdictOf(5, 10), "fight");
  wear(h, 5, scout, 0.5);
  h.clock += 10_000; hit(h, 5, scout, prey);
  assert.deepEqual(h.escapes, [], "a hunt-exempt hull never leaves");
  assert.deepEqual(h.calls, [], "and never calls");
});

// CPL ruling 3 Nov 2026 (F1 R4 x pirate hunt): a pirate's combatEscape follows its flight's escape plan state like any hull:
// staying (scrammed: it keeps fighting, R5) -> false, leaving -> true, ended -> false.
test("U14: a pirate's escape plan state sets combatEscape: staying -> false, leaving -> true, ended -> false", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.PREDATOR });
  const gang = w.addFlight(5, 2);
  const hulls = gang.entityIDs.map(id => w.scenes.get(5).entities.get(id));
  for (const e of hulls) e.livingUniversePirate = true;
  w.engine.escapeChanged(gang.flightID, "leaving");
  assert.ok(hulls.every(e => e.combatEscape === true), "leaving: the gang is escaping");
  w.engine.escapeChanged(gang.flightID, "staying");
  assert.ok(hulls.every(e => e.combatEscape === false), "staying (scrammed): the gang keeps fighting");
  w.engine.escapeChanged(gang.flightID, "leaving");
  w.engine.escapeChanged(gang.flightID, "ended");
  assert.ok(hulls.every(e => e.combatEscape === false), "ended: no longer escaping");
});

// CPL amendment 3 Nov 2026: a scrammed (staying) pirate FIGHTS, it does not just keep its target. A pirate that a leave made a
// bystander (the flee table) takes the common staying branch: responder set, guns on, no flee movement.
test("U16: a BYSTANDER pirate whose escape plan says staying gets the fighting set: movementMode is not flee, guns on", () => {
  const w = world({ role: "highsec_pirate", posture: policy.POSTURE.BYSTANDER });
  const gang = w.addFlight(5, 2);
  for (const id of gang.entityIDs) {
    w.scenes.get(5).entities.get(id).livingUniversePirate = true;
    const controller = w.controllers.get(id);
    controller.runtimeKind = "nativeCombat";
    controller.behaviorOverrides = policy.getLeaveOverrides();
  }
  w.engine.escapeChanged(gang.flightID, "staying");
  for (const id of gang.entityIDs) {
    const o = w.controllers.get(id).behaviorOverrides;
    assert.notEqual(o.movementMode, "flee", "no flee movement: the loop starts no nbl-flee warp when the scram drops");
    assert.equal(o.autoActivateWeapons, true, "guns on");
    assert.equal(w.scenes.get(5).entities.get(id).combatEscape, false);
  }
});

// ---- SPEC-journey-leave-holds-fire (b20): the leave episode on fakes ---------------------------------------------------------
const behaviorLoop = require("../src/space/npc/npcBehaviorLoop");
const place = (w, flight, x0, prey) => {
  flight.entityIDs.forEach((id, i) => { w.scenes.get(5).entities.get(id).position = { x: x0 + i * 1000, y: 0, z: 0 }; });
  if (prey) prey.position = { x: x0 - 9000, y: 0, z: 0 };
};

test("journey leave: every hull of the wing is flagged c1Leaving with ONE shared flee point away from the attacker; nothing on the saved flight", () => {
  const w = world({ role: "combat" });
  const wing = w.addFlight(5, 2, { missionJourney: { kind: "security_response", status: "arrived" } });
  const prey = w.addPlayer(5, 777);
  place(w, wing, 100_000, prey);
  const before = JSON.stringify(wing);
  hit(w, 5, wing, prey);
  assert.equal(w.engine.brain.verdictOf(5, 10), "leave");
  const hulls = wing.entityIDs.map(id => w.scenes.get(5).entities.get(id));
  assert.ok(hulls.every(e => e.c1Leaving === true && e.combatEscape === false), "flagged; combatEscape keeps its movement meaning");
  const episode = behaviorLoop.c1LeaveOf(hulls[0]);
  assert.ok(episode && hulls.every(e => behaviorLoop.c1LeaveOf(e) === episode), "one episode for the wing");
  assert.equal(episode.journey, true);
  assert.ok(episode.fleePoint.x > 1e9 && Math.abs(episode.fleePoint.y) < 1 && Math.abs(episode.fleePoint.z) < 1,
    `straight away from the attacker, 10,000,000 km out (${JSON.stringify(episode.fleePoint)})`);
  assert.ok(hulls.every(e => behaviorLoop.escapeDropsTarget(e, w.clock)), "the loop drops every lock of the leaving wing");
  assert.equal(JSON.stringify(wing), before, "no field on the saved flight (no dirty mark)");
});

test("C5: a FIGHT verdict after a journey leave (friends land on the grid) clears c1Leaving with one clear line (reason=fight)", () => {
  const w = world({ role: "combat" });
  const wing = w.addFlight(5, 2, { missionJourney: { kind: "security_response", status: "arrived" } });
  const prey = w.addPlayer(5, 777);
  hit(w, 5, wing, prey);
  const hulls = wing.entityIDs.map(id => w.scenes.get(5).entities.get(id));
  assert.ok(hulls.every(e => e.c1Leaving === true));
  const friends = w.addFlight(5, 4);
  for (const id of friends.entityIDs) w.controllers.get(id).runtimeKind = "nativeCombat";
  w.clock += 1_500;
  w.engine.landing(5, w.clock);
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight");
  assert.ok(hulls.every(e => e.c1Leaving === false && !behaviorLoop.escapeDropsTarget(e, w.clock)), "flag down, locks allowed");
  assert.equal(w.logs.filter(l => l.from === "leave" && l.to === "left").length, 1, "one clear line per episode");
  assert.equal(w.logs.find(l => l.to === "left").reason, "fight");
});

test("AMENDMENT 1 (unit): a predator pirate gang on a journey takes the leave posture and set; dropGrid gives its posture back (C14, C7)", () => {
  const w = world({ role: "highsec_pirate", posture: "predator" });
  const gang = w.addFlight(5, 2, { missionJourney: { kind: "conflict_attack", status: "arrived" } });
  for (const id of gang.entityIDs) w.scenes.get(5).entities.get(id).livingUniversePirate = true;
  hit(w, 5, gang, w.addPlayer(5, 777));
  assert.equal(w.engine.brain.verdictOf(5, 10), "leave");
  for (const id of gang.entityIDs) {
    const e = w.scenes.get(5).entities.get(id);
    assert.equal(e.npcEngagementPosture, policy.POSTURE.BYSTANDER, "leave posture");
    assert.equal(w.controllers.get(id).behaviorOverrides.autoActivateWeapons, false, "guns off");
    assert.equal(e.c1Leaving, true);
  }
  assert.equal(w.escapes.length, 0, "still no flight-level plan for a journey flight");
  w.engine.dropGrid(5);
  for (const id of gang.entityIDs) {
    const e = w.scenes.get(5).entities.get(id);
    assert.equal(e.c1Leaving, false);
    assert.equal(e.npcEngagementPosture, policy.POSTURE.PREDATOR, "own posture back");
  }
  assert.equal(w.logs.filter(l => l.to === "left" && l.reason === "group-ended").length, 1);
});

test("C1 (plan flight): a plan leave is flagged too and the flag ends with the plan (escape end warp -> reason=landed); posture untouched by the flag", () => {
  const w = world({ role: "combat" });
  const wing = w.addFlight(5, 2);
  hit(w, 5, wing, w.addPlayer(5, 777));
  const hulls = wing.entityIDs.map(id => w.scenes.get(5).entities.get(id));
  assert.ok(hulls.every(e => e.combatEscape === true && e.c1Leaving === true));
  assert.equal(behaviorLoop.c1LeaveOf(hulls[0]).journey, false);
  w.engine.escapeChanged(wing.flightID, "ended", "warp");
  assert.ok(hulls.every(e => e.c1Leaving === false && e.combatEscape === false));
  assert.equal(w.logs.filter(l => l.to === "left").map(l => l.reason).join(), "landed");
});

test("C15 / P1: worker hulls of a journey flight never take the fighter leave (no c1Leaving, no leave posture)", () => {
  const w = world({ role: "miner" });
  const trip = w.addFlight(5, 2, { missionJourney: { kind: "mining_expedition", status: "arrived" } });
  hit(w, 5, trip, w.addPlayer(5, 777));
  for (const id of trip.entityIDs) {
    const e = w.scenes.get(5).entities.get(id);
    assert.notEqual(e.c1Leaving, true);
    assert.notEqual(e.npcEngagementPosture, policy.POSTURE.BYSTANDER);
  }
});

test("#378: a call wing whose attacker lost his ship is released; a hull another pilot still shoots or holds locked keeps its fight", () => {
  const threat = require("../src/space/npc/npcThreatMemory");
  const w = world({ role: "police" });
  const wing = w.addFlight(5, 4);
  const prey = w.addPlayer(5, 777);
  const other = w.addPlayer(5, 888, 603);
  hit(w, 5, wing, prey);
  const [a, b, c, d] = wing.entityIDs;
  for (const id of wing.entityIDs) {
    const ctl = w.controllers.get(id);
    ctl.runtimeKind = "nativeCombat"; ctl.manualOrder = null; ctl.currentTargetID = prey.itemID;
    threat.noteAggression(ctl, prey.itemID, w.clock, { attackerOwnerID: 777 });
  }
  threat.noteAggression(w.controllers.get(b), other.itemID, w.clock, { attackerOwnerID: 888 });   // b: player 888 shoots it too
  w.scenes.get(5).entities.get(c).lockedTargets = new Map([[other.itemID, {}]]);                  // c: holds 888 locked
  threat.noteAggression(w.controllers.get(d), 424242, w.clock);                                   // d: a pilotless hit by a ship that is gone
  w.scenes.get(5).entities.delete(prey.itemID);                                                    // his ship died
  assert.equal(w.engine.releaseCallWing(wing.flightID, [777], "attacker-destroyed"), 2, "a and d released, b and c kept");
  assert.equal(w.controllers.get(a).runtimeKind, "nativeAmbient");
  assert.equal(w.controllers.get(a).lastAggressedAtMs, 0, "no aggression grace left to pin the journey");
  assert.equal(w.controllers.get(d).runtimeKind, "nativeAmbient", "an ownerless threat whose ship is gone is nobody's fight");
  assert.equal(w.controllers.get(b).runtimeKind, "nativeCombat", "shot by a pilot outside the call: keeps fighting");
  assert.ok(w.controllers.get(b).lastAggressedAtMs > 0);
  assert.equal(w.controllers.get(c).runtimeKind, "nativeCombat", "locked on a pilot outside the call: keeps fighting");
  assert.deepEqual(w.logs.filter(l => l.to === "released").map(l => [l.entityID, l.reason]).sort(), [[a, "attacker-destroyed"], [d, "attacker-destroyed"]].sort());
  // An ownerless threat from a ship still on the grid (an NPC) keeps the hull too.
  const v = world({ role: "police" });
  const wing2 = v.addFlight(5, 1);
  const npcShip = { itemID: 31337, systemID: 5, typeID: 603 };
  v.scenes.get(5).entities.set(npcShip.itemID, npcShip);
  const ctl = v.controllers.get(wing2.entityIDs[0]);
  ctl.runtimeKind = "nativeCombat";
  threat.noteAggression(ctl, npcShip.itemID, v.clock);
  assert.equal(v.engine.releaseCallWing(wing2.flightID, [777]), 0, "an NPC on the grid still shooting it: kept");
});

test("#378 CPL conditions: a re-shipped attacker on the grid holds the whole wing; a hull in a C1 leave is kept; a bystander flight is never touched", () => {
  const threat = require("../src/space/npc/npcThreatMemory");
  const setUp = () => {
    const w = world({ role: "police" });
    const wing = w.addFlight(5, 2);
    const bystander = w.addFlight(5, 1);
    const prey = w.addPlayer(5, 777, 603);   // a frigate: the 2-hull wing FIGHTS (no C1 leave)
    hit(w, 5, wing, prey); hit(w, 5, bystander, prey);
    assert.ok([...wing.entityIDs].every(id => w.scenes.get(5).entities.get(id).c1Leaving !== true), "precondition: fight, no leave");
    for (const id of [...wing.entityIDs, ...bystander.entityIDs]) {
      const ctl = w.controllers.get(id);
      ctl.runtimeKind = "nativeCombat"; ctl.manualOrder = null;
      threat.noteAggression(ctl, prey.itemID, w.clock, { attackerOwnerID: 777 });
    }
    return { w, wing, bystander, prey };
  };
  // He boards another (non-capsule) ship on the grid: not over, nothing released.
  let { w, wing, prey } = setUp();
  const sc = w.scenes.get(5);
  sc.entities.delete(prey.itemID);
  const newShip = { itemID: 60_000_777, systemID: 5, typeID: 12015, groupID: 26, session: { characterID: 777 } };
  sc.entities.set(newShip.itemID, newShip);
  sc.sessions.get(777)._space.shipID = newShip.itemID;
  assert.equal(w.engine.releaseCallWing(wing.flightID, [777]), 0, "re-shipped on the grid: the wing keeps its fight");
  // In a capsule instead: released.
  newShip.groupID = 29;
  assert.equal(w.engine.releaseCallWing(wing.flightID, [777]), 2, "only his pod is left: released");
  // A hull in a live C1 leave keeps it; the bystander flight on the same grid is never touched.
  let bystander;
  ({ w, wing, bystander, prey } = setUp());
  w.scenes.get(5).entities.delete(prey.itemID);
  w.scenes.get(5).entities.get(wing.entityIDs[1]).c1Leaving = true;
  assert.equal(w.engine.releaseCallWing(wing.flightID, [777]), 1, "the leaving hull is kept");
  assert.equal(w.controllers.get(wing.entityIDs[1]).runtimeKind, "nativeCombat");
  assert.equal(w.controllers.get(bystander.entityIDs[0]).runtimeKind, "nativeCombat", "bystander flight untouched");
  assert.ok(w.controllers.get(bystander.entityIDs[0]).lastAggressedAtMs > 0, "bystander keeps its aggression");
});

test("#378 CPL (b): a hull in an ACTIVE item 14 defense stay (its escort's own manual order, stage 1) is not released on the kill", () => {
  const threat = require("../src/space/npc/npcThreatMemory");
  const w = world({ role: "escort" });
  const wing = w.addFlight(5, 2);
  const prey = w.addPlayer(5, 777, 603);
  hit(w, 5, wing, prey);
  const [staying, free] = wing.entityIDs;
  for (const id of wing.entityIDs) {
    const ctl = w.controllers.get(id);
    ctl.runtimeKind = "nativeCombat"; ctl.manualOrder = null;
    threat.noteAggression(ctl, prey.itemID, w.clock, { attackerOwnerID: 777 });
  }
  // The item 14 stay holds the hull through the escort's own attack order (readDefenseStay: stage 1 requires
  // manualOrder.orderID === record.nativeCommandID); the call's clearOrders never clears another owner's order.
  w.controllers.get(staying).manualOrder = { type: "attack", orderID: 9001, ownerID: "protection:escort:client-1", targetID: prey.itemID };
  w.scenes.get(5).entities.delete(prey.itemID);
  assert.equal(w.engine.releaseCallWing(wing.flightID, [777]), 1, "only the hull outside the stay is released");
  assert.equal(w.controllers.get(staying).runtimeKind, "nativeCombat", "the staying hull keeps its fight");
  assert.equal(w.controllers.get(staying).manualOrder?.orderID, 9001, "its stay order is untouched");
  assert.ok(w.controllers.get(staying).lastAggressedAtMs > 0, "and its aggression (its END path owns it)");
  assert.equal(w.controllers.get(free).runtimeKind, "nativeAmbient");
});
