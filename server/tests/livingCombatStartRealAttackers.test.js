"use strict";
// b20 start check (SPEC-start-check-real-attackers-20261103, FROZEN 03 Nov 2026): when a pirate camp / gang decides to START a
// fight, its own side is only the hulls that will really attack -- the faction's pirate predator hulls on the grid, plus a hull
// already awake whose own target admission takes the arriving player. Passive escorts, convoy guards, responders, bystanders and
// pirate-employed workers (miners, haulers, salvagers) do NOT count. Once a fight has started (shot, landing) every friend on the
// grid still counts (owner rule 29 Oct 2026). Engine side on fakes; the real grid is in livingCombatStartRealAttackersWorld.test.js.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const realPolicy = require("../src/space/npc/npcEngagementPolicy");
const transition = require("../src/space/npc/livingCombatTransition");
const { createCombatPilotsRuntime } = require("../src/space/npc/ambientTraffic/livingCombatPilotsRuntime");

const FRIGATE = 603, CRUISER = 12015, BATTLESHIP = 642;
const MASS = { [FRIGATE]: 997_000, [CRUISER]: 11_000_000, [BATTLESHIP]: 98_100_000 };
const P = realPolicy.POSTURE;
const GRID = "bubble-77";

// Low / null security for the fakes: every non-friendly player on the grid is hostile (the GH2 gatecamp case).
const policy = { ...realPolicy, isLawfulSpace: () => false };

