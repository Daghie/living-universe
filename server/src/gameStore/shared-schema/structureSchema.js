// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { object, vector, components } = require("./inventorySpaceSchema");
const { conditionNode } = require("./itemConditionSchema");
const { inventoryChangeNode, inventorySnapshotNode } = require("./inventorySchema");
const { killmailItemSnapshotNode } = require("./killmailSchema");
const { splitManifestRoots } = require("./luSplitManifest");

const structureExtension = {
  table: "structure_state_documents",
  values: "structure_state_values",
  view: "structureStateDocumentJson",
  filetimeMembers: [
    "campaignStartTime", "changeTime", "claimTime", "completedAtTime", "destroyedNotificationDeliveredAtTime",
    "lastUpdatedScoreTime", "preparedAtTime", "vulnerableEndTime", "vulnerableStartTime",
  ],
};
const structureSnapshot = { table: "structure_record_snapshots", view: "structureRecordSnapshotJson" };
const structureID = ["structureID", "structure_id", "int"];
const typeID = ["typeID", "type_id", "int"];
const systemID = ["solarSystemID", "solar_system_id", "int"];
const ownerCorpID = ["ownerCorpID", "owner_corporation_id", "int"];
const allianceID = ["allianceID", "alliance_id", "int"];
const generation = ["generation", "generation", "text"];
const state = ["state", "state", "text"];

const wallClockMetadata = [["generatedAt", "generated_at_iso", "text"], ["lastUpdatedAt", "updated_at_iso", "text"]];

function structureRecordSnapshotNode(table) {
  return { table, fragment: structureSnapshot };
}

function structureOpenObject(property, table, fields, children) {
  const child = object(property, table, fields, children);
  child.node.extensions = structureExtension;
  return child;
}

function structureVariant(property, table) {
  return { property, kind: "object", node: { table, fragment: structureExtension } };
}

