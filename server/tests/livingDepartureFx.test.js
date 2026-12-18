"use strict";

// Owner, 28 Oct 2026 (bundle 14, Utopia/Litom gate): LU ships that jump a gate or dock "simply
// vanish". A player on grid must see the stock departure first: effects.JumpOut on the gate for
// a jump (the payload stargateJump.js sends observers for a player), the ship turning in to the
// station for a dock; the ball leaves afterwards. The [NpcDestruction] line names the real
// reason instead of the default "combat". A real scene and a recording observer session, as in
// npcWarpPresentation.test.js.
//
// 261028: visibility is Grid bubble membership and every Destiny update rides a tick's batch
// (doPostTick), so the observer is a session of the scene that has had its SetState
// (markGridBubbleStateSent) and the cases tick the scene, then read what its client was sent.

require("./helpers/testEnv")();
const test = require("node:test");
const assert = require("node:assert/strict");
const world = require("./helpers/referenceData").linkWorldData();
const skip = world.available ? false : world.reason;

const SYSTEM = 30000142;
const NOW = 1_800_000_000_000;

function fixture(t, { phase, at }) {
  const space = require("../src/space/runtime");
  const livingWorld = require("./helpers/livingWorld");
  const registry = require("../src/space/npc/npcRegistry");
  const logger = require("../src/utils/logger");
  const { createLivingUniverseRuntime } = require("../src/space/npc/ambientTraffic/livingUniverseRuntime");
  const { createLivingDepartures } = require("../src/_secondary/livingDepartures");
  const { inspectPackagedActionPayload } = require("../src/space/destiny/batching/packagedAction");
  t.mock.method(Date, "now", () => NOW);
  const lines = [];
  t.mock.method(logger, "info", line => { lines.push(String(line)); });
  const scene = space.ensureScene(SYSTEM);
  const gate = scene.staticEntities.find(e => e.kind === "stargate");
  const station = scene.staticEntities.find(e => e.kind === "station");
  assert.ok(gate && station, "Jita has a stargate and a station");
  const anchor = at === "gate" ? gate : station;
  const position = { x: anchor.position.x + (Number(anchor.radius) || 0) + 2_000, y: anchor.position.y, z: anchor.position.z };
  const entity = {
    itemID: 990100009101, typeID: 24688, groupID: 27, categoryID: 6,
    kind: "ship", nativeNpc: true, systemID: SYSTEM, livingUniverseActorID: "departing-pilot",
    mode: "STOP", position: { ...position },
    velocity: { x: 0, y: 0, z: 0 }, direction: { x: 0, y: 1, z: 0 },
    targetPoint: { ...position }, targetEntityID: 0,
    speedFraction: 0, maxVelocity: 120, mass: 100000000,
    agility: 0.1, inertia: 0.1, alignTime: 13.86, warpSpeedAU: 3,
    radius: 100, movementSerial: 1, movementEpoch: 1,
    lockedTargets: new Map(), pendingTargetLocks: new Map(),
    targetedBy: new Set(), activeModuleEffects: new Map(),
    moduleReactivationLocks: new Map(),
  };
  const observer = { ...entity, itemID: entity.itemID + 1, nativeNpc: false,
    position: { ...position, x: position.x + 5_000 }, lockedTargets: new Map(),
    pendingTargetLocks: new Map(), targetedBy: new Set(), activeModuleEffects: new Map() };
  // The client's end: every DoDestinyUpdate the observer was sent, flattened (a bubble batch
  // carries a PackagedAction for entered balls).
  const notifications = [];
  const session = { clientID: 3361, socket: { destroyed: false },
    sendNotification(...args) { notifications.push(args); },
    _space: { initialStateSent: true, systemID: SYSTEM, shipID: observer.itemID } };
  const flatten = (payload, stamp, out, depth = 0) => {
    if (!Array.isArray(payload)) return;
    const name = Buffer.isBuffer(payload[0]) ? payload[0].toString("utf8") : String(payload[0]);
    const packaged = name === "PackagedAction" && depth < 4 ? inspectPackagedActionPayload(payload) : null;
    if (packaged) {
      for (const [innerStamp, inner] of packaged.actions) flatten(inner, innerStamp, out, depth + 1);
      return;
    }
    out.push({ stamp, name, args: payload[1] });
  };
  const readSent = () => {
    const out = [];
    for (const [name, , tuple] of notifications) {
      if (name !== "DoDestinyUpdate") continue;
      const list = Array.isArray(tuple) && tuple[0] && tuple[0].items;
      for (const item of Array.isArray(list) ? list : []) flatten(item[1], item[0], out);
    }
    return out;
  };
  scene.spawnDynamicEntity(entity, { broadcast: false });
  scene.spawnDynamicEntity(observer, { broadcast: false });
  scene.sessions.set(session.clientID, session);
  // What its SetState would do: the client knows its Grid bubble.
  scene.markGridBubbleStateSent(session);
  // A scene's first tick is Evolve only and sends nothing; later ones run the Destiny tick
  // that applies queued actions and sends the batches.
  const tick = (count = 2) => {
    for (let i = 0; i < count; i += 1) {
      scene.tick((Number(scene.lastWallclockTickAt) || scene.getCurrentWallclockMs()) + 1000);
    }
  };
  tick();
  notifications.length = 0;
  const timers = [];
  const departures = createLivingDepartures({ schedule: (fn, ms) => timers.push({ fn, ms }) });
  const universe = createLivingUniverseRuntime({ spaceRuntime: space, livingDepartures: departures });
  const actor = livingWorld.actor("departing-pilot", { currentSystemID: SYSTEM, liveEntityID: entity.itemID });
  const nextID = Number(gate.destinationSolarSystemID);
  const flight = livingWorld.flight("departing-flight", [actor], {
    currentSystemID: SYSTEM, phase, currentNodeIndex: 0, direction: 1,
    materialized: true, entityIDs: [entity.itemID], leadEntityID: entity.itemID,
    nextTransitionAtMs: NOW - 1 });
  livingWorld.installUniverse({ runtime: universe, actors: [actor], flights: [flight], nowMs: NOW });
  const route = { routeID: "departure-route", kind: "network", systemIDs: [SYSTEM, nextID],
    endpointStationIDs: [station.itemID, station.itemID],
    edges: [{ sourceSystemID: SYSTEM, destinationSystemID: nextID, sourceGateID: gate.itemID }] };
  universe._testing.setRouteDefinitionsForTest([route]);
  registry.registerController({ entityID: entity.itemID, systemID: SYSTEM,
    runtimeKind: "nativeAmbient", behaviorOverrides: {}, nextThinkAtMs: NOW });
  // A case that builds more than one fixture cleans each up itself: the ids are shared.
  const cleanup = () => {
    registry.unregisterController(entity.itemID);
    scene.forgetGridBubbleObserver(session);
    scene.sessions.delete(session.clientID);
    for (const id of [entity.itemID, observer.itemID]) {
      if (scene.dynamicEntities.has(id)) scene.removeDynamicEntity(id,
        { broadcast: false, persistSpaceState: false, capsuleerRemoval: "handoff" });
    }
  };
  t.after(cleanup);
  const releaseAll = () => { for (const timer of timers.splice(0)) timer.fn(); };
  const indexOf = (name, pick = () => true) => readSent().findIndex(u => u.name === name && pick(u));
  const text = value => JSON.stringify(value, (_key, v) => typeof v === "bigint" ? String(v) : v);
  const removedIndex = () => indexOf("RemoveBalls", u => text(u.args).includes(String(entity.itemID)));
  return { space, scene, universe, route, flight, entity, gate, station, get sent() { return readSent(); },
    lines, timers, releaseAll, indexOf, removedIndex, tick, cleanup, text };
}

