"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const owners = require("../src/space/npc/ambientTraffic/factionProductionOwners");
const specialties = require("../src/space/npc/ambientTraffic/livingSpecialtyProtection");
const { createProtection, POLICY } = require("../src/space/npc/ambientTraffic/livingProtection");

// Guristas police (1000127) patrol; Guristas Production (1000141) mines and hauls;
// Angels (1000133) are another pirate faction; 42 stands in for an empire corporation.
const GUARD_CORP = 1000127, SISTER_CORP = 1000141, ANGEL_CORP = 1000133, EMPIRE_CORP = 1000035;
// Blood Raiders (1000134) and Sansha's True Power (1000162): a pirate pair that is not friendly.
const BLOOD_CORP = 1000134, SANSHA_CORP = 1000162;
const factionOf = id => owners.getEmployer(id)?.factionID ?? 600000 + id;

function fixture() {
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const claims = [], returns = [];
  const journeys = {
    pathTo: (a, b) => a === b ? [a] : [a, b],
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound" }; claims.push(`${id}:${spec.kind}`);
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
    state.corporateTerritories.corporations.push({ corporationID: corp,
      pirateTerritory: { claimedSystemIDs: [1, 2, 3, 4] }, bases: [{ stationID: corp * 10, systemID: 1, operatingSystemIDs: [1, 2, 3, 4] }] });
  }
  function add(id, family, role, corp, system, extra = {}) {
    base(corp);
    return (state.flights[id] = { flightID: id, family, routeID: `route-${id}`, currentSystemID: system,
      homeCorporationID: corp, operationalBaseStationID: corp * 10, actorIDs: [id],
      actors: [{ role, corporationID: corp, factionID: factionOf(corp), homeStationID: corp * 10 }],
      force: 20, phase: family === "police" ? "virtual_transit" : "mining", ...extra });
  }
  const police = (id, system = 3, corp = GUARD_CORP, extra) => add(id, "police", "police", corp, system, extra);
  const miner = (id, system = 1, corp = SISTER_CORP, extra) => add(id, "miner", "miner", corp, system,
    { pirateMining: { resource: "ore" }, ...extra });
  const hauler = (id, system = 1, corp = SISTER_CORP, extra) => add(id, "hauler", "hauler", corp, system,
    { freightJobID: "cargo", ...extra });
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    available: f => !f.grounded, damaged: actor => Boolean(actor.hurt), recoverStandby: () => true, system: () => ({ security: 0.3, factionID: 1 }), journeys,
    freightRisk: f => f.freightJobID ? { valueISK: 30_000_000_000, riskBand: "lowsec" } : null,
    hasFreightWork: f => Boolean(f.freightJobID), routeSystems: f => f.routeSystemIDs || [1, 2],
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }) };
  const p = createProtection(d);
  const attack = (f, now = 1000, strength = 3) => p.report(f,
    { id: `attack:${now}`, source: "witness", systemID: f.currentSystemID, strength }, now);
  return { p, d, state, claims, returns, police, miner, hauler, attack, add };
}

test("a pirate police wing keeps its patrol route; wings from other corporations still park", () => {
  const { p, police, claims } = fixture();
  const pirate = police("pirate-police"), plain = police("plain-police", 1, 42);
  p.park(1000);
  assert.equal(pirate.missionJourney, undefined, "no security_standby berth for a pirate patrol");
  assert.deepEqual(claims, ["plain-police:security_standby"], "the old standby rule is unchanged for every other wing");
  assert.equal(specialties.pirateGuard(pirate), true);
  assert.equal(specialties.pirateGuard(plain), false);
  assert.equal(specialties.pirateGuard({ family: "police", homeCorporationID: EMPIRE_CORP }), false, "empire police are employers");
  assert.equal(specialties.pirateGuard({ family: "convoy", homeCorporationID: GUARD_CORP }), false, "pirate escort wings are not police");
});

test("an attacked sister-corporation miner and hauler are answered by the patrol, miner and hauler alike", () => {
  const { p, police, miner, hauler, attack } = fixture();
  const guard = police("g1"), other = police("g2"), m = miner("m", 1), h = hauler("h", 2);
  assert.equal(h.routeSystemIDs, undefined, "a loaded hauler on a home trip: no shipment contract");
  attack(m); attack(h);
  assert.equal(specialties.work(m, f => f.actors, undefined), false, "a pirate miner never counts as working cargo");
  p.tick(1000);
  assert.ok(m.securityAssignment, "the miner's attack was answered");
  assert.ok(h.securityAssignment, "the hauler's attack was answered");
  const sent = [...m.securityAssignment.flightIDs, ...h.securityAssignment.flightIDs];
  assert.equal(new Set(sent).size, sent.length, "one wing never answers two calls");
  assert.ok(sent.every(id => [guard.flightID, other.flightID].includes(id)));
  assert.equal(m.securityAssignment.preventive, false);
});

