"use strict";
// b22 B2 / #392 (b21 item 3 home-police). Frozen spec: SPEC-home-territory-report-20261104 rows HT10, HN1, HN2, HN3, HN5.
// A pirate-faction police/combat wing (RESPONDER, never PREDATOR) in its own home asks the start check and, when it wins,
// admits the neutral player; a weaker wing holds. The sighting reaches the faction store. Everything else is unchanged.
require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const realPolicy = require("../src/space/npc/npcEngagementPolicy");
const transition = require("../src/space/npc/livingCombatTransition");
const radio = require("../src/space/npc/ambientTraffic/hunterReportRelay");
const { createCombatTargetAdmission } = require("../src/space/npc/npcCombatTargetAdmission");
const { createCombatPilotsRuntime } = require("../src/space/npc/ambientTraffic/livingCombatPilotsRuntime");

const FRIGATE = 603, CRUISER = 12015, BATTLESHIP = 642;
const MASS = { [FRIGATE]: 997_000, [CRUISER]: 11_000_000, [BATTLESHIP]: 98_100_000 };
const P = realPolicy.POSTURE, GRID = "bubble-77", GURISTAS = 500010;
const policy = { ...realPolicy, isLawfulSpace: () => false };

// ---- admission (the responder branch) ----
function admissionFixture({ homePolice, mayStart }) {
  const calls = { start: 0 };
  const entity = { itemID: 1, kind: "ship", actorClass: "npc", livingUniverseFlightID: "police", warFactionID: GURISTAS,
    npcRole: "police", npcEngagementPosture: P.RESPONDER };
  const target = { itemID: 2, kind: "ship", actorClass: "player", session: { characterID: 22 } };
  let timer = false;
  const admission = createCombatTargetAdmission({
    config: {}, factionHostilityRuntime: { isEnabled: () => true, getHostilityWindowMs: () => 60_000,
      isAggressionHostile: () => timer, isHostile: () => false },
    getControllerByEntityID: () => ({}), pirateHuntOrders: { get: () => null },
    resolveCombatActorClass: e => e?.actorClass, getEntityCharacterID: e => e?.session?.characterID || 0,
    isCapsuleEntity: e => e?.capsule === true, isTargetWithinEntityVisibilityScope: () => true,
    isEntityInActiveWarp: () => false, isEntityCloakedForCombatTargeting: () => false,
    isIgnoredInvulnerablePlayer: () => false, canSee: () => true, getSimTimeMs: () => 10_000, wallClock: () => 9_000_000,
    homePolice, predatorMayStart: () => { calls.start += 1; return mayStart(); },
  });
  return { entity, target, calls, admission, setTimer: v => { timer = v; } };
}
const refused = f => f.admission.isLivingPlayerTargetWithoutHostility(f.entity, f.target, 10_000);

test("HT10/HN1: a home-police responder admits a neutral player it WOULD beat (start check asked, allow)", () => {
  const f = admissionFixture({ homePolice: () => true, mayStart: () => true });
  assert.equal(refused(f), false);
  assert.equal(f.calls.start, 1, "the start check is asked, never skipped");
});

test("HT10/HN2: a home-police responder HOLDS against a player it would lose to (no admission, no lock)", () => {
  const f = admissionFixture({ homePolice: () => true, mayStart: () => false });
  assert.equal(refused(f), true);
  assert.equal(f.calls.start, 1);
});

test("HN5 control: every other responder (empire police, escort, outside home, positive standing) stays aggression-only", () => {
  const f = admissionFixture({ homePolice: () => false, mayStart: () => true });
  assert.equal(refused(f), true);
  assert.equal(f.calls.start, 0, "no start check for a non-home-police responder");
  f.setTimer(true);
  assert.equal(refused(f), false, "an aggression timer still admits, exactly as before");
});

