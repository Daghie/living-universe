"use strict";
// Owner rule (28 Oct 2026, bundle 15): any PATROLLING guard wing that can reach the attack
// answers a help call from anywhere in its patrol area, nearest first -- not only wings near
// home. Pirate police and empire Patrol Corps alike. Everything else of #329 stays: the fight
// order, sizing by class with the strongest as fallback, the 1.25x power rule, at most 4 wings,
// and the wing resumes its patrol after the fight.
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const employers = require("../src/services/corporation/empireEmployers");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");

// Systems are a line 1..40; a path walks it one jump at a time. The base sits in 1 with a
// four-jump area 1..4; a patrol route runs out from it, far past that area.
const ANGEL_POLICE = 1000133, ARCHANGELS = 1000124;
const CALDARI = 500001, PATROL = employers.forSpecialty(CALDARI, "patrol").corporationID,
  INDUSTRY = employers.forSpecialty(CALDARI, "industry").corporationID;
const factionOf = id => owners.getEmployer(id)?.factionID ?? 600000 + id;
const line = (a, b) => { const out = []; for (let i = a; a <= b ? i <= b : i >= b; i += a <= b ? 1 : -1) out.push(i); return out; };
const AREA = [1, 2, 3, 4];

function fixture() {
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const claims = [], returns = [];
  const journeys = {
    pathTo: (a, b) => line(a, b),
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound", home: { systemID: f.currentSystemID, phase: f.phase } };
      claims.push(`${id}:${spec.kind}`);
      return { success: true };
    },
    handoff(id, ownerID, spec) {
      const f = state.flights[id];
      f.missionJourney = { ...spec, status: "outbound" }; claims.push(`${id}:${spec.kind}`);
      return { success: true };
    },
    divert(id, ownerID, destination) { state.flights[id].missionJourney.destination = destination; return { success: true }; },
    returnHome(id, ownerID) {
      const f = state.flights[id];
      if (f?.missionJourney?.ownerID !== ownerID) return { success: false };
      f.missionJourney.status = "returning"; returns.push(id);
      return { success: true };
    },
  };
  function base(corp) {
    if (state.corporateTerritories.corporations.some(c => c.corporationID === corp)) return;
    // The whole line is the pirates' home: a pirate hauler there is on a home trip, no shipment.
    state.corporateTerritories.corporations.push({ corporationID: corp, pirateTerritory: { claimedSystemIDs: line(1, 40) },
      bases: [{ stationID: corp * 10, systemID: 1, operatingSystemIDs: AREA }] });
  }
  function add(id, family, role, corp, system, extra = {}) {
    base(corp);
    return (state.flights[id] = { flightID: id, family, routeID: `route-${id}`, currentSystemID: system,
      homeCorporationID: corp, operationalBaseStationID: corp * 10, homeSystemID: 1, actorIDs: [id],
      actors: [{ role, corporationID: corp, factionID: factionOf(corp), homeStationID: corp * 10 }],
      force: 20, phase: ["police", "convoy"].includes(family) ? "virtual_transit" : "physical_transit",
      ...extra });
  }
  // A patrolling wing flies its route out to `far` and back; it is somewhere along it now.
  const patrol = (id, system, corp = ANGEL_POLICE, extra = {}) =>
    add(id, "police", "police", corp, system, { routeSystemIDs: [...line(1, 30), ...line(29, 1)], ...extra });
  const hauler = (id, system, corp = ARCHANGELS, extra = {}) => add(id, "hauler", "hauler", corp, system,
    { freightJobID: "cargo", routeSystemIDs: line(1, 30), ...extra });
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    available: f => !f.grounded, journeys, system: () => ({ security: 0.3, factionID: 1 }),
    // A dock supply check: true only for a wing docked at its home system.
    prepare: f => f.phase === "docked" && Number(f.currentSystemID) === Number(f.homeSystemID),
    freightRisk: f => f.freightJobID ? { valueISK: 1, riskBand: "highsec" } : null,
    hasFreightWork: f => Boolean(f.freightJobID), routeSystems: f => f.routeSystemIDs,
    route: () => null, attackersPresent: (_s, ids) => ids,
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }) };
  const p = createProtection(d);
  const attack = (f, now = 1000, strength = 3) => p.report(f, { id: `aggression:${f.flightID}:${f.currentSystemID}`,
    source: "witness", systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000, strength,
    attackerEntityIDs: [777] }, now);
  return { p, d, state, claims, returns, patrol, hauler, attack, add };
}

