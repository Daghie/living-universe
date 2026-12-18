// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots } = require("./nestedRecordSql");
const { conditionNode } = require("./itemConditionSchema");
const { object, vector } = require("./inventorySpaceSchema");

function inventoryMutationReceiptNode(table, metadata = null) {
  return {
    table,
    fields: [
      ["schemaVersion", "format_version", "int"], ["receiptKey", "receipt_key", "text"], ["state", "state", "text"],
      ["operation", "operation", "text"], ["ownerID", "owner_id", "int"], ["locationID", "location_id", "int"],
      ["flagID", "flag_id", "int"], ["typeID", "type_id", "int"], ["quantity", "quantity", "int"],
      ["completedAtMs", "completed_unix_ms", "int"], ["grantedAtMs", "granted_unix_ms", "int"],
      ["onlyIfMissing", "only_if_missing", "bool"],
      // Replays compare command fingerprints and return the saved result.
      ["fingerprint", "command_fingerprint_json", "json"], ["resultData", "committed_result_json", "json"],
      ...(metadata ? [] : [["metadata", "receipt_metadata_json", "json"]]),
    ],
    children: [{
      property: "manifest", kind: "array",
      node: { table: `${table}_manifest`, fields: [["typeID", "type_id", "int"], ["quantity", "quantity", "int"]] },
    }, ...(metadata ? [metadata] : [])],
  };
}

function incursionCombatEventNode(prefix) {
  return object("event", `${prefix}_combat_events`, [
    ["eventID", "event_id", "text"], ["operationID", "operation_id", "text"], ["instanceID", "instance_id", "int"],
    ["kind", "event_kind", "text"], ["characterID", "character_id", "int"], ["fleetID", "fleet_id", "int"],
    ["amount", "amount", "real"], ["targetKey", "target_key", "text"], ["targetEntityID", "target_entity_id", "int"],
    ["targetTypeID", "target_type_id", "int"], ["targetCharacterID", "target_character_id", "int"],
    ["sourceShipID", "source_ship_id", "int"], ["moduleID", "module_id", "int"],
    ["atMs", "event_unix_ms", "int"], ["destroyed", "destroyed", "bool"],
    ["completionWallTimeMs", "completion_unix_ms", "int"],
  ], [
    vector("deathPosition", `${prefix}_combat_death_positions`),
    { property: "completionPresence", kind: "array", node: {
      table: `${prefix}_completion_presence`,
      fields: [
        ["characterID", "character_id", "int"], ["fleetID", "fleet_id", "int"], ["groupID", "group_id", "int"],
        ["activeShip", "active_ship", "bool"], ["cloaked", "cloaked", "bool"],
      ],
    } },
    { property: "completionTaxProfiles", kind: "map", node: {
      table: `${prefix}_completion_tax_profiles`,
      fields: [
        ["corporationID", "corporation_id", "int"], ["isNPC", "is_npc", "bool"],
        ["taxRate", "wallet_tax_rate", "real"], ["loyaltyPointTaxRate", "loyalty_tax_rate", "real"],
      ],
    } },
  ]);
}

function incursionSupportHealthRoots(group, prefix, extensions) {
  return groupedRecordRoots(group, {
    table: `${prefix}_pulses`, extensions,
    fields: [["sequence", "sequence", "int"], ["pulseID", "pulse_id", "text"], ["proof", "proof", "text"]],
    children: [{ property: "applied", kind: "map", node: {
      table: `${prefix}_receipts`, extensions,
      fields: [["amount", "amount", "real"]],
      children: [
        { property: "before", kind: "object", node: { ...conditionNode(`${prefix}_before`), extensions } },
        { property: "after", kind: "object", node: { ...conditionNode(`${prefix}_after`), extensions } },
      ],
    } }],
  });
}

function inventoryReceiptRoots({ includeIncursionAssistance = true } = {}) {
  return [
    ...groupedRecordRoots("__evejsInventoryGrantReceipts", inventoryMutationReceiptNode("inventory_mutation_receipts")),
    ...groupedRecordRoots("__evejsIncursionCombatOutcomes", {
      table: "inventory_incursion_combat_receipts",
      fields: [
        ["version", "format_version", "int"], ["acknowledged", "acknowledged", "bool"],
      ],
      children: [
        incursionCombatEventNode("inventory_incursion"),
        { property: "conditionState", kind: "object", node: conditionNode("inventory_incursion_combat_conditions") },
      ],
      trailingFields: includeIncursionAssistance ? [["assistanceConsequence", "assistance_consequence_json", "json"]] : [],
    }),
    ...incursionSupportHealthRoots("__evejsIncursionLogisticsHealth", "inventory_incursion_support"),
    ...groupedRecordRoots("__evejsIncursionFactoryWithdrawals", {
      table: "inventory_incursion_factory_withdrawals",
      fields: [
        ["version", "version", "text"], ["instanceID", "instance_id", "int"], ["factoryID", "factory_item_id", "int"],
        ["serial", "production_serial", "int"], ["operationID", "operation_id", "text"],
        ["policyFingerprint", "policy_fingerprint", "text"], ["productionKey", "production_key", "text"],
        ["itemID", "source_item_id", "int"], ["quantity", "quantity", "int"], ["sourceOwnerID", "source_owner_id", "int"],
        ["destinationOwnerID", "destination_owner_id", "int"], ["destinationItemID", "destination_item_id", "int"],
        ["destinationLocationID", "destination_location_id", "int"], ["destinationFlagID", "destination_flag_id", "int"],
        ["atMs", "withdrawn_unix_ms", "int"],
      ],
      constraints: ["CHECK (instance_id IS NOT NULL AND instance_id > 0)", "UNIQUE (production_key)"],
    }),
  ];
}

module.exports = { inventoryReceiptRoots, inventoryMutationReceiptNode, incursionCombatEventNode, incursionSupportHealthRoots };
