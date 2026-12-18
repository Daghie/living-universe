// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { inventoryChangeNode, inventorySnapshotNode } = require("./inventorySchema");
const { object } = require("./inventorySpaceSchema");
const { structureRecordSnapshotNode, structureOpenObject, wallClockMetadata } = require("./structureSchema");

const itemID = ["itemID", "item_id", "int"];
const wrapID = ["assetWrapID", "wrap_id", "int"];
const ownerID = ["ownerID", "owner_id", "int"];
const typeID = ["typeID", "type_id", "int"];
const locationID = ["locationID", "location_id", "int"];
const flags = ["flagID", "flag_id", "int"];
const solarSystemID = ["solarSystemID", "solar_system_id", "int"];
const destination = [["destinationID", "destination_id", "int"], ["destinationKind", "destination_kind", "text"]];
const legStatus = ["status", "status", "text"];
const idempotency = ["idempotencyKey", "idempotency_key", "text"];
const quantity = ["quantity", "quantity", "int"];

function savedItem(property, table) {
  return { property, kind: "object", node: inventorySnapshotNode(table) };
}

function custodyLegs(property, table, collection = false) {
  return { property, kind: "array", node: {
    table,
    fields: [itemID, legStatus, idempotency, ...(collection ? [["destinationFlagID", "destination_flag_id", "int"]] : [])],
    children: [savedItem("sourceItem", `${table}_sources`)],
  } };
}

function assetSafetyDelivery() {
  return object("deliverySaga", "asset_safety_deliveries", [
    ...destination, legStatus, ["deliveredAtMs", "delivered_at_ms", "int"],
    ["autoMove", "automatic_move", "bool"], ["deliveryMode", "delivery_mode", "text"],
  ], [custodyLegs("itemLegs", "asset_safety_delivery_legs")]);
}

function recoveryLegs() {
  return { property: "itemLegs", kind: "array", node: {
    table: "asset_safety_recovery_legs",
    // The exact serialized tree is compared to a newly read fingerprint when
    // resuming or compensating a custody move.
    fields: [legStatus, quantity, ["rollbackStatus", "rollback_status", "text"], ["treeFingerprint", "tree_fingerprint", "text"]],
    children: [
      savedItem("sourceItem", "asset_safety_recovery_leg_sources"),
      savedItem("movedItem", "asset_safety_recovery_leg_moved"),
      object("destination", "asset_safety_recovery_leg_destinations", [ownerID, locationID, flags]),
      { property: "sourcePath", kind: "array", node: {
        table: "asset_safety_recovery_container_path", tuple: true,
        fields: [itemID, typeID, ownerID, locationID, flags, ["singleton", "singleton_code", "int"], quantity],
      } },
      { property: "changes", kind: "array", node: inventoryChangeNode("asset_safety_recovery_forward") },
      { property: "rollbackChanges", kind: "array", node: inventoryChangeNode("asset_safety_recovery_rollback") },
    ],
  } };
}

function assetSafetyRecovery() {
  return structureOpenObject("recoverySaga", "asset_safety_recoveries", [
    wrapID, legStatus, ["schemaVersion", "format_version", "int"], ["actorID", "actor_character_id", "int"],
    ["sourceLocationID", "source_location_id", "int"], ["sourceOwnerID", "source_owner_id", "int"],
    ["operationKey", "operation_key", "text"], ["generation", "generation", "int"],
    ["debitStatus", "debit_status", "text"], ["debitAttempted", "debit_attempted", "bool"], ["refundStatus", "refund_status", "text"],
    ["amount", "fee_cents", "cents"], ["value", "estimated_isk_value", "real"], ["rate", "fee_rate", "real"],
    ["priceAuthority", "price_authority", "text"], ["failure", "failure_reason", "text"],
    ["requestedFlag", "requested_flag_id", "int"], ["explicitFlagProvided", "explicit_flag", "bool"],
  ], [
    object("payer", "asset_safety_recovery_payers", [["kind", "owner_kind", "text"], ownerID, ["accountKey", "wallet_division", "int"]]),
    savedItem("wrapItem", "asset_safety_recovery_wrap_items"),
    structureOpenObject("boundContext", "asset_safety_recovery_inventory_context", [
      ["inventoryID", "inventory_id", "int"], ["kind", "inventory_kind", "text"], ownerID, locationID, flags,
    ]),
    recoveryLegs(),
  ]);
}

function structureAssetSafetySchema() {
  return nestedRecordSchema("structureAssetSafety", [{
    when: "NEW.key = '_meta'",
    node: { table: "asset_safety_metadata", fields: [["nextWrapID", "next_wrap_id", "int"], ...wallClockMetadata] },
  }, {
    when: "NEW.key = 'wraps'", valueProperty: "wraps",
    node: { table: "asset_safety_collection", fields: [], children: [{
      property: "wraps", kind: "array", node: {
        table: "asset_safety_packages",
        constraints: ["UNIQUE (wrap_id)"],
        fields: [
          wrapID, ownerID, solarSystemID, ...destination,
          ["ownerKind", "owner_kind", "text"], ["sourceStructureID", "source_structure_id", "int"],
          ["structureTypeID", "legacy_structure_type_id", "int"], ["wrapTypeID", "wrap_type_id", "int"],
          ["wrapName", "wrap_name", "text"], ["lifecycleKey", "lifecycle_key", "text"],
          ["createdAt", "created_at_ms", "int"], ["ejectTimeMs", "ejected_at_ms", "int"], ["ejectTime", "legacy_ejected_at_ms", "int"],
          ["daysUntilCanDeliverConst", "release_delay_days", "int"], ["daysUntilAutoMoveConst", "automatic_move_delay_days", "int"],
          ["nearestNPCStationInfoSource", "fallback_station_authority", "text"],
          ["deliveredAt", "delivered_at_ms", "int"], ["autoMovedAt", "auto_moved_at_ms", "int"],
          ["deliveryNotificationStatus", "delivery_notice_status", "text"], ["collectionState", "collection_state", "text"],
          ["collectionNotificationStatus", "collection_notice_status", "text"],
          ["assetSafetyDisabled", "asset_safety_disabled", "bool"],
          ["corporationDivisionVersion", "corporation_division_version", "int"], ["nextRecoveryGeneration", "next_recovery_generation", "int"],
        ],
        children: [
          scalarCollection("itemIDs", "asset_safety_package_items", "item_id"),
          object("nearestNPCStationInfo", "asset_safety_fallback_stations", [
            itemID, typeID, solarSystemID, ["itemName", "name", "text"],
            ["stationID", "legacy_station_id", "int"], ["stationTypeID", "legacy_type_id", "int"], ["stationName", "legacy_name", "text"],
          ]),
          { property: "sourceStructureSnapshot", kind: "object", node: structureRecordSnapshotNode("asset_safety_source_structures") },
          custodyLegs("collectionLegs", "asset_safety_collection_legs", true),
          assetSafetyDelivery(),
          assetSafetyRecovery(),
        ],
      },
    }] },
  }]) + `
CREATE INDEX asset_safety_packages_by_owner ON asset_safety_packages(owner_kind, owner_id, delivered_at_ms);
CREATE INDEX asset_safety_recoveries_by_status ON asset_safety_recoveries(status, wrap_id);
`;
}

module.exports = { structureAssetSafetySchema };
