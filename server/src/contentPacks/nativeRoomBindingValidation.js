"use strict";

const assert = require("node:assert/strict");
const ROOM_POLICY_FIELDS = ["stage", "initialState"];
const GATE_POLICY_FIELDS = ["destinationRoomID", "destinationRoomKey", "destinationInference", "initialState"];

function validateNativeRoomLayout(layout, target, label) {
  assert.deepEqual(layout.nativeProjection, { version: 1, roomPolicyFieldsExcluded: ROOM_POLICY_FIELDS,
    gatePolicyFieldsExcluded: GATE_POLICY_FIELDS, policyAuthority: "retained_pack_authoring" }, `${label} native policy boundary differs`);
  for (const room of [...layout.rooms, layout.entryRoom]) for (const field of ROOM_POLICY_FIELDS)
    assert.equal(Object.hasOwn(room, field), false, `${label} native room caches ${field}`);
  assert.equal(layout.gates.length, target.connectionCount, `${label} native gate coverage differs`);
  const connections = layout.dungeon.connections || [];
  assert.equal(Array.isArray(connections), true, `${label} raw connections are not an array`);
  assert.equal(layout.gates.length, connections.length, `${label} raw gate coverage differs`);
  const objects = new Map(layout.objects.map(row => [row.objectID, row]));
  const connectionIndexes = new Set();
  for (const gate of layout.gates) {
    for (const field of GATE_POLICY_FIELDS) assert.equal(Object.hasOwn(gate, field), false, `${label} native gate caches ${field}`);
    assert.equal(connectionIndexes.has(gate.sourceConnectionIndex), false, `${label} duplicate native gate connection`);
    connectionIndexes.add(gate.sourceConnectionIndex);
    const raw = connections[gate.sourceConnectionIndex], object = objects.get(gate.objectID);
    assert.deepEqual(gate.sourceFields, raw, `${label} gate source connection differs`);
    assert.equal(gate.objectID, raw.fromObjectID, `${label} gate source identity differs`);
    assert.equal(gate.typeID, object?.typeID, `${label} gate object type differs`);
    assert.equal(gate.roomID, object?.roomID, `${label} gate object room differs`);
    assert.deepEqual(gate.allowedShipRaces, raw.allowedShipRaces || null, `${label} gate race restriction differs`);
    for (const [idField, listField] of [["allowedShipsList", "allowedShipsTypeList"], ["disallowedFittedTypesList", "disallowedFittedTypeList"]]) {
      assert.equal(gate[idField], Number(raw[idField]) || null, `${label} gate type-list restriction differs`);
      const list = gate[listField];
      if (!gate[idField]) { assert.equal(list, null); continue; }
      assert.equal(list?.resolved, true, `${label} gate type list is unresolved`);
      assert.equal(list.typeListID, gate[idField], `${label} gate type-list identity differs`);
      assert.equal(list.sourceFields?._key, gate[idField], `${label} gate type-list source identity differs`);
      for (const field of ["includedTypeIDs", "includedGroupIDs", "includedCategoryIDs", "excludedTypeIDs", "excludedGroupIDs", "excludedCategoryIDs"])
        assert.deepEqual(list[field], list.sourceFields[field] || [], `${label} resolved gate restriction differs from its source`);
    }
  }
}

function validateRetainedGateRouting(result, layout, label) {
  const gates = result.siteSceneProfile?.gateProfiles, ids = new Set(layout.rooms.map(row => row.roomID));
  assert.deepEqual(gates?.map(row => row.objectID).sort((a, b) => a - b), layout.gates.map(row => row.objectID).sort((a, b) => a - b),
    `${label} retained gate coverage differs`);
  for (const gate of gates) {
    assert.equal(ids.has(gate.destinationRoomID), true, `${label} retained gate route has no native destination room`);
    assert.equal(gate.destinationRoomKey, `room:${gate.destinationRoomID}`, `${label} retained gate destination key differs`);
  }
}

function retainedContainerIDs(result) {
  const rows = result.clientDungeonContent?.containerObjects;
  assert.equal(Array.isArray(rows), true, "Room content has no retained container selection");
  return new Set(rows.map(row => row.objectID));
}

// Selection and hacking rules belong to retained authoring. Selected objects'
// identity and geometry still come from the same native record as scenery.
function validateRetainedContainers(result, layout, label, allowedGroups) {
  const c = result.clientDungeonContent, p = result.populationHints;
  const selected = retainedContainerIDs(result), objects = new Map(layout.objects.map(row => [row.objectID, row]));
  const sameIDs = (rows, ids, description) => {
    assert.equal(Array.isArray(rows), true, `${label} ${description} is not an array`);
    assert.deepEqual(rows.map(row => row.objectID).sort((a, b) => a - b), [...ids].sort((a, b) => a - b),
      `${label} ${description} coverage differs`);
  };
  sameIDs(c.containerObjects, selected, "selected containers");
  sameIDs(p.containers, selected, "population containers");
  for (const row of c.containerObjects) {
    const native = objects.get(row.objectID);
    assert.ok(native && allowedGroups.includes(native.groupID), `${label} selected object is not a native container`);
    const classified = c.objects.find(object => object.objectID === row.objectID);
    for (const copy of [row, classified]) {
      assert.equal(copy?.role, "container", `${label} selected container role differs`);
      for (const field of ["typeID", "roomID", "roomKey", "sourceFields", "sourcePosition", "position", "rotation"])
        assert.deepEqual(copy[field], native[field], `${label} container ${field} differs from native data`);
    }
    const population = p.containers.find(object => object.objectID === row.objectID);
    for (const field of ["typeID", "roomID", "roomKey", "sourcePosition"])
      assert.deepEqual(population[field], native[field], `${label} population container ${field} differs`);
    assert.equal(population.dunObjectID, native.objectID, `${label} population container identity differs`);
    assert.deepEqual(population.positionOffset, Object.fromEntries(["x", "y", "z"].map((axis, i) => [axis, native.position[i]])),
      `${label} population container position differs`);
    assert.deepEqual(population.dunRotation, native.rotation, `${label} population container rotation differs`);
  }
  const scenery = layout.objects.filter(row => ["environment", "structure"].includes(row.role) && !selected.has(row.objectID));
  sameIDs(result.siteSceneProfile?.structureProfiles, scenery.map(row => row.objectID), "retained scenery");
  for (const row of result.siteSceneProfile.structureProfiles) {
    const native = objects.get(row.objectID);
    assert.equal(row.typeID, native.typeID, `${label} scenery type differs`);
    assert.equal(row.roomKey, native.roomKey, `${label} scenery room differs`);
  }
}

module.exports = { validateNativeRoomLayout, validateRetainedGateRouting, retainedContainerIDs, validateRetainedContainers };