function structureRecordNode(table) {
  return {
    table, extensions: structureExtension,
    fields: [
      structureID, typeID, systemID, ownerCorpID, allianceID,
      ["ownerID", "owner_id", "int"], ["name", "name", "text"],
      ["itemName", "item_name", "text"], ["description", "description", "text"],
      ["moonID", "moon_id", "int"], ["constellationID", "constellation_id", "int"], ["regionID", "region_id", "int"],
      ["radius", "radius_m", "real"], ["structureFamily", "family", "text"], ["structureSize", "size", "text"],
      ["state", "state_id", "int"], ["stateStartedAt", "state_started_at_ms", "int"], ["stateEndsAt", "state_ends_at_ms", "int"],
      ["deployStartedAt", "deployment_started_at_ms", "int"], ["deployEndsAt", "deployment_ends_at_ms", "int"],
      ["timerPausedAt", "timer_paused_at_ms", "int"], ["upkeepState", "upkeep_state_id", "int"],
      ["hasQuantumCore", "has_quantum_core", "bool"], ["quantumCoreItemTypeID", "quantum_core_type_id", "int"],
      ["reinforceWeekday", "reinforcement_weekday", "int"], ["reinforceHour", "reinforcement_hour", "int"],
      ["nextReinforceWeekday", "next_reinforcement_weekday", "int"], ["nextReinforceHour", "next_reinforcement_hour", "int"],
      ["nextReinforceApply", "reinforcement_schedule_applies_at_ms", "int"], ["fuelExpiresAt", "fuel_expires_at_ms", "int"],
      ["profileID", "profile_id", "int"], ["assetSafetyMode", "asset_safety_mode", "text"],
      ["destroyedAt", "destroyed_at_ms", "int"], ["selfDestructAt", "self_destruct_at_ms", "int"],
      ["selfDestructGeneration", "self_destruct_generation", "text"], ["unanchoring", "unanchors_at_ms", "int"],
      ["abandonAt", "abandons_at_ms", "int"], ["abandonmentWarningAbandonAt", "warned_abandons_at_ms", "int"],
      ["lowFuelAlertAt", "low_fuel_alert_at_ms", "int"], ["liquidOzoneQty", "liquid_ozone_quantity", "int"],
      ["shieldCapacity", "shield_capacity", "real"], ["armorHP", "armor_hp", "real"], ["hullHP", "hull_hp", "real"],
      ["capacitorCapacity", "capacitor_capacity", "real"], ["maxTargetRange", "max_target_range_m", "real"],
      ["maxLockedTargets", "max_locked_targets", "real"], ["tetheringRange", "tether_range_m", "real"],
      ["tetherRepairEffectMode", "tether_repair_effect_mode", "text"], ["damageCap", "damage_cap", "real"],
      ["dockable", "dockable", "bool"], ["published", "published", "bool"],
    ],
    children: [
      vector("position", `${table}_positions`), components("rotation", `${table}_rotation`),
      scalarCollection("serviceStates", `${table}_services`, "state_id", "map"),
      scalarCollection("wars", `${table}_wars`, "war_id"),
      scalarCollection("abandonmentWarningRecipients", `${table}_abandonment_notices`, "recipient_key", "array", "text"),
      object("accessProfile", `${table}_access`, [["docking", "docking_policy", "text"], ["tethering", "tethering_policy", "text"]]),
      { property: "conditionState", kind: "object", node: conditionNode(`${table}_condition`) },
      structureOpenObject("moonMiningBinding", `${table}_moon_binding`, [
        structureID, systemID, ["schemaVersion", "format_version", "int"], ["authority", "authority", "text"],
        ["moonID", "moon_id", "int"], ["beaconID", "beacon_id", "int"], ["datasetVersion", "dataset_version", "text"],
        ["mode", "mode", "text"],
      ]),
      object("jumpBridgeCapacitor", `${table}_bridge_capacitor`, [
        ["chargeGJ", "charge_gj", "real"], ["atMs", "sampled_at_ms", "int"], ["etag", "etag", "int"],
      ], [{
        property: "receipts", kind: "array", node: {
          table: `${table}_bridge_receipts`,
          fields: [["operationID", "operation_id", "text"], ["costGJ", "cost_gj", "real"], state],
        },
      }]),
      {
        property: "deliveryFuelReceipts", kind: "array", node: {
          table: `${table}_fuel_receipts`, fields: [
            ["idempotencyKey", "idempotency_key", "text"], ["quantity", "quantity", "int"], ["completedAtMs", "completed_at_ms", "int"],
          ],
        },
      },
      structureOpenObject("devFlags", `${table}_flags`, [
        ["structureDeployment", "was_deployed", "bool"], ["structureDeploymentSourceItemID", "deployment_source_item_id", "int"],
        ["sovereigntyMirror", "is_sovereignty_mirror", "bool"], ["timerScale", "timer_scale", "real"],
        ["underAttackNotifiedStageStartedAt", "attack_notified_stage_started_at_ms", "int"],
        ["underAttackNotificationActiveUntilMs", "attack_notice_until_ms", "int"],
      ], [structureOpenObject("flexFuelState", `${table}_flex_fuel`, [
        ["serviceModuleTypeID", "service_module_type_id", "int"], ["hourlyAmount", "hourly_quantity", "int"],
        ["fuelGroupID", "fuel_group_id", "int"], ["nextCycleAt", "next_cycle_at_ms", "int"],
        ["cynoJamActivatesAt", "cyno_jam_activates_at_ms", "int"],
      ])]),
    ],
  };
}

function dropChildren(prefix) {
  return [
    scalarCollection("movedItemIDs", `${prefix}_moved_items`, "item_id"),
    object("quantumCore", `${prefix}_quantum_core`, [["dropped", "dropped", "bool"], typeID, ["name", "name", "text"]]),
  ];
}

function destructionInventoryChanges(property, prefix) {
  const { table, fields } = inventoryChangeNode(prefix);
  const snapshots = {
    property: "snapshots", kind: "array",
    node: {
      table: `${prefix}_snapshot_roles`,
      fields: [["role", "snapshot_role", "text"]],
      constraints: [
        "UNIQUE (parent_id, snapshot_role)",
        "CHECK (snapshot_role IS NOT NULL AND snapshot_role IN ('item', 'previousData', 'previousState'))",
      ],
      children: [{ property: "snapshot", kind: "object", node: inventorySnapshotNode(`${prefix}_snapshots`) }],
    },
  };
  return {
    property, kind: "array", node: { table, fields, children: [snapshots] },
    // One reference to the shared inventory snapshot projection covers all
    // three images. This bounds SQLite's expansion when both change lists load.
    fromLegacy: doc => `json_set(json_remove(${doc}, '$.item', '$.previousData', '$.previousState'),
      '$.snapshots', json((SELECT json_group_array(
        json_object('role', snapshot_entry.key, 'snapshot', json((${doc}) -> snapshot_entry.fullkey)) ORDER BY snapshot_entry.id)
        FROM json_each(${doc}) AS snapshot_entry WHERE snapshot_entry.key IN ('item', 'previousData', 'previousState'))))`,
    toLegacy: doc => `(WITH restored(document) AS MATERIALIZED (SELECT ${doc})
      SELECT json_group_object(property, json(value)) FROM (
        SELECT entry.key AS property, restored.document -> entry.fullkey AS value
          FROM restored CROSS JOIN json_each(restored.document) AS entry WHERE entry.key <> 'snapshots'
        UNION ALL
        SELECT entry.value ->> '$.role', entry.value -> '$.snapshot'
          FROM restored CROSS JOIN json_each(restored.document, '$.snapshots') AS entry
      ))`,
  };
}

