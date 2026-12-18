// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema } = require("./nestedRecordSql");
const { conditionNode, moduleNode } = require("./itemConditionSchema");
const { object, vector, components } = require("./inventorySpaceSchema");
const { scopeIdentities, scopeContext } = require("./shipDeathSchemas");

const itemFields = [
  ["ownerID", "owner_id", "int"], ["typeID", "type_id", "int"], ["groupID", "group_id", "int"],
  ["categoryID", "category_id", "int"], ["itemName", "item_name", "text"],
  ["quantity", "quantity", "int"], ["singleton", "singleton_code", "intOrBoolean"],
  ["moduleID", "module_id", "int"], ["flagID", "flag_id", "int"], ["customInfo", "custom_info", "text"],
  ["transient", "transient", "bool"], ["volume", "volume", "real"],
];

function npcModuleNode(table) {
  const node = moduleNode(table);
  return { ...node, fields: [...node.fields, ["active", "active", "bool"], ["overloaded", "overloaded", "bool"]] };
}

function itemStates(prefix, preserveOrder = false) {
  const module = npcModuleNode(`${prefix}_modules`);
  const blueprint = object("blueprintState", `${prefix}_blueprints`, [
    ["original", "original", "bool"], ["runsRemaining", "runs_remaining", "int"],
    ["materialEfficiency", "material_efficiency", "int"], ["timeEfficiency", "time_efficiency", "int"],
    ["jobID", "job_id", "int"],
  ]);
  return [
    { property: "moduleState", kind: "object", node: { ...module, preserveOrder } },
    { ...blueprint, node: { ...blueprint.node, preserveOrder } },
  ];
}

const CORP_MINING_HOLD_COLUMN = "corp_mining_hold";

function npcCargoNode(table) {
  return {
    table,
    preserveOrder: true,
    fields: [
      ["cargoID", "cargo_id", "int"], ["entityID", "entity_id", "int"], ...itemFields,
      ["fireShowID", "fire_show_id", "text"],
      ["miningOwnerInstanceID", "mining_owner_instance_id", "text"], ["miningRevision", "mining_revision", "int"],
      ["miningDeleted", "mining_deleted", "bool"], ["miningDisposition", "mining_disposition", "text"],
      ["miningRetiredQuantity", "mining_retired_quantity", "int"],
      // Living Universe durable-encounter cargo (nativeNpcService.js, manufacturerTransport/collection.js).
      ["cargoPurpose", "cargo_purpose", "text"], ["freightJobID", "freight_job_id", "scalar"],
      ["researchTransferToken", "research_transfer_token", "scalar"],
    ],
    children: [
      ...itemStates(table, true),
      object("miningMutation", `${table}_mining_mutations`, [
        ["commandID", "command_id", "text"], ["fingerprint", "fingerprint", "text"],
      ]),
    ],
    trailingFields: [["corpMiningHold", CORP_MINING_HOLD_COLUMN, "text"]],
  };
}

const publicationFields = [
  ["nativeDeathEntityID", "native_death_entity_id", "int"],
  ["incursionDeathEventID", "incursion_death_event_id", "text"],
  ["incursionDeathPlanProof", "incursion_death_plan_proof", "text"],
];

const ISSUED_VICTORY_COLUMN = "issued_victory_json";
const ISSUED_IMPACT_HISTORY_COLUMN = "issued_impact_history_json";
const CORP_ENCOUNTER_WRECK_REF_COLUMN = "corp_encounter_wreck_ref_json";
const corpEncounterWreckRefField = ["corpEncounterWreckRef", CORP_ENCOUNTER_WRECK_REF_COLUMN, "json"];

