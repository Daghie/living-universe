// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

function map(property, table, fields, children = [], valueProperty = null) {
  return { property, kind: "map", valueProperty, node: { table, fields, children } };
}

function array(property, table, fields, children = []) {
  return { property, kind: "array", node: { table, fields, children } };
}

function goalMetadata(key, table) {
  return {
    when: `NEW.key = '${key}'`,
    node: { table, fields: [["version", "format_version", "int"], ["description", "description", "text"], ["updatedAt", "updated_at_iso", "text"]] },
  };
}

const currencyFields = [["units", "whole_isk", "real"], ["nanos", "nano_isk", "real"]];
const organizationFields = [["corporationID", "corporation_id", "int"], ["characterID", "character_id", "int"]];
const sequentialID = [["sequential", "sequential_id", "int"]];

function goalOrganization(property) {
  return object(property, `corporation_goal_${property}s`, organizationFields, [
    object("corporation", `corporation_goal_${property}_corporations`, sequentialID),
    object("character", `corporation_goal_${property}_characters`, sequentialID),
  ]);
}

function goalSchema() {
  const [modernCollection, goals] = groupedRecordRoots("goalsByID", {
    table: "corporation_goals",
    fields: [
      ["goalID", "recorded_goal_id", "text"], ["corporationID", "corporation_id", "int"],
      ["creatorCharacterID", "legacy_creator_character_id", "int"], ["createdByCharacterID", "creator_character_id", "int"],
      ["createdAtMs", "created_unix_ms", "real"], ["updatedAtMs", "updated_unix_ms", "real"],
      ["deletedAtMs", "deleted_unix_ms", "real"], ["closedAtMs", "closed_unix_ms", "real"],
      ["completedAtMs", "completed_unix_ms", "real"], ["expiredAtMs", "expired_unix_ms", "real"],
      ["finishedAtMs", "finished_unix_ms", "real"], ["dueAtMs", "due_unix_ms", "real"],
      ["name", "name", "text"], ["description", "description", "text"], ["career", "career", "real"],
      ["desiredProgress", "desired_progress", "real"], ["currentProgress", "current_progress", "real"],
      ["participationLimit", "participation_limit", "real"], ["contributionLimit", "contribution_limit", "real"],
      ["scalar", "scalar", "real"], ["state", "state", "int"], ["expiredNoticeSent", "expired_notice_sent", "bool"],
      ["contributionConfig", "contribution_configuration_base64", "text"],
      ["contributionConfigurationBase64", "legacy_contribution_configuration_base64", "text"],
    ],
    constraints: [
      "source_collection TEXT GENERATED ALWAYS AS (substr(legacy_key, 1, instr(legacy_key, char(31)) - 1)) STORED",
      "goal_key TEXT GENERATED ALWAYS AS (substr(legacy_key, instr(legacy_key, char(31)) + 1)) STORED",
    ],
    children: [
      goalOrganization("assigner"), goalOrganization("assignee"),
      object("deliverItem", "corporation_goal_deliveries", [["typeID", "type_id", "int"], ["officeID", "office_id", "int"]]),
      array("rewardPools", "corporation_goal_rewards", [
        ["period", "reward_period", "int"], ["assetUUID", "asset_uuid", "text"], ["index", "reward_index", "int"], ...currencyFields,
      ], [
        object("amount", "corporation_goal_reward_amounts", currencyFields),
        object("isk", "corporation_goal_reward_isk", currencyFields, [object("amount", "corporation_goal_reward_isk_amounts", currencyFields)]),
      ]),
      map("contributors", "corporation_goal_contributors", [
        ["characterID", "character_id", "int"], ["progress", "progress", "real"],
        ["rewardTotal", "reward_total_units", "real"], ["rewardRedeemed", "reward_redeemed_units", "real"],
        ["earningsTotal", "legacy_earnings_total", "int"], ["earningsRedeemed", "legacy_earnings_redeemed", "int"],
        ["contributionsCount", "contribution_count", "int"], ["contributedAtMs", "contributed_unix_ms", "real"],
        ["lastContributedAtMs", "last_contributed_unix_ms", "int"],
      ]),
      // LU seam (port 261126.2): private work outcomes keyed by work key, kept on the progress row for atomic
      // acceptance (services/corporation/corpGoalsState.js normalizeGoalRecord :285, recordGoalContribution :835/:855).
      scalarCollection("workReceipts", "corporation_goal_work_receipts", "receipt_json", "map", "json"),
      object("funding", "corporation_goal_funding", [
        ["state", "state", "text"], ["assetID", "asset_id", "text"], ["accountKey", "wallet_division", "int"],
        ["perUnitCents", "cents_per_unit", "int"], ["reservedCents", "reserved_cents", "int"],
        ["paidCents", "paid_cents", "int"], ["refundedCents", "refunded_cents", "int"], ["reservedAtMs", "reserved_unix_ms", "int"],
      ], [
        map("claimIntents", "corporation_goal_claim_intents", [["key", "command_id", "text"], ["units", "units", "real"], ["cents", "amount_cents", "int"]]),
        object("refundIntent", "corporation_goal_refund_intents", [["key", "command_id", "text"], ["cents", "amount_cents", "int"]]),
      ]),
    ],
  });
  // Both producers persist this domain under different wrappers. A stored goal
  // keeps its wrapper so their distinct readers retain the same records.
  const [legacyCollection, legacyGoals] = groupedRecordRoots("records", { table: "corporation_goal_legacy", fields: [] });
  return nestedRecordSchema("corporationGoals", [
    goalMetadata("meta", "corporation_goal_metadata"), goalMetadata("_meta", "corporation_goal_legacy_metadata"),
    modernCollection, legacyCollection, { ...goals, when: `(${goals.when} OR ${legacyGoals.when})` },
  ]) + "CREATE INDEX corporation_goal_owner ON corporation_goals(corporation_id, source_collection, goal_key);";
}

