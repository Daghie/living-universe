"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtection, POLICY } = require("../src/space/npc/ambientTraffic/livingProtection");

function fixture() {
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const systems = { 1: { factionID: 10, security: 0.3 }, 2: { factionID: 10, security: 0.3 },
    3: { factionID: 20, security: 0.8 } };
  const returns = [];
  const journeys = {
    pathTo: (a, b) => a === b ? [a] : [a, b],
    assign(id, spec) {
      const f = state.flights[id];
      if (f.missionJourney) return { success: false };
      f.missionJourney = { ...spec, status: "outbound" };
      return { success: true };
    },
    divert(id, ownerID, destination) {
      const f = state.flights[id];
      if (f.missionJourney?.ownerID !== ownerID) return { success: false };
      Object.assign(f.missionJourney, { destination, status: "outbound" });
      return { success: true };
    },
    returnHome(id, ownerID) {
      const f = state.flights[id];
      if (f?.missionJourney?.ownerID !== ownerID) return { success: false };
      f.missionJourney.status = "returning";
      returns.push(id);
      return { success: true };
    },
  };
  function add(id, role = "police", corp = 1, factionID = 10, system = 1, force = 4) {
    const f = { flightID: id, family: role === "police" ? "police" : role,
      routeID: "trade", currentSystemID: system, homeCorporationID: corp, operationalBaseStationID: corp * 100,
      actorIDs: [id], actors: [{ role, corporationID: corp, factionID, homeStationID: corp * 100 }],
      force, phase: "docked", nextTransitionAtMs: 0 };
    state.flights[id] = f;
    if (!state.corporateTerritories.corporations.some(c => c.corporationID === corp)) {
      state.corporateTerritories.corporations.push({ corporationID: corp,
        bases: [{ stationID: corp * 100, systemID: 1, operatingSystemIDs: [1, 2, 3] }] });
    }
    return f;
  }
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    getCorporationAffiliation: id => ({ factionID: id === 2 ? 20 : 10 }),
    available: f => !f.grounded, system: id => systems[id], journeys,
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }) };
  const p = createProtection(d, { factionCorporations: [9] });
  const arrive = f => { f.currentSystemID = f.missionJourney.destination.systemID;
    f.missionJourney.status = "arrived"; };
  const report = (f, strength = 3, source = "distress", now = 1000) => p.report(f,
    { id: `${source}:${now}`, source, systemID: f.currentSystemID, strength }, now);
  return { p, d, state, systems, add, arrive, report, returns };
}

test("a protection sweep checks each guard once while dispatching competing requests", t => {
  const { p, d, add } = fixture();
  const checks = new Map(), estimates = new Map(), routings = new Map();
  d.available = f => { checks.set(f, (checks.get(f) || 0) + 1); return !f.grounded; };
  d.power = f => { estimates.set(f, (estimates.get(f) || 0) + 1); return f.force; };
  const pathTo = d.journeys.pathTo;
  d.journeys.pathTo = (a, b, f) => {
    const key = `${f?.flightID}->${b}`;
    routings.set(key, (routings.get(key) || 0) + 1);
    return pathTo(a, b, f);
  };
  for (let i = 0; i < 512; i++) add(`guard-${i}`, "police", 1 + i % 64);
  const miners = Array.from({ length: 64 }, (_, i) => add(`miner-${i}`, "miner", i + 1));
  const start = performance.now();
  p.tick(1000);
  t.diagnostic(`sweep ${ (performance.now() - start).toFixed(2) } ms; availability ${[...checks.values()].reduce((a, b) => a + b, 0)}; power ${[...estimates.values()].reduce((a, b) => a + b, 0)}; routing ${[...routings.values()].reduce((a, b) => a + b, 0)}`);
  const assigned = miners.flatMap(f => f.securityAssignment?.flightIDs || []);
  assert.equal(assigned.length, POLICY.maxCallsPerTick);
  assert.equal(new Set(assigned).size, assigned.length, "journey custody still prevents double booking");
  assert.ok([...checks.values()].every(n => n === 1), "availability must not be recomputed for every request");
  assert.ok([...estimates.values()].every(n => n === 1), "power must not be recomputed by sorting and selection");
  // Ranking used to route inside the sort comparator, so a guard was pathed
  // once to prove jurisdiction and twice more for every comparison it lost.
  assert.ok([...routings.values()].every(n => n === 1),
    "a guard must be routed to a destination once per sweep, not again for every comparison");
  checks.clear(); estimates.clear(); routings.clear();
  for (const f of Object.keys(d.state().flights).map(id => d.state().flights[id])) f.grounded = true;
  p.tick(11000);
  assert.ok(checks.size > 0, "the next sweep rechecks changing stock and losses");
  assert.equal(miners.filter(f => f.securityAssignment).length, 0, "grounded escorts withdraw coverage");
});

