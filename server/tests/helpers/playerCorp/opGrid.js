"use strict";

// A combat op on a fake grid: the real squads, the real CEO control and LU's
// real fleet supervisor, with luFleetCore's escape stood in (escapeCore).

const { createCombatSquads } = require("../../../src/_secondary/playerCorporations/playerCorpCombatSquads");
const { loadSupervisor } = require("./supervisor");
const { escapeFor, fakeCore } = require("./escapeCore");

const CORP = 98000001;
const SYSTEM = 30000142;
const OP_ID = `${CORP}-1`;
const A = 90000011;
const B = 90000012;
const C = 90000013;
const FOE = 900;

function grid({ core = fakeCore(), settings = {}, escape = undefined, log = null, extraDeps = {} } = {}) {
  const entities = new Map();
  const controllers = new Map();
  const put = (itemID, position, extra = {}) => {
    entities.set(itemID, { itemID, kind: "ship", position: { ...position }, radius: 50, velocity: { x: 0, y: 0, z: 0 }, maxVelocity: 300, ...extra });
  };
  put(50, { x: 0, y: 0, z: 0 }); // the watching player
  put(FOE, { x: 30_000, y: 0, z: 0 }, { typeID: 17, itemName: "Pirate" });
  controllers.set(FOE, { operatorKind: "rat", manualOrder: null });
  const scene = {
    sessions: new Map([[1, { _space: { shipID: 50 } }]]),
    getEntityByID: (id) => entities.get(Number(id)) || null,
    dynamicEntities: entities,
  };
  const writes = [];
  const destroyed = [];
  const warps = [];
  let nextID = 100;
  const npc = {
    spawnNpcBatchInSystem: (systemID, request) => {
      const id = (nextID += 1);
      put(id, request.position);
      controllers.set(id, { manualOrder: null, behaviorOverrides: null, operatorKind: "player_corp_op" });
      return { success: true, data: { spawnedEntityIDs: [id] } };
    },
    getControllerByEntityID: (id) => controllers.get(Number(id)) || null,
    setBehaviorOverrides: (id, overrides) => {
      writes.push({ id, overrides });
      const controller = controllers.get(id);
      if (controller) controller.behaviorOverrides = { ...overrides };
      return { success: true };
    },
    setControllerAnchor: () => ({ success: true }),
    clearManualOrder: (id) => {
      const controller = controllers.get(id);
      if (controller) controller.manualOrder = null;
      return { success: true };
    },
    issueManualOrder: (id, order) => {
      const controller = controllers.get(id);
      if (controller) controller.manualOrder = order;
      return { success: true };
    },
    wakeNpcController: () => {},
    pauseNpcController: (id) => { const controller = controllers.get(id); if (controller) controller.controllerPaused = true; },
    activateNpcController: (id) => { const controller = controllers.get(id); if (controller) controller.controllerPaused = false; },
    destroyNpcControllerByEntityID: (id) => {
      destroyed.push(id);
      entities.delete(id);
    },
  };
  const fc = loadSupervisor(npc).external;
  const calls = { notes: [], sentHome: [], lost: [] };
  let squads = null;
  const op = {
    opID: OP_ID, corporationID: CORP, type: "fleet", status: "running",
    staging: { solarSystemID: SYSTEM }, target: { kind: "hold" },
    squads: { dps: { squadID: "dps", order: { kind: "engage" } } },
    attendees: {
      [A]: { characterID: A, name: "Ana", shipTypeID: 603, state: "staged", squadID: "dps" },
      [B]: { characterID: B, name: "Bo", shipTypeID: 603, state: "staged", squadID: "dps" },
      [C]: { characterID: C, name: "Cy", shipTypeID: 603, state: "staged", squadID: "dps" },
    },
  };
  const ops = {
    creditLiveCombat: () => ({ success: true }),
    markLostLive: (corporationID, opID, characterID) => { calls.lost.push(characterID); return { success: true }; },
    noteEscape: (corporationID, opID, characterID, options) => { calls.notes.push({ characterID, options }); return { success: true }; },
    sendHomeFromGrid: (corporationID, opID, characterIDs, options) => {
      calls.sentHome.push({ characterIDs, options });
      return squads.leave(op, characterIDs);
    },
  };
  let clock = 1_000_000;
  const world = { refuseWarps: false };
  squads = createCombatSquads({
    getScene: () => scene,
    npc,
    fc,
    profileFor: () => ({ profileID: "p" }),
    isPirateNpc: (entity) => entity.itemID === FOE,
    escape: escape === undefined ? escapeFor(core, settings) : escape,
    ops,
    warp: (entityID, point) => {
      warps.push({ entityID, point });
      if (world.refuseWarps) return { success: false };
      const entity = entities.get(entityID);
      if (entity) entity.mode = "WARP";
      return { success: true };
    },
    celestials: () => [{ itemID: 40000001, position: { x: 50_000_000_000, y: 0, z: 0 }, radius: 1000 }],
    now: () => clock,
    setRepeating: () => 1,
    clearRepeating: () => {},
    log,
    ...extraDeps,
  });
  Object.assign(world, {
    core, scene, entities, controllers, writes, destroyed, warps, calls, op, squads, fc, ops,
    hullOf: (characterID) => squads.describe(op).ships.find((ship) => ship.characterID === characterID).entityID,
    poll: () => { clock += 5000; squads.pollOne(op, clock); },
    tick: (times = 1) => { for (let i = 0; i < times; i += 1) { clock += 1500; squads.tick(); } },
    land: (entityID, position) => {
      const entity = entities.get(entityID);
      entity.mode = "STOP";
      entity.position = { ...position };
    },
    advance: (ms) => { clock += ms; },
    // Polls another op on the same grid (a second op, its own hulls).
    pollOp: (other) => { clock += 5000; squads.pollOne(other, clock); },
  });
  return world;
}

function engaged(world) {
  world.poll();
  world.poll(); // the second poll scans the foes
  world.tick(3);
  return world.squads.describe(world.op);
}

module.exports = { A, B, C, CORP, FOE, OP_ID, SYSTEM, engaged, grid };
