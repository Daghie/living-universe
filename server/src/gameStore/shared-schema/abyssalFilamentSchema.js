// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");
const { inventoryMutationReceiptNode } = require("./inventoryReceiptSchemas");

function abyssalFilamentSchema() {
  return nestedRecordSchema("abyssalFilamentCompensations", [{
    when: "1",
    node: {
      table: "abyssal_filament_compensations",
      fields: [
        ["schemaVersion", "format_version", "int"], ["deploymentToken", "deployment_token", "text"],
        ["receiptKey", "receipt_key", "text"], ["state", "state", "text"], ["failureClass", "failure_class", "text"],
        ["failureReason", "failure_reason", "text"], ["refundEligible", "refund_eligible", "bool"],
        ["consumptionProven", "consumption_proven", "bool"], ["traceItemID", "trace_item_id", "int"],
        ["characterID", "character_id", "int"], ["corporationID", "corporation_id", "int"], ["shipID", "ship_id", "int"],
        ["sourceSolarSystemID", "source_solar_system_id", "int"], ["deployedAtMs", "deployed_unix_ms", "int"],
        ["filamentOwnerID", "filament_owner_id", "int"], ["filamentTypeID", "filament_type_id", "int"],
        ["quantity", "quantity", "int"], ["originalLocationID", "original_location_id", "int"],
        ["originalFlagID", "original_flag_id", "int"], ["filamentCustomInfo", "filament_custom_info", "text"],
        ["traceInvalidated", "trace_invalidated", "bool"], ["traceInvalidationMode", "trace_invalidation_mode", "text"],
        ["traceInvalidatedAtMs", "trace_invalidated_unix_ms", "int"], ["attemptCount", "attempt_count", "int"],
        ["createdAtMs", "created_unix_ms", "int"], ["updatedAtMs", "updated_unix_ms", "int"],
        ["completedAtMs", "completed_unix_ms", "int"], ["completionOutcome", "completion_outcome", "text"],
        ["lastReceiptCheckAtMs", "last_receipt_check_unix_ms", "int"], ["lastReceiptCheckOutcome", "last_receipt_check_outcome", "text"],
        ["lastAttemptAtMs", "last_attempt_unix_ms", "int"], ["lastError", "last_error", "text"],
      ],
      constraints: ["UNIQUE (deployment_token)"],
      children: [{
        property: "destination", kind: "object",
        node: {
          table: "abyssal_filament_compensation_destinations",
          fields: [
            ["ownerID", "owner_id", "int"], ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"],
            ["kind", "destination_kind", "text"], ["selectedAtMs", "selected_unix_ms", "int"],
          ],
        },
      }, {
        property: "receipt", kind: "object",
        node: inventoryMutationReceiptNode("abyssal_filament_compensation_receipts", {
          property: "metadata", kind: "object",
          node: {
            table: "abyssal_filament_compensation_receipt_metadata",
            fields: [
              ["kind", "receipt_kind", "text"], ["deploymentToken", "deployment_token", "text"],
              ["traceItemID", "trace_item_id", "int"], ["failureClass", "failure_class", "text"],
            ],
          },
        }),
      }],
    },
  }]);
}

module.exports = { abyssalFilamentSchema };