const reasonOf = (lines, id) => (lines.find(line => line.startsWith(`[NpcDestruction] npc=${id} `) &&
  line.includes("state=destroyed")) || "").match(/reason=(\S+)/)?.[1] || null;

test("an LU gate jump plays effects.JumpOut on its gate to the grid before the ball goes", { skip }, t => {
  const f = fixture(t, { phase: "gate_dwell", at: "gate" });
  f.universe.machines.tickPhysical(f.space, f.route, f.flight, NOW);
  f.tick();
  assert.equal(f.flight.materialized, false, "the flight itself has left at once");
  const fx = f.indexOf("OnSpecialFX", u => f.text(u.args).includes("effects.JumpOut"));
  assert.ok(fx >= 0, `the observer receives JumpOut: ${f.sent.map(u => u.name).join(",")}`);
  const args = f.sent[fx].args;
  assert.equal(Number(args[0]), f.entity.itemID, "on the departing ship");
  assert.ok(f.text(args).includes(String(f.gate.itemID)), "aimed at its gate");
  assert.equal(f.removedIndex(), -1, "the ball is still there while the effect plays");
  assert.equal(f.scene.dynamicEntities.get(f.entity.itemID), f.entity);
  assert.equal(f.entity.destroyed, true, "already out of combat and saves");
  assert.deepEqual(f.timers.map(timer => timer.ms), [3000]);
  assert.equal(reasonOf(f.lines, f.entity.itemID), "gateJump");
  f.releaseAll();
  f.tick();
  assert.equal(f.scene.dynamicEntities.has(f.entity.itemID), false, "then the ball goes");
  assert.ok(f.removedIndex() > fx, "RemoveBalls follows the JumpOut");
});

