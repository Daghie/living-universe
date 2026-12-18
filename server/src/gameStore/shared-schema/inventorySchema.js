// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");
const { conditionNode, moduleNode } = require("./itemConditionSchema");
const { inventoryReceiptRoots } = require("./inventoryReceiptSchemas");
const { inventorySpaceNode, object, vector, components } = require("./inventorySpaceSchema");

const DOCKED_CAPACITOR_COLUMN = "docked_capacitor_started_unix_ms";
const STRUCTURE_DAMAGE_BASIS_COLUMN = "structure_damage_basis_hp";
const NULLIFIER_COOLDOWNS_COLUMN = "nullifier_cooldowns_json";
const ISSUED_COMBAT_AMMO_COLUMN = "issued_combat_ammo_json";
const ISSUED_REARM_COLUMN = "issued_rearm_json";

function secureContainer(prefix) {
  return object("secureContainerState", `${prefix}_containers`, [
    ["anchored", "anchored", "bool"], ["anchorState", "anchor_state", "text"],
    ["anchorStartedAtMs", "anchor_started_unix_ms", "int"], ["anchorCompletesAtMs", "anchor_completes_unix_ms", "int"],
    ["password", "legacy_password", "text"], ["generalPassword", "general_password", "text"],
    ["configPassword", "configuration_password", "text"], ["generalPasswordRevision", "general_password_revision", "int"],
    ["configPasswordRevision", "configuration_password_revision", "int"], ["alscConfig", "audit_container_flags", "int"],
    ["nextAuditLogID", "next_audit_log_id", "int"],
  ], [{
    property: "auditLog", kind: "array",
    node: {
      table: `${prefix}_container_audit_log`,
      fields: [
        ["logID", "log_id", "int"], ["inventoryMgrLocationID", "manager_location_id", "int"], ["locationID", "location_id", "int"],
        ["flagID", "flag_id", "int"], ["actionID", "action_id", "int"], ["arg1", "arg1", "int"], ["arg2", "arg2", "int"],
        ["logDate", "log_filetime", "filetimeWithLegacy"], ["actorID", "actor_id", "int"], ["status", "status", "bool"],
      ],
    },
  }]);
}

function inventoryItemNode(table, {
  includeDockedCapacitor = false,
  includeStructureDamageBasis = false,
  includeNullifierCooldowns = false,
} = {}) {
  return {
    table,
    fields: [
      ["itemID", "item_id", "int"], ["typeID", "type_id", "int"], ["ownerID", "owner_id", "int"],
      ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"], ["quantity", "encoded_quantity", "int"],
      ["stacksize", "stack_size", "int"], ["singleton", "singleton_code", "int"], ["groupID", "group_id", "int"],
      ["categoryID", "category_id", "int"], ["customInfo", "custom_info", "text"], ["itemName", "item_name", "text"],
      ["mass", "mass", "real"], ["volume", "volume", "real"], ["capacity", "capacity", "real"], ["radius", "radius", "real"],
      ["shipID", "legacy_ship_id", "int"], ["shipTypeID", "legacy_ship_type_id", "int"], ["shipName", "legacy_ship_name", "text"],
      ["careerBoundCharacterID", "career_bound_character_id", "int"], ["plasticWrapVolume", "plastic_wrap_volume", "real"],
      ["inventoryCustodyRevision", "custody_revision", "int"], ["stackOriginID", "stack_origin_id", "int"],
      ["createdAtMs", "created_unix_ms", "int"], ["expiresAtMs", "expires_unix_ms", "int"], ["launcherID", "launcher_id", "int"],
      ["spaceRadius", "space_radius", "real"], ["clientCustomInfo", "client_custom_info_json", "json"],
    ],
    children: [
      { property: "spaceState", kind: "object", node: inventorySpaceNode(`${table}_space`) },
      { property: "conditionState", kind: "object", node: conditionNode(`${table}_conditions`) },
      { property: "moduleState", kind: "object", node: moduleNode(`${table}_modules`) },
      components("dunRotation", `${table}_rotations`),
      object("skinrApplication", `${table}_skinr`, [
        ["characterID", "character_id", "int"], ["hex", "design_hash", "text"], ["receiptKey", "receipt_key", "text"],
      ]),
      object("shipConfiguration", `${table}_ship_configuration`, [
        ["allowFleetSMBUsage", "legacy_smb_fleet_access", "bool"], ["allowCorpSMBUsage", "legacy_smb_corporation_access", "bool"],
        ["allowFleetHangarUsage", "legacy_fleet_hangar_fleet_access", "bool"],
        ["allowCorpFleetHangarUsage", "legacy_fleet_hangar_corporation_access", "bool"],
        ["SMB_AllowFleetAccess", "smb_fleet_access", "bool"], ["SMB_AllowCorpAccess", "smb_corporation_access", "bool"],
        ["FleetHangar_AllowFleetAccess", "fleet_hangar_fleet_access", "bool"],
        ["FleetHangar_AllowCorpAccess", "fleet_hangar_corporation_access", "bool"],
      ]),
      secureContainer(table),
      object("mobileDepotState", `${table}_mobile_depots`, [
        ["ownerID", "owner_id", "int"], ["deployerCharacterID", "deployer_character_id", "int"],
        ["sourceShipID", "source_ship_id", "int"], ["solarSystemID", "solar_system_id", "int"], ["depotID", "depot_id", "int"],
        ["deployedAtMs", "deployed_unix_ms", "int"], ["activateAtMs", "activate_unix_ms", "int"],
        ["activatedAtMs", "activated_unix_ms", "int"], ["expiresAtMs", "expires_unix_ms", "int"],
        ["deactivatedAtMs", "deactivated_unix_ms", "int"], ["active", "active", "bool"], ["reinforced", "reinforced", "bool"],
        ["reinforcedAtMs", "reinforced_unix_ms", "int"], ["reinforcedUntilMs", "reinforced_until_unix_ms", "int"],
        ["reinforcementExitedAtMs", "reinforcement_exited_unix_ms", "int"],
      ]),
      object("fighterState", `${table}_fighter_state`, [
        ["tubeFlagID", "tube_flag_id", "int"], ["controllerID", "controller_id", "int"], ["controllerOwnerID", "controller_owner_id", "int"],
      ], [{
        property: "abilityStates", kind: "map",
        node: {
          table: `${table}_fighter_abilities`,
          fields: [
            ["activeSinceMs", "active_since_sim_ms", "real"], ["durationMs", "duration_ms", "real"],
            ["activeUntilMs", "active_until_sim_ms", "real"], ["cooldownStartMs", "cooldown_start_sim_ms", "real"],
            ["cooldownEndMs", "cooldown_end_sim_ms", "real"], ["reactivateNotBeforeMs", "reactivate_not_before_sim_ms", "real"],
            ["remainingChargeCount", "remaining_charge_count", "int"], ["firedAtActivation", "fired_at_activation", "bool"],
            ["targetID", "target_id", "int"],
          ],
          children: [vector("targetPoint", `${table}_fighter_ability_target_points`)],
        },
      }]),
      object("droneState", `${table}_drone_cycles`, [
        ["clockID", "clock_id", "text"], ["savedAtSimMs", "saved_sim_ms", "real"], ["savedAtWallclockMs", "saved_unix_ms", "real"],
        ["nextCombatCycleAtMs", "next_combat_sim_ms", "real"], ["nextJammerCycleAtMs", "next_jammer_sim_ms", "real"],
        ["nextNeutralizerCycleAtMs", "next_neutralizer_sim_ms", "real"], ["nextRepairCycleAtMs", "next_repair_sim_ms", "real"],
      ]),
    ],
    // Append optional fields after the existing children to preserve their presence bits.
    trailingFields: [
      ...(includeDockedCapacitor ? [["dockedCapacitorStartedAtMs", DOCKED_CAPACITOR_COLUMN, "int"]] : []),
      ...(includeStructureDamageBasis ? [["structureDamageBasisHP", STRUCTURE_DAMAGE_BASIS_COLUMN, "real"]] : []),
      ...(includeNullifierCooldowns ? [["nullifierCooldowns", NULLIFIER_COOLDOWNS_COLUMN, "json"]] : []),
      ["issuedCombatAmmo", ISSUED_COMBAT_AMMO_COLUMN, "json"],
      ["issuedRearm", ISSUED_REARM_COLUMN, "json"],
    ],
  };
}

