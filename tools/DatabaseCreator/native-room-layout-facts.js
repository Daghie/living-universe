"use strict";

const assert = require("node:assert/strict");
const ROOM_POLICY_FIELDS = ["stage", "initialState"];
const GATE_POLICY_FIELDS = ["destinationRoomID", "destinationRoomKey", "destinationInference", "initialState"];
const omit = (row, fields) => Object.fromEntries(Object.entries(row).filter(([key]) => !fields.includes(key)));

function nativeRoomLayoutFacts(layout) {
  for (const gate of layout.gates) {
    for (const [idField, resolvedField] of [["allowedShipsList", "allowedShipsTypeList"], ["disallowedFittedTypesList", "disallowedFittedTypeList"]])
      if (Number(gate[idField]) > 0) assert.ok(gate[resolvedField]?.resolved === true && gate[resolvedField].typeListID === gate[idField],
        `Gate ${gate.objectID} requires matching client typelist ${gate[idField]}; regenerate matching client records and run CreateDatabase.bat /force`);
  }
  // The generic analysis IR assigns room order/state and gate routes. They
  // are not client facts. Runtime choices stay in retained pack authoring.
  return { ...layout,
    rooms: layout.rooms.map(room => omit(room, ROOM_POLICY_FIELDS)),
    entryRoom: omit(layout.entryRoom, ROOM_POLICY_FIELDS),
    gates: layout.gates.map(gate => omit(gate, GATE_POLICY_FIELDS)),
    unsupportedSemantics: layout.unsupportedSemantics.map(row => row.kind === "gate_destination_unavailable"
      ? { ...row, detail: "Client connections carry gate identities and restrictions without destinations; routing stays in retained server authoring." }
      : row),
    nativeProjection: { version: 1, roomPolicyFieldsExcluded: [...ROOM_POLICY_FIELDS],
      gatePolicyFieldsExcluded: [...GATE_POLICY_FIELDS], policyAuthority: "retained_pack_authoring" },
  };
}

module.exports = nativeRoomLayoutFacts;