test("an LU dock turns the ship in to the station before the ball goes", { skip }, t => {
  const f = fixture(t, { phase: "station_dwell", at: "station" });
  f.universe.machines.tickPhysical(f.space, f.route, f.flight, NOW);
  f.tick();
  assert.equal(f.flight.materialized, false);
  assert.equal(f.entity.mode, "GOTO", "the ship heads in");
  const toStation = { x: f.station.position.x - f.entity.position.x };
  assert.ok(Math.sign(f.entity.targetPoint.x - f.entity.position.x) === Math.sign(toStation.x) || toStation.x === 0,
    "towards the station");
  const go = f.indexOf("GotoPoint", u => Number(u.args?.[0]) === f.entity.itemID);
  assert.ok(go >= 0, `the observer receives the turn-in: ${f.sent.map(u => u.name).join(",")}`);
  assert.equal(f.removedIndex(), -1);
  assert.equal(f.scene.dynamicEntities.get(f.entity.itemID), f.entity);
  assert.deepEqual(f.timers.map(timer => timer.ms), [4000]);
  assert.equal(reasonOf(f.lines, f.entity.itemID), "dock");
  f.releaseAll();
  f.tick();
  assert.equal(f.scene.dynamicEntities.has(f.entity.itemID), false);
  assert.ok(f.removedIndex() > go, "RemoveBalls follows the turn-in");
});

test("other LU removals name their reason, play nothing and leave at once", { skip }, t => {
  for (const [removal, reason] of [[undefined, "cleanup"], [{ reason: "virtualize" }, "virtualize"]]) {
    const f = fixture(t, { phase: "gate_dwell", at: "gate" });
    f.universe.machines.cleanupPhysicalFlight(f.flight, removal);
    f.tick();
    assert.equal(reasonOf(f.lines, f.entity.itemID), reason);
    assert.equal(f.indexOf("OnSpecialFX"), -1);
    assert.equal(f.timers.length, 0);
    assert.equal(f.scene.dynamicEntities.has(f.entity.itemID), false);
    f.cleanup();
    t.mock.restoreAll();
  }
});

// Owner, 29 Oct 2026 (bundle 15, Litom): a real LU hull carries livingUniverseActorID, so the
// timed removal without capsuleerRemoval "handoff" went through the capsuleer hand-over again,
// failed silently and left every departed ship on grid as a ghost.
test("a held LU hull with its actor id is removed and RemoveBalls reaches the observer", { skip }, t => {
  for (const [phase, at] of [["gate_dwell", "gate"], ["station_dwell", "station"]]) {
    const f = fixture(t, { phase, at });
    f.universe.machines.tickPhysical(f.space, f.route, f.flight, NOW);
    assert.equal(f.scene.dynamicEntities.get(f.entity.itemID), f.entity, "held first");
    assert.equal(f.timers.length, 1);
    assert.ok(f.timers[0].ms <= 5000, "removal scheduled within 5 s");
    f.releaseAll();
    f.tick();
    assert.equal(f.scene.dynamicEntities.has(f.entity.itemID), false, `${phase}: the ghost is gone`);
    assert.ok(f.removedIndex() >= 0, `${phase}: the observer receives RemoveBalls`);
    f.cleanup();
    t.mock.restoreAll();
  }
});

test("many departures at once all leave the grid", { skip }, t => {
  const { createLivingDepartures } = require("../src/_secondary/livingDepartures");
  const f = fixture(t, { phase: "gate_dwell", at: "gate" });
  const timers = [];
  const departures = createLivingDepartures({ schedule: (fn, ms) => timers.push({ fn, ms }) });
  const ids = [];
  for (let i = 0; i < 12; i += 1) {
    const hull = { ...f.entity, itemID: 990100009200 + i, position: { ...f.entity.position },
      lockedTargets: new Map(), pendingTargetLocks: new Map(), targetedBy: new Set(),
      activeModuleEffects: new Map(), moduleReactivationLocks: new Map(), destroyed: true };
    f.scene.spawnDynamicEntity(hull, { broadcast: false });
    ids.push(hull.itemID);
  }
  const hulls = ids.map(id => f.scene.dynamicEntities.get(id));
  assert.equal(departures.begin(f.scene, hulls, "gateJump", f.gate), 12);
  for (const timer of timers.splice(0)) timer.fn();
  for (const id of ids) assert.equal(f.scene.dynamicEntities.has(id), false, `${id} removed`);
  assert.equal(departures.heldCount(), 0);
});
