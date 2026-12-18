"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createProtection } = require("../src/space/npc/ambientTraffic/livingProtection");
const { createCallEngine } = require("../src/_secondary/livingCombatPilots/callEngine");
const { createGuardIndex } = require("../src/_secondary/livingCombatPilots/guardIndex");
const employers = require("../src/services/corporation/empireEmployers");
const { friendsOf } = require("../src/space/npc/governance/factionFriendship");

// IDs resolved by name from the static factions table, 03 Nov 2026.
const EMPIRES = [500001, 500002, 500003, 500004];
const PIRATES = [500010, 500011, 500012, 500019, 500020];
const PAIRS = [[500004, 500002], [500003, 500001], [500010, 500011], [500010, 500020], [500011, 500020]];
const PIRATE_CORPS = { 500010: [1000127, 1000141], 500011: [1000133, 1000124],
  500012: [1000134, 1000134], 500019: [1000162, 1000161], 500020: [1000135, 1000157] };

function fixture(guardFaction, clientFaction, specialty = "patrol") {
  const guardCorp = employers.forSpecialty(guardFaction, specialty)?.corporationID || PIRATE_CORPS[guardFaction][0];
  const clientCorp = employers.forSpecialty(clientFaction, "industry")?.corporationID || PIRATE_CORPS[clientFaction][1];
  const lines = [], queried = [];
  const state = { flights: {}, corporateTerritories: { corporations: [] } };
  const systems = { 1: { factionID: guardFaction, security: 0.3 }, 2: { factionID: guardFaction, security: 0.3 },
    3: { factionID: clientFaction, security: 0.9 } };
  const add = (id, corporationID, factionID, family, role) => {
    const flight = { flightID: id, homeCorporationID: corporationID, homeFactionID: factionID,
      operationalBaseStationID: corporationID * 10, currentSystemID: 1, family, routeID: id,
      actorIDs: [id], roleSequence: [role], actors: [{ role, corporationID, factionID, homeStationID: corporationID * 10 }],
      phase: "virtual_transit", nextTransitionAtMs: 31_000, force: 10, freightJobID: id === "client" ? "cargo" : undefined };
    state.flights[id] = flight;
    if (!state.corporateTerritories.corporations.some(c => c.corporationID === corporationID)) {
      state.corporateTerritories.corporations.push({ corporationID,
        bases: [{ stationID: corporationID * 10, systemID: 1, operatingSystemIDs: [1, 2] }] });
    }
    return flight;
  };
  const escort = specialty === "escort";
  const guard = add("guard", guardCorp, guardFaction, escort ? "convoy" : specialty === "defence" ? "defence" : "police", escort ? "escort" : "police");
  const client = add("client", clientCorp, clientFaction, "hauler", "hauler");
  const journeys = {
    pathTo: (a, b) => a === b ? [a] : [a, b],
    assign(id, spec) { state.flights[id].missionJourney = { ...spec, status: "outbound" }; return { success: true }; },
    returnHome() { return { success: true }; },
  };
  const d = { state: () => state, actors: f => f.actors, mark() {}, power: f => f.force,
    available: () => true, system: id => systems[id], journeys, routeSystems: () => [1, 2],
    destination: f => ({ systemID: f.currentSystemID, anchorID: f.currentSystemID * 1000 }),
    log: { info: line => lines.push(line) } };
  const protection = createProtection(d);
  const index = createGuardIndex(); index.bind(state.flights);
  const engine = createCallEngine({ ...d, protection, now: () => 1000,
    sessions: { findSessionByCharacterID: () => ({ _space: { shipID: 900, systemID: 1 } }) },
    securityBands: { isLawfulSpace: () => false }, weaponsTimer: {},
    combat: { clear() {} }, itemType: () => ({ mass: 1_000_000 }), hullClass: () => null,
    highestClass: () => null, live: () => [{ itemID: 800 }],
    guardsOf: factionID => { queried.push(factionID); return index.forFaction(factionID); }, friendsOf,
    neighbors: id => id === 1 ? [2] : [1], transitMs: () => 18_000, crossingMs: () => 25_000,   // b20 help-call-near ETA
    staticAnchors: id => [{ itemID: id * 1000, position: { x: 0, y: 0, z: 0 }, destinationSolarSystemID: 2 }],
  });
  const evidence = [{ id: "attack", source: "witness", systemID: 1, strength: 1, observedAtMs: 1000, expiresAtMs: 60_000 }];
  return { guard, client, state, systems, journeys, protection, engine, lines, queried,
    open() {
      engine.manager.report({ factionID: clientFaction, victimFlightID: "client", victimRole: "hauler",
        attackerCharacterID: 42, attackerEntityID: 900, systemID: 1, mass: 1_000_000 });
      return engine.manager.list()[0];
    },
    reserve(destination = { systemID: 1, anchorID: 1000 }) {
      return protection.reserve(client, destination, evidence, 1, "protection:test", escort ? "traffic_escort" : "security_response", 1001, 1,
        { acceptPartial: true });
    },
    report() { protection.report(client, evidence[0], 1000); },
  };
}