test("cached availability cannot let a selected escort steal newly reserved work", () => {
  const { p, d, add, report } = fixture();
  const miner = add("miner", "miner"); report(miner, 6);
  const a = add("a"), b = add("b"); add("home-cover");
  const assign = d.journeys.assign;
  d.journeys.assign = (id, spec) => {
    const result = assign(id, spec);
    if (id === "a") b.freightJobID = "new-cargo";
    return result;
  };
  p.tick(1001);
  assert.equal(a.missionJourney.status, "returning", "partial dispatch returns its ships");
  assert.equal(b.missionJourney, undefined, "cached stock is not permission to take cargo custody");
  assert.equal(miner.securityAssignment, undefined);
});

test("a sweep rejects unrelated corporate guards before routing or estimating power", () => {
  const { p, d, add } = fixture();
  const miner = add("miner", "miner"), guard = add("guard");
  for (let i = 0; i < 1024; i++) add(`unrelated-${i}`, "police", 2);
  const routed = [], estimated = [];
  d.journeys.pathTo = (a, b, f) => { routed.push(f.flightID); return [a]; };
  d.power = f => { estimated.push(f.flightID); return f.force; };
  p.tick(1000);
  assert.deepEqual(miner.securityAssignment.flightIDs, [guard.flightID]);
  assert.deepEqual(routed, [guard.flightID], "foreign employers cannot create route work");
  assert.deepEqual(estimated, [guard.flightID], "foreign employers cannot create hull work");
});

test("specialist mandate and crew identity are checked before fit preparation and routes", () => {
  const { p, d, add } = fixture();
  const employers = require("../src/services/corporation/empireEmployers");
  const freight = employers.forSpecialty(500001, "industry");
  const own = employers.forSpecialty(500001, "escort"), foreign = employers.forSpecialty(500002, "escort");
  const client = add("client", "hauler", freight.corporationID, freight.factionID);
  const guard = add("own", "escort", own.corporationID, own.factionID);
  for (let i = 0; i < 512; i++) add(`foreign-${i}`, "escort", foreign.corporationID, foreign.factionID);
  const wrongCrew = add("wrong-crew", "escort", own.corporationID, foreign.factionID);
  const pinned = add("pinned", "escort", own.corporationID, own.factionID);
  const empty = add("empty", "escort", own.corporationID, own.factionID); empty.actorIDs = [];
  const prepared = [], routed = [];
  d.pinned = f => f === pinned;
  d.prepare = f => { prepared.push(f.flightID); return true; };
  d.journeys.pathTo = (a, b, f) => { routed.push(f.flightID); return [a]; };
  const evidence = [{ source: "distress", systemID: 1, expiresAtMs: 5000 }];
  p.reserve(client, d.destination(client), evidence, 1, "test", "traffic_escort", 1000);
  assert.equal(guard.missionJourney.ownerID, "test");
  assert.equal(wrongCrew.missionJourney, undefined);
  assert.deepEqual(prepared, [guard.flightID], "unpickable faction, crew and pinned wings need no fit work");
  assert.deepEqual(routed, [guard.flightID]);
  // Permission and crew changes between calls must remain visible.
  client.actors[0].factionID = foreign.factionID;
  assert.equal(p.eligible(guard, client, d.destination(client), evidence, 1001), false);
  assert.deepEqual(routed, [guard.flightID]);
});

