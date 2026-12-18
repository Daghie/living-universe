// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { inventoryChangeNode } = require("./inventorySchema");
const { walletAdjustmentResult } = require("./walletSchema");
const { standingResult } = require("./customsSchemas");
const { missionRecordNode, standingDeltaFields } = require("./missionRecordNodes");

function array(property, table, fields, children = []) {
  return { property, kind: "array", node: { table, fields, children } };
}

// Added after schema 35 shipped. Existing saves get these columns from
// shared-schema/upgrades.js; keep both lists the same.
const finalizationResultAddedFields = [["storylineAgentID", "storyline_agent_id", "int"]];

const recipientFields = [
  ["characterID", "character_id", "int"],
  ["walletReward", "wallet_reward_cents", "cents"], ["walletRewardSecurityTax", "wallet_security_tax_cents", "cents"],
  ["walletRewardTax", "wallet_corporation_tax_cents", "cents"],
  ["walletBonusReward", "wallet_bonus_cents", "cents"], ["walletBonusSecurityTax", "wallet_bonus_security_tax_cents", "cents"],
  ["walletBonusTax", "wallet_bonus_corporation_tax_cents", "cents"],
  ["taxCorporationID", "tax_corporation_id", "int"], ["taxCorporationIsNPC", "tax_corporation_is_npc", "bool"],
  ["taxRate", "tax_rate", "real"], ["loyaltyPoints", "loyalty_points", "int"], ["loyaltyPointsTax", "loyalty_points_tax", "int"],
  ["loyaltyPointsNet", "loyalty_points_net", "int"], ["loyaltyPointTaxRate", "loyalty_points_tax_rate", "real"],
  ["loyaltyPointTaxCorporationID", "lp_tax_corporation_id", "int"],
  ["walletCommandID", "wallet_command_id", "text"], ["corpTaxCommandID", "corp_tax_command_id", "text"],
  ["walletBonusCommandID", "wallet_bonus_command_id", "text"], ["corpBonusTaxCommandID", "corp_bonus_tax_command_id", "text"],
  ["lpKey", "loyalty_points_key", "text"], ["corpLpTaxKey", "corp_loyalty_points_tax_key", "text"], ["standingKey", "standing_key", "text"],
  ["walletApplied", "wallet_applied", "bool"], ["walletBonusApplied", "wallet_bonus_applied", "bool"],
  ["corpTaxApplied", "corp_tax_applied", "bool"], ["corpTaxPaid", "corp_tax_paid_cents", "cents"],
  ["corpBonusTaxApplied", "corp_bonus_tax_applied", "bool"], ["corpBonusTaxPaid", "corp_bonus_tax_paid_cents", "cents"],
  ["lpApplied", "loyalty_points_applied", "bool"], ["corpLpTaxApplied", "corp_loyalty_points_tax_applied", "bool"],
  ["corpLpTaxPaid", "corp_loyalty_points_tax_paid", "int"], ["standingApplied", "standing_applied", "bool"],
];

function recipientChildren(prefix) {
  return [
    array("standingsChanges", `${prefix}_standing_requests`, standingDeltaFields),
    walletAdjustmentResult("walletResult", prefix),
    walletAdjustmentResult("walletBonusResult", `${prefix}_bonus`),
    object("lpResult", `${prefix}_lp_results`, [
      ["ownerID", "owner_id", "int"], ["issuerCorpID", "issuer_corporation_id", "int"],
      ["previousAmount", "previous_amount", "int"], ["amount", "amount", "int"], ["delta", "delta", "int"],
    ]),
    standingResult(prefix),
    scalarCollection("skippedLegs", `${prefix}_skipped_legs`, "error", "map", "text"),
  ];
}

const legFields = [
  ["legID", "leg_id", "int"], ["typeID", "type_id", "int"], ["quantity", "quantity", "int"],
  ["ownerID", "owner_id", "int"], ["escrowItemID", "escrow_item_id", "int"],
];

const cargoFields = [
  ...legFields, ["itemID", "item_id", "int"], ["sourceLocationID", "source_location_id", "int"], ["sourceFlagID", "source_flag_id", "int"],
  ["stageKey", "stage_key", "text"], ["returnKey", "return_key", "text"], ["commitKey", "commit_key", "text"],
  ["staged", "staged", "bool"], ["returned", "returned", "bool"], ["committed", "committed", "bool"],
  ["commitError", "commit_error", "text"],
];