const voteOptionFields = [
  ["optionID", "option_id", "int"], ["parameter", "parameter", "int"],
  ["parameter1", "parameter_1", "int"], ["parameter2", "parameter_2", "int"],
];

// Added after schema 35 shipped. Existing saves get these columns from
// shared-schema/upgrades.js; keep both lists the same.
const voteCaseResultFields = [
  ["weightsAtDeadline", "weights_at_deadline", "int"], ["weightsFinal", "weights_final", "int"],
  ["resultOptionID", "result_option_id", "int"],
];

function voteSchema() {
  return nestedRecordSchema("corporationVotes", [{
    when: "NEW.key = '_meta'",
    node: { table: "corporation_vote_metadata", fields: [["nextVoteCaseID", "next_vote_case_id", "int"]] },
  }, ...numericGroupRoots("corporations", "corporation_id", {
    table: "corporation_vote_owners",
    fields: [],
    children: [
      map("voteCases", "corporation_vote_cases", [
        ["voteCaseID", "vote_case_id", "int"], ["corporationID", "corporation_id", "int"],
        ["voteType", "vote_type", "int"], ["voteCaseText", "vote_text", "text"], ["description", "description", "text"],
        ["startDateTime", "start_filetime", "filetimeWithLegacy"], ["endDateTime", "end_filetime", "filetimeWithLegacy"],
        ["createdByCharacterID", "creator_character_id", "int"],
        ...voteCaseResultFields,
      ]),
      map("optionsByVoteCaseID", "corporation_vote_option_sets", [], [
        array("options", "corporation_vote_options", [...voteOptionFields, ["optionText", "option_text", "text"]]),
      ], "options"),
      map("votesByVoteCaseID", "corporation_vote_ballot_sets", [], [
        map("ballots", "corporation_vote_ballots", [
          ["voteCaseID", "vote_case_id", "int"], ["characterID", "character_id", "int"], ["optionID", "option_id", "int"],
          ["castDateTime", "cast_filetime", "filetimeWithLegacy"], ["voteWeight", "vote_weight", "int"],
        ]),
      ], "ballots"),
      map("actionStatesByVoteCaseID", "corporation_vote_actions", [
        ...voteOptionFields, ["actedUpon", "acted_upon", "intOrBoolean"], ["inEffect", "in_effect", "intOrBoolean"],
        ["timeActedUpon", "acted_filetime", "filetimeWithLegacy"], ["timeRescended", "rescinded_filetime", "filetimeWithLegacy"],
        ["expires", "expiration_filetime", "filetimeWithLegacy"],
      ]),
    ],
  })]);
}

module.exports = {
  corporationGovernanceSchemas: { corporationGoals: goalSchema, corporationVotes: voteSchema },
  voteCaseResultFields,
};
