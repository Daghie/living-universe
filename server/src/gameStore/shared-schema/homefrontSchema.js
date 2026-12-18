// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, groupedRecordRoots, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { object, vector } = require("./inventorySpaceSchema");
const { conditionNode } = require("./itemConditionSchema");

const extension = { table: "homefront_state_documents", values: "homefront_state_values", view: "homefrontStateDocumentJson" };
const characterID = ["characterID", "character_id", "int"];
const typeID = ["typeID", "type_id", "int"];
const contentKey = ["key", "content_key", "text"];
const status = ["status", "status", "text"];
const completedAt = ["completedAtMs", "completed_at_ms", "real"];
const elapsed = ["elapsedMs", "elapsed_ms", "real"];

function keyed(property, table, fields, children = [], valueProperty) {
  return { property, kind: "map", valueProperty, node: { table, fields, children } };
}

function cargoState(prefix) {
  return object("pendingDelivery", `${prefix}_deliveries`, [
    contentKey, characterID, ["itemID", "source_item_id", "int"], ["amount", "quantity", "int"], ["nowMs", "created_at_ms", "real"],
  ], [scalarCollection("presentCharacterIDs", `${prefix}_delivery_pilots`, "character_id")]);
}

function actorSlots(prefix) {
  const slot = keyed("slots", `${prefix}_actors`, [
    contentKey, ["role", "role", "text"], typeID, ["entityID", "entity_id", "int"],
    ["createdAtMs", "created_elapsed_ms", "real"], ["deadAtMs", "died_elapsed_ms", "real"],
    ["expiresAtMs", "expires_elapsed_ms", "real"], ["aggressedAtMs", "aggressed_elapsed_ms", "real"],
  ], [vector("exitPosition", `${prefix}_actor_exit_positions`)]);
  slot.node.extensions = extension;
  return slot;
}

function caches(prefix) {
  return keyed("caches", `${prefix}_artifact_caches`, [
    ["rockKey", "rock_key", "text"], ["wave", "wave", "int"], status, ["wreckID", "wreck_id", "int"],
  ], [{ property: "loot", kind: "array", node: {
    table: `${prefix}_artifact_loot`, fields: [typeID, ["quantity", "quantity", "int"]],
  } }]);
}

function operations(table) {
  const health = { property: "health", kind: "map", node: conditionNode(`${table}_health`) };
  health.node.extensions = extension;
  return {
    table, extensions: extension,
    fields: [
      ["version", "format_version", "int"], ["family", "family", "text"], status,
      ["phase", "phase", "text"], ["failure", "failure_reason", "text"], ["runtimeError", "runtime_error", "text"],
      ["lastClientState", "last_client_state", "text"], ["seed", "selection_seed", "int"], ["cacheSeed", "cache_seed", "int"],
      elapsed, ["startedAtMs", "started_at_ms", "real"], ["lastTickAtMs", "last_tick_at_ms", "real"],
      ["phaseEndsAtMs", "phase_end_elapsed_ms", "real"], ["emptySinceMs", "empty_since_elapsed_ms", "real"],
      ["nextTrafficAtMs", "traffic_next_elapsed_ms", "real"], ["lastNoticeAtMs", "last_notice_at_ms", "real"],
      ["lastValuesAtMs", "last_client_values_at_ms", "real"], ["runtimeFailedAtMs", "runtime_failed_at_ms", "real"],
      ["wave", "wave", "int"], ["weather", "weather", "int"], ["weatherTier", "weather_tier", "int"],
      ["weatherCleanedUp", "weather_cleaned_up", "bool"], ["notified", "was_notified", "bool"],
      ["werpostActivated", "werpost_activated", "bool"],
      ["smugglerEscapes", "smuggler_escapes", "int"], ["arrivals", "arrivals", "int"], ["cutters", "cutters", "int"],
      ["pendingCutters", "pending_cutters", "int"], ["deliveries", "deliveries", "int"], ["salvaged", "salvaged", "int"],
      ["rocksCleared", "rocks_cleared", "int"], ["charges", "charges", "int"], ["selectedRock", "selected_rock", "int"],
      ["dreadShotsApplied", "dread_shots_applied", "int"],
    ],
    children: [
      keyed("contributions", `${table}_contributions`, [
        ["damage", "damage", "real"], ["repair", "repair", "real"], ["mining", "mining", "real"],
        ["hack", "hack", "real"], ["salvage", "salvage", "real"], ["delivery", "delivery", "real"],
        ["capacitor", "capacitor", "real"], ["neutralize", "neutralize", "real"], ["qualifiedAtMs", "qualified_at_ms", "real"],
      ]),
      actorSlots(table), health, caches(table), cargoState(table),
      scalarCollection("capacitors", `${table}_capacitors`, "charge_ratio", "map", "real"),
      scalarCollection("ore", `${table}_ore`, "remaining_quantity", "map", "real"),
      scalarCollection("hacks", `${table}_hacks`, "expires_elapsed_ms", "map", "real"),
      scalarCollection("resolved", `${table}_resolved`, "is_resolved", "map", "bool"),
      scalarCollection("civilianStrikes", `${table}_civilian_strikes`, "has_strike", "map", "bool"),
      scalarCollection("receiptIDs", `${table}_receipt_ids`, "receipt_id", "array", "text"),
      keyed("hackOutcomeReceipts", `${table}_hack_receipts`, [contentKey, characterID, ["nowMs", "committed_at_ms", "real"]]),
      keyed("resultNotifications", `${table}_result_notices`, [], [
        scalarCollection("pilots", `${table}_result_notice_pilots`, "is_sent", "map", "bool"),
      ], "pilots"),
      object("completion", `${table}_completions`, [completedAt], [
        scalarCollection("characterIDs", `${table}_completion_pilots`, "character_id"),
      ]),
      { property: "settlements", kind: "array", node: {
        table: `${table}_settlements`,
        fields: [contentKey, ["tier", "reward_tier", "int"], elapsed, completedAt],
        children: [scalarCollection("characterIDs", `${table}_settlement_pilots`, "character_id")],
      } },
    ],
  };
}

