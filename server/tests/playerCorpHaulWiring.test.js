"use strict";

require("./helpers/testEnv")();

// b34 hauling in view, slice 3: the engine side of the haul presence (anchors from
// static gates and stations, profile rows, spawn and order calls). Fakes only.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

const { GATE_STANDOFF_METERS, buildHaulHulls } = require(path.join(__dirname, "..", "src", "_secondary", "playerCorporations", "playerCorpHaulWiring"));

const A = 30000001;
const B = 30000002;
const C = 30000003;
const CORP = 98000001;

function world() {
  const gates = {
    [A]: [{ itemID: 1, destinationSolarSystemID: B, position: { x: 100, y: 0, z: 0 } }],
    [B]: [{ itemID: 2, destinationSolarSystemID: A, position: { x: 200, y: 0, z: 0 } }, { itemID: 3, destinationSolarSystemID: C, position: { x: 300, y: 0, z: 0 } }],
    [C]: [{ itemID: 4, destinationSolarSystemID: B, position: { x: 400, y: 0, z: 0 } }],
  };
  const stations = { [A]: [{ stationID: 11, position: { x: 10, y: 0, z: 0 } }], [C]: [{ stationID: 13, position: { x: 40, y: 0, z: 0 } }] };
  return {
    getStargatesForSystem: (id) => gates[id] || [],
    getStationsForSystem: (id) => stations[id] || [],
  };
}

function make({ registry = true, alliance = 0, allianceThrows = false } = {}) {
  const rows = [];
  const warns = [];
  const calls = { spawn: [], order: [], destroy: [] };
  const entities = new Map();
  const npc = {
    spawnNpcBatchInSystem: (systemID, options) => {
      calls.spawn.push([systemID, options]);
      const id = 777;
      entities.set(id, { itemID: id });
      return { success: true, data: { spawnedEntityIDs: [id] } };
    },
    issueManualOrder: (entityID, order) => { calls.order.push([entityID, order]); return { success: true }; },
    destroyNpcControllerByEntityID: (entityID) => { calls.destroy.push(entityID); entities.delete(entityID); return { success: true }; },
  };
  const scene = { getEntityByID: (id) => entities.get(id) || null };
  const built = buildHaulHulls({
    engine: { worldData: world() },
    core: registry ? { npcCatalogRegistry: { registerRuntimeNpcRowSource: (source) => { rows.push(source); return { success: true }; } } } : null,
    npc,
    getScene: (systemID) => (systemID === A ? scene : null),
    getCorporationRecord: (corporationID) => {
      if (allianceThrows) throw new Error("store unavailable");
      return corporationID === CORP ? { allianceID: alliance } : null;
    },
    typeName: (typeID) => `Type ${typeID}`,
    log: { warn(message) { warns.push(message); } },
  });
  return { built, rows, calls, entities, scene, warns };
}

test("anchors: origin leaves the station for the gate to the next system, a via system runs gate to gate, the last one gate to station", () => {
  const { built } = make();
  const origin = built.anchorsFor(A, { role: "origin", previousSystemID: 0, nextSystemID: B });
  assert.deepEqual([origin.from.x, origin.to.x], [10, 100 - GATE_STANDOFF_METERS]);
  const via = built.anchorsFor(B, { role: "via", previousSystemID: A, nextSystemID: C });
  assert.deepEqual([via.from.x, via.to.x], [200 + GATE_STANDOFF_METERS, 300 - GATE_STANDOFF_METERS]);
  const dest = built.anchorsFor(C, { role: "dest", previousSystemID: B, nextSystemID: 0 });
  assert.deepEqual([dest.from.x, dest.to.x], [400 + GATE_STANDOFF_METERS, 40]);
  assert.equal(built.anchorsFor(B, { role: "via", previousSystemID: C + 5, nextSystemID: C }), null, "no gate to a system it is not joined to: nothing drawn");
  assert.equal(built.anchorsFor(B, { role: "origin", previousSystemID: 0, nextSystemID: C }), null, "no station in that system: nothing drawn");
});