function world({ pirates = null } = {}) {
  const w = { flightsBySystem: new Map(), flights: {}, scenes: new Map(), controllers: new Map(), logs: [], infos: [],
    clock: 1_000_000, nextID: 1000, timers: 0, admitCalls: [], timerHostile: new Set(), threats: new Map() };
  w.scene = { entities: new Map(), sessions: new Map(),
    getEntityByID(id) { return this.entities.get(id) || null; },
    getShipEntityForSession(session) { return this.entities.get(session._space?.shipID) || null; } };
  w.scenes.set(5, w.scene);
  // kind: camp (pirate predator), escort (convoy escort, responder), police, worker:<role> (pirate-employed worker)
  w.addFlight = (hulls, { kind = "camp", typeID = FRIGATE, awake = false, extra = {} } = {}) => {
    const flightID = `f${w.nextID++}`;
    const flight = { flightID, materialized: true, currentSystemID: 5, homeFactionID: 10, entityIDs: [],
      ...(kind === "camp" ? { roamingGroupID: "roam_1", roamingPhase: "camping" } : {}), ...extra };
    for (let i = 0; i < hulls; i += 1) {
      const itemID = w.nextID++;
      const base = { itemID, systemID: 5, livingUniverseFlightID: flightID, warFactionID: 10, typeID, bubbleID: GRID,
        position: { x: 1_000 + i, y: 0, z: 0 }, conditionState: { damage: 0, armorDamage: 0 } };
      const entity = kind === "camp" ? { ...base, npcRole: "combat", livingUniversePirate: true, npcEngagementPosture: P.PREDATOR }
        : kind === "escort" ? { ...base, npcRole: "escort", npcEngagementPosture: P.RESPONDER }
          : kind === "police" ? { ...base, npcRole: "police", npcEngagementPosture: P.RESPONDER }
            : { ...base, npcRole: kind.split(":")[1], livingUniversePirate: true, npcEngagementPosture: P.PREDATOR };
      w.scene.entities.set(itemID, entity);
      w.controllers.set(itemID, { entityID: itemID, systemID: 5, runtimeKind: awake ? "nativeCombat" : "nativeAmbient", behaviorOverrides: {} });
      flight.entityIDs.push(itemID);
    }
    w.flights[flightID] = flight;
    if (!w.flightsBySystem.has(5)) w.flightsBySystem.set(5, []);
    w.flightsBySystem.get(5).push(flight);
    return flight;
  };
  w.addPlayer = (characterID, typeID = BATTLESHIP, { inSessions = true } = {}) => {
    const ship = { itemID: 50_000_000 + characterID, systemID: 5, typeID, bubbleID: GRID, position: { x: 0, y: 0, z: 0 },
      session: { characterID }, conditionState: { damage: 0, armorDamage: 0 } };
    w.scene.entities.set(ship.itemID, ship);
    if (inSessions) w.scene.sessions.set(characterID, { characterID, _space: { shipID: ship.itemID } });
    return ship;
  };
  w.hull = flight => w.scene.getEntityByID(flight.entityIDs[0]);
  // The hull's own target admission (isValidCombatTarget on the real engine): a hull takes a player it is fighting (threat
  // memory) or one that holds an aggression timer against its faction (responder rule). Counted per call.
  w.admits = (entity, target) => {
    w.admitCalls.push([entity.itemID, target.itemID]);
    const characterID = Number(target.session && target.session.characterID) || 0;
    return (w.threats.get(entity.itemID) || new Set()).has(characterID) || w.timerHostile.has(characterID);
  };
  const escape = { active: () => false, order: () => true, cancel: () => {} };
  w.engine = createCombatPilotsRuntime({
    policy, transition, escape, pirates,
    hostility: { isAggressionHostile: c => w.timerHostile.has(c) },
    npc: () => ({ getControllerByEntityID: id => w.controllers.get(id) || null,
      setBehaviorOverrides: (id, o) => { w.controllers.get(id).behaviorOverrides = { ...o }; return { success: true }; } }),
    scene: id => w.scenes.get(id) || null,
    listFlights: id => w.flightsBySystem.get(id) || [],
    flight: id => w.flights[id] || null, flightFactionID: f => f.homeFactionID,
    entitySystemID: e => e.systemID,
    itemType: id => ({ mass: MASS[id] }), hullClass: () => null,
    fleetOf: () => 0, friendly: () => false,
    admits: (entity, target) => w.admits(entity, target),
    reportDistress: () => {}, fighterCall: () => null, clearThreats: () => {}, nudge: () => {},
    wallNow: () => w.clock, log: f => w.logs.push(f), info: l => w.infos.push(l), warn: () => {},
    schedule: () => { w.timers += 1; return () => {}; },
    onFlightArrived: () => () => {}, onPlayerLanded: () => () => {}, onPlayerLeft: () => () => {},
  });
  return w;
}
const start = (w, flight, ship, opts = {}) => w.engine.startAllowed(w.hull(flight), w.clock, { arriving: ship, ...opts });
const startLines = (w, to) => w.logs.filter(l => l.from === "idle" && l.to === to && l.reason === "assess");

// ---- the GH2 gatecamp (live 03 Nov 17:48, own=15.5 = camp ~4.0 + passive convoy escort ~11.5 vs Apocalypse 9.9 -> allow) ----

test("R1: a camp of 4 frigates + a passive same-faction escort wing vs a passive battleship -> hold (the escort does not count)", () => {
  const w = world();
  const camp = w.addFlight(4), escort = w.addFlight(1, { kind: "escort", typeID: BATTLESHIP });
  const ship = w.addPlayer(901, BATTLESHIP, { inSessions: false });
  assert.equal(start(w, camp, ship), false, "4 frigates (~4.0) do not start on a battleship (~9.9); the escort's ~9.9 is not theirs");
  const hold = startLines(w, "hold");
  assert.equal(hold.length, 1, `one hold line (the camp's): ${JSON.stringify(w.logs)}`);
  assert.equal(hold[0].flightID, camp.flightID);
  assert.equal(hold[0].extra.own, "4.0");
  assert.equal(hold[0].extra.hostile, "9.9");
  assert.equal(startLines(w, "allow").length, 0, "no allow line");
  assert.ok(!w.logs.some(l => l.flightID === escort.flightID), "the escort is neither counted nor named");
  assert.deepEqual(w.admitCalls, [], "a sleeping escort costs no admission call (O(1) awake test first)");
});