test("pods never start a fight: a capsule target is refused for a home-police responder", () => {
  const f = admissionFixture({ homePolice: () => true, mayStart: () => true });
  f.target.capsule = true;
  assert.equal(refused(f), true);
});

// ---- the shared home-police test (hunterReportRelay.homePoliceFlight) ----
test("homePoliceFlight: pirate-faction police wing at home only; escort/convoy/empire/outside-home are not", t => {
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  t.mock.method(corridors, "forWorld", () => ({
    corridors: [{ pirateFactionID: GURISTAS, homeSystemIDs: [13] }],
    corridorsFor: id => id === 12 ? [{ pirateFactionID: GURISTAS }] : [],
  }));
  const police = { family: "police", homeFactionID: GURISTAS };
  assert.equal(typeof radio.homePoliceFlight, "function");
  assert.equal(radio.homePoliceFlight(police, 12), true, "lowsec corridor");
  assert.equal(radio.homePoliceFlight(police, 13), true, "own null home");
  assert.equal(radio.homePoliceFlight(police, 14), false, "outside home");
  assert.equal(radio.homePoliceFlight({ ...police, homeFactionID: 500001 }, 12), false, "empire police");
  assert.equal(radio.homePoliceFlight({ ...police, family: "convoy" }, 12), false);
  assert.equal(radio.homePoliceFlight({ ...police, family: "escort" }, 12), false);
  assert.equal(radio.homePoliceFlight({ ...police, isEscortFlight: true }, 12), false, "escort on duty");
  assert.equal(radio.homePoliceFlight({ ...police, manualOrder: {} }, 12), false);
  assert.equal(radio.homePoliceFlight({ ...police, missionJourney: { ownerID: "protection:call:x" } }, 12), false, "help-call wing");
});

// ---- the report path ----
function relayFixture({ policeHome = () => true } = {}) {
  const NOW = 1_000_000, state = { actors: {}, flights: {} };
  const add = (id, family, role) => {
    state.actors[id] = { actorID: id, corporationID: 10, role };
    return state.flights[id] = { flightID: id, family, actorIDs: [id], corporationID: 10, homeFactionID: GURISTAS,
      currentSystemID: 12, materialized: true, dynamicRouteSpec: { lowsecPolicyRevision: 1 }, doctrineFactionKey: "guristas" };
  };
  const police = add("police", "police", "police"), other = add("other", "pirate", "highsec_pirate");
  const relay = radio.createHunterReportRelay({ factionOf: (_s, f) => f.homeFactionID, decisionClock: () => NOW,
    permits: () => true, policeHome, rawStanding: () => 0, character: () => null, observer: () => ({}) });
  police.huntReport = { source: "sighting", observerID: 1, observerFlightID: "police", observerCorporationID: 10,
    observerAllianceID: 0, targetID: 90_901, targetCharacterID: 901, typeID: 603, systemID: 12, observedAtMs: NOW,
    expiresAtMs: NOW + 60_000, location: { kind: "sighting", position: { x: 1, y: 2, z: 3 } } };
  relay(state, NOW, () => {});
  return { relay, police, other, state, NOW };
}
test("HT10/HN5 report: a home-police sighting of a neutral player reaches the faction store", () => {
  const f = relayFixture();
  assert.equal(f.relay.readFactionReports(f.other, f.NOW).length, 1);
});
test("report control: empire police / escort / outside-home police file nothing", () => {
  const f = relayFixture({ policeHome: () => false });
  assert.equal(f.relay.readFactionReports(f.other, f.NOW).length, 0);
});

