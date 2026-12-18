// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { conditionNode, moduleNode } = require("./itemConditionSchema");
const { groupedRecordRoots, nestedRecordSchema } = require("./nestedRecordSql");

const ASSIGNED_REPAIR_TABLE = "repair_assigned_operations";
const assignedRepairKey = "instr(NEW.key, 'operationsByID' || char(31) || 'assigned-repair:') = 1";

function repairOperationSchema() {
  const [collection, ordinary] = groupedRecordRoots("operationsByID", {
    table: "repair_operations",
    fields: [
      ["operationID", "operation_id", "text"], ["preparedAt", "prepared_unix_ms", "int"],
      ["characterID", "payer_character_id", "int"], ["dockedLocationID", "docked_location_id", "int"],
      ["serviceOwnerID", "service_owner_id", "int"], ["chargedAmount", "charged_isk_cents", "cents"],
      ["totalFullCost", "total_cost_isk_cents", "cents"], ["taxCredit", "tax_isk_cents", "cents"],
      ["taxOwnerCorporationID", "tax_corporation_id", "int"],
      ["debitCommandID", "debit_command_id", "text"], ["taxCommandID", "tax_command_id", "text"],
    ],
    constraints: [
      "UNIQUE (operation_id)",
      "CHECK (operation_id IS NOT NULL AND legacy_key = 'operationsByID' || char(31) || operation_id)",
    ],
    children: [{
      property: "targetPatches", kind: "array",
      node: {
        table: "repair_targets",
        fields: [["itemID", "item_id", "int"], ["categoryID", "category_id", "int"]],
        children: [{
          property: "patch", kind: "object",
          node: {
            table: "repair_target_patches",
            fields: [],
            children: [{
              property: "conditionState", kind: "object",
              node: conditionNode("repair_target_item_condition"),
            }, {
              property: "moduleState", kind: "object",
              node: moduleNode("repair_target_module_condition"),
            }],
          },
        }],
      },
    }],
  });
  return nestedRecordSchema("repairOperations", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "repair_operation_allocator",
      fields: [["schemaVersion", "schema_version", "int"], ["nextOperationID", "next_operation_id", "int"]],
    },
  }, collection, { ...ordinary, when: `${ordinary.when} AND NOT (${assignedRepairKey})` }, {
    when: assignedRepairKey,
    node: {
      table: ASSIGNED_REPAIR_TABLE,
      fields: [
        ["kind", "kind", "text"], ["operationID", "operation_id", "text"],
        ["corporationID", "corporation_id", "int"], ["characterID", "character_id", "int"],
        ["opID", "fleet_operation_id", "text"], ["dockedLocationID", "docked_location_id", "int"],
        ["serviceOwnerID", "service_owner_id", "int"], ["chargedAmount", "charged_isk_cents", "cents"],
        ["request", "request_json", "json"], ["source", "source_json", "json"],
        ["targetPatches", "target_patches_json", "json"], ["completion", "completion_json", "json"],
      ],
      constraints: [
        "CHECK (kind IS 'assignedHomeRepair')",
        "CHECK (operation_id IS NOT NULL AND legacy_key = 'operationsByID' || char(31) || operation_id)",
        "CHECK (json_type(request_json) IS 'object' AND json_type(source_json) IS 'object')",
        "CHECK (json_type(target_patches_json) IS 'array')",
        "CHECK (json_type(completion_json) IN ('null', 'object'))",
      ],
    },
  }]);
}

module.exports = { ASSIGNED_REPAIR_TABLE, repairOperationSchema };