test("C1 control: the same camp + escort vs a frigate -> allow", () => {
  const w = world();
  const camp = w.addFlight(4);
  w.addFlight(1, { kind: "escort", typeID: BATTLESHIP });
  assert.equal(start(w, camp, w.addPlayer(902, FRIGATE, { inSessions: false })), true);
  const allow = startLines(w, "allow");
  assert.equal(allow.length, 1);
  assert.equal(allow[0].extra.own, "4.0", "only the camp is counted, and it is enough");
});

test("C2 control: a predator camp strong enough on its own vs the battleship -> allow", () => {
  const w = world();
  const camp = w.addFlight(10), second = w.addFlight(2);
  w.addFlight(1, { kind: "escort", typeID: BATTLESHIP });
  assert.equal(start(w, camp, w.addPlayer(903, BATTLESHIP, { inSessions: false })), true, "12 predator frigates (~12.0) vs ~9.9");
  assert.equal(startLines(w, "allow")[0].extra.own, "12.0", "every predator hull on the grid counts (two pirate flights)");
  assert.ok(second.entityIDs.length === 2);
});

test("C3 (29 Oct rule kept): after the R1 hold, the pilot fires on the escort -> fight verdict, camp and escort fight (all friends count)", () => {
  const w = world();
  const camp = w.addFlight(4), escort = w.addFlight(1, { kind: "escort", typeID: BATTLESHIP });
  const ship = w.addPlayer(904, BATTLESHIP);
  assert.equal(start(w, camp, ship), false, "R1 first: hold");
  w.clock += 5_000;
  w.engine.onHit(w.hull(escort), ship.itemID, w.clock, 904);
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight", "own ~13.9 (camp + escort) vs ~9.9");
  const fight = w.logs.filter(l => l.to === "fight" && l.reason === "assess");
  assert.equal(fight[0].extra.own, "13.9", "the hit path counts every friend on the grid");
  for (const f of [camp, escort]) assert.ok(fight.some(l => l.flightID === f.flightID), `flight ${f.flightID} fights`);
});

test("C4: the hold line names the counted flights (camp only) and the grid key", () => {
  const w = world();
  const camp = w.addFlight(4), escort = w.addFlight(2, { kind: "escort", typeID: BATTLESHIP });
  start(w, camp, w.addPlayer(905, BATTLESHIP, { inSessions: false }));
  const hold = startLines(w, "hold");
  assert.equal(hold.length, 1);
  assert.equal(hold[0].extra.grid, GRID, "the grid key is on the hold line");
  const info = w.infos.filter(l => /\[CombatPilots\] start hold/.test(l));
  assert.equal(info.length, 1, `one counted-flights line: ${w.infos.join(" | ")}`);
  assert.match(info[0], new RegExp(`\\bgrid=${GRID}\\b`));
  assert.match(info[0], /\bcounted=1\b/);
  assert.match(info[0], new RegExp(`\\bflights=${camp.flightID}\\b`));
  assert.ok(!info[0].includes(escort.flightID), "the passive escort is not named");
});

test("C4 cap (LU Perf 3): the counted-flights line lists at most 8 flight IDs plus the count; one line, no per-hull lines", () => {
  const w = world();
  const camps = Array.from({ length: 12 }, () => w.addFlight(1));
  assert.equal(start(w, camps[0], w.addPlayer(906, BATTLESHIP, { inSessions: false })), true, "12 frigates vs ~9.9");
  const info = w.infos.filter(l => /\[CombatPilots\] start allow/.test(l));
  assert.equal(info.length, 1);
  assert.match(info[0], /\bcounted=12\b/);
  const ids = /\bflights=(\S+)/.exec(info[0])[1].replace(/\(\+\d+\)$/, "").split(",");
  assert.equal(ids.length, 8, info[0]);
  assert.match(info[0], /\(\+4\)/, "the rest is a count");
  assert.equal(startLines(w, "allow").length, 1, "one allow line for the group");
});