const inventorySnapshot = { table: "inventory_snapshots", view: "inventorySnapshotJson" };

function inventorySnapshotNode(table) {
  return { table, fragment: inventorySnapshot };
}

function inventoryChangeNode(prefix) {
  return {
    table: `${prefix}_changes`,
    fields: [["removed", "removed", "bool"], ["created", "created", "bool"], ["wasTransient", "was_transient", "bool"]],
    children: [
      { property: "item", kind: "object", node: inventorySnapshotNode(`${prefix}_after`) },
      { property: "previousData", kind: "object", node: inventorySnapshotNode(`${prefix}_before`) },
      { property: "previousState", kind: "object", node: inventorySnapshotNode(`${prefix}_prior_state`) },
    ],
  };
}

function inventorySchema({
  includeIncursionAssistance = true,
  includeDockedCapacitor = true,
  includeStructureDamageBasis = includeDockedCapacitor,
  includeNullifierCooldowns = includeStructureDamageBasis,
} = {}) {
  const itemOptions = { includeDockedCapacitor, includeStructureDamageBasis, includeNullifierCooldowns };
  const sql = nestedRecordSchema("items", [{
    when: "NEW.key = CAST(CAST(NEW.key AS INTEGER) AS TEXT) AND CAST(NEW.key AS INTEGER) BETWEEN 1 AND 9007199254740991",
    node: {
      ...inventoryItemNode("inventory_items", itemOptions),
      constraints: [
        "item_key INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE",
        "CHECK (item_key BETWEEN 1 AND 9007199254740991 AND legacy_key = CAST(item_key AS TEXT))",
        "CHECK (COALESCE(item_id, legacy_ship_id, item_key) = item_key)",
      ],
    },
  }, ...inventoryReceiptRoots({ includeIncursionAssistance })]);
  return nestedRecordSchema(inventorySnapshot.view, [{
    when: "1", node: inventoryItemNode(inventorySnapshot.table, itemOptions),
  }]) + sql + `
CREATE INDEX inventory_items_custody ON inventory_items(location_id, owner_id, flag_id, item_key);
CREATE INDEX inventory_items_owner ON inventory_items(owner_id, item_key);
CREATE INDEX inventory_incursion_events_by_instance
  ON inventory_incursion_combat_events(instance_id, parent_id);
`;
}

module.exports = {
  DOCKED_CAPACITOR_COLUMN,
  STRUCTURE_DAMAGE_BASIS_COLUMN,
  NULLIFIER_COOLDOWNS_COLUMN,
  ISSUED_COMBAT_AMMO_COLUMN,
  ISSUED_REARM_COLUMN,
  inventorySchema,
  inventoryItemNode,
  inventoryChangeNode,
  inventorySnapshotNode,
};
