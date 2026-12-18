"use strict";
// b20 R5b/R4: solo non-hunt raiders ask C1; hunt custody retains the exemption.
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

function world({ pirates = null, home = true } = {}) {
  const w = { flightsBySystem: new Map(), flights: {}, scenes: new Map(), controllers: new Map(), logs: [], infos: [],
    clock: 1_000_000, nextID: 1000, timers: 0, admitCalls: [], timerHostile: new Set(), friends: new Set(), threats: new Map() };
  w.scene = { entities: new Map(), sessions: new Map(),
    getEntityByID(id) { return this.entities.get(id) || null; },
    getShipEntityForSession(session) { return this.entities.get(session._space?.shipID) || null; } };
  w.scenes.set(5, w.scene);
  // kind: camp (pirate predator), escort (convoy escort, responder), police, worker:<role> (pirate-employed worker)
  w.addFlight = (hulls, { kind = "camp", typeID = FRIGATE, awake = false, extra = {} } = {}) => {
    const flightID = `f${w.nextID++}`;
    const flight = { flightID, materialized: true, currentSystemID: 5, homeFactionID: 10, family: "pirate", entityIDs: [],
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
    policy, transition, escape, pirates, home: () => home,
    hostility: { isAggressionHostile: c => w.timerHostile.has(c) },
    npc: () => ({ getControllerByEntityID: id => w.controllers.get(id) || null,
      setBehaviorOverrides: (id, o) => { w.controllers.get(id).behaviorOverrides = { ...o }; return { success: true }; } }),
    scene: id => w.scenes.get(id) || null,
    listFlights: id => w.flightsBySystem.get(id) || [],
    flight: id => w.flights[id] || null, flightFactionID: f => f.homeFactionID,
    entitySystemID: e => e.systemID,
    itemType: id => ({ mass: MASS[id] }), hullClass: () => null,
    fleetOf: () => 0, friendly: id => w.friends.has(id),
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


test("R5b: solo raider without roamingGroupID must HOLD against a battleship and emit the real start decision", () => {
  const w = world(), f = w.addFlight(1); delete f.roamingGroupID;
  assert.equal(start(w, f, w.addPlayer(901)), false);
  assert.ok(w.infos.some(l => l.includes("[CombatPilots] start hold")));
});

test("R5b: solo raider allowed by C1 emits allow; no non-hunt start-exempt shortcut", () => {
  const w = world(), f = w.addFlight(4); delete f.roamingGroupID;
  assert.equal(start(w, f, w.addPlayer(901, FRIGATE)), true);
  assert.ok(w.infos.some(l => l.includes("[CombatPilots] start allow")));
  assert.ok(!w.logs.some(l => l.reason === "start-exempt"));
});

test("R5b CONTROL: active hunt leader and support retain start-exempt", () => {
  for (const support of [false, true]) {
    const w = world(), f = w.addFlight(1); delete f.roamingGroupID;
    const h = { id: "hunt", phase: "stalking", supportIDs: [] };
    if (support) {
      const leader = w.addFlight(1, { extra: { pirateHunt: h } });
      f.huntLeaderID = leader.flightID; f.missionJourney = { kind: "pirate_hunt_support", ownerID: h.id };
    } else f.pirateHunt = h;
    assert.equal(start(w, f, w.addPlayer(901)), true);
    assert.ok(w.logs.some(l => l.reason === "start-exempt"));
  }
});

for (const role of ["miner", "mining_support", "industrial", "hauler", "salvager", "market_operator", "manufacturer", "ice_miner", "shuttle", "courier"]) {
  test("R4: pirate worker " + role + " cannot initiate an unprovoked fight", () => {
    const w = world(), f = w.addFlight(1, { kind: "worker:" + role });
    assert.equal(start(w, f, w.addPlayer(901, FRIGATE)), false);
  });
}

test("R4: a leaving raider cannot ask for a fresh start", () => {
  const w = world(), f = w.addFlight(4), prey = w.addPlayer(901, FRIGATE);
  w.hull(f).combatEscape = true;
  assert.equal(start(w, f, prey), false);
});

test("R4: market/manufacturing/industrial workers cannot inflate a weak camp's start strength", () => {
  for (const role of ["market_operator", "manufacturer", "industrial", "ice_miner"]) {
    const w = world(), camp = w.addFlight(4);
    w.addFlight(1, { kind: "worker:" + role, typeID: BATTLESHIP, awake: true });
    assert.equal(start(w, camp, w.addPlayer(901)), false, role);
  }
});


test("R7 CONTROL: an outside/unscoped solo pirate keeps the existing start-helper exemption", () => {
  const w = world({ home: false }), f = w.addFlight(1); delete f.roamingGroupID;
  assert.equal(start(w, f, w.addPlayer(901)), true);
  assert.ok(w.logs.some(line => line.reason === "start-exempt"));
  assert.equal(w.infos.filter(line => line.includes("[CombatPilots] start")).length, 0);
});

test("HT5: HOME start refuses the friendly arriving player even when another hostile is on grid", () => {
  const w = world(), flight = w.addFlight(4, { typeID: CRUISER });
  const friend = w.addPlayer(91, FRIGATE), hostile = w.addPlayer(92, FRIGATE);
  w.friends.add(91);
  assert.equal(start(w, flight, friend), false, "the specific candidate must belong to the hostile snapshot");
  assert.equal(start(w, flight, hostile), true, "the real hostile remains startable");
  w.timerHostile.add(91); w.clock += 1000;
  assert.equal(start(w, flight, friend), true, "an aggression timer preserves the existing defence licence");
});