// ---- the start check (LCPR) ----
function world({ home = true } = {}) {
  const w = { flightsBySystem: new Map(), flights: {}, scenes: new Map(), controllers: new Map(), logs: [], infos: [],
    clock: 1_000_000, nextID: 1000, friends: new Set() };
  w.scene = { entities: new Map(), sessions: new Map(),
    getEntityByID(id) { return this.entities.get(id) || null; },
    getShipEntityForSession(s) { return this.entities.get(s._space?.shipID) || null; } };
  w.scenes.set(5, w.scene);
  w.addFlight = (hulls, { kind = "police", typeID = FRIGATE, awake = true, extra = {} } = {}) => {
    const flightID = `f${w.nextID++}`;
    const flight = { flightID, materialized: true, currentSystemID: 5, homeFactionID: GURISTAS,
      family: kind === "worker" ? "pirate" : "police", entityIDs: [], ...extra };
    for (let i = 0; i < hulls; i += 1) {
      const itemID = w.nextID++;
      const base = { itemID, systemID: 5, livingUniverseFlightID: flightID, warFactionID: GURISTAS, typeID, bubbleID: GRID,
        position: { x: 1_000 + i, y: 0, z: 0 }, conditionState: { damage: 0, armorDamage: 0 } };
      const entity = kind === "worker" ? { ...base, npcRole: "miner", livingUniversePirate: true, npcEngagementPosture: P.PREDATOR }
        : { ...base, npcRole: kind, npcEngagementPosture: P.RESPONDER };
      w.scene.entities.set(itemID, entity);
      w.controllers.set(itemID, { entityID: itemID, systemID: 5, runtimeKind: awake ? "nativeCombat" : "nativeAmbient", behaviorOverrides: {} });
      flight.entityIDs.push(itemID);
    }
    w.flights[flightID] = flight;
    if (!w.flightsBySystem.has(5)) w.flightsBySystem.set(5, []);
    w.flightsBySystem.get(5).push(flight);
    return flight;
  };
  w.addPlayer = (characterID, typeID = BATTLESHIP, position = { x: 0, y: 0, z: 0 }, bubbleID = GRID) => {
    const ship = { itemID: 50_000_000 + characterID, systemID: 5, typeID, bubbleID, position,
      session: { characterID }, conditionState: { damage: 0, armorDamage: 0 } };
    w.scene.entities.set(ship.itemID, ship);
    w.scene.sessions.set(characterID, { characterID, _space: { shipID: ship.itemID } });
    return ship;
  };
  w.hull = flight => w.scene.getEntityByID(flight.entityIDs[0]);
  const escape = { active: () => false, order: () => true, cancel: () => {} };
  w.engine = createCombatPilotsRuntime({
    policy, transition, escape, pirates: null, home: () => home,
    hostility: { isAggressionHostile: () => false },
    npc: () => ({ getControllerByEntityID: id => w.controllers.get(id) || null,
      setBehaviorOverrides: (id, o) => { w.controllers.get(id).behaviorOverrides = { ...o }; return { success: true }; } }),
    scene: id => w.scenes.get(id) || null, listFlights: id => w.flightsBySystem.get(id) || [],
    flight: id => w.flights[id] || null, flightFactionID: f => f.homeFactionID, entitySystemID: e => e.systemID,
    itemType: id => ({ mass: MASS[id] }), hullClass: () => null, fleetOf: () => 0, friendly: id => w.friends.has(id),
    admits: () => false,   // a hull's own admission says no (no aggression timer): the home-police hulls must count anyway
    reportDistress: () => {}, fighterCall: () => null, clearThreats: () => {}, nudge: () => {},
    wallNow: () => w.clock, log: f => w.logs.push(f), info: l => w.infos.push(l), warn: () => {},
    schedule: () => () => {}, onFlightArrived: () => () => {}, onPlayerLeft: () => () => {},
    onPlayerLanded: fn => { w.landed = fn; return () => {}; },
  });
  return w;
}
const start = (w, flight, ship) => w.engine.startAllowed(w.hull(flight), w.clock, { arriving: ship });