test("response exclusions and unwarranted faction patrols need no route search", () => {
  const { p, d, add } = fixture();
  const client = add("client", "hauler"), guard = add("guard"), patrol = add("patrol", "police", 9);
  let routes = 0, estimates = 0;
  d.journeys.pathTo = () => { routes++; return [1]; };
  d.power = f => { estimates++; return f.force; };
  assert.deepEqual(p.reserve(client, d.destination(client), [], 1, "test", "traffic_escort", 1000,
    1, { acceptCandidate: () => false }), []);
  assert.equal(routes, 0, "a response's opponent check precedes route and hull work");
  assert.equal(estimates, 0);
  assert.equal(p.eligible(patrol, client, d.destination(client), [], 1000), false);
  assert.equal(routes, 0, "a faction patrol without credible evidence has no mandate");
  assert.equal(guard.missionJourney, undefined);
});

test("maintaining an escort does not rebuild unrelated station hosting permissions", () => {
  const { p, state, add, arrive } = fixture();
  const miner = add("miner", "miner"), guard = add("guard");
  p.tick(1000);
  arrive(guard);
  let hostingReads = 0;
  state.corporateTerritories.rules = { hosting: Array.from({ length: 11000 }, (_, i) => ({
    corporationID: 100 + i, stationID: i, ownerCorporationID: i,
    get reason() { hostingReads++; return "authorized"; },
  })) };
  p.tick(11000);
  assert.equal(miner.securityStatus, "protection-on-station");
  assert.equal(hostingReads, 0, "base jurisdiction does not ask about station hosting");
});

test("parking does not revalidate guards that already have journey custody", () => {
  const { p, d, add } = fixture();
  const guard = add("parked");
  guard.missionJourney = { kind: "security_standby", status: "arrived" };
  let checks = 0;
  d.available = () => { checks++; return true; };
  p.park(1000);
  assert.equal(checks, 0);
});

test("an interrupted sweep discards its availability cache", () => {
  const { p, d, add } = fixture();
  const miner = add("miner", "miner");
  add("a"); add("b");
  d.available = f => { if (f.flightID === "b") throw new Error("probe"); return false; };
  assert.throws(() => p.tick(1000), /probe/);
  d.available = () => true;
  p.tick(11000);
  assert.deepEqual(miner.securityAssignment.flightIDs, ["a"]);
});

test("power resolves a live flight once and observes health changes on the next call", () => {
  const { createProtectionRuntime } = require("../src/space/npc/ambientTraffic/livingProtectionRuntime");
  const actors = [1, 2].map(liveEntityID => ({ liveEntityID, role: "police", shipTypeID: "test hull" }));
  const live = actors.map(a => ({ itemID: a.liveEntityID, conditionState: { damage: 0 } }));
  let reads = 0;
  const p = createProtectionRuntime({ actors: () => actors, itemType: () => ({ mass: 4000000 }),
    live: () => { reads++; return live; } });
  assert.equal(p.power({}), 4);
  assert.equal(reads, 1);
  live[0].conditionState.damage = 0.5;
  actors[1].lastRecordedLossEntityID = actors[1].liveEntityID;
  assert.equal(p.power({}), 1, "damage and a booked loss immediately reduce the next estimate");
  assert.equal(reads, 2);
});

test("a loss holds later departures on the route, without inventing a killer location", () => {
  const { p, add, report } = fixture();
  const lost = add("lost", "hauler"), next = add("next", "hauler");
  report(lost, null, "loss");
  add("guard");
  p.tick(1001);
  assert.equal(p.hold(next, 1001), true);
  assert.equal(next.securityStatus, "waiting-for-threat-assessment");
  assert.equal(next.securityAssignment, undefined);
  assert.equal(p.hold(next, 1000 + POLICY.reportLifetimeMs), false);
});