test("C5 control: a police patrol shot by a marked attacker judges as on the base (every friend on the grid counts)", () => {
  const w = world();
  const police = w.addFlight(3, { kind: "police" }), escort = w.addFlight(1, { kind: "escort", typeID: BATTLESHIP });
  const ship = w.addPlayer(907, BATTLESHIP);
  w.timerHostile.add(907);
  w.engine.onHit(w.hull(police), ship.itemID, w.clock, 907);
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight", "3 frigates + the battleship escort (~12.9) vs ~9.9");
  assert.equal(w.logs.find(l => l.to === "fight" && l.reason === "assess").extra.own, "12.9");
  assert.ok(w.logs.some(l => l.flightID === escort.flightID && l.to === "fight"));
});

// ---- LU Fights review changes 1-3 ---------------------------------------------------------------------------------------

test("E1: an escort-only grid (no predator) + a passive player -> no start (hold), never an allow line", () => {
  const w = world();
  const escort = w.addFlight(2, { kind: "escort", typeID: BATTLESHIP });
  const ship = w.addPlayer(908, FRIGATE, { inSessions: false });
  for (let i = 0; i < 3; i += 1) {
    assert.equal(start(w, escort, ship), false, "nothing on the grid will really attack: empty own is a hold, not an allow");
    w.clock += 400;
  }
  assert.equal(startLines(w, "allow").length, 0, "no allow line");
  assert.ok(!w.logs.some(l => l.to === "allow"), `no allow line of any reason: ${JSON.stringify(w.logs)}`);
});

test("E1b: a pirate miner asking alone (no predator on the grid) -> hold", () => {
  const w = world();
  const miner = w.addFlight(1, { kind: "worker:miner", typeID: BATTLESHIP, extra: { roamingGroupID: "roam_2" } });
  assert.equal(start(w, miner, w.addPlayer(909, FRIGATE, { inSessions: false })), false);
  assert.ok(!w.logs.some(l => l.to === "allow"));
});

test("E3 (CPL): an empty-after-filter hold on grid X leaves the faction's live fight record (verdict + aggressors) on grid Y intact", () => {
  const w = world();
  const police = w.addFlight(2, { kind: "police" });
  const attacker = w.addPlayer(910, FRIGATE);
  w.timerHostile.add(910);
  for (const id of police.entityIDs) w.scene.getEntityByID(id).position = { x: 9e9, y: 0, z: 0 };
  w.engine.onHit(w.hull(police), attacker.itemID, w.clock, 910);
  attacker.position = { x: 9e9, y: 0, z: 0 };
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight", "precondition: the faction fights 910 on another grid");
  const escort = w.addFlight(1, { kind: "escort", typeID: BATTLESHIP });
  w.clock += 200;
  assert.equal(start(w, escort, w.addPlayer(911, FRIGATE, { inSessions: false })), false);
  assert.equal(w.engine.brain.verdictOf(5, 10), "fight", "the fight record is kept");
  assert.equal(w.engine.brain.isAggressor(5, 10, 910), true, "and its aggressor list");
});

test("E2: an escort awake against player A + the camp; a passive battleship B lands -> the escort does not count for B: hold", () => {
  const w = world();
  const camp = w.addFlight(4), escort = w.addFlight(1, { kind: "escort", typeID: BATTLESHIP, awake: true });
  const a = w.addPlayer(912, FRIGATE);
  w.threats.set(escort.entityIDs[0], new Set([912]));
  const b = w.addPlayer(913, BATTLESHIP, { inSessions: false });
  assert.equal(start(w, camp, b), false, "camp ~4.0 vs A ~1.0 + B ~9.9: the awake escort will not shoot B, so it is not counted");
  assert.deepEqual(w.admitCalls, [[escort.entityIDs[0], b.itemID]], "one admission call: the awake escort, about B");
  assert.equal(w.controllers.get(escort.entityIDs[0]).runtimeKind, "nativeCombat", "the escort keeps fighting A");
  assert.ok(a);
});

