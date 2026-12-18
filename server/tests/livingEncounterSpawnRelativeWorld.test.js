"use strict";
require("./helpers/testEnv")({ livingUniverse: true });
// b22 #356 (CPL ADDENDUM-b22-356-spawn-relative, TO CRITERIA "#356 spawn-relative"): a NEW attacker wing spawns beside the
// defender it attacks, not around the anchor. Real materializeConflictEncounter on a real scene with a synthetic large anchor.
const test = require("node:test"), assert = require("node:assert/strict");
const reference = require("./helpers/referenceData").linkWorldData();
const skip = reference.available ? false : reference.reason;

function seeded(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y, a.z - b.z);
const dot = (a, b) => (a.x * b.x) + (a.y * b.y) + (a.z * b.z);
const sub = (a, b) => ({ x: a.x - b.x, y: a.y - b.y, z: a.z - b.z });
let anchorSerial = 0;

function runCase(t, { kind, radius, seed, preexistingDefenderMeters = 0, journeyWing = -1 }) {
  const enemies = [];
  const f = require("./helpers/livingEngagementTimingWorld").setup(t, {
    count: 1, controlledRange: true, incoming: false, ordered: false, anchorSurfaceMeters: 8_000,
    episode: "spawn-relative-" + kind,
    extraPopulation({ world, profile, governance, profileID, actors: issuedActors, group, systemID }) {
      for (let i = 0; i < 3; i += 1) {
        const id = `spawn-relative-${kind}-raider-${i}`;
        const actor = world.actor(id + "-pilot", { ...governance, profileID, doctrineID: issuedActors[0].doctrineID,
          shipTypeID: profile.shipTypeID, role: "police", flightID: id, corporationID: 1000035, factionID: 500001,
          currentSystemID: systemID, homeStationID: 60003760 });
        const flight = world.flight(id, [actor], { family: "police", homeFactionID: 500001, homeCorporationID: 1000035,
          operationalBaseStationID: 60003760, homeStationID: 60003760, homeSystemID: 30000142, currentSystemID: systemID,
          phase: "gate_dwell", materialized: false, entityIDs: [], spawnGroupID: group.spawnGroupID });
        enemies.push({ actor, flight });
      }
      return { actors: enemies.map(e => e.actor), flights: enemies.map(e => e.flight), corporations: [{ corporationID: 1000035,
        bases: [{ stationID: 60003760, systemID: 30000142, operatingSystemIDs: [systemID] }] }] };
    },
  });
  t.after(() => { for (const e of enemies) f.universe.machines.cleanupPhysicalFlight(e.flight); f.universe.machines.cleanupPhysicalFlight(f.flight); });
  t.mock.method(Math, "random", seeded(seed));
  const gate = f.scene.staticEntities.find(entity => entity.kind === "stargate");
  assert.ok(gate, "precondition: a real stargate in the system");
  // The anchor stands ON a grid-box edge in x, so a move of tens of km changes the hull's box (the J1/J2 witnesses can then fail).
  const boxMeters = f.scene.getGridBubbles().boxMeters;
  const anchor = { itemID: 9_988_400_099_000 + (anchorSerial += 1), kind, position: { x: Math.round((gate.position.x + 600_000) / boxMeters) * boxMeters, y: gate.position.y, z: gate.position.z },
    direction: { x: 1, y: 0, z: 0 }, radius, itemName: "b356 " + kind };
  f.scene.staticEntities.push(anchor);
  const encounter = { encounterID: "b356-" + kind, phase: "active", targetSystemID: f.scene.systemID,
    targetAnchorID: anchor.itemID, attackerFlightID: enemies[0].flight.flightID, defenderFlightID: f.flight.flightID,
    attackerFlightIDs: enemies.map(e => e.flight.flightID), defenderFlightIDs: [f.flight.flightID],
    attackerActorIDs: enemies.map(e => e.actor.actorID), defenderActorIDs: [f.actors[0].actorID],
    materialized: false, playerNeutral: true, endsAtMs: f.clock.now + 60_000 };
  require("../src/space/npc/ambientTraffic/livingConflictRuntime")._testing.ensureState(f.state);
  f.state.encounters[encounter.encounterID] = encounter;
  for (const flight of [f.flight, ...enemies.map(e => e.flight)]) flight.encounterID = encounter.encounterID;
  if (journeyWing >= 0) {
    // J1 (CPL/TO): this wing arrives on a mission journey, so materializeConflictEncounter spawns it through missionHulls.spawn
    // (2 km from the anchor surface, independent bearing) - the relocation must still put it beside the defender.
    enemies[journeyWing].flight.missionJourney = { status: "arrived", casualties: [], hulls: {}, kind: "conflict_attack",
      ownerID: encounter.encounterID, destination: { systemID: f.scene.systemID, anchorID: anchor.itemID } };
  }
  const hullOf = flight => f.scene.getEntityByID(flight.entityIDs[0]);
  let preexistingPosition = null;
  if (preexistingDefenderMeters > 0) {
    // The defender already stands on the grid, far from the anchor (the original #356 case): it is the reference, never moved.
    const hull = hullOf(f.flight);
    assert.ok(hull, "precondition: the issued defender is materialized");
    hull.position = { x: anchor.position.x + preexistingDefenderMeters, y: anchor.position.y, z: anchor.position.z };
    preexistingPosition = { ...hull.position };
  } else {
    f.universe.machines.cleanupPhysicalFlight(f.flight);
    assert.equal(f.flight.materialized, false);
  }
  // J2: spy on the one broadcast of the new balls: it must carry the FINAL spot and a box that matches it (no blink).
  const gridBubbles = require("../src/space/destiny/visibility/gridBubbles");
  const broadcasts = [];
  t.mock.method(f.scene, "broadcastAddBalls", function (entities) {
    broadcasts.push((entities || []).map(entity => ({ entity, position: { ...entity.position }, key: entity.publicGridKey,
      expectedKey: gridBubbles.boxKeyForPosition(f.scene.getGridBubbles(), entity.position) })));
  });
  const result = f.universe.machines.materializeConflictEncounter(f.space, encounter, f.clock.now);
  assert.equal(result.success, true, result.errorMsg);
  const defender = hullOf(f.flight);
  assert.ok(defender?.position, "the defender lead is on the grid");
  if (preexistingPosition) assert.deepEqual(defender.position, preexistingPosition, "R2: the pre-existing defender is never moved");
  return { f, enemies, anchor, defender, hullOf, npcService: f.npc, broadcasts };
}