const rewardFields = [
  ...legFields, ["destinationLocationID", "destination_location_id", "int"], ["destinationFlagID", "destination_flag_id", "int"],
  ["blueprintRuns", "blueprint_runs", "int"], ["blueprintMaterialLevel", "blueprint_material_level", "int"],
  ["blueprintProductivityLevel", "blueprint_productivity_level", "int"], ["original", "original_blueprint", "bool"],
  ["grantKey", "grant_key", "text"], ["deliverKey", "deliver_key", "text"], ["revokeKey", "revoke_key", "text"],
  ["granted", "granted", "bool"], ["delivered", "delivered", "bool"], ["revoked", "revoked", "bool"],
];

function scalarRoot(key, table, column) {
  return { when: `NEW.key = '${key}'`, valueProperty: "value", node: { table, fields: [["value", column, "int"]] } };
}

const missionSnapshot = { table: "mission_snapshots", view: "missionSnapshotJson" };

function missionSnapshotField(table) {
  return { property: "missionRecord", kind: "object", node: { table, fragment: missionSnapshot } };
}

function missionSettlementSchema() {
  const snapshotSql = nestedRecordSchema(missionSnapshot.view, [{
    when: "length(NEW.key) > 0", node: missionRecordNode(missionSnapshot.table),
  }]);
  return snapshotSql + nestedRecordSchema("missionRewardSettlements", [
    scalarRoot("version", "mission_reward_metadata", "format_version"),
    scalarRoot("nextOperationID", "mission_reward_allocator", "next_operation_id"),
    ...groupedRecordRoots("byOperationID", {
      table: "mission_reward_settlements",
      fields: [
        ["operationID", "operation_id", "text"], ["operationSequence", "operation_sequence", "int"],
        ["requestFingerprint", "request_fingerprint", "text"], ["agentID", "agent_id", "int"],
        ["missionSequence", "mission_sequence", "int"], ["escrowLocationID", "escrow_location_id", "entityID"],
        ["loyaltyPointCorporationID", "lp_issuer_corporation_id", "int"],
        ["standingPreservePrecision", "standing_preserve_precision", "bool"], ["continuationMissionID", "continuation_mission_id", "intOrText"],
        // Freeze the original static agent definition for recovery across data releases.
        ["agentRecord", "agent_snapshot_json", "json"],
        ["bonusAvailable", "bonus_available", "bool"],
        ["walletReversalCommandID", "wallet_reversal_command_id", "text"],
        ["walletBonusReversalCommandID", "wallet_bonus_reversal_command_id", "text"],
        ["corpTaxReversalCommandID", "corp_tax_reversal_command_id", "text"],
        ["corpBonusTaxReversalCommandID", "corp_bonus_tax_reversal_command_id", "text"],
        ["lpReversalKey", "loyalty_points_reversal_key", "text"], ["corpLpTaxReversalKey", "corp_lp_tax_reversal_key", "text"],
        ["walletReversed", "wallet_reversed", "bool"], ["walletBonusReversed", "wallet_bonus_reversed", "bool"],
        ["corpTaxReversed", "corp_tax_reversed", "bool"], ["corpBonusTaxReversed", "corp_bonus_tax_reversed", "bool"],
        ["lpReversed", "loyalty_points_reversed", "bool"], ["corpLpTaxReversed", "corp_loyalty_points_tax_reversed", "bool"],
        ["missionFinalized", "mission_finalized", "bool"], ["recoveryHoldError", "recovery_hold_error", "text"],
        ["rejectionError", "rejection_error", "text"], ["createdAt", "created_at_iso", "text"],
        ...recipientFields,
      ],
      constraints: ["UNIQUE (operation_id)"],
      children: [
        missionSnapshotField("mission_reward_missions"),
        object("rewardTarget", "mission_reward_targets", [
          ["ownerID", "owner_id", "int"], ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"],
        ]),
        array("cargoLegs", "mission_reward_cargo_legs", cargoFields),
        array("rewardLegs", "mission_reward_item_legs", rewardFields),
        ...recipientChildren("mission_reward_pilot"),
        array("shares", "mission_reward_shares", recipientFields, recipientChildren("mission_reward_share")),
        object("finalizationResult", "mission_reward_finalizations", [
          ["finalized", "finalized", "bool"], ["completedNow", "completed_now", "bool"],
          ["recovered", "recovered", "bool"], ...finalizationResultAddedFields,
        ], [
          missionSnapshotField("mission_reward_finalized_missions"),
          object("continuation", "mission_reward_continuations", [["agentRecord", "agent_snapshot_json", "json"]],
            [missionSnapshotField("mission_reward_continuation_missions")]),
        ]),
        { property: "cargoChanges", kind: "array", node: inventoryChangeNode("mission_reward_cargo") },
        { property: "rewardChanges", kind: "array", node: inventoryChangeNode("mission_reward_inventory") },
      ],
    }),
  ]);
}

module.exports = { missionSettlementSchema, finalizationResultAddedFields };
