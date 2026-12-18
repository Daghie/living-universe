// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { vector } = require("./inventorySpaceSchema");

function array(property, table, fields) {
  return { property, kind: "array", node: { table, fields } };
}

function values(property, table, column, type = "int", kind = "array") {
  return { property, kind, node: { table, scalar: true, fields: [["value", column, type]] } };
}

function mapTelemetrySchema() {
  return nestedRecordSchema("mapTelemetry", [{
    when: "NEW.key = '_meta'",
    node: { table: "map_telemetry_metadata", fields: [["schemaVersion", "format_version", "int"]] },
  }, ...numericGroupRoots("visitsByCharacterID", "character_key", {
    table: "map_visited_characters",
    fields: [["lastSolarSystemID", "last_solar_system_id", "int"]],
    children: [{ property: "systems", kind: "map", node: {
      table: "map_character_visits",
      fields: [
        ["solarSystemID", "solar_system_id", "int"], ["visits", "visit_count", "int"],
        ["lastDateTime", "last_visit_filetime", "filetimeWithLegacy"], ["lastDateTimeMs", "last_visit_unix_ms", "int"],
      ],
    } }],
  }), ...groupedRecordRoots("livingActivity", {
    // LU seam (port 261126.2): services/map/livingMapActivity.js keeps a 24 h ring at /livingActivity/<slot> =
    // { hour, jumps: [[systemID, n]], kills: [[systemID, n]] }; LU ROW_GROUPS lists it, stock does not.
    table: "map_living_activity_slots",
    fields: [["hour", "hour", "int"], ["jumps", "jumps_json", "json"], ["kills", "kills_json", "json"]],
  }), {
    when: "NEW.key = 'jumpEvents'", valueProperty: "events",
    node: {
      table: "map_jump_history", fields: [],
      children: [array("events", "map_jump_events", [
        ["atMs", "event_unix_ms", "int"], ["atFiletime", "event_filetime", "filetimeWithLegacy"],
        ["characterID", "character_id", "int"], ["shipID", "ship_id", "int"],
        ["fromSolarSystemID", "from_solar_system_id", "int"], ["toSolarSystemID", "to_solar_system_id", "int"],
        ["solarSystemID", "legacy_destination_solar_system_id", "int"], ["kind", "jump_kind", "text"],
        ["sourceID", "source_id", "int"], ["destinationID", "destination_id", "int"],
      ])],
    },
  }]);
}

function moduleGroupingSchema() {
  const [shipCollection, ship] = numericGroupRoots("ships", "ship_key", {
    table: "ship_weapon_bank_state",
    fields: [["changedByCharacterID", "changed_by_character_id", "int"], ["updatedAtMs", "updated_unix_ms", "int"]],
    children: [{ property: "banksByMasterID", kind: "map", node: {
      table: "ship_weapon_banks",
      fields: [["legacyScalar", "legacy_scalar_json", "jsonScalar"]],
      children: [
        values("slaves", "ship_weapon_bank_members", "module_id", "intOrText"),
        values("legacySlaves", "ship_weapon_bank_legacy_members", "module_id", "intOrText", "map"),
      ],
    } }],
  });
  // Old bank maps can use named entries for the same group of slave modules.
  // Keep those keys and the source array/object shape for the legacy reader.
  ship.fromLegacy = (doc) => `CASE WHEN json_type(${doc}, '$.banksByMasterID') = 'object'
    THEN json_set(${doc}, '$.banksByMasterID', json((
      SELECT json_group_object(entry.key, json_object(
        CASE entry.type WHEN 'array' THEN 'slaves' WHEN 'object' THEN 'legacySlaves' ELSE 'legacyScalar' END,
        json(${doc} -> entry.fullkey)))
      FROM json_each(${doc}, '$.banksByMasterID') AS entry
    )))
    ELSE ${doc} END`;
  ship.toLegacy = (doc) => {
    const rowJson = `${ship.node.table}_legacy_rows.${doc}`;
    return `CASE WHEN json_type(${rowJson}, '$.banksByMasterID') = 'object'
      THEN json_set(${rowJson}, '$.banksByMasterID', json((
        SELECT json_group_object(entry.key, json(COALESCE(
          entry.value -> '$.slaves', entry.value -> '$.legacySlaves', entry.value -> '$.legacyScalar')))
        FROM json_each(${rowJson}, '$.banksByMasterID') AS entry
      )))
      ELSE ${rowJson} END`;
  };
  return nestedRecordSchema("moduleGroupingState", [{
    when: "NEW.key = 'meta'",
    node: {
      table: "ship_weapon_bank_metadata",
      fields: [["version", "format_version", "int"], ["description", "description", "text"], ["updatedAt", "updated_at_iso", "text"]],
    },
  }, shipCollection, ship]);
}

