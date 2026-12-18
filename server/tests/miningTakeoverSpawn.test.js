"use strict";

require("./helpers/testEnv")();

// pt1-rally round 2 F-A: the REAL spawnManagedIndustrialMiningCrew with takeoverPoses (the stock-file half of F2).
// npcService (the module object the mining file requires) is stubbed at its two edges: spawnNpcBatchInSystem records the
// spawn request, runtime.warpBatchToPoints records warp orders.
//  (a) every member has a takeover pose -> the spawn request carries spawnStateOverrides[0].position == pose, mode STOP,
//      and NO warp is ordered;  (b) a mixed roster -> the warp IS ordered.

const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");

// The profile catalogue needs the published item data (world lane); the roster only needs {profileID, shipTypeID}.
// npcData is patched BEFORE the mining file loads (it destructures getNpcProfile at load).
const npcData = require("../src/space/npc/npcData");
npcData.getNpcProfile = (profileID) => (String(profileID).startsWith("venture_") ? { profileID, shipTypeID: 32880, miningRole: "miner" } : null);
const npcService = require("../src/space/npc");
const mining = require("../src/services/mining/miningNpcOperations");

const SYSTEM = 30000142;
const SHIP = 32880;
const POSE = { position: { x: 1111, y: 2222, z: 3333 }, direction: { x: 0, y: 1, z: 0 } };

function harness() {
  const entities = new Map([[40009001, { itemID: 40009001, kind: "asteroidBelt", position: { x: 0, y: 0, z: 0 }, radius: 1000 }]]);
  const scene = {
    systemID: SYSTEM, sessions: new Map(), dynamicEntities: entities, staticEntities: [],
    getEntityByID: (id) => entities.get(Number(id)) || null,
    getCurrentSimTimeMs: () => 1000,
  };
  const spawns = [];
  const warps = [];
  let next = 8_000_001;
  const saved = { spawn: npcService.spawnNpcBatchInSystem, runtime: npcService.runtime };
  npcService.spawnNpcBatchInSystem = (systemID, request) => {
    spawns.push(request);
    const itemID = next++;
    const entity = { itemID, kind: "ship", typeID: SHIP, position: { x: 0, y: 0, z: 0 }, ownerID: request.ownerIDOverride,
      corporationID: request.corporationIDOverride, allianceID: request.allianceIDOverride || 0, warFactionID: request.warFactionIDOverride || 0,
      nativeNpc: true, nativeNpcOccupied: true, bounty: 0, npcPilotCharacterID: request.ownerIDOverride };
    const entityRecord = { ownerID: entity.ownerID, corporationID: entity.corporationID, allianceID: entity.allianceID, warFactionID: entity.warFactionID,
      nativeNpc: true, nativeNpcOccupied: true, loadoutGoverned: true, bounty: 0 };
    entities.set(itemID, entity);
    return { success: true, data: { selectionID: request.profileQuery, spawned: [{ entity, entityRecord, profile: { profileID: request.profileQuery } }] } };
  };
  npcService.runtime = { ...(saved.runtime || {}), warpBatchToPoints: (points) => { warps.push(points); return { success: true }; } };
  const restore = () => { npcService.spawnNpcBatchInSystem = saved.spawn; npcService.runtime = saved.runtime; };
  return { scene, entities, spawns, warps, restore };
}

const member = (id, index) => ({ memberID: id, index, role: "miner", profileID: `venture_${id}`, shipTypeID: SHIP,
  pilotIdentity: { characterID: id, corporationID: 98000001 } });

function call(h, roster, takeoverPoses) {
  return mining.spawnManagedIndustrialMiningCrew(h.scene, {
    operatorKind: "player_corp_op", operatorID: "98000001-1", fleetKind: "mining", source: "player_corp_op",
    targetShipID: 40009001, centerTarget: h.entities.get(40009001), roster, takeoverPoses,
    departureStationIDs: [], onGridSupport: true,
  });
}

test("F-A (a): every member has a takeover pose -> spawned AT the pose, mode STOP, NO warp ordered", () => {
  const h = harness();
  try {
    const result = call(h, [member(90000011, 0)], new Map([[90000011, POSE]]));
    assert.equal(result.success, true, `the real spawn succeeded (else "no warp" proves nothing): ${JSON.stringify(result && [result.errorMsg, result.data])}`);
    const request = h.spawns[0];
    assert.deepEqual(request.spawnStateOverrides[0].position, POSE.position);
    assert.equal(request.spawnStateOverrides[0].mode, "STOP");
    assert.equal(h.warps.length, 0, "no warp-in for a member that took over a flown hull");
  } finally { h.restore(); }
});

test("F-A (b): a mixed roster (one member without a pose) -> the warp IS ordered", () => {
  const h = harness();
  try {
    const result = call(h, [member(90000011, 0), member(90000012, 1)], new Map([[90000011, POSE]]));
    assert.equal(result.success, true, JSON.stringify([result.errorMsg, result.data]));
    assert.equal(h.spawns.length, 2, `both members spawn: ${JSON.stringify(result && [result.errorMsg, result.data])}`);
    assert.equal(h.warps.length, 1, "a member without a flown hull still warps in");
  } finally { h.restore(); }
});

test("F-A (c): no takeover poses at all -> the normal warp-in (unchanged path)", () => {
  const h = harness();
  try {
    const result = call(h, [member(90000011, 0)], undefined);
    assert.equal(result.success, true, JSON.stringify([result.errorMsg, result.data]));
    assert.equal(h.warps.length, 1, `warp ordered: ${JSON.stringify(result && [result.errorMsg, result.data])}`);
    assert.equal(h.spawns[0].spawnStateOverrides, undefined);
  } finally { h.restore(); }
});
