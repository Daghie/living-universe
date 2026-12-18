// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, groupedRecordRoots } = require("./nestedRecordSql");
const { object, vector } = require("./inventorySpaceSchema");

const id = ["id", "receipt_id", "text"];
const instanceID = ["instanceID", "instance_id", "int"];
const characterID = ["characterID", "character_id", "int"];
const typeID = ["typeID", "type_id", "int"];
const ownerID = ["ownerID", "owner_id", "int"];
const quantity = ["quantity", "quantity", "int"];

function rewardLegs() {
  return {
    property: "legs", kind: "array",
    // The Eve.js envelope calls both values amount. The wallet uses integer
    // cents while the standing operation uses a fractional modifier.
    fromLegacy: doc => `CASE WHEN json_type(${doc}, '$.amount') IS NULL THEN ${doc}
      WHEN json_extract(${doc}, '$.kind') = 'standing'
      THEN json_set(json_remove(${doc}, '$.amount'), '$.standingDelta', json(${doc} -> '$.amount'))
      ELSE json_set(json_remove(${doc}, '$.amount'), '$.iskAmount', json(${doc} -> '$.amount')) END`,
    toLegacy: doc => `CASE
      WHEN json_type(${doc}, '$.standingDelta') IS NOT NULL
      THEN json_set(json_remove(${doc}, '$.standingDelta'), '$.amount', json(${doc} -> '$.standingDelta'))
      WHEN json_type(${doc}, '$.iskAmount') IS NOT NULL
      THEN json_set(json_remove(${doc}, '$.iskAmount'), '$.amount', json(${doc} -> '$.iskAmount'))
      ELSE ${doc} END`,
    node: {
      table: "flashpoint_reward_legs",
      fields: [
        id, ["kind", "kind", "text"], ownerID, ["state", "state", "text"], ["attempt", "attempt", "int"],
        ["iskAmount", "amount_cents", "cents"], ["standingDelta", "standing_delta", "real"],
      ],
      constraints: [
        "CHECK (standing_delta IS NULL OR kind IS 'standing')",
        "CHECK (amount_cents IS NULL OR kind IS NOT 'standing')",
      ],
      children: [object("options", "flashpoint_reward_wallet_options", [
        ["entryTypeID", "entry_type_id", "int"], ["ownerID1", "first_owner_id", "int"], ["ownerID2", "second_owner_id", "int"],
        ["referenceID", "reference_id", "int"], ["description", "description", "text"], ["requireExactCredit", "require_exact_credit", "bool"],
      ])],
    },
  };
}

function completionReceipts() {
  return groupedRecordRoots("receipts", {
    table: "flashpoint_receipts",
    fields: [
      id, instanceID, ["solarSystemID", "solar_system_id", "int"], ["completedAtMs", "completed_at_ms", "real"],
      ["policyVersion", "policy_version", "int"], ["eligibleCount", "eligible_count", "int"],
    ],
    children: [{
      property: "participants", kind: "array", node: {
        table: "flashpoint_participants", fields: [characterID, ["gross", "gross_cents", "cents"]],
        children: [
          object("taxProfile", "flashpoint_participant_tax_profiles", [
            ["corporationID", "corporation_id", "int"], ["isNPC", "is_npc", "bool"],
            ["taxRate", "isk_tax_rate", "real"], ["loyaltyPointTaxRate", "lp_tax_rate", "real"],
          ]),
          rewardLegs(),
        ],
      },
    }],
  });
}

function pendingRewards() {
  return numericGroupRoots("pending", "character_id", {
    table: "flashpoint_pending_pilots", fields: [],
    children: [{
      property: "legs", kind: "map", node: {
        table: "flashpoint_reward_outbox", fields: [["receiptID", "receipt_id", "text"]],
      },
    }],
  }, "legs");
}

function savedLoot() {
  return numericGroupRoots("loot", "instance_key", {
    table: "flashpoint_loot", fields: [instanceID],
    children: [{
      property: "entries", kind: "map", node: {
        table: "flashpoint_loot_entries",
        fields: [["key", "loot_key", "text"], typeID, ["name", "name", "text"], ["role", "role", "text"], ["createdAtMs", "created_at_ms", "real"]],
        children: [
          vector("position", "flashpoint_loot_positions"),
          { property: "loot", kind: "array", node: {
            table: "flashpoint_loot_contents", fields: [["itemType", "type_id", "int"], quantity],
          } },
        ],
      },
    }],
  });
}

function savedTrades() {
  return numericGroupRoots("trades", "character_id", {
    table: "flashpoint_exchanges",
    fields: [["sequence", "sequence", "int"], ["lastReceiptID", "last_receipt_id", "text"]],
    children: [object("pending", "flashpoint_exchange_intents", [
      id, characterID, instanceID, ["shipID", "ship_id", "int"], ["targetID", "target_item_id", "int"], ["multiplier", "multiplier", "int"],
    ], [
      { property: "requests", kind: "array", node: {
        table: "flashpoint_exchange_inputs",
        fields: [
          ["itemID", "item_id", "int"], quantity, ["expectedTypeID", "expected_type_id", "int"],
          ["expectedOwnerID", "expected_owner_id", "int"], ["expectedLocationID", "expected_location_id", "int"],
          ["expectedFlagID", "expected_flag_id", "int"],
        ],
      } },
      { property: "outputs", kind: "array", node: {
        table: "flashpoint_exchange_outputs",
        fields: [typeID, quantity, ownerID, ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"]],
      } },
    ])],
  });
}

function flashpointSchema() {
  return nestedRecordSchema("observatoryFlashpointReplay", [
    ...completionReceipts(), ...pendingRewards(), ...savedLoot(), ...savedTrades(),
  ]) + `
CREATE INDEX flashpoint_receipts_by_instance ON flashpoint_receipts(instance_id, receipt_id);
CREATE INDEX flashpoint_reward_outbox_by_receipt ON flashpoint_reward_outbox(receipt_id);
`;
}

module.exports = { flashpointSchema };
