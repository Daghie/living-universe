"use strict";

require("./helpers/testEnv")();

// pt1-rally G1: ONE hull per pilot at an op grid.
// Dev 27107ea6d: the member's corp flight HOLDS at the belt/rally anchor and is drawn as a hull whenever the system is
// watched (corpHulls.canMaterialize is always true), and the op squads spawn their OWN hull for the same staged member
// -> two ships per pilot. The squad now takes the flown hull over (flownHull.take -> corpFlights.takeHull: removed,
// no loss booked) and the flight is not drawn again while the squad holds the member (heldOnGrid -> squads.holds).
// The rows run the REAL corpFlights + the REAL hull state spawn against the REAL op squads on one shared scene.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const { createCorpFlights } = require("../src/space/npc/ambientTraffic/corp/corpFlights");
const { createMissionTravel } = require("../src/space/npc/ambientTraffic/livingMissionTravel");
const { createOpSquads } = require("../src/_secondary/playerCorporations/playerCorpOpSquads");
const { grid, A, CORP, SYSTEM, OP_ID } = require("./helpers/playerCorp/opGrid");

const VENTURE = 32880;
const BELT = 40009001;
const ANCHOR = { itemID: BELT, kind: "station", position: { x: 0, y: 0, z: 0 }, radius: 0 };

// A real corp flight runtime whose native spawn / cleanup write into the SAME entity map as the op squads' scene.
function corpFlightsOn(entities, characterID, extra = {}) {
  const member = { characterID, corporationID: CORP, allianceID: 0, homeSystemID: SYSTEM, homeStationID: 60003760,
    careerRole: "miner", hullTypeID: VENTURE };
  const rows = new Map([[characterID, { characterID, flight: null }]]);
  const scene = { dynamicEntities: entities, staticEntities: [], getCurrentSimTimeMs: () => 1000, getEntityByID: (id) => entities.get(Number(id)) || null };
  let nextItemID = 900000;
  const service = {
    spawnNativeNpcEntityInSystem() {
      const entity = { itemID: nextItemID++, kind: "ship", typeID: VENTURE, position: { x: 0, y: 5000, z: 0 }, direction: { x: 1, y: 0, z: 0 }, radius: 5 };
      entities.set(entity.itemID, entity);
      return { success: true, data: { entity } };
    },
  };
  const ports = {
    worldData: { getStaticSceneForSystem: () => [], getStationByID: () => ({}), getStargatesForSystem: () => [] },
    getSceneAnchor: () => null,
    getSpaceRuntime: () => ({ scenes: new Map([[SYSTEM, scene]]) }),
    getGate: () => null, getJourneyPath: (s, t) => [s, t], validateJourneyPath: () => true,
    marketTopology: { getShortestPath: (s, t) => [s, t] },
    dangerMap: () => ({ blockedCount: () => 0, isBlocked: () => false }),
    observed: () => false, pinned: () => false, getLiveEntities: () => [], getFlightActors: () => [],
    capture() {}, detachRoaming() {}, sync() {}, mark() {}, schedule() {},
    nativeNpcService: service,
    cleanup: () => { throw new Error("LU cleanup called for a corp flight"); },
    cleanupEntity: (entityID) => { entities.delete(entityID); },
  };
  const flights = createCorpFlights({
    ownerPorts: ports, createTravel: createMissionTravel,
    getMember: (id) => (Number(id) === characterID ? member : null),
    readRow: (id) => rows.get(Number(id)) || null,
    saveRow: (row) => { rows.set(Number(row.characterID), row); return { success: true }; },
    getRoute: () => null,
    identity: { fittedShipOf: (m) => ({ shipTypeID: m.hullTypeID, modules: [], skills: null }) },
    now: () => 1000,
    ...extra,
  });
  flights.ensure(member, 1000);
  const mover = flights.get(characterID);
  mover.role = "miner";
  mover.currentSystemID = SYSTEM;
  mover.phase = "mission_holding";
  mover.missionJourney = { status: "arrived", stage: "holding", casualties: [], hulls: {}, systemIDs: [SYSTEM] };
  const runtime = { scenes: new Map([[SYSTEM, scene]]) };
  const draw = () => flights._testing.travel().hulls.spawn(runtime, mover, ANCHOR);
  return { flights, mover, draw };
}