test("the guard's own corporation and another corporation of the same faction both qualify", () => {
  const { p, police, miner, attack } = fixture();
  police("g1");
  const own = miner("own", 1, GUARD_CORP);
  attack(own); p.tick(1000);
  assert.deepEqual(own.securityAssignment.flightIDs, ["g1"]);
  const f = fixture();
  f.police("angel", 3, ANGEL_CORP);
  const sibling = f.miner("sibling", 1, 1000124); // Archangels
  assert.equal(factionOf(1000124), factionOf(ANGEL_CORP));
  f.attack(sibling); f.p.tick(1000);
  assert.deepEqual(sibling.securityAssignment.flightIDs, ["angel"]);
});

test("no report, no call: cover, preventive mining and cargo value alone never move a pirate patrol", () => {
  const { p, police, miner, hauler, claims } = fixture();
  const guard = police("g1");
  const m = miner("m", 1, SISTER_CORP, { pirateMining: undefined }),
    h = hauler("h", 2, SISTER_CORP, { routeSystemIDs: [1, 9] });
  p.tick(1000); p.tick(20_000);
  assert.equal(m.securityAssignment, undefined);
  assert.ok(h.shipmentEscort, "the 30 B ISK hold left home territory: that is escort demand, not an attack");
  assert.equal(h.securityAssignment, undefined);
  assert.deepEqual(claims, []);
  assert.equal(guard.missionJourney, undefined);
});

test("a friendly faction's miner is answered; a rival faction's or an empire corporation's never is", () => {
  const { p, police, miner, attack } = fixture();
  police("g1"); const blood = police("blood", 1, BLOOD_CORP);
  const angel = miner("angel", 1, ANGEL_CORP), sansha = miner("sansha", 1, SANSHA_CORP),
    empire = miner("empire", 1, EMPIRE_CORP, { pirateMining: undefined });
  assert.equal(factionOf(BLOOD_CORP), 500012); assert.equal(factionOf(SANSHA_CORP), 500019);
  assert.equal(blood.missionJourney, undefined, "the Blood Raiders wing is free before the tick");
  attack(angel); attack(sansha); attack(empire);
  p.tick(1000);
  assert.deepEqual(angel.securityAssignment?.flightIDs, ["g1"], "Angels and Guristas are friends (owner's rule)");
  assert.equal(sansha.securityAssignment, undefined, "Blood Raiders and Sansha are rivals: the free Blood Raiders wing never answers");
  assert.equal(empire.securityAssignment, undefined);
  // The same free wing does answer once the faction matches, proving the refusal above was the faction rule.
  const own = miner("own", 1, BLOOD_CORP);
  attack(own); p.tick(2000);
  assert.deepEqual(own.securityAssignment.flightIDs, ["blood"]);
});

test("a client whose pilots carry another faction is refused", () => {
  const { p, police, miner, attack } = fixture();
  police("g1");
  const m = miner("m");
  m.actors[0].factionID = factionOf(ANGEL_CORP);
  attack(m); p.tick(1000);
  assert.equal(m.securityAssignment, undefined);
});

test("a patrol far from the base area, or one holding a different job, is not called", () => {
  const { p, police, miner, attack } = fixture();
  const away = police("away", 99), busy = police("busy");
  busy.freightJobID = "elsewhere";
  const m = miner("m"); attack(m); p.tick(1000);
  assert.equal(m.securityAssignment, undefined, "no free wing in reach");
  away.currentSystemID = 4; p.tick(2000);
  assert.deepEqual(m.securityAssignment.flightIDs, ["away"]);
});

test("the call ends when the threat is gone, the client docks, or the assignment times out; the wing then returns to patrol", () => {
  for (const [name, end] of [
    ["reports expire", f => { f.now = 1000 + POLICY.reportLifetimeMs + 1; }],
    ["client docks", (f, m) => { m.phase = "docked"; }],
    // #404: with no relief wing the call holds to its hard cap (2 x maxAssignmentMs + its 0..5 min stagger), then ends.
    ["timeout", (f, m) => { f.now += 2 * POLICY.maxAssignmentMs + POLICY.shiftStaggerMs; f.attack(m, f.now - 1000); }],
  ]) {
    const f = fixture();
    f.police("g1");
    const m = f.miner("m"); f.attack(m); f.p.tick(1000);
    assert.ok(m.securityAssignment, name);
    const guard = f.state.flights.g1;
    guard.missionJourney.status = "arrived"; guard.currentSystemID = 1;
    f.now = 1001; end(f, m);
    f.p.hold(m, f.now);
    assert.equal(m.securityAssignment, null, `${name}: assignment released`);
    assert.deepEqual(f.returns, ["g1"], `${name}: wing sent back to its patrol`);
  }
});

test("a call is also released the moment the client's reports no longer name a real threat", () => {
  const { p, police, miner, attack, returns } = fixture();
  police("g1");
  const m = miner("m"); attack(m); p.tick(1000);
  m.securityReports[0].expiresAtMs = 1500;
  p.tick(2000);
  assert.equal(m.securityAssignment, null);
  assert.deepEqual(returns, ["g1"]);
});