test("known danger concentrates real escorts and waits for every wing to arrive", () => {
  const { p, add, report, arrive } = fixture();
  const f = add("freight", "hauler"); report(f, 6);
  const a = add("a"), b = add("b");
  add("home-cover");
  p.tick(1001);
  assert.deepEqual(f.securityAssignment.flightIDs, ["a", "b"]);
  assert.equal(p.hold(f, 1001), true);
  arrive(a); assert.equal(p.hold(f, 1002), true);
  arrive(b); assert.equal(p.hold(f, 1003), false);
  f.currentSystemID = 2;
  assert.equal(p.hold(f, 1004), true, "next gate waits for tracked travel, not an ETA");
  arrive(a); arrive(b);
  assert.equal(p.hold(f, 1005), false);
});

test("miners receive local corporate cover even before a loss", () => {
  const { p, add, arrive } = fixture();
  const miner = add("miner", "miner"), guard = add("guard");
  p.tick(1000);
  assert.equal(miner.securityAssignment.preventive, true);
  assert.equal(p.hold(miner, 1001), true);
  arrive(guard);
  assert.equal(p.hold(miner, 1002), false);
});

test("old reports lose weight and are removed at expiry, including after reload", () => {
  const { p, d, add, report } = fixture();
  const f = add("freight", "hauler"); report(f, 8);
  assert.equal(p.threat(f, 1000 + POLICY.halfLifeMs).strength, 4);
  const restored = JSON.parse(JSON.stringify(d.state()));
  const restarted = createProtection({ ...d, state: () => restored });
  assert.equal(restarted.hold(restored.flights.freight, 2000), true);
  restarted.tick(1000 + POLICY.reportLifetimeMs);
  assert.deepEqual(restored.flights.freight.securityReports, []);
  assert.equal(restarted.hold(restored.flights.freight, 1000 + POLICY.reportLifetimeMs), false);
});

test("same faction is not corporate alliance permission", () => {
  const { p, add, report } = fixture();
  const f = add("freight", "hauler"); report(f);
  add("unrelated", "police", 2);
  p.tick(1001);
  assert.equal(f.securityAssignment, undefined);
});

test("faction patrols require credible local evidence, non-hostile traffic and jurisdiction", () => {
  const { p, add } = fixture();
  const f = add("freight", "hauler"), patrol = add("navy", "police", 9);
  const target = { systemID: 2, anchorID: 2000 };
  const evidence = [{ source: "distress", systemID: 2, expiresAtMs: 5000 }];
  assert.equal(p.eligible(patrol, f, target, [], 1000), false);
  assert.equal(p.eligible(patrol, f, target, evidence, 1000), true);
  assert.equal(p.eligible(patrol, f, { systemID: 3, anchorID: 3000 }, evidence, 1000), false);
  f.actors[0].factionID = 20;
  assert.equal(p.eligible(patrol, f, target, evidence, 1000), false);
  assert.equal(p.eligible(patrol, f, target, evidence, 6000), false);
});

test("competing calls cannot reserve the same flight, including while it returns", () => {
  const { p, add, report } = fixture();
  const a = add("first", "hauler"), b = add("second", "hauler"), guard = add("guard");
  report(a);
  p.tick(1001);
  assert.ok(a.securityAssignment);
  assert.equal(b.securityAssignment, undefined);
  p.release(a, 1002, "cancelled");
  p.tick(1003);
  assert.equal(b.securityAssignment, undefined);
  assert.equal(guard.missionJourney.status, "returning");
});

test("dispatch leaves a ready local wing at the actual home base", () => {
  const { p, add, report } = fixture();
  const f = add("freight", "hauler", 1, 10, 2); report(f);
  add("only-guard");
  p.tick(1001); assert.equal(f.securityAssignment, undefined);
  add("home-guard");
  p.tick(1002); assert.equal(f.securityAssignment.flightIDs.length, 1);
});

