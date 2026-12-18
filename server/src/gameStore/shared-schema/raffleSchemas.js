// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, groupedRecordRoots, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

const raffle = ["raffleId", "raffle_id", "int"];
const running = ["runningId", "running_id", "int"];
const owner = ["ownerId", "owner_id", "int"];
const ticketFields = [raffle, running, owner, ["number", "ticket_number", "int"]];

function rafflesSchema() {
  return nestedRecordSchema("raffles", [{
    when: "1",
    node: {
      table: "raffle_records",
      constraints: [
        "raffle_key INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE",
        "CHECK (raffle_key BETWEEN 1 AND 9007199254740991 AND CAST(raffle_key AS TEXT) = legacy_key)",
      ],
      fields: [
        raffle, running, owner, ["locationId", "location_id", "int"], ["solarSystemId", "solar_system_id", "int"],
        ["itemId", "prize_item_id", "int"], ["typeId", "prize_type_id", "int"], ["groupId", "prize_group_id", "int"],
        ["categoryId", "prize_category_id", "int"], ["metaGroupId", "prize_meta_group_id", "int"], ["ticketCount", "ticket_count", "int"],
        ["ticketPrice", "ticket_price_cents", "cents"], ["restrictionId", "restriction_id", "int"],
        ["creationTime", "created_filetime", "filetimeWithLegacy"], ["expirationTime", "expires_filetime", "filetimeWithLegacy"],
        ["endDate", "ended_filetime", "filetimeWithLegacy"], ["raffleStatus", "status_code", "int"], ["pendingIsk", "pending_isk_cents", "cents"],
        ["source", "source", "text"], ["seedKind", "seed_kind", "text"], ["nextPurchaseGeneration", "next_purchase_generation", "int"],
      ],
      children: [
        { property: "soldTickets", kind: "array", node: { table: "raffle_tickets", fields: ticketFields } },
        object("winningTicket", "raffle_winning_tickets", ticketFields),
        object("metaData", "raffle_prize_metadata", [["is_copy", "blueprint_copy", "intOrBoolean"], ["seed_kind", "seed_kind", "text"]]),
        object("inventory", "raffle_prize_custody", [
          ["escrowItemId", "escrow_item_id", "int"], ["originalLocationId", "original_location_id", "int"],
          ["originalFlagId", "original_flag_id", "int"], ["tokenItemId", "token_item_id", "int"], ["tokenCount", "token_count", "int"],
        ]),
        object("settlement", "raffle_settlements", [
          ["sellerPayoutApplied", "seller_paid", "bool"], ["itemRestored", "item_restored", "bool"], ["itemDelivered", "item_delivered", "bool"],
        ], [scalarCollection("refundedOwners", "raffle_refunds", "refunded_cents", "map", "cents")]),
        object("purchaseSaga", "raffle_purchase_operations", [
          ["generation", "generation", "int"], ["operationKey", "operation_key", "text"], owner,
          ["amount", "amount_cents", "cents"], ["phase", "phase", "text"],
        ], [scalarCollection("ticketNumbers", "raffle_pending_ticket_numbers", "ticket_number")]),
      ],
    },
  }]);
}

function raffleRuntimeSchema() {
  return nestedRecordSchema("rafflesRuntime", [
    ...[
      ["schemaVersion", "raffle_runtime_metadata", "format_version"],
      ["nextRaffleId", "raffle_id_allocator", "next_raffle_id"],
      ["nextRunningId", "raffle_running_id_allocator", "next_running_id"],
    ].map(([key, table, column]) => ({
      when: `NEW.key = '${key}'`, valueProperty: "value", node: { table, fields: [["value", column, "int"]] },
    })),
    // The legacy initializer included this map. The current owner persists a
    // pending ticket purchase on its raffle, where the recovery code reads it.
    ...groupedRecordRoots("reservations", {
      table: "raffle_legacy_reservations", fields: [["value", "legacy_payload_json", "json"]],
    }, "value"),
  ]);
}

module.exports = { raffleSchemas: { raffles: rafflesSchema, rafflesRuntime: raffleRuntimeSchema } };