test("(a) a pirate police wing patrolling far outside its base's four-jump area answers an attack on its patrol route", () => {
  const { p, patrol, hauler, attack } = fixture();
  const guard = patrol("angel-far", 20);
  const victim = hauler("wreathe", 12);
  attack(victim); p.tick(1000);
  assert.ok(victim.securityAssignment?.engage, `answered (status ${victim.securityStatus})`);
  assert.deepEqual(victim.securityAssignment.flightIDs, [guard.flightID]);
  assert.deepEqual(guard.missionJourney.destination, { systemID: 12, anchorID: 12000 }, "sent to the attack spot");
  // An attack inside the base area, reached by a path leaving that area, is answered as well.
  const f = fixture(); const g2 = f.patrol("angel-out", 18); const near = f.hauler("near", 3);
  f.attack(near); f.p.tick(1000);
  assert.deepEqual(near.securityAssignment?.flightIDs, [g2.flightID]);
});

test("(b) nearest first: of two equal patrolling wings, the nearer one goes", () => {
  const { p, patrol, hauler, attack } = fixture();
  patrol("angel-far", 25); const near = patrol("angel-near", 14);
  const victim = hauler("wreathe", 10);
  attack(victim); p.tick(1000);
  assert.deepEqual(victim.securityAssignment?.flightIDs, [near.flightID]);
});

test("(c) an empire Patrol Corps wing on patrol answers an attack on its faction's hauler", () => {
  const { p, patrol, hauler, attack } = fixture();
  const guard = patrol("caldari-patrol", 15, PATROL);
  const victim = hauler("badger", 9, INDUSTRY);
  attack(victim); p.tick(1000);
  assert.ok(victim.securityAssignment?.engage, `answered (status ${victim.securityStatus})`);
  assert.deepEqual(victim.securityAssignment.flightIDs, [guard.flightID]);
  assert.deepEqual(guard.missionJourney.destination, { systemID: 9, anchorID: 9000 });
});

test("(d) a wing whose patrol area does not hold the attack does not answer", () => {
  const { p, patrol, hauler, attack, claims } = fixture();
  // Its route runs 1..8 and back: the attack in 12 lies outside both the base area and the route.
  patrol("angel-short", 6, ANGEL_POLICE, { routeSystemIDs: [...line(1, 8), ...line(7, 1)] });
  const victim = hauler("wreathe", 12);
  attack(victim); p.tick(1000);
  assert.equal(victim.securityAssignment, undefined);
  assert.deepEqual(claims, []);
  // An empire patrol answers its own faction only; another faction's hauler is never its call.
  const f = fixture(); f.patrol("caldari-patrol", 15, PATROL); const angel = f.hauler("angel", 9);
  f.attack(angel); f.p.tick(1000);
  assert.equal(angel.securityAssignment, undefined);
});

test("(e) after the fight the wing goes back to its patrol, not to a berth", () => {
  for (const corp of [ANGEL_POLICE, PATROL]) {
    const { p, d, patrol, hauler, attack, claims, returns } = fixture();
    const guard = patrol("wing", 20, corp);
    const victim = hauler("victim", 12, corp === PATROL ? INDUSTRY : ARCHANGELS);
    attack(victim); p.tick(1000);
    assert.ok(victim.securityAssignment?.engage, `${corp}: answered`);
    assert.deepEqual(guard.missionJourney.home, { systemID: 20, phase: "virtual_transit" },
      "the journey returns it to where it left its patrol");
    d.attackersPresent = () => [];
    p.tick(2000);
    assert.equal(victim.securityAssignment, null, "the attacker gone, the call ends");
    assert.deepEqual(returns, [guard.flightID], "the wing is released back the way it came");
    // Back on its route the wing parks nowhere and stands ready for the next call.
    delete guard.missionJourney;
    p.park(3000);
    assert.equal(guard.missionJourney, undefined, "no standby berth claim");
    assert.deepEqual(claims, [`wing:${corp === PATROL ? "security_response" : "traffic_escort"}`]);
  }
});

