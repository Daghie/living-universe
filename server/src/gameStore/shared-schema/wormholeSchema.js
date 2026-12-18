// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, groupedRecordRoots } = require("./nestedRecordSql");
const { vector } = require("./inventorySpaceSchema");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");

// LU seam (port 261126.2, R23 scope ruling): LU pairs carry five Family Estate keys (managedSlotKey, estateConnectionRole,
// persistent, unlimitedMass, unrestrictedShipMass; wormholeRuntimeState.js normalizePair). Stock refuses unknown
// keys; the node `extensions` fragment keeps them losslessly and projects them back flat. One json extension, one line.
const pairExtension = { table: "wormhole_state_documents", values: "wormhole_state_values", view: "wormholeStateDocumentJson" };

const endpoints = { table: "wormhole_endpoints", view: "wormholeEndpointJson" };
const system = ["systemID", "system_id", "int"];
const slotKey = ["slotKey", "slot_key", "text"];

function scalarRoot(key, table, column) {
  return {
    when: `NEW.key = '${key}'`, valueProperty: key,
    node: { table, fields: [[key, column, "int"]] },
  };
}

function endpointNode() {
  const position = vector("position", "wormhole_endpoint_positions");
  const direction = vector("direction", "wormhole_endpoint_directions");
  position.node.preserveOrder = true;
  direction.node.preserveOrder = true;
  return {
    table: endpoints.table, preserveOrder: true, constraints: ["UNIQUE (endpoint_id)"],
    fields: [
      ["endpointID", "endpoint_id", "int"], system, ["typeID", "type_id", "int"],
      ["targetID", "scanner_target_id", "text"], ["code", "type_code", "text"], ["typeName", "type_name", "text"],
      ["discovered", "is_discovered", "bool"], ["visibilityState", "visibility", "text"],
      ["wormholeClassID", "wormhole_class_id", "int"], ["nebulaID", "nebula_id", "int"],
      ["radius", "radius_m", "real"], ["graphicID", "graphic_id", "int"], slotKey,
    ],
    children: [position, direction],
  };
}

function pairNode() {
  return {
    table: "wormhole_pairs", preserveOrder: true, extensions: pairExtension,
    fields: [
      ["pairID", "pair_id", "int"], ["kind", "kind", "text"], ["randomProfileKey", "random_profile_key", "text"],
      ["state", "state", "text"], ["createdAtMs", "created_at_ms", "int"], ["expiresAtMs", "expires_at_ms", "int"],
      ["collapseAtMs", "collapsed_at_ms", "int"], ["collapseReason", "collapse_reason", "text"],
      ["totalMass", "total_mass", "int"], ["remainingMass", "remaining_mass", "int"],
      ["massRegeneration", "mass_regeneration", "int"], ["massRegenRemainder", "mass_regeneration_remainder", "real"],
      ["maxJumpMass", "max_jump_mass", "int"], ["lifetimeMinutes", "lifetime_minutes", "int"],
      ["lastMassStateAtMs", "last_mass_state_at_ms", "int"], ["lastPassiveRevealCheckAtMs", "last_reveal_check_at_ms", "int"],
      ["staticSlotKey", "static_slot_key", "text"],
    ],
    children: [
      { property: "source", kind: "object", node: { table: "wormhole_source_links", fragment: endpoints } },
      { property: "destination", kind: "object", node: { table: "wormhole_destination_links", fragment: endpoints } },
    ],
  };
}

function polarizationRoots() {
  return numericGroupRoots("polarizationByCharacter", "character_id", {
    table: "wormhole_polarization_characters",
    fields: [],
    children: [{ property: "endpoints", kind: "map", node: {
      table: "wormhole_polarization",
      fields: [["endAtMs", "ends_at_ms", "int"], ["durationSeconds", "duration_seconds", "int"]],
      constraints: [
        "endpoint_id INTEGER GENERATED ALWAYS AS (CAST(member_key AS INTEGER)) STORED",
        "CHECK (endpoint_id BETWEEN 1 AND 9007199254740991 AND member_key = CAST(endpoint_id AS TEXT))",
      ],
    } }],
  }, "endpoints");
}

function wormholeSchema() {
  return typedStateDocumentSchema(pairExtension) +
    nestedRecordSchema(endpoints.view, [{ when: "1", node: endpointNode() }]) +
    nestedRecordSchema("wormholeRuntimeState", [
      scalarRoot("version", "wormhole_format", "format_version"),
      scalarRoot("nextPairSequence", "wormhole_pair_allocator", "next_pair_id"),
      scalarRoot("nextEndpointSequence", "wormhole_endpoint_allocator", "next_endpoint_sequence"),
      scalarRoot("universeSeededAtMs", "wormhole_universe_seed", "seeded_at_ms"),
      ...numericGroupRoots("pairsByID", "pair_key", pairNode()),
      ...groupedRecordRoots("staticSlotsByKey", {
        table: "wormhole_static_slots",
        fields: [
          slotKey, system, ["generation", "generation", "int"], ["activePairID", "active_pair_id", "int"],
          ["nextRespawnAtMs", "next_respawn_at_ms", "int"],
        ],
      }),
      ...polarizationRoots(),
    ]) + `
CREATE INDEX wormhole_endpoints_by_system ON wormhole_endpoints(system_id, visibility, scanner_target_id);
CREATE INDEX wormhole_pairs_by_expiration ON wormhole_pairs(state, expires_at_ms);
CREATE INDEX wormhole_static_slots_by_respawn ON wormhole_static_slots(system_id, next_respawn_at_ms);
CREATE VIEW wormhole_pair_endpoints AS
  SELECT pair.pair_key AS pair_id, endpoint.endpoint_id, 'source' AS side
  FROM wormhole_pairs AS pair JOIN wormhole_source_links AS link ON link.parent_id = pair.row_id
  JOIN wormhole_endpoints AS endpoint ON endpoint.legacy_key = link.snapshot_key
  UNION ALL
  SELECT pair.pair_key AS pair_id, endpoint.endpoint_id, 'destination' AS side
  FROM wormhole_pairs AS pair JOIN wormhole_destination_links AS link ON link.parent_id = pair.row_id
  JOIN wormhole_endpoints AS endpoint ON endpoint.legacy_key = link.snapshot_key;
`;
}

module.exports = { wormholeSchema };
