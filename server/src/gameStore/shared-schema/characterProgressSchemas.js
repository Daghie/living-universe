// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");

function characterNotesSchema() {
  return nestedRecordSchema("characterNotes", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "character_note_metadata",
      fields: [["version", "format_version", "int"], ["nextNoteID", "next_note_id", "int"]],
    },
  }, ...numericGroupRoots("characters", "character_id", {
    table: "character_note_owners",
    fields: [],
    children: [{
      property: "notes", kind: "map",
      node: {
        table: "character_owner_notes",
        fields: [
          ["noteID", "note_id", "int"], ["label", "label", "text"], ["note", "note_text", "text"],
          ["created", "created_filetime", "filetimeWithLegacy"], ["updated", "updated_filetime", "filetimeWithLegacy"],
        ],
      },
    }, {
      property: "itemNotes", kind: "map",
      node: {
        table: "character_entity_notes",
        scalarFallback: true,
        fields: [["itemID", "item_id", "int"], ["note", "note_text", "text"], ["updated", "updated_filetime", "filetimeWithLegacy"]],
        constraints: [
          "target_id INTEGER GENERATED ALWAYS AS (CAST(member_key AS INTEGER)) STORED",
          "CHECK (target_id BETWEEN 1 AND 9007199254740991 AND member_key = CAST(target_id AS TEXT))",
        ],
      },
    }],
  })]);
}

function discoverySchema() {
  return nestedRecordSchema("projectDiscoveryState", [{
    when: "NEW.key = 'program'",
    node: {
      table: "discovery_reward_program",
      fields: [
        ["version", "format_version", "int"], ["day", "utc_day", "int"], ["paidCents", "paid_cents", "int"],
        ["lifetimeIssuedCents", "lifetime_issued_cents", "text"], ["lifetimePayments", "lifetime_payment_count", "int"],
      ],
      // The issuer increments the lifetime amount with BigInt and has no 64-bit cap.
      constraints: ["CHECK (lifetime_issued_cents = '0' OR (substr(lifetime_issued_cents, 1, 1) BETWEEN '1' AND '9' AND lifetime_issued_cents NOT GLOB '*[^0-9]*'))"],
      children: [{
        property: "pending", kind: "map",
        node: {
          table: "discovery_pending_payments",
          fields: [
            ["characterID", "character_id", "int"], ["taskID", "task_id", "text"], ["commandID", "command_id", "text"],
            ["amountCents", "amount_cents", "int"], ["status", "status", "text"],
          ],
          constraints: ["CHECK (task_id IS NULL OR task_id = member_key)", "UNIQUE (command_id)"],
          children: [{
            property: "payment", kind: "object",
            node: {
              table: "discovery_payment_receipts",
              preserveOrder: true,
              fields: [["transactionID", "transaction_id", "entityID"], ["day", "utc_day", "int"]],
            },
          }],
        },
      }],
    },
  }]);
}

module.exports = { characterProgressSchemas: { characterNotes: characterNotesSchema, projectDiscoveryState: discoverySchema } };