function receipts(table) {
  return {
    table, extensions: extension,
    fields: [
      ["id", "receipt_id", "text"], ["instanceID", "instance_id", "int"], ["systemID", "system_id", "int"],
      ["territory", "faction_id", "int"], ["operation", "operation_family", "text"], completedAt, contentKey,
    ],
    children: [{
      property: "participants", kind: "array", node: {
        table: `${table}_participants`, extensions: extension, fields: [characterID, ["isk", "isk_cents", "cents"]],
        children: [
          object("election", `${table}_election_credit`, [
            ["seasonID", "season_id", "int"], ["candidateKey", "candidate_key", "text"], ["index", "step_index", "int"],
          ]),
          object("walletOptions", `${table}_wallet_terms`, [
            ["entryTypeID", "entry_type_id", "int"], ["ownerID1", "issuer_id", "int"], ["ownerID2", "recipient_id", "int"],
            ["referenceID", "reference_id", "int"], ["description", "description", "text"],
            ["requireExactCredit", "require_exact_credit", "bool"],
          ]),
        ],
      },
    }],
  };
}

function homefrontSchema() {
  const pending = scalarCollection("receipts", "homefront_pending_rewards", "is_pending", "map", "bool");
  return typedStateDocumentSchema(extension) + nestedRecordSchema("homefrontReplay", [
    {
      when: "NEW.key = 'version'", valueProperty: "version",
      node: { table: "homefront_format", fields: [["version", "format_version", "int"]] },
    },
    {
      // Preserve the pre-v2 authority until Homefront applies its existing
      // replay rule. Some old wallet commands have different fingerprints.
      when: "NEW.key = 'state'",
      node: {
        table: "homefront_legacy_state", fields: [], extensions: extension,
        children: [
          { property: "operations", kind: "map", node: operations("homefront_legacy_operations") },
          { property: "receipts", kind: "map", node: receipts("homefront_legacy_receipts") },
          keyed("pending", "homefront_legacy_pending_pilots", [], [
            scalarCollection("receipts", "homefront_legacy_pending_rewards", "is_pending", "map", "bool"),
          ], "receipts"),
        ],
      },
    },
    ...numericGroupRoots("operations", "instance_id", operations("homefront_operations")),
    ...groupedRecordRoots("receipts", receipts("homefront_receipts")),
    ...numericGroupRoots("pending", "character_id", { table: "homefront_pending_pilots", fields: [], children: [pending] }, "receipts"),
  ]) + "CREATE INDEX homefront_receipts_by_instance ON homefront_receipts(instance_id, receipt_id);";
}

module.exports = { homefrontSchema };