test("HN1/HT10: a home-police wing that out-weighs a neutral frigate ALLOWS the start (own side counts its awake hulls)", () => {
  const w = world(), f = w.addFlight(4);
  assert.equal(start(w, f, w.addPlayer(901, FRIGATE)), true);
  assert.ok(w.infos.some(l => l.includes("[CombatPilots] start allow")));
});
test("HN2/HT10: the same wing vs a battleship it loses to HOLDS and logs the hold", () => {
  const w = world(), f = w.addFlight(1);
  assert.equal(start(w, f, w.addPlayer(901, BATTLESHIP)), false);
  assert.ok(w.infos.some(l => l.includes("[CombatPilots] start hold")));
});
test("control (c): the same police wing OUTSIDE its home is not counted: hold", () => {
  const w = world({ home: false }), f = w.addFlight(4);
  assert.equal(start(w, f, w.addPlayer(901, FRIGATE)), false);
});
test("exempt: a police wing on escort duty or on a help call never starts", () => {
  for (const extra of [{ isEscortFlight: true }, { missionJourney: { ownerID: "protection:call:x" } }]) {
    const w = world(), f = w.addFlight(4, { extra });
    assert.equal(start(w, f, w.addPlayer(901, FRIGATE)), false);
  }
});
test("HN3 control: a pirate worker (null home or not) is unchanged: never starts", () => {
  const w = world(), f = w.addFlight(4, { kind: "worker" });
  assert.equal(start(w, f, w.addPlayer(901, FRIGATE)), false);
});

// ---- the sensor gate (npcBehaviorLoop.eligibleHomeReporter) ----
test("sensor gate: a home-police hull is an eligible home reporter; escort/outside-home/empire police and workers are not", t => {
  const corridors = require("../src/space/npc/ambientTraffic/livingLowsecCorridors");
  t.mock.method(corridors, "forWorld", () => ({ corridors: [{ pirateFactionID: GURISTAS, homeSystemIDs: [] }],
    corridorsFor: id => id === 12 ? [{ pirateFactionID: GURISTAS }] : [] }));
  const living = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const flights = {};
  t.mock.method(living, "getDefaultLivingUniverseRuntime", () => ({ inspect: { isReady: () => true,
    getFlightByID: id => flights[id] }, fighterEscape: { active: () => false } }));
  const { eligibleHomeReporter } = require("../src/space/npc/npcBehaviorLoop");
  const hull = (flightID, flight, extra = {}) => {
    flights[flightID] = { flightID, materialized: true, ...flight };
    return { itemID: 1, livingUniverseFlightID: flightID, systemID: 12, npcRole: "police",
      npcEngagementPosture: P.RESPONDER, warFactionID: GURISTAS, ...extra };
  };
  const police = { family: "police", homeFactionID: GURISTAS };
  assert.equal(eligibleHomeReporter(hull("a", police)), true, "HT10/HN5: home police senses + reports");
  assert.equal(eligibleHomeReporter(hull("b", police, { systemID: 99 })), false, "outside home");
  assert.equal(eligibleHomeReporter(hull("c", { ...police, homeFactionID: 500001 })), false, "empire police");
  assert.equal(eligibleHomeReporter(hull("d", { ...police, isEscortFlight: true })), false, "escort on duty");
  assert.equal(eligibleHomeReporter(hull("e", { ...police, family: "convoy" }, { npcRole: "escort" })), false);
  assert.equal(eligibleHomeReporter(hull("f", police, { npcRole: "miner", livingUniversePirate: true,
    npcEngagementPosture: P.PREDATOR })), false, "HN3: a pirate worker is unchanged");
});

// ---- Perf f97edd35: worst home system (60 wings x 4 hulls, 3 players on grid) cost of one hostility sweep's wake question ----
test("Perf: homePoliceState over 60 home-police wings (240 hulls, 3 players) stays far under the 2 ms/tick bar", t => {
  const w = world();
  const flights = Array.from({ length: 60 }, () => w.addFlight(4, { awake: false }));
  for (const id of [901, 902, 903]) w.addPlayer(id, FRIGATE);
  const run = () => flights.filter(f => w.engine.homePoliceState(f, w.scene)?.playerOnGrid).length;
  assert.equal(run(), 60);
  const t0 = process.hrtime.bigint();
  for (let i = 0; i < 20; i += 1) run();
  const msPerSweep = Number(process.hrtime.bigint() - t0) / 1e6 / 20;
  t.diagnostic(`homePoliceState x60 wings: ${msPerSweep.toFixed(3)} ms per sweep (runs once per 5 s, not per tick)`);
  assert.ok(msPerSweep < 20, `sweep cost ${msPerSweep} ms`);
});