// ---- combat squads (fleet op) ----

function combatFixture(wired) {
  let corp = null;
  const takeFlownHull = wired ? (id) => (corp ? corp.flights.takeHull(id) : false) : undefined;
  const world = grid({ extraDeps: takeFlownHull ? { takeFlownHull } : {} });
  corp = corpFlightsOn(world.entities, A, wired ? { heldOnGrid: (id) => world.squads.holds?.(id) === true } : {});
  // Only member A is relevant; B and C stay staged on the same grid.
  return { world, corp };
}

const hullsOf = (world, corp, characterID) => {
  const flown = (corp.mover.entityIDs || []).filter((id) => world.entities.has(id));
  const squadEntity = world.squads.describe(world.op).ships.find((ship) => ship.characterID === characterID);
  return { flown, squad: squadEntity ? [squadEntity.entityID] : [], total: flown.length + (squadEntity ? 1 : 0) };
};

test("G1 combat: the flown hull is on grid when the squad spawns the member -> ONE hull for the pilot (red on dev: 2)", () => {
  const { world, corp } = combatFixture(true);
  assert.equal(corp.draw(), true, "the flight is drawn at the rally (a watcher is in the system)");
  assert.equal(corp.mover.materialized, true);
  world.poll();
  const hulls = hullsOf(world, corp, A);
  assert.equal(hulls.squad.length, 1, "the squad hull exists");
  assert.equal(hulls.total, 1, `one hull per pilot, got flown=${hulls.flown} squad=${hulls.squad}`);
  assert.equal(corp.mover.materialized, false, "the flown hull was taken over (no loss, not a death)");
});

test("G1 combat: while the squad holds the member the flight is not drawn again; after the squad lets go it may draw again", () => {
  const { world, corp } = combatFixture(true);
  corp.draw();
  world.poll();
  assert.equal(corp.draw(), false, "a repeated draw is refused while the squad holds the member");
  assert.equal(hullsOf(world, corp, A).total, 1);
  assert.equal(corp.flights.status().corpHulls.total, 0, "the corp hull counter is exact (nothing drawn)");
  // Nobody holds the member any more (the squad's state forgets it): the flight is drawn as before.
  world.squads.standDown(world.op);
  assert.equal(world.squads.holds(A), false, "the squad no longer holds the member");
  assert.equal(corp.draw(), true, "the squad let the member go: the flight is drawn as before");
});

test("G1 combat: nothing flown on grid -> the squad spawn is unchanged (the take is a no-op)", () => {
  const { world, corp } = combatFixture(true);
  world.poll();
  assert.equal(hullsOf(world, corp, A).total, 1);
  assert.equal(corp.flights.status().corpHulls.total, 0);
});

// ---- mining squads (mining op) ----

