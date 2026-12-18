// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");

const settlementFields = [
  ["operationID", "operation_id", "text"], ["charID", "character_id", "int"],
  ["amount", "fee_isk_cents", "cents"], ["ownerCorpID", "owner_corporation_id", "int"],
  ["debitCommandID", "debit_command_id", "text"], ["creditCommandID", "credit_command_id", "text"],
  ["ownerCreditReversalCommandID", "owner_credit_reversal_command_id", "text"],
  ["debitRefundCommandID", "debit_refund_command_id", "text"],
  ["debitApplied", "debit_applied", "bool"], ["creditApplied", "credit_applied", "bool"],
  ["compensating", "compensating", "bool"], ["ownerCreditReversed", "owner_credit_reversed", "bool"],
  ["debitRefunded", "debit_refunded", "bool"], ["createdAt", "created_filetime", "decimal"],
];

function implantNode(table) {
  return {
    table,
    fields: [
      ["implantID", "implant_id", "int"], ["itemID", "item_id", "int"], ["sourceItemID", "source_item_id", "int"],
      ["typeID", "type_id", "int"], ["implantTypeID", "implant_type_id", "int"],
      ["name", "name", "text"], ["slot", "slot", "int"],
      ["implantness", "implantness", "real"], ["installedAt", "installed_filetime", "decimal"],
    ],
  };
}

function cloneNode(table) {
  return {
    table,
    fields: [
      ["jumpCloneID", "jump_clone_id", "int"], ["cloneID", "clone_id", "int"], ["itemID", "item_id", "int"],
      ["ownerID", "owner_id", "int"], ["locationID", "location_id", "int"],
      ["stationID", "station_id", "int"], ["structureID", "structure_id", "int"],
      ["solarSystemID", "solar_system_id", "int"], ["locationKind", "location_kind", "text"],
      ["cloneName", "clone_name", "text"], ["name", "name", "text"],
    ],
    children: [{ property: "implants", kind: "array", node: implantNode(`${table}_implants`) }],
  };
}

function cloneSettlementSchema(view, prefix, fields, children = []) {
  return nestedRecordSchema(view, [{
    when: "NEW.key = '_meta'",
    node: {
      table: `${prefix}_allocator`,
      fields: [["version", "format_version", "int"], ["nextOperationID", "next_operation_id", "int"]],
    },
  }, {
    when: "NEW.key <> '_meta'",
    node: {
      table: `${prefix}_operations`,
      fields: [...settlementFields, ...fields],
      constraints: ["CHECK (operation_id IS NOT NULL AND operation_id = legacy_key)"],
      children,
    },
  }]);
}

const cloneSchemas = {
  jumpCloneInstallSettlements: () => cloneSettlementSchema("jumpCloneInstallSettlements", "jump_clone_install", [
    ["jumpCloneID", "jump_clone_id", "int"], ["locationID", "location_id", "int"],
    ["locationKind", "location_kind", "text"], ["offeringCharID", "offering_character_id", "int"],
    ["debitAttempted", "debit_attempted", "bool"], ["creditAttempted", "credit_attempted", "bool"],
  ]),
  jumpCloneActivationSettlements: () => cloneSettlementSchema("jumpCloneActivationSettlements", "jump_clone_activation", [
    ["transitioned", "transitioned", "bool"], ["stateApplied", "state_applied", "bool"],
  ], [{
    property: "jumpState", kind: "object",
    node: {
      table: "jump_clone_activation_state",
      fields: [
        ["charID", "character_id", "int"], ["originLocationID", "origin_location_id", "int"],
        ["originLocationKind", "origin_location_kind", "text"], ["nextJumpCloneID", "next_jump_clone_id", "int"],
        ["timeLastCloneJump", "last_clone_jump_filetime", "decimal"],
      ],
      children: [
        { property: "targetClone", kind: "object", node: cloneNode("jump_clone_activation_target") },
        { property: "originClone", kind: "object", node: cloneNode("jump_clone_activation_origin") },
        { property: "nextClones", kind: "array", node: cloneNode("jump_clone_activation_replacement_clones") },
        { property: "nextImplants", kind: "array", node: implantNode("jump_clone_activation_active_implants") },
      ],
    },
  }]),
};

module.exports = { cloneSchemas };