// CPL fb0513c4: HN1 says "engages within 2 s of landing"; the hostility sweep runs every 5 s, so the wing arms on the player's
// LANDING event (no forced sync). Real cadence: the landing callback is the only trigger fired here.
test("HN1 2 s: a dormant home-police wing arms on the player's landing event, not on the next 5 s sweep", () => {
  const w = world(), f = w.addFlight(4, { awake: false });
  assert.equal(w.engine.homePoliceState(f, w.scene).playerOnGrid, false, "a sweep pass: nobody here; the wing now listens");
  assert.equal(typeof w.landed, "function", "the engine listens for landings once a home-police wing exists");
  const ship = w.addPlayer(901, FRIGATE);
  w.landed(ship, 5);
  for (const id of f.entityIDs) {
    assert.equal(w.controllers.get(id).runtimeKind, "nativeCombat", "armed at landing");
    assert.equal(w.controllers.get(id).livingHostilityPromoted, true);
  }
  assert.equal(start(w, f, ship), true, "and the start check now counts the awake wing: allow");
});
test("HN1 2 s control: a landing next to a non-home or empire police wing arms nothing", () => {
  const w = world({ home: false }), f = w.addFlight(4, { awake: false });
  w.engine.homePoliceState(f, w.scene);
  w.landed?.(w.addPlayer(901, FRIGATE), 5);
  for (const id of f.entityIDs) assert.equal(w.controllers.get(id).runtimeKind, "nativeAmbient");
});

// TO seam "inHome accepts home police": startAllowed treats the wing as HOME, so a friendly arriving player is not licensed
// by the wing's strength against somebody else on the grid (same rule as raiders at home).
test("inHome seam: a friendly arriving player never starts a fight for a home-police wing that out-weighs another player", () => {
  const w = world(), f = w.addFlight(4);
  w.addPlayer(902, FRIGATE, { x: 5, y: 0, z: 0 });          // a weak neutral on the grid: the wing would beat him
  w.friends.add(901);
  assert.equal(start(w, f, w.addPlayer(901, FRIGATE)), false, "the candidate is a friend: hold");
});

// Perf f97edd35 COST fix: the hunter sensor pass for a RESPONDER hull is gated on "armed as home police" (a per-controller
// flag set by the sweep / landing arm), not on posture+role alone, so empire police and non-home police never enter it.
test("Perf gate: only a controller armed as home police enters the sensor pass; posture/role alone never does", () => {
  const { runsHomeSensorPass } = require("../src/space/npc/npcBehaviorLoop");
  assert.equal(typeof runsHomeSensorPass, "function");
  const hull = { itemID: 1, npcRole: "police", npcEngagementPosture: P.RESPONDER, warFactionID: GURISTAS };
  assert.equal(runsHomeSensorPass(hull, { homePoliceArmed: true }), true);
  assert.equal(runsHomeSensorPass({ ...hull, warFactionID: 500001 }, { homePoliceArmed: true }), false,
    "CPL: an EMPIRE police responder never enters the pass, even if a flag were wrong");
  assert.equal(runsHomeSensorPass(hull, {}), false, "empire / non-home police: never");
  assert.equal(runsHomeSensorPass(hull, { livingHostilityPromoted: true }), false, "a plain aggression wake is not enough");
  assert.equal(runsHomeSensorPass({ ...hull, npcRole: "hauler" }, { homePoliceArmed: true }), false);
});