function miningFixture(wired, { failSpawn = false } = {}) {
  const entities = new Map([[BELT, { itemID: BELT, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 } }]]);
  entities.set(50, { itemID: 50, kind: "ship", position: { x: 0, y: 0, z: 0 } });
  const scene = { systemID: SYSTEM, sessions: new Map([[1, {}]]), dynamicEntities: entities, getEntityByID: (id) => entities.get(Number(id)) || null };
  let nextEntity = 9_000_001;
  // F2: like the real spawn, a member with a takeover pose stands at it (no warp-in); the others start at the origin and warp.
  const warps = [];
  const miningOps = {
    destroyManagedMiningFleetsByOwner() { for (const [id] of [...entities]) if (id >= 9_000_001) entities.delete(id); },
    spawnManagedIndustrialMiningCrew(sceneArg, options) {
      if (failSpawn) return { success: false, errorMsg: "SPAWN_FAILED" };
      const memberBindings = options.roster.map((m) => {
        const entityID = nextEntity++;
        const pose = options.takeoverPoses && options.takeoverPoses.get(Number(m.memberID));
        entities.set(entityID, { itemID: entityID, kind: "ship", position: pose ? { ...pose.position } : { x: 0, y: 0, z: 0 } });
        if (!pose) warps.push(entityID);
        return { memberID: m.memberID, entityID, role: m.role };
      });
      return { success: true, data: { fleetRecord: { fleetID: 77 }, memberBindings } };
    },
    setManagedCrewShipOrders: () => ({ success: true, data: { entityIDs: [], skippedIDs: [] } }),
  };
  let corp = null;
  const called = [];
  const squads = createOpSquads({
    ladders: {
      isAvailable: () => true,
      listHullDoctrines: () => [{ doctrine: { doctrineID: "venture_v1", shipTypeID: VENTURE, hullName: "Venture", role: "miner", modules: [], charges: [] }, careerRole: "miner" }],
    },
    miningOps,
    getScene: (systemID) => (systemID === SYSTEM ? scene : null),
    registry: { registerRuntimeNpcRowSource: () => ({ success: true }) },
    physicalBudget: { reserve: () => ({ success: true }), release: () => {} },
    getCorporationRecord: () => ({ allianceID: 0, ceoID: 1 }),
    ops: { listCalledOps: () => called, creditLiveOre: () => ({ success: true }), markLost: () => ({ success: true }) },
    npc: { issueManualOrder: () => {} },
    setRepeating: () => 1, clearRepeating: () => {},
    now: () => 1_000_000,
    ...(wired ? { flownHull: {
      take: (id) => (corp ? corp.flights.takeHull(id) : false),
      entityID: (id) => (corp ? corp.flights.hullEntityID(id) : 0),
      handBack: (id, pose) => (corp ? corp.flights.handBack(id, pose) : false),
    } } : {}),
  });
  corp = corpFlightsOn(entities, A, wired ? { heldOnGrid: (id) => squads.holds?.(id) === true } : {});
  const op = {
    opID: OP_ID, corporationID: CORP, type: "mining", status: "running",
    staging: { solarSystemID: SYSTEM, beltID: BELT },
    squads: { miner: { squadID: "miner", order: { kind: "mine", beltID: BELT } } },
    attendees: { [A]: { characterID: A, name: "Ana", shipTypeID: VENTURE, state: "staged", squadID: "miner" } },
  };
  called.push(op);
  return { squads, corp, op, entities, warps };
}

test("G1 mining: the flown hull is at the belt when the squad spawns the member -> ONE hull for the pilot (red on dev: 2)", () => {
  const { squads, corp, op, entities } = miningFixture(true);
  assert.equal(corp.draw(), true, "the flight is drawn at the belt (a watcher is in the system)");
  squads.poll();
  const squadHulls = squads.describe(op).ships.filter((ship) => ship.characterID === A);
  assert.equal(squadHulls.length, 1, "the squad hull exists");
  const flown = (corp.mover.entityIDs || []).filter((id) => entities.has(id));
  assert.equal(flown.length + squadHulls.length, 1, `one hull per pilot, got flown=${flown} squad=${squadHulls.length}`);
  assert.equal(corp.draw(), false, "not drawn again while the squad holds the member");
  assert.equal(corp.flights.status().corpHulls.total, 0);
});

