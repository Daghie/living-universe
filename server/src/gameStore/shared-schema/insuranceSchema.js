// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema } = require("./nestedRecordSql");

const insuredShipFields = [
  ["shipID", "ship_id", "int"], ["typeID", "ship_type_id", "int"], ["ownerID", "owner_id", "int"],
  ["ownerKind", "owner_kind", "text"], ["fraction", "coverage_fraction", "real"], ["payoutCents", "payout_isk_cents", "int"],
  ["contractID", "contract_id", "int"],
];

const contractFields = [
  ...insuredShipFields,
  ["insuredByCharacterID", "insured_by_character_id", "int"], ["corpAccountKey", "corporation_wallet_division", "int"],
  ["packageName", "package_name", "text"], ["premiumCents", "premium_isk_cents", "int"],
  ["fullInsurancePriceCents", "full_valuation_isk_cents", "int"],
  ["startDate", "start_filetime", "decimal"], ["endDate", "end_filetime", "decimal"],
  ["issuedAt", "issued_filetime", "decimal"], ["status", "status", "text"],
  ["voidedAt", "voided_filetime", "decimal"], ["voidReason", "void_reason", "text"],
  ["paidAt", "paid_filetime", "decimal"], ["lossID", "loss_key", "text"],
  ["dockableLocationID", "dockable_location_id", "int"], ["stationID", "station_id", "int"], ["structureID", "structure_id", "int"],
];

const deferredLossFields = [
  ["shipID", "ship_id", "int"], ["itemID", "item_id", "int"], ["typeID", "ship_type_id", "int"],
  ["ownerID", "owner_id", "int"], ["ownerCharacterID", "owner_character_id", "int"], ["pilotCharacterID", "pilot_character_id", "int"],
  ["corporationID", "corporation_id", "int"], ["systemID", "system_id", "int"],
  ["lossID", "loss_key", "text"], ["destroyedAtFiletime", "destroyed_filetime", "decimal"],
  ["insuranceSuppressedReason", "suppressed_reason", "text"], ["isConcordLoss", "concord_loss", "bool"],
  ["skipInsurance", "skip_insurance", "bool"],
];

function keyedCheck(group, column) {
  return `CHECK (${column} IS NULL OR legacy_key = '${group}' || char(31) || ${column})`;
}

function insuranceSchema() {
  return nestedRecordSchema("insuranceContracts", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "insurance_metadata",
      fields: [["schemaVersion", "schema_version", "int"], ["nextContractID", "next_contract_id", "int"]],
    },
  }, ...groupedRecordRoots("contractsByShipID", {
    table: "insurance_active_contracts",
    fields: contractFields,
    constraints: [keyedCheck("contractsByShipID", "ship_id")],
  }), ...groupedRecordRoots("contractHistoryByID", {
    table: "insurance_contract_history",
    fields: contractFields,
    constraints: [keyedCheck("contractHistoryByID", "contract_id")],
  }), ...groupedRecordRoots("payoutLedgerByLossID", {
    table: "insurance_payout_ledger",
    fields: [
      ...insuredShipFields,
      ["lossID", "loss_key", "text"], ["status", "status", "text"],
      ["preparedAt", "prepared_filetime", "decimal"], ["paidAt", "paid_filetime", "decimal"],
    ],
    constraints: [keyedCheck("payoutLedgerByLossID", "loss_key")],
  }), ...groupedRecordRoots("pendingOperationsByID", {
    table: "insurance_operations",
    fields: [
      ...insuredShipFields,
      ["operationID", "operation_id", "text"], ["kind", "operation_kind", "text"],
      ["commandID", "wallet_command_id", "text"], ["preparedAt", "prepared_filetime", "decimal"],
      ["replacedContractID", "replaced_contract_id", "int"], ["voidReason", "void_reason", "text"],
      ["voidedAt", "voided_filetime", "decimal"], ["paidAt", "paid_filetime", "decimal"],
      ["lossID", "loss_key", "text"], ["accountKey", "wallet_division", "int"],
      ["recipientCharacterID", "recipient_character_id", "int"],
    ],
    constraints: [keyedCheck("pendingOperationsByID", "operation_id")],
    children: [{
      property: "contract", kind: "object",
      node: { table: "insurance_operation_contracts", fields: contractFields },
    }, {
      property: "deferredLossContext", kind: "object",
      node: { table: "insurance_operation_deferred_losses", fields: deferredLossFields },
    }],
  })]);
}

module.exports = { insuranceSchema };