function measure(c) {
  return c.enemies.map(({ flight }, i) => {
    const hulls = flight.entityIDs.map(id => c.f.scene.getEntityByID(id));
    assert.ok(hulls.length > 0 && hulls.every(Boolean), `attacker wing ${i} is on the grid`);
    return { i, hulls, gaps: hulls.map(h => dist(h.position, c.defender.position)) };
  });
}

for (const [label, kind, radius, extra] of [
  ["R1 belt 165 km, new defender", "asteroidBelt", 165_000, {}],
  // radius 100 km: a belt big enough that the 120 km defender stands outside its sphere (a belt sphere is not solid, but R3b is asserted for every case)
  ["R2 belt 100 km, defender already standing 120 km from the anchor", "asteroidBelt", 100_000, { preexistingDefenderMeters: 120_000 }],
  ["R3 station 30 km", "station", 30_000, {}],
  ["R4 control gate 3.4 km", "stargate", 3_400, {}],
  ["J1 belt 165 km, wing 1 arrives on a mission journey (missionHulls spawn)", "asteroidBelt", 165_000, { journeyWing: 1 }],
]) {
  test(`#356 ${label}: every new attacker wing spawns within 28+4i (+2) km of its defender lead, away from the anchor body`, { skip }, t => {
    const c = runCase(t, { kind, radius, seed: 356 + radius, ...extra });
    const wings = measure(c);
    // R8: the encounter spawn leash is untouched (CPL: do NOT touch it). 150000 = the value the unfixed stack head gives (mutant/head run).
    const ctl0 = c.npcService.getControllerByEntityID(wings[0].hulls[0].itemID);
    const leash = ctl0?.behaviorOverrides?.leashRangeMeters ?? ctl0?.behaviorProfile?.leashRangeMeters;
    console.log(`ℹ R8 leash value (override ?? profile) = ${leash}`);
    assert.equal(leash, 150_000, "R8: encounter spawn leash unchanged");
    const leads = wings.map(w => w.hulls[0].position);
    for (const w of wings) {
      const bound = 28_000 + w.i * 4_000;
      console.log(`ℹ ${label}: wing ${w.i} gaps to defender lead (m) = ${w.gaps.map(Math.round)} bound<=${bound + 2_000}`);
      for (const [k, gap] of w.gaps.entries()) {
        assert.ok(gap <= bound + 2_000, `wing ${w.i} hull ${k} is ${Math.round(gap)} m from the defender lead (bound ${bound + 2_000})`);
        assert.ok(gap >= 2_000, "R3b: not within 2 km of the defender lead");
        assert.ok(dist(w.hulls[k].position, c.anchor.position) >= radius, "R3b: never inside the anchor body");
        assert.ok(dot(sub(w.hulls[k].position, c.defender.position), sub(c.defender.position, c.anchor.position)) >= 0,
          "R3: spawned in the hemisphere facing away from the anchor centre");
        // the leash measures from the new spawn point
        const ctl = c.npcService.getControllerByEntityID(w.hulls[k].itemID);
        assert.ok(ctl?.homePosition && dist(ctl.homePosition, w.hulls[k].position) < 1, "homePosition = the new spawn point");
        // the hull is boxed for the spot it stands on (re-boxing changes nothing) and does not move
        // J1: the box the hull is registered in is the box of the spot it stands on, with no re-box from this test
        const gridBubbles = require("../src/space/destiny/visibility/gridBubbles");
        const expectedKey = gridBubbles.boxKeyForPosition(c.f.scene.getGridBubbles(), w.hulls[k].position);
        console.log(`ℹ hull ${w.hulls[k].itemID}: publicGridKey=${w.hulls[k].publicGridKey} expected=${expectedKey} bubbleID=${w.hulls[k].bubbleID}`);
        assert.equal(w.hulls[k].publicGridKey, expectedKey, "J1: the hull is boxed for its final spot");
        const before = { bubbleID: w.hulls[k].bubbleID, key: w.hulls[k].publicGridKey, position: { ...w.hulls[k].position } };
        if (typeof c.f.scene.reboxBall === "function") c.f.scene.reboxBall(w.hulls[k]);
        assert.equal(w.hulls[k].bubbleID, before.bubbleID, "bubbleID already matches the final spot");
        assert.equal(w.hulls[k].publicGridKey, before.key, "publicGridKey already matches the final spot");
        assert.deepEqual(w.hulls[k].position, before.position);
      }
    }
    // J2
    assert.equal(c.broadcasts.length, 1, "J2: the new balls are broadcast once");
    const attackerIDs = new Set(c.enemies.flatMap(e => e.flight.entityIDs));
    const sent = c.broadcasts[0].filter(row => attackerIDs.has(row.entity.itemID));
    assert.equal(sent.length, attackerIDs.size, "J2: every new attacker hull is in the broadcast");
    for (const row of sent) {
      assert.deepEqual(row.position, row.entity.position, "J2: broadcast at the final position (no later move)");
      assert.equal(row.key, row.expectedKey, "J2: boxed for the final spot at broadcast time");
    }
    for (let a = 0; a < leads.length; a += 1) for (let b = a + 1; b < leads.length; b += 1) {
      assert.ok(dist(leads[a], leads[b]) >= 5_000, `R1b: wings ${a} and ${b} are >= 5 km apart`);
    }

  });
}