test("a lost or grounded escort withdraws the commitment and holds the convoy", () => {
  const { p, add, report, arrive, returns } = fixture();
  const f = add("freight", "hauler"), guard = add("guard"); report(f);
  p.tick(1001); arrive(guard);
  guard.grounded = true;
  assert.equal(p.hold(f, 1002), true);
  assert.equal(f.securityAssignment, null);
  assert.deepEqual(returns, ["guard"]);
});

test("a lowsec escort ends when the operation enters highsec", () => {
  const { p, add, report, arrive, returns } = fixture();
  const f = add("freight", "hauler"), guard = add("guard"); report(f);
  p.tick(1001); arrive(guard);
  f.currentSystemID = 3;
  assert.equal(p.hold(f, 1002), true);
  assert.equal(f.securityAssignment, null);
  assert.deepEqual(returns, ["guard"]);
});

test("a response requires live distress and turns back if weakened or stale on arrival", () => {
  const { p, add, arrive } = fixture();
  add("client", "hauler");
  const attacker = add("attacker", "pirate", 2, 20, 1, 2);
  attacker.materialized = true;
  const guard = add("guard");
  const encounter = { encounterID: "call", defenderFlightID: "client", attackerFlightID: "attacker" };
  const destination = { systemID: 1, anchorID: 1000 };
  assert.equal(p.response(encounter, destination, 1000), null);
  encounter.distressBeaconActive = true;
  assert.equal(p.response(encounter, destination, 1001), guard);
  arrive(guard);
  assert.equal(p.canJoinResponse(encounter, guard, 1002), true);
  guard.force = 1;
  assert.equal(p.canJoinResponse(encounter, guard, 1003), false);
  guard.force = 4;
  assert.equal(p.canJoinResponse(encounter, guard, 1001 + POLICY.reportLifetimeMs), false);
});

test("a same-faction response never reserves a journey and cannot join an attacker wing", () => {
  const { p, add } = fixture();
  add("client", "hauler");
  const attacker = add("attacker", "pirate", 1, 10, 1, 2);
  attacker.materialized = true;
  const guard = add("guard");
  const encounter = { encounterID: "call", defenderFlightID: "client", attackerFlightID: "attacker",
    distressBeaconActive: true };
  assert.equal(p.response(encounter, { systemID: 1, anchorID: 1000 }, 1001), null);
  assert.equal(guard.missionJourney, undefined);
});

test("a response checks every attacker faction and rechecks employment at arrival", () => {
  const { p, add, arrive } = fixture();
  add("client", "hauler");
  const foreign = add("foreign", "pirate", 2, 20, 1, 1);
  const own = add("own", "pirate", 1, 10, 1, 1);
  foreign.materialized = own.materialized = true;
  const guard = add("guard");
  const encounter = { encounterID: "call", defenderFlightID: "client", attackerFlightID: "foreign",
    attackerFlightIDs: ["foreign", "own"], distressBeaconActive: true };
  const destination = { systemID: 1, anchorID: 1000 };
  assert.equal(p.response(encounter, destination, 1001), null);
  encounter.attackerFlightIDs = ["foreign"];
  assert.equal(p.response(encounter, destination, 1002), guard);
  arrive(guard);
  assert.equal(p.canJoinResponse(encounter, guard, 1003), true);
  foreign.homeCorporationID = 1;
  assert.equal(p.canJoinResponse(encounter, guard, 1004), false);
});

test("explicit corporate allies can protect each other's local operations", () => {
  const { d, add } = fixture();
  const p = createProtection(d, { allies: [[1, 2]], factionCorporations: [] });
  const f = add("miner", "miner"), guard = add("ally", "police", 2);
  p.tick(1000);
  assert.deepEqual(f.securityAssignment.flightIDs, [guard.flightID]);
});

