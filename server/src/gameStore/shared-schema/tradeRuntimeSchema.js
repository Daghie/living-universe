// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { inventoryChangeNode, inventorySnapshotNode } = require("./inventorySchema");

const originFields = [
  ["ownerID", "owner_id", "int"], ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"],
  ["loadedChargeModuleID", "loaded_charge_module_id", "int"],
];
const legFields = [["idempotencyKey", "idempotency_key", "text"], ["status", "status", "text"]];
const compensationFields = [["compensationKey", "compensation_key", "text"], ["compensationStatus", "compensation_status", "text"]];

function itemLegs(property, prefix, completion) {
  const children = [
    { property: "sourceItem", kind: "object", node: inventorySnapshotNode(`${prefix}_sources`) },
    object("destination", `${prefix}_destinations`, originFields),
  ];
  if (completion) children.push({ property: "changes", kind: "array", node: inventoryChangeNode(prefix) });
  return { property, kind: "array", node: {
    table: `${prefix}_legs`,
    fields: [["itemID", "item_id", "int"], ["reason", "reason", "text"], ...legFields, ...(completion ? compensationFields : [])],
    children,
  } };
}

function tradeRuntimeSchema() {
  const phase = ["phase", "phase", "text"];
  return nestedRecordSchema("tradeRuntime", [{
    when: "NEW.key = '_meta'",
    node: { table: "trade_metadata", fields: [["nextTradeContainerID", "next_trade_container_id", "int"]] },
  }, {
    when: "NEW.key <> '_meta'",
    node: {
      table: "player_trades",
      constraints: [
        "container_key INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE",
        "CHECK (container_key BETWEEN 910000000001 AND 9007199254740991 AND CAST(container_key AS TEXT) = legacy_key)",
      ],
      fields: [
        ["schemaVersion", "format_version", "int"], ["tradeID", "trade_id", "text"], ["tradeContainerID", "trade_container_id", "int"],
        ["dockedLocationID", "docked_location_id", "int"], ["dockedLocationKind", "docked_location_kind", "text"],
        ["solarSystemID", "solar_system_id", "int"], ["status", "status", "text"],
        ["nextStageID", "next_stage_id", "int"], ["completionGeneration", "next_completion_generation", "int"],
        ["updatedAt", "updated_at_iso", "text"],
      ],
      children: [
        scalarCollection("traders", "trade_participants", "character_id"),
        scalarCollection("participantClientIDs", "trade_session_participants", "client_id"),
        scalarCollection("moneyOffers", "trade_money_offers", "amount_cents", "array", "cents"),
        scalarCollection("offerStates", "trade_offer_states", "state_code", "array", "intOrBoolean"),
        // This is the frozen client KeyVal and packed-row envelope per side.
        // The mutable offer, amounts and item custody use typed relations.
        scalarCollection("offerManifests", "trade_offer_manifests", "wire_payload_json", "array", "json"),
        { property: "stagedItemOrigins", kind: "map", node: { table: "trade_item_origins", fields: originFields } },
        object("pendingStage", "trade_pending_stages", [
          ["stageID", "stage_id", "int"], ["actorID", "actor_id", "int"], ["quantity", "quantity", "int"],
          ["idempotencyKey", "idempotency_key", "text"],
        ], [
          { property: "item", kind: "object", node: inventorySnapshotNode("trade_pending_stage_items") },
          object("originContext", "trade_pending_stage_origins", originFields),
        ]),
        object("abortSaga", "trade_aborts", [phase], [itemLegs("legs", "trade_abort_items", false)]),
        object("completionSaga", "trade_completions", [
          phase, ["generation", "generation", "int"], ["operationKey", "operation_key", "text"],
          ["walletPreflightPassed", "wallet_preflight_passed", "bool"],
        ], [
          itemLegs("itemLegs", "trade_completion_items", true),
          { property: "walletLegs", kind: "array", node: {
            table: "trade_completion_wallet_legs",
            fields: [
              ["characterID", "character_id", "int"], ["counterpartyID", "counterparty_id", "int"], ["amount", "amount_cents", "cents"],
              ["ownerID1", "wallet_first_owner_id", "int"], ["ownerID2", "wallet_second_owner_id", "int"],
              ["referenceID", "wallet_reference_id", "int"], ["description", "description", "text"], ...legFields, ...compensationFields,
            ],
          } },
        ]),
      ],
    },
  }]);
}

module.exports = { tradeRuntimeSchema };