test("(f) a wing already on a fight or an escort is not taken; a free one is", () => {
  const { p, patrol, hauler, attack } = fixture();
  patrol("busy-fight", 13, ANGEL_POLICE, { missionJourney: { ownerID: "protection:other:1", kind: "traffic_escort", status: "outbound" } });
  patrol("busy-escort", 11, ANGEL_POLICE, { shipmentEscort: { tripVersion: 1 } });
  const free = patrol("free", 22);
  const victim = hauler("wreathe", 12);
  attack(victim); p.tick(1000);
  assert.deepEqual(victim.securityAssignment?.flightIDs, [free.flightID]);
});

test("a wing sitting at home keeps the old reach: its base area, by a path inside it", () => {
  const { p, patrol, hauler, attack } = fixture();
  patrol("home-wing", 1, ANGEL_POLICE, { phase: "docked", routeSystemIDs: [...line(1, 30), ...line(29, 1)] });
  const far = hauler("far", 12, ARCHANGELS, { routeSystemIDs: [11, 12] });
  attack(far); p.tick(1000);
  assert.equal(far.securityAssignment, undefined, "a docked wing does not answer outside its base area");
  const near = hauler("near", 3, ARCHANGELS, { routeSystemIDs: [2, 3] });
  attack(near, 2000); p.tick(2000);
  assert.deepEqual(near.securityAssignment?.flightIDs, ["home-wing"]);
});

test("outside its patrol area a pirate wing's path never crosses highsec; inside it, its routes already do", () => {
  // Route 20..30 and back; the base area 1..4. From 22 the path to an attack in 3 leaves both.
  const route = [...line(20, 30), ...line(29, 20)];
  for (const [highsec, answered] of [[[10], false], [[], true], [[25], true]]) {
    const { p, d, patrol, hauler, attack } = fixture();
    d.system = id => ({ security: highsec.includes(id) ? 0.7 : 0.3, factionID: 1 });
    const guard = patrol("angel", 22, ANGEL_POLICE, { routeSystemIDs: route });
    const victim = hauler("wreathe", 3, ARCHANGELS, { routeSystemIDs: [2, 3] });
    attack(victim); p.tick(1000);
    assert.deepEqual(victim.securityAssignment?.flightIDs, answered ? [guard.flightID] : undefined,
      `highsec ${highsec.join(",") || "none"}`);
  }
});

test("a wing on a hunt is busy and is not taken", () => {
  const { p, patrol, hauler, attack } = fixture();
  patrol("hunting", 13, ANGEL_POLICE, { huntReport: { systemID: 14, observedAtMs: 900 } });
  const free = patrol("free", 22);
  const victim = hauler("wreathe", 12);
  attack(victim); p.tick(1000);
  assert.deepEqual(victim.securityAssignment?.flightIDs, [free.flightID]);
});

test("pilot role combat counts as guard power in a police wing only, never in a raider wing", () => {
  const { createProtectionRuntime } = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
  const runtime = createProtectionRuntime({ state: () => ({ flights: {} }), actors: f => f.actors,
    itemType: () => ({ mass: 4_000_000 }), enabled: () => true, mark() {} });
  const wing = (family, role) => ({ flightID: `${family}-${role}`, family, actors: [{ role, shipTypeID: 1 }, { role, shipTypeID: 1 }] });
  assert.equal(runtime.power(wing("police", "combat")), 4, "a coverage combat wing fights: two hulls of 2");
  assert.equal(runtime.power(wing("police", "police")), 4);
  assert.equal(runtime.power(wing("pirate", "combat")), 0, "a raider wing is never a guard");
});

test("outside its patrol area an empire Patrol Corps wing's path never leaves its own empire", () => {
  // The wing patrols 20..30; the attack is in the base area (3). The path from 22 leaves both.
  const route = [...line(20, 30), ...line(29, 20)];
  for (const [foreign, answered] of [[[10], false], [[], true]]) {
    const { p, d, patrol, hauler, attack } = fixture();
    d.system = id => ({ security: 0.9, factionID: foreign.includes(id) ? 500002 : CALDARI });
    const guard = patrol("caldari", 22, PATROL, { routeSystemIDs: route });
    const victim = hauler("badger", 3, INDUSTRY, { routeSystemIDs: [2, 3] });
    attack(victim); p.tick(1000);
    assert.deepEqual(victim.securityAssignment?.flightIDs, answered ? [guard.flightID] : undefined,
      `foreign ${foreign.join(",") || "none"}`);
  }
});