for (const guardFaction of [...EMPIRES, ...PIRATES]) for (const clientFaction of [...EMPIRES, ...PIRATES]) {
  const friendly = guardFaction === clientFaction || PAIRS.some(pair => pair.includes(guardFaction) && pair.includes(clientFaction));
  test(`police ${guardFaction} ${friendly ? "answer" : "refuse"} hauler ${clientFaction} through the call roster`, () => {
    const f = fixture(guardFaction, clientFaction);
    const call = f.open();
    assert.equal(call.factionID, clientFaction, "the call keeps the victim's faction");
    assert.deepEqual([...call.wings.keys()], friendly ? ["guard"] : []);
    assert.ok(f.queried.length <= 3, "only the victim and its fixed friends' indexed rosters are read");
  });
}

for (const specialty of ["defence", "escort"]) {
  test(`an empire ${specialty} reserve still serves only its own faction`, () => {
    assert.equal(fixture(500004, 500002, specialty).reserve().length, 0);
    assert.equal(fixture(500004, 500004, specialty).reserve().length, 1);
  });
}
test("a pirate escort reserve still serves only its own faction", () => {
  assert.equal(fixture(500011, 500010, "escort").reserve().length, 0);
  assert.equal(fixture(500011, 500011, "escort").reserve().length, 1);
});

test("friendly empire police preserve all employer pilot affiliation checks", () => {
  const f = fixture(500004, 500002);
  f.guard.actors[0].corporationID = f.client.homeCorporationID;
  assert.equal(f.reserve().length, 0);
  const g = fixture(500004, 500002);
  g.client.actors[0].factionID = 500004;
  assert.equal(g.reserve().length, 0);
});

test("friendly empire police cannot answer outside their patrol area", () => {
  const f = fixture(500004, 500002);
  assert.equal(f.reserve({ systemID: 3, anchorID: 3000 }).length, 0);
});
test("friendly empire police cannot cross another empire outside their patrol area", () => {
  const f = fixture(500004, 500002);
  f.journeys.pathTo = () => [1, 3, 2];
  assert.equal(f.reserve({ systemID: 2, anchorID: 2000 }).length, 0);
});
test("friendly pirate police cannot transit highsec outside their patrol area", () => {
  const f = fixture(500011, 500010);
  f.journeys.pathTo = () => [1, 3, 2];
  assert.equal(f.reserve({ systemID: 2, anchorID: 2000 }).length, 0);
});

test("an unanswered rival call logs reason=faction", () => {
  const f = fixture(500004, 500003);
  f.report(); f.protection.tick(1001);
  const line = f.lines.find(l => /help call made.*none/.test(l));
  assert.match(line, /wrongFaction=1/);
  assert.match(line, /reason=faction/);
});