function destructionLoot() {
  return object("loot", "structure_self_destruct_loot", [], [
    object("wreck", "structure_self_destruct_wreck", [["itemID", "item_id", "int"], typeID], dropChildren("structure_wreck")),
    { property: "containers", kind: "array", node: {
      table: "structure_self_destruct_containers", fields: [["containerID", "container_id", "int"]],
      children: dropChildren("structure_loot_container"),
    } },
    object("lootOutcome", "structure_self_destruct_loot_outcome", [], [
      { property: "items", kind: "array", node: killmailItemSnapshotNode("structure_loot_killmail_items") },
      destructionInventoryChanges("movedChanges", "structure_loot_move"),
      destructionInventoryChanges("destroyChanges", "structure_loot_destroy"),
      { property: "assetSafetyItems", kind: "array", node: killmailItemSnapshotNode("structure_loot_asset_safety_items") },
    ]),
    scalarCollection("stagedCorporationOfficeItemIDs", "structure_loot_staged_office_items", "item_id"),
    { property: "corporationOffices", kind: "array", node: {
      table: "structure_loot_corporation_offices", extensions: structureExtension,
      fields: [["officeID", "office_id", "int"], ["corporationID", "corporation_id", "int"], ["stationID", "station_id", "int"]],
    } },
    scalarCollection("spawnItemIDs", "structure_loot_spawn_items", "item_id"),
  ]);
}

function selfDestructRecords() {
  return { property: "structureSelfDestructs", kind: "map", node: {
    table: "structure_self_destruct_operations",
    fields: [
      structureID, typeID, systemID, ownerCorpID, allianceID, generation, state, ["sceneKey", "scene_key", "text"],
      ["characterID", "character_id", "int"], ["startedAtMs", "started_at_ms", "int"], ["expiresAtMs", "expires_at_ms", "real"],
      ["resolvedAtMs", "resolved_at_ms", "int"], ["reason", "reason", "text"], ["lastError", "last_error", "text"],
    ],
    children: [
      { property: "structure", kind: "object", node: structureRecordSnapshotNode("structure_self_destruct_source") },
      destructionLoot(),
      structureOpenObject("sovereignLoss", "structure_self_destruct_sovereignty_loss", [
        structureID, systemID, typeID, ownerCorpID, allianceID, generation, state,
        ["canonical", "was_canonical", "bool"], ["dropLocationID", "drop_location_id", "int"], ["completedAtMs", "completed_at_ms", "int"],
      ], [
        structureVariant("structure", "structure_loss_sovereign_structure"),
        structureVariant("hubRecord", "structure_loss_hub"),
        structureVariant("beforeBySystemID", "structure_loss_systems_before"),
        structureVariant("drop", "structure_loss_drop"),
      ]),
    ],
  } };
}

function structuresSchema() {
  const records = structureRecordNode("structure_records");
  records.constraints = ["UNIQUE (structure_id)"];
  return typedStateDocumentSchema(structureExtension) +
    nestedRecordSchema(structureSnapshot.view, [{ when: "1", node: structureRecordNode(structureSnapshot.table) }]) +
    nestedRecordSchema("structures", [
      // LU seam: rootSplitStorage manifest row `_splitStorage` (luSplitManifest.js), carried as a typed document.
      ...splitManifestRoots(structureExtension, "structure_split_manifest"), {
      when: "NEW.key = '_meta'",
      node: {
        table: "structure_index_metadata",
        fields: [["nextStructureID", "next_structure_id", "int"], ...wallClockMetadata],
        children: [selfDestructRecords()],
      },
    }, {
      when: "NEW.key = 'structures'", valueProperty: "structures",
      node: { table: "structure_collection", fields: [], children: [{ property: "structures", kind: "array", node: records }] },
    }]) +
    "CREATE INDEX structure_records_by_system ON structure_records(solar_system_id, destroyed_at_ms);";
}

module.exports = { structuresSchema, structureRecordSnapshotNode, structureOpenObject, wallClockMetadata };
