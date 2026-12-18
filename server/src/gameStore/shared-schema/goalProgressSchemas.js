// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");

function version(table) {
  return {
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table, fields: [["value", "format_version", "int"]] },
  };
}

function valueSets(property, table) {
  return {
    property, kind: "map", valueProperty: "values",
    node: { table, fields: [], children: [scalarCollection("values", `${table}_values`, "receipt_value", "array", "text")] },
  };
}

function achievementSchema() {
  const reachedAt = ["reachedAtMs", "reached_at_ms", "int"];
  return nestedRecordSchema("achievements", [
    version("achievement_metadata"),
    ...numericGroupRoots("characters", "owner_character_id", {
      table: "achievement_characters",
      fields: [
        ["version", "format_version", "int"], ["characterID", "character_id", "int"],
        ["totalScore", "total_score", "int"], ["equippedTitleId", "equipped_title_id", "text"],
        ["createdAtMs", "created_at_ms", "int"], ["updatedAtMs", "updated_at_ms", "int"],
      ],
      children: [{
        property: "achievementsById", kind: "map",
        node: {
          table: "achievement_progress",
          fields: [
            ["progressValue", "progress_value", "int"], ["completedAtMs", "completed_at_ms", "int"],
            ["updatedAtMs", "updated_at_ms", "int"],
          ],
          children: [
            valueSets("checklistValuesByType", "achievement_checklists"),
            valueSets("hiddenUniqueValuesByType", "achievement_contributions"),
            {
              property: "reachedMilestonesById", kind: "map",
              node: {
                table: "achievement_milestones",
                fields: [reachedAt, ["categoryPointsAwarded", "category_points", "int"]],
              },
            },
          ],
        },
      }, scalarCollection("categoryScoresById", "achievement_category_scores", "score", "map"), {
        property: "categoryMilestonesById", kind: "map", valueProperty: "milestones",
        node: {
          table: "achievement_categories", fields: [],
          children: [{
            property: "milestones", kind: "map",
            node: { table: "achievement_category_milestones", fields: [reachedAt] },
          }],
        },
      }, {
        property: "unclaimedSourcesByKey", kind: "map",
        node: {
          table: "achievement_unclaimed_rewards",
          fields: [
            ["sourceKind", "source_kind", "text"], ["sourceID", "source_id", "text"],
            ["milestoneID", "milestone_id", "text"], ["createdAtMs", "created_at_ms", "int"],
          ],
          children: [scalarCollection("rewardIds", "achievement_unclaimed_reward_ids", "reward_id", "array", "text")],
        },
      }, {
        property: "claimedRewardKeys", kind: "map",
        node: { table: "achievement_claimed_rewards", fields: [["claimedAtMs", "claimed_at_ms", "int"]] },
      }, scalarCollection("ownedTitleIds", "achievement_owned_titles", "title_id", "array", "text"), {
        property: "legacyTracker", kind: "object",
        node: {
          table: "achievement_legacy_tracker", fields: [["hasEverWarped", "has_ever_warped", "bool"]],
          children: [
            scalarCollection("completedByAchievementId", "achievement_tracker_completions", "completed_filetime", "map", "filetimeWithLegacy"),
            scalarCollection("eventCountsByName", "achievement_tracker_events", "event_count", "map"),
          ],
        },
      }],
    }),
  ]);
}

function dailyGoalSchema() {
  const goalFields = [
    ["uuid", "goal_id", "text"], ["templateKey", "template_key", "text"], ["progress", "progress_value", "int"],
    ["completed", "completed", "bool"], ["redeemed", "redeemed", "bool"], ["paidCompletion", "paid_completion", "bool"],
    ["completedAtMs", "completed_at_ms", "int"],
  ];
  return nestedRecordSchema("dailyGoals", [
    version("daily_goal_metadata"),
    ...numericGroupRoots("byCharacter", "character_id", {
      table: "daily_goal_periods",
      fields: [
        ["periodKey", "period_key", "text"], ["activeAfterMs", "active_after_ms", "int"],
        ["activeUntilMs", "active_until_ms", "int"], ["paidCompletions", "paid_completions", "int"],
      ],
      children: [["goals", "array", "daily_goal_entries"], ["bonus", "object", "daily_goal_bonuses"]].map(
        ([property, kind, table]) => ({
          property, kind, node: {
            table, fields: goalFields,
            children: [scalarCollection("seenKeys", `${table}_contributions`, "contribution_key", "array", "text")],
          },
        }),
      ),
    }),
    ...numericGroupRoots("monthly", "character_id", {
      table: "daily_goal_months",
      fields: [
        ["monthKey", "month_key", "text"], ["monthStartMs", "month_start_ms", "int"],
        ["monthEndMs", "month_end_ms", "int"], ["bonusDays", "bonus_days", "int"],
      ],
      children: [scalarCollection("countedPeriods", "daily_goal_credited_periods", "period_key", "array", "text"), {
        property: "milestones", kind: "map",
        node: {
          table: "daily_goal_monthly_milestones",
          fields: [
            ["uuid", "milestone_id", "text"], ["earnedAtMs", "earned_at_ms", "int"],
            ["claimed", "claimed", "bool"], ["claimedAtMs", "claimed_at_ms", "int"],
          ],
        },
      }],
    }),
    ...groupedRecordRoots("rewardSettlements", {
      table: "daily_goal_pending_rewards",
      fields: [
        ["settlementID", "settlement_id", "text"], ["kind", "reward_kind", "text"],
        ["characterID", "character_id", "int"], ["rewardUUID", "reward_id", "text"],
        ["sourceKey", "source_key", "text"], ["description", "description", "text"], ["isk", "isk_cents", "cents"],
        ["skillPoints", "skill_points", "int"], ["evermarks", "evermarks", "int"], ["iskApplied", "isk_applied", "bool"],
        ["skillPointsApplied", "skill_points_applied", "bool"], ["evermarksApplied", "evermarks_applied", "bool"],
        ["walletCommandID", "wallet_command_id", "text"], ["skillPointReceiptID", "skill_point_receipt_id", "text"],
        ["evermarkReceiptID", "evermark_receipt_id", "text"], ["createdAtMs", "created_at_ms", "int"],
      ],
      constraints: ["UNIQUE (settlement_id)"],
    }),
  ]);
}

module.exports = { goalProgressSchemas: { achievements: achievementSchema, dailyGoals: dailyGoalSchema } };