test("E2 control: an awake escort whose own admission takes B counts for B", () => {
  const w = world();
  const camp = w.addFlight(4), escort = w.addFlight(1, { kind: "escort", typeID: BATTLESHIP, awake: true });
  w.addPlayer(914, FRIGATE);
  w.threats.set(escort.entityIDs[0], new Set([914, 915]));
  const b = w.addPlayer(915, BATTLESHIP, { inSessions: false });
  assert.equal(start(w, camp, b), true, "camp ~4.0 + escort ~9.9 vs ~10.9 (A + B)");
  assert.equal(startLines(w, "allow")[0].extra.own, "13.9");
});

test("E2b: with no arriving player named, an awake non-predator is not counted (nothing to admit against); predators are", () => {
  const w = world();
  const camp = w.addFlight(4);
  w.addFlight(1, { kind: "escort", typeID: BATTLESHIP, awake: true });
  w.addPlayer(916, BATTLESHIP);
  assert.equal(w.engine.startAllowed(w.hull(camp), w.clock), false);
  assert.equal(startLines(w, "hold")[0].extra.own, "4.0");
  assert.deepEqual(w.admitCalls, []);
});

for (const role of ["miner", "hauler", "salvager"]) {
  test(`U-predator: a pirate-employed ${role} (pirate flag, predator posture) never counts in the start check`, () => {
    const w = world();
    const camp = w.addFlight(4), worker = w.addFlight(1, { kind: `worker:${role}`, typeID: BATTLESHIP });
    assert.equal(start(w, camp, w.addPlayer(917, BATTLESHIP, { inSessions: false })), false, `the ${role}'s ~9.9 is not a fighter's`);
    assert.equal(startLines(w, "hold")[0].extra.own, "4.0");
    assert.ok(!w.logs.some(l => l.flightID === worker.flightID));
  });
}

test("U-predator control: a pirate hull on the predator posture counts; the same hull on the bystander posture does not", () => {
  const w = world();
  const camp = w.addFlight(4), heavy = w.addFlight(1, { typeID: BATTLESHIP });
  const ship = w.addPlayer(918, BATTLESHIP, { inSessions: false });
  assert.equal(start(w, camp, ship), true, "camp + a pirate battleship on the predator posture: ~13.9");
  w.hull(heavy).npcEngagementPosture = P.BYSTANDER;
  w.engine.dropGrid(5);
  w.clock += 2_000;
  assert.equal(start(w, camp, ship), false, "the same hull flying bystander will not attack: ~4.0");
});

test("W (LU Perf 4): camp + 10 awake escorts, start asked every 100 ms for 3 s -> at most 30 admission calls, no new timer", () => {
  const w = world();
  const camp = w.addFlight(4);
  const escorts = Array.from({ length: 10 }, () => w.addFlight(1, { kind: "escort", typeID: BATTLESHIP, awake: true }));
  for (const f of escorts) w.threats.set(f.entityIDs[0], new Set([919]));
  w.addPlayer(919, FRIGATE);
  const b = w.addPlayer(920, BATTLESHIP, { inSessions: false });
  for (let i = 0; i < 30; i += 1) {
    assert.equal(start(w, camp, b), false);
    w.clock += 100;
  }
  assert.ok(w.admitCalls.length <= 30, `${w.admitCalls.length} admission calls`);
  const perHull = new Map();
  for (const [id] of w.admitCalls) perHull.set(id, (perHull.get(id) || 0) + 1);
  assert.ok([...perHull.values()].every(n => n <= 3), "at most one per counted hull per start window");
  assert.equal(w.timers, 0, "no new timers");
});