test("unaffordable calls do not starve later corporations of preventive cover", () => {
  const { p, add } = fixture();
  for (let i = 0; i < 20; i++) add(`miner-${String(i).padStart(2, "0")}`, "miner", i + 20);
  const last = add("miner-last", "miner", 50);
  add("guard-last", "police", 50);
  p.tick(1000);
  assert.equal(last.securityAssignment, undefined);
  p.tick(11000);
  assert.deepEqual(last.securityAssignment.flightIDs, ["guard-last"]);
});

// Port 261115.2: NPC thinks are event driven and a settled fight re-checks only every 3-4.25 s, so a released
// escort and its client think on the next tick (npcThinkWake); a parked hull stays parked.
test("releasing an escort wakes the client's and the guards' hulls once", () => {
  const registry = require("../src/space/npc/npcRegistry");
  const { p, add, report } = fixture();
  const client = add("wake-client", "hauler"), guard = add("wake-guard");
  client.entityIDs = [9_620_001]; guard.entityIDs = [9_620_002, 9_620_003];
  registry.registerController({ entityID: 9_620_001, systemID: 1, nextThinkAtMs: 60_000 });
  registry.registerController({ entityID: 9_620_002, systemID: 1, nextThinkAtMs: 60_000 });
  registry.registerController({ entityID: 9_620_003, systemID: 1, nextThinkAtMs: Number.MAX_SAFE_INTEGER });
  try {
    report(client);
    p.tick(1001);
    assert.ok(client.securityAssignment);
    p.release(client, 1002, "cancelled");
    assert.equal(client.securityAssignment, null);
    assert.equal(registry.getControllerByEntityID(9_620_001).nextThinkAtMs, 0);
    assert.equal(registry.getControllerByEntityID(9_620_002).nextThinkAtMs, 0);
    assert.equal(registry.getControllerByEntityID(9_620_003).nextThinkAtMs, Number.MAX_SAFE_INTEGER, "parked stays parked");
  } finally {
    for (const id of [9_620_001, 9_620_002, 9_620_003]) registry.unregisterController(id);
  }
});

// b28 (police patrol areas): an unanswered raid says which rule refused each wing.
test("explainRefusals counts a stranger faction, a wing outside its area, and a wing that passes", () => {
  const { p, add } = fixture();
  add("client", "hauler");
  const attacker = add("attacker", "pirate", 2, 20, 1, 2);
  attacker.materialized = true;
  add("stranger", "police", 2, 20);
  add("wrong-area", "police", 1, 10);
  const encounter = { encounterID: "call", defenderFlightID: "client", attackerFlightID: "attacker",
    distressBeaconActive: true };
  const away = { systemID: 9, anchorID: 9000 };
  assert.equal(p.response(encounter, away, 1000), null);
  // The client is a hauler standing in system 1 and the wing's operating area is 1-3: the raid in system 9 is outside it.
  assert.deepEqual(p.explainRefusals(encounter, away, 1000),
    { wings: 2, faction: 1, evidence: 0, area: 1, range: 0, route: 0, hostility: 0, busy: 0, passed: 0 });
  const home = { systemID: 1, anchorID: 1000 };
  assert.ok(p.response(encounter, home, 1001), "the same-faction wing answers a raid inside its area");
});

test("explainRefusals counts a wing that is busy and one that is no opponent of the attackers", () => {
  const { p, add } = fixture();
  add("client", "hauler");
  const attacker = add("attacker", "pirate", 1, 10, 1, 2);
  attacker.materialized = true;
  const busy = add("busy", "police", 1, 10);
  busy.encounterID = "other";
  add("friend", "police", 1, 10);
  const encounter = { encounterID: "call", defenderFlightID: "client", attackerFlightID: "attacker",
    distressBeaconActive: true };
  const home = { systemID: 1, anchorID: 1000 };
  assert.equal(p.response(encounter, home, 1000), null);
  const counted = p.explainRefusals(encounter, home, 1000);
  assert.equal(counted.busy, 1);
  assert.equal(counted.hostility, 1);
  assert.equal(counted.wings, 2);
});