function stockPatrol(f) {
  f.guard.homeCorporationID = 1000035;
  f.guard.operationalBaseStationID = 10000350;
  f.guard.actors[0].corporationID = 1000035;
  f.state.corporateTerritories.corporations.push({ corporationID: 1000035,
    bases: [{ stationID: 10000350, systemID: 1, operatingSystemIDs: [1, 2] }] });
  return f;
}
test("a non-employer faction patrol also answers a friendly faction", () => {
  assert.equal(stockPatrol(fixture(500001, 500003)).reserve().length, 1);
});
test("the non-employer ORE exception is retained", () => {
  const f = stockPatrol(fixture(500001, 500002));
  f.client.actors[0].factionID = 500014;
  assert.equal(f.reserve().length, 1);
});

// SPEC-pirate-friendship-ongrid-20261103 row F4 (owner rule of 02 Nov 2026): Angel police never go after a
// Serpentis or Guristas attacker; Blood Raiders attackers are still answered.
function attackedAngelHauler(attackerCorporationID) {
  const f = fixture(500011, 500011);
  f.state.flights.attacker = { flightID: "attacker", family: "pirate", homeCorporationID: attackerCorporationID,
    currentSystemID: 1, materialized: true, actorIDs: ["attacker"], force: 4,
    actors: [{ role: "pirate", corporationID: attackerCorporationID }] };
  const encounter = { encounterID: "raid", defenderFlightID: "client", attackerFlightID: "attacker", distressBeaconActive: true };
  const respond = () => f.protection.response(encounter, { systemID: 1, anchorID: 1000 }, 1001);
  return { ...f, encounter, respond };
}

test("F4: Angel police refuse a security response against Serpentis or Guristas attackers", () => {
  for (const corporationID of [1000135, 1000127]) {
    const f = attackedAngelHauler(corporationID);
    assert.equal(f.respond(), null, `attacker corporation ${corporationID}`);
    assert.equal(f.guard.missionJourney, undefined);
  }
});

test("F4: Angel police on a response cannot join once the attacker reads as Serpentis", () => {
  const f = attackedAngelHauler(1000134);
  assert.equal(f.respond(), f.guard, "control: Blood Raiders attackers are answered");
  f.guard.currentSystemID = f.guard.missionJourney.destination.systemID;
  f.guard.missionJourney.status = "arrived";
  assert.equal(f.protection.canJoinResponse(f.encounter, f.guard, 1002), true, "control: Blood Raiders");
  f.state.flights.attacker.homeCorporationID = 1000135;
  assert.equal(f.protection.canJoinResponse(f.encounter, f.guard, 1003), false, "Serpentis");
});

// SPEC-wing-cohesion-F1 ADDENDUM 2, U10 (control by code): a pirate gang that leaves a fight calls its faction (victimRole fighter,
// leaver). Who answers is the existing roster rule: own faction police plus friendly factions' police, never an empire wing. Blood
// Raiders have no friends, so only their own police answer; Guristas are answered by Guristas, Angel and Serpentis police only.
for (const [gangFaction, label] of [[500012, "Blood Raiders"], [500010, "Guristas"]]) {
  for (const guardFaction of [...EMPIRES, ...PIRATES]) {
    const friendly = guardFaction === gangFaction || PAIRS.some(pair => pair.includes(guardFaction) && pair.includes(gangFaction));
    test(`U10: a ${label} gang's leave call is ${friendly ? "open to" : "never answered by"} police ${guardFaction}`, () => {
      const f = fixture(guardFaction, gangFaction);
      Object.assign(f.client, { family: "pirate", roleSequence: ["highsec_pirate"], freightJobID: undefined });
      f.client.actors = [{ ...f.client.actors[0], role: "highsec_pirate" }];
      f.engine.manager.report({ factionID: gangFaction, victimFlightID: "client", victimRole: "fighter", leaver: true, callable: true,
        attackerCharacterID: 42, attackerEntityID: 900, systemID: 1, mass: 1_000_000 });
      const call = f.engine.manager.list()[0];
      assert.equal(call.factionID, gangFaction);
      const wings = [...call.wings.keys()];
      if (!friendly) assert.deepEqual(wings, [], `police ${guardFaction} never answer a ${label} gang`);
      else assert.ok(wings.every(id => id === "guard"), `only the own or friendly police wing: ${wings}`);
    });
  }
}