test("G1 production wiring: squads get flownHull + combat takeFlownHull, the flight runtime gets heldOnGrid (a unit dep production never wires proves nothing)", () => {
  const dir = path.join(__dirname, "..", "src", "_secondary", "playerCorporations");
  const wiring = fs.readFileSync(path.join(dir, "wiring.js"), "utf8");
  assert.match(wiring, /flownHull:\s*\{\s*take:[\s\S]{0,200}flightsView\(\)\.takeHull\(characterID\)/, "flownHull wired to the flight's takeHull");
  assert.match(wiring, /createCombat:\s*\(\{\s*profileFor,\s*flightSkills,\s*takeFlownHull\s*\}\)/, "combat gets takeFlownHull");
  assert.match(wiring, /\n\s*takeFlownHull,\s*\n/, "takeFlownHull is passed on to createCombatSquads");
  assert.match(wiring, /heldOnGrid:\s*\(characterID\)\s*=>[\s\S]{0,160}squads\.holds\(characterID\)/, "heldOnGrid reads squads.holds");
  const flightsWiring = fs.readFileSync(path.join(dir, "playerCorpFlightsWiring.js"), "utf8");
  assert.match(flightsWiring, /heldOnGrid:\s*d\.heldOnGrid/, "the runtime hands heldOnGrid to createCorpFlights");
  const composition = fs.readFileSync(path.join(dir, "playerCorpFlightComposition.js"), "utf8");
  assert.match(composition, /takeHull:\s*\(characterID\)/, "the composition's flightsView exposes takeHull");
});

// ---- pt1-rally round 2 F2: real takeover (spawn AT the flown hull's pose, no warp-in, hand the pose back) ----

test("F2 mining: the squad hull is spawned AT the flown hull's position and gets NO warp-in (red on 53c432656: origin + warp)", () => {
  const { squads, corp, op, entities, warps } = miningFixture(true);
  corp.draw();
  const flownID = corp.mover.entityIDs[0];
  const flownPos = { ...entities.get(flownID).position };
  squads.poll();
  const ship = squads.describe(op).ships.find((x) => x.characterID === A);
  assert.ok(ship, "the squad hull exists");
  assert.deepEqual(entities.get(ship.entityID).position, flownPos, "same position as the flown hull");
  assert.equal(warps.length, 0, "no second warp-in for the taken-over member");
  assert.equal(entities.has(flownID), false, "the flown hull is gone (taken)");
});

test("F2 mining: a member with no flown hull on grid still warps in as before (the unchanged path)", () => {
  const { squads, op, warps } = miningFixture(true);
  squads.poll();
  assert.equal(squads.describe(op).ships.filter((x) => x.characterID === A).length, 1);
  assert.equal(warps.length, 1, "no flown hull -> the normal warp-in");
});

test("F2 mining: a refused spawn leaves the flown hull on grid (taken only AFTER the spawn; no flicker)", () => {
  const { squads, corp, entities } = miningFixture(true, { failSpawn: true });
  corp.draw();
  const flownID = corp.mover.entityIDs[0];
  squads.poll();
  assert.equal(entities.has(flownID), true, "the flown hull is still there");
  assert.equal(corp.mover.materialized, true);
});

test("F2 mining: on stand-down the flight redraws where the squad hull stood (pose handed back, not the old anchor)", () => {
  const { squads, corp, op, entities } = miningFixture(true);
  corp.draw();
  squads.poll();
  const ship = squads.describe(op).ships.find((x) => x.characterID === A);
  entities.get(ship.entityID).position = { x: 700, y: 800, z: 900 };   // the squad hull moved while mining
  assert.equal(squads.standDown(op).success, true);
  assert.deepEqual(corp.mover.missionJourney.holdingOrigin.position, { x: 700, y: 800, z: 900 });
  assert.equal(squads.holds(A), false);
  assert.equal(corp.draw(), true, "the flight is drawn again");
});

test("F4: a wing mover is never taken (it would despawn the whole wing)", () => {
  const { corp } = miningFixture(true);
  corp.draw();
  corp.mover.members = [{ characterID: A }, { characterID: A + 1 }];
  assert.equal(corp.flights.takeHull(A), false);
  assert.equal(corp.flights.hullEntityID(A), 0);
  assert.equal(corp.mover.materialized, true);
});

test("F2 production wiring: flownHull gets entityID + handBack; the composition exposes them; mining reads takeoverPoses", () => {
  const dir = path.join(__dirname, "..", "src");
  const wiring = fs.readFileSync(path.join(dir, "_secondary", "playerCorporations", "wiring.js"), "utf8");
  assert.match(wiring, /entityID:\s*\(characterID\)[\s\S]{0,160}flightsView\(\)\.hullEntityID\(characterID\)/);
  assert.match(wiring, /handBack:\s*\(characterID, pose\)[\s\S]{0,160}flightsView\(\)\.handBack\(characterID, pose\)/);
  const composition = fs.readFileSync(path.join(dir, "_secondary", "playerCorporations", "playerCorpFlightComposition.js"), "utf8");
  assert.match(composition, /hullEntityID:\s*\(characterID\)/);
  assert.match(composition, /handBack:\s*\(characterID, pose\)/);
  const mining = fs.readFileSync(path.join(dir, "services", "mining", "miningNpcOperations.js"), "utf8");
  assert.match(mining, /options\.takeoverPoses\.get\(Number\(member\.memberID\)\)/);
  const squads = fs.readFileSync(path.join(dir, "_secondary", "playerCorporations", "playerCorpOpSquads.js"), "utf8");
  assert.match(squads, /\n\s*takeoverPoses,\n/);
});