test("a returned or freed patrol wing is not parked afterwards, and can answer a second call", () => {
  const { p, police, miner, attack, state } = fixture();
  const guard = police("g1");
  const m = miner("m", 1, SISTER_CORP, { routeSystemIDs: [1] }); attack(m); p.tick(1000);
  p.release(m, 1100, "protection-withdrawn");
  guard.missionJourney = null; // the journey machine has put it back on its route
  p.park(1200);
  assert.equal(guard.missionJourney, null, "park leaves a patrolling wing alone");
  const second = miner("second", 2, SISTER_CORP, { routeSystemIDs: [2] }); attack(second, 2000, 9); p.tick(2000);
  assert.deepEqual(second.securityAssignment.flightIDs, ["g1"]);
  assert.equal(state.flights.g1.missionJourney.kind, "traffic_escort");
});

test("a rebuilt wing joins the patrol like the original", () => {
  const { p, police, claims } = fixture();
  const rebuilt = police("rebuilt", 1, GUARD_CORP, { phase: "docked", lastTransitionReason: "distributed-population-created" });
  p.park(1000); p.park(2000);
  assert.deepEqual(claims, []);
  assert.equal(rebuilt.missionJourney, undefined);
});

test("a short or damaged pirate patrol visits its berth, and goes back to patrol once rearmed", () => {
  const { p, police, claims, returns } = fixture();
  const guard = police("g1", 1);
  Object.assign(guard.actors[0], { shipEquipment: { modules: [], charges: [] }, stockReservationID: "token", hurt: true });
  p.park(1000);
  assert.deepEqual(claims, ["g1:security_rearm"], "rearm uses the existing standby recovery path");
  Object.assign(guard.missionJourney, { status: "arrived", stage: "holding" });
  guard.phase = "docked"; guard.materialized = false;
  guard.actors[0].hurt = false;
  p.park(2000);
  assert.deepEqual(returns, ["g1"], "the rearmed wing resumes its patrol rather than parking");
  assert.deepEqual(claims, ["g1:security_rearm"]);
});

test("a wing parked by the old rule is released to its patrol, a few per sweep", () => {
  const { p, police, returns } = fixture();
  const wings = Array.from({ length: POLICY.maxCallsPerTick + 4 }, (_, i) => {
    const g = police(`old-${String(i).padStart(2, "0")}`, 1);
    g.missionJourney = { ownerID: `standby:${g.flightID}`, kind: "security_standby", status: "arrived",
      destination: { systemID: 1, anchorID: 1 } };
    return g;
  });
  p.park(1000);
  assert.equal(returns.length, POLICY.maxCallsPerTick);
  p.park(2000);
  assert.equal(returns.length, wings.length, "every old standby wing is released within a few sweeps");
});

test("pirate escort wings keep their own rules: they still answer loaded cargo without a report", () => {
  const { p, add, police, hauler, claims } = fixture();
  const escort = add("escort", "convoy", "escort", SISTER_CORP, 3, { roleSequence: ["escort"], coverageRole: "escort" });
  const guard = police("g1");
  const h = hauler("h", 2, SISTER_CORP, { routeSystemIDs: [1, 9] });
  p.tick(1000);
  assert.deepEqual(h.securityAssignment.flightIDs, [escort.flightID], "escort reserve answers the preventive cargo call");
  assert.equal(guard.missionJourney, undefined, "the patrol is not taken for it");
  assert.deepEqual(claims, ["escort:shipment_escort"]);
});

test("a response to a live distress call reaches the sister corporation's attacked miner", () => {
  const { p, d, police, miner } = fixture();
  d.getCorporationAffiliation = id => ({ factionID: id === 42 ? 99 : 1 });
  const guard = police("g1"), client = miner("client");
  const attacker = police("attacker", 1, 42, { force: 4 }); attacker.materialized = true; attacker.actors[0].role = "pirate";
  const encounter = { encounterID: "call", defenderFlightID: "client", attackerFlightID: "attacker", distressBeaconActive: true };
  assert.equal(p.response(encounter, { systemID: 1, anchorID: 1000 }, 1000), guard);
  assert.equal(guard.missionJourney.kind, "security_response");
});

test("pirate escort wings gain no new calls: an attacked mining wing is answered by police only", () => {
  const { p, add, police, miner, attack } = fixture();
  const escort = add("escort", "convoy", "escort", SISTER_CORP, 1, { roleSequence: ["escort"], coverageRole: "escort" });
  const guard = police("g1");
  const m = miner("m", 1); attack(m); p.tick(1000);
  assert.deepEqual(m.securityAssignment.flightIDs, [guard.flightID], "the nearer escort reserve is not taken for it");
  assert.equal(escort.missionJourney, undefined);
});