test("spawn registers one profile per hull type (no modules, unarmed) and spawns one transient hull for the member's corp", () => {
  const { built, rows, calls } = make();
  const request = { systemID: A, scene: null, characterID: 2129000001, corporationID: CORP, hullTypeID: 648, name: "Hauler Han", key: "courier:1", position: { x: 5, y: 0, z: 0 } };
  request.scene = { getEntityByID: (id) => ({ itemID: id }) };
  const entityID = built.hulls.spawn(request);
  assert.equal(entityID, 777);
  assert.equal(calls.spawn.length, 1);
  const [systemID, options] = calls.spawn[0];
  assert.equal(systemID, A);
  assert.deepEqual([options.amount, options.transient, options.corporationIDOverride, options.slimNameOverride], [1, true, CORP, "Hauler Han"]);
  assert.deepEqual(options.position, { x: 5, y: 0, z: 0 });
  assert.equal(options.operatorKind, "player_corp_haul");
  const rowsNow = rows[rows.length - 1].getRows("npcProfiles");
  assert.equal(rowsNow.filter((row) => row.shipTypeID === 648).length, 1);
  assert.deepEqual(rows[rows.length - 1].getRows("npcLoadouts")[0].modules, [], "no modules");
  built.hulls.spawn({ ...request, key: "courier:2" });
  assert.equal(rows[rows.length - 1].getRows("npcProfiles").length, 1, "the same hull type reuses its profile");
});

test("a hull is owned by the member, with the corp, its alliance read at spawn, no NPC bounty and the member bound as its pilot", () => {
  const { built, calls, scene } = make({ alliance: 99000002 });
  const request = { systemID: A, scene, characterID: 90000001, corporationID: CORP, hullTypeID: 648, name: "Hauler Han", key: "courier:1", position: { x: 5, y: 0, z: 0 } };
  const entityID = built.hulls.spawn(request);
  const options = calls.spawn[0][1];
  assert.equal(options.ownerIDOverride, 90000001);
  assert.equal(options.corporationIDOverride, CORP);
  assert.equal(options.allianceIDOverride, 99000002, "the corp's alliance, no longer always 0");
  assert.equal(options.bountyOverride, 0);
  assert.equal(Object.hasOwn(options, "characterID"), false);
  const hull = scene.getEntityByID(entityID);
  assert.equal(hull.npcPilotCharacterID, 90000001, "no longer pilotless");
  assert.deepEqual(hull.lootRightsActingFor, { characterID: 90000001, corporationID: CORP });
  assert.equal(hull.characterID, undefined);
  assert.equal(hull.pilotCharacterID, undefined);
  // Two members of one corp: the same corp and alliance, each their own owner.
  built.hulls.spawn({ ...request, characterID: 90000002, key: "courier:2" });
  const second = calls.spawn[1][1];
  assert.deepEqual([second.corporationIDOverride, second.allianceIDOverride], [options.corporationIDOverride, options.allianceIDOverride]);
  assert.equal(second.ownerIDOverride, 90000002);
});

test("a corp record that cannot be read still draws the hull, without an alliance, and warns once per corp", () => {
  const { built, calls, scene, warns } = make({ allianceThrows: true });
  const request = { systemID: A, scene, characterID: 90000001, corporationID: CORP, hullTypeID: 648, name: "Hauler Han", key: "courier:1", position: { x: 5, y: 0, z: 0 } };
  assert.equal(built.hulls.spawn(request), 777, "the hull is still drawn");
  assert.equal(calls.spawn[0][1].allianceIDOverride, 0, "no alliance, as before");
  assert.equal(warns.length, 1);
  assert.match(warns[0], /HaulPresence/);
  assert.match(warns[0], /alliance of corp 98000001 not read/);
  assert.match(warns[0], /store unavailable/, "the error is in the line");
  built.hulls.spawn({ ...request, characterID: 90000002, key: "courier:2" });
  assert.equal(warns.length, 1, "one warn per corp");
});

test("goto, warpOff, remove and exists go to the npc engine with the right order", () => {
  const { built, calls } = make();
  built.hulls.goto(9, { x: 1, y: 2, z: 3 });
  built.hulls.warpOff(9);
  built.hulls.remove(A, 9);
  assert.deepEqual(calls.order, [[9, { type: "goto", gotoPoint: { x: 1, y: 2, z: 3 } }], [9, { type: "warpOff" }]]);
  assert.deepEqual(calls.destroy, [9]);
  assert.equal(built.hulls.exists(A, 777), false);
  assert.equal(built.hulls.exists(B, 777), false, "a system with no loaded scene has no hull");
});

test("without the npc catalog registry there is no on-grid hauling (virtual as before)", () => {
  assert.equal(make({ registry: false }).built, null);
});