function voidSystemLeaseSchema() {
  return nestedRecordSchema("voidSystemLeases", [{
    when: "1",
    node: {
      table: "void_system_leases",
      fields: [
        ["systemID", "solar_system_id", "int"], ["owner", "owner", "text"], ["key", "claim_key", "text"],
        ["reclaimAfterMs", "reclaim_after_ms", "real"], ["claimedAtMs", "claimed_unix_ms", "int"],
      ],
      constraints: [
        "system_key INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE",
        "CHECK (system_key BETWEEN 1 AND 9007199254740991 AND legacy_key = CAST(system_key AS TEXT))",
        "UNIQUE (owner, claim_key)",
      ],
      children: [
        values("characterIDs", "void_system_lease_characters", "character_id"),
        values("seenAtMs", "void_system_lease_last_seen", "seen_unix_ms", "int", "map"),
      ],
    },
  }]);
}

const tombstoneFields = [
  ["schemaVersion", "format_version", "int"], ["idempotencyKey", "idempotency_key", "text"], ["reason", "reason", "text"],
  ["characterID", "character_id", "int"], ["shipID", "ship_id", "int"], ["runID", "run_id", "int"],
  ["traceID", "trace_id", "int"], ["traceItemID", "legacy_trace_item_id", "int"], ["hostLocationID", "host_location_id", "int"],
  ["sourceSolarSystemID", "source_solar_system_id", "int"], ["destinationSolarSystemID", "destination_solar_system_id", "int"],
  ["originResolved", "origin_resolved", "bool"], ["originResolutionReason", "origin_resolution_reason", "text"],
  ["recoveryTargetSource", "recovery_target_source", "text"],
  ["evacuationState", "evacuation_state", "text"], ["failureReason", "failure_reason", "text"],
  ["moveCommittedAtMs", "move_committed_unix_ms", "int"], ["cleanupCompletedAtMs", "cleanup_completed_unix_ms", "int"],
  ["createdAt", "created_unix_ms", "int"], ["completedAt", "completed_unix_ms", "int"], ["expiresAt", "expires_unix_ms", "int"],
];

function abyssalRecoveryTombstoneSchema() {
  const indexes = [["byCharacterID", "character"], ["byShipID", "ship"], ["byHostLocationID", "host"]];
  return nestedRecordSchema("abyssalRecoveryTombstones", indexes.flatMap(([group, kind]) => {
    const table = `abyssal_recovery_by_${kind}`;
    return numericGroupRoots(group, `${kind}_key`, {
      table, fields: tombstoneFields,
      children: [
        vector("returnPosition", `${table}_return_positions`),
        array("originAuthorityAttempts", `${table}_origin_attempts`, [
          ["source", "authority_source", "text"], ["status", "status", "text"], ["systemID", "solar_system_id", "int"],
        ]),
      ],
    });
  }));
}

module.exports = {
  worldActivitySchemas: {
    mapTelemetry: mapTelemetrySchema,
    moduleGroupingState: moduleGroupingSchema,
    voidSystemLeases: voidSystemLeaseSchema,
    abyssalRecoveryTombstones: abyssalRecoveryTombstoneSchema,
  },
};