function wreckNode(table, { includeCorpCombatReceipts = false } = {}) {
  return {
    table,
    fields: [
      ["wreckID", "wreck_id", "int"], ["sourceEntityID", "source_entity_id", "int"],
      ["systemID", "system_id", "int"], ["sceneKey", "scene_key", "text"], ["sceneKind", "scene_kind", "text"],
      ["instanceID", "instance_id", "int"], ["locationID", "location_id", "int"],
      ["sourceSolarSystemID", "source_solar_system_id", "int"], ["instanceScope", "instance_scope", "text"],
      ["profileID", "profile_id", "text"], ["loadoutID", "loadout_id", "text"], ["lootTableID", "loot_table_id", "text"],
      ["npcEntityType", "npc_entity_type", "text"], ["typeID", "type_id", "int"], ["groupID", "group_id", "int"],
      ["categoryID", "category_id", "int"], ["itemName", "item_name", "text"], ["sourceTypeID", "source_type_id", "int"],
      ["ownerID", "owner_id", "int"], ["corporationID", "corporation_id", "int"], ["allianceID", "alliance_id", "int"],
      ["warFactionID", "war_faction_id", "int"], ["securityStatus", "security_status", "real"],
      ["lootRightCorpID", "loot_right_corporation_id", "int"], ["lootRightFleetID", "loot_right_fleet_id", "int"],
      ["lootRightsSnapshotVersion", "loot_rights_snapshot_version", "int"], ["lootAbandoned", "loot_abandoned", "bool"],
      ["salvaged", "salvaged", "bool"], ["mode", "movement_mode", "text"], ["speedFraction", "speed_fraction", "real"],
      ["radius", "radius", "real"], ["createdAtMs", "created_sim_ms", "real"], ["expiresAtMs", "expires_sim_ms", "real"],
      ["launcherID", "launcher_id", "int"], ["transient", "transient", "bool"],
      ["miningCargoTransferKey", "mining_cargo_transfer_key", "text"], ...publicationFields,
      ["capsuleerOutcomeID", "capsuleer_outcome_id", "text"], // Living Universe: the capsuleer outcome a durable wreck belongs to
      ...scopeIdentities, ...scopeContext,
    ],
    children: [
      ...["position", "velocity", "direction", "targetPoint"].map((key, index) =>
        vector(key, `${table}_${["positions", "velocities", "directions", "target_points"][index]}`)),
      components("dunRotation", `${table}_rotations`),
      { property: "conditionState", kind: "object", node: conditionNode(`${table}_conditions`) },
      object("ownerTransfer", `${table}_owner_transfers`, [
        ["version", "format_version", "int"], ["ownerID", "owner_id", "int"], ["previousOwnerID", "previous_owner_id", "int"],
        ["actorID", "actor_id", "int"], ["operationID", "operation_id", "text"], ["changedAtMs", "changed_unix_ms", "int"],
      ]),
    ],
    trailingFields: includeCorpCombatReceipts ? [
      ["issuedVictory", ISSUED_VICTORY_COLUMN, "json"],
      ["issuedImpactHistory", ISSUED_IMPACT_HISTORY_COLUMN, "json"],
      corpEncounterWreckRefField,
    ] : [],
  };
}

function wreckItemNode(table, { includeCorpEncounterWreckRef = false } = {}) {
  return {
    table,
    fields: [
      ["wreckItemID", "wreck_item_id", "int"], ["wreckID", "wreck_id", "int"], ["locationID", "location_id", "int"],
      ...itemFields, ["sourceKind", "source_kind", "text"], ["custodyRevision", "custody_revision", "int"],
      ...publicationFields,
    ],
    children: [
      ...itemStates(table),
      // Living Universe: the mission objective an item in a wreck belongs to (agentMissionRuntime.js tag).
      object("missionObjective", `${table}_mission_objectives`, [
        ["characterID", "character_id", "int"], ["agentID", "agent_id", "int"], ["missionSequence", "mission_sequence", "int"],
      ]),
      object("custodyReservation", `${table}_reservations`, [
        ["schemaVersion", "format_version", "int"], ["state", "state", "text"], ["commandType", "command_type", "text"],
        ["idempotencyKey", "idempotency_key", "text"], ["receiptKey", "receipt_key", "text"], ["wreckID", "wreck_id", "int"],
        ["wreckItemID", "wreck_item_id", "int"], ["transferQuantity", "transfer_quantity", "int"],
        ["sourceAvailableQuantity", "source_available_quantity", "int"], ["sourceRevision", "source_revision", "int"],
        ["actor", "actor_id", "int"], ["reason", "reason", "text"], ["reservedAtMs", "reserved_unix_ms", "int"],
        ["durable", "durable", "bool"],
      ], [
        object("fingerprint", `${table}_reservation_fingerprints`, [
          ["wreckItemID", "wreck_item_id", "int"], ["wreckID", "wreck_id", "int"], ["ownerID", "owner_id", "int"],
          ["typeID", "type_id", "int"], ["singleton", "singleton", "bool"],
        ]),
        object("destination", `${table}_reservation_destinations`, [
          ["kind", "destination_kind", "text"], ["ownerID", "owner_id", "int"],
          ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"],
        ]),
      ]),
    ],
    trailingFields: includeCorpEncounterWreckRef ? [corpEncounterWreckRefField] : [],
  };
}

function allocator(key, table) {
  return { when: `NEW.key = '${key}'`, valueProperty: "value",
    node: { table, fields: [["value", "next_id", "int"]] } };
}

function keyedRows(group, node, idColumn) {
  return groupedRecordRoots(group, { ...node, constraints: [
    `CHECK (${idColumn} IS NOT NULL AND ${idColumn} > 0 AND legacy_key = '${group}' || char(31) || ${idColumn})`,
    `UNIQUE (${idColumn})`,
  ] });
}

const npcCargoSchemas = {
  npcModules: () => nestedRecordSchema("npcModules", [
    allocator("nextModuleID", "npc_module_allocator"),
    ...keyedRows("modules", {
      table: "npc_modules",
      fields: [
        ["entityID", "entity_id", "int"], ...itemFields,
        ["npcCapabilityTypeID", "capability_type_id", "int"], ["fireShowID", "fire_show_id", "text"],
      ],
      children: [{ property: "moduleState", kind: "object", node: npcModuleNode("npc_module_state") }],
    }, "module_id"),
  ]) + "CREATE INDEX npc_modules_entity ON npc_modules(entity_id, module_id);",
  npcCargo: () => nestedRecordSchema("npcCargo", [
    allocator("nextCargoID", "npc_cargo_allocator"),
    ...keyedRows("cargo", npcCargoNode("npc_cargo"), "cargo_id"),
    ...groupedRecordRoots("miningTransfers", {
      table: "npc_mining_wreck_transfers",
      fields: [["status", "status", "text"], ["entityID", "entity_id", "int"]],
      children: [
        { property: "wreck", kind: "object", node: wreckNode("npc_mining_transfer_wrecks") },
        { property: "items", kind: "array", node: wreckItemNode("npc_mining_transfer_wreck_items") },
        { property: "cargo", kind: "array", node: npcCargoNode("npc_mining_transfer_cargo") },
      ],
    }),
  ]) + "CREATE INDEX npc_cargo_entity ON npc_cargo(entity_id, cargo_id);",
  npcWrecks: () => nestedRecordSchema("npcWrecks", [
    allocator("nextWreckID", "npc_wreck_allocator"),
    ...keyedRows("wrecks", wreckNode("npc_wrecks", { includeCorpCombatReceipts: true }), "wreck_id"),
  ]) + "CREATE INDEX npc_wreck_system ON npc_wrecks(system_id, scene_key, wreck_id);",
  npcWreckItems: () => nestedRecordSchema("npcWreckItems", [
    allocator("nextWreckItemID", "npc_wreck_item_allocator"),
    ...keyedRows("items", wreckItemNode("npc_wreck_items", { includeCorpEncounterWreckRef: true }), "wreck_item_id"),
  ]) + "CREATE INDEX npc_wreck_contents ON npc_wreck_items(wreck_id, wreck_item_id);",
};

module.exports = {
  npcCargoSchemas, npcCargoNode, wreckNode, wreckItemNode, CORP_MINING_HOLD_COLUMN,
  ISSUED_VICTORY_COLUMN, ISSUED_IMPACT_HISTORY_COLUMN, CORP_ENCOUNTER_WRECK_REF_COLUMN,
};
