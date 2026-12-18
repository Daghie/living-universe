// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");

const numericOwner = "NEW.key = CAST(CAST(NEW.key AS INTEGER) AS TEXT) AND CAST(NEW.key AS INTEGER) BETWEEN 1 AND 9007199254740991";

function ownerRoot(table, ownerColumn, fields, children = [], valueProperty = null) {
  return {
    when: numericOwner,
    valueProperty,
    node: {
      table,
      fields,
      children,
      constraints: [`${ownerColumn} INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE`,
        `CHECK (legacy_key = CAST(${ownerColumn} AS TEXT) AND ${ownerColumn} BETWEEN 1 AND 9007199254740991)`],
    },
  };
}

function characterMap(table, property, node) {
  return ownerRoot(table, "character_id", [], [{ property, kind: "map", node }], property);
}

function skillsSchema() {
  return nestedRecordSchema("skills", [
    characterMap("character_skill_owners", "skills", {
      table: "character_skills",
      fields: [
        ["itemID", "item_id", "int"], ["typeID", "type_id", "int"], ["ownerID", "owner_id", "int"],
        ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"],
        ["categoryID", "category_id", "int"], ["groupID", "group_id", "int"], ["groupName", "group_name", "text"],
        ["itemName", "item_name", "text"], ["published", "published", "bool"],
        ["skillLevel", "skill_level", "int"], ["trainedSkillLevel", "trained_level", "int"],
        ["effectiveSkillLevel", "effective_level", "int"], ["virtualSkillLevel", "virtual_level", "int"],
        ["skillRank", "skill_rank", "real"], ["skillPoints", "skill_points", "int"],
        ["trainedSkillPoints", "trained_skill_points", "int"], ["inTraining", "in_training", "bool"],
        ["trainingStartSP", "training_start_sp", "int"], ["trainingDestinationSP", "training_destination_sp", "int"],
        ["trainingStartTime", "training_start_filetime", "decimal"], ["trainingEndTime", "training_end_filetime", "decimal"],
      ],
    }),
    {
      when: "NEW.key = '_nodeGraphGrantReceipts'",
      valueProperty: "characters",
      node: {
        table: "skill_grant_receipt_store",
        fields: [],
        children: [{
          property: "characters", kind: "map",
          node: {
            table: "skill_grant_receipt_owners",
            fields: [],
            children: [{
              property: "receipts", kind: "map",
              node: { table: "skill_grant_receipts", fields: [["fingerprint", "fingerprint", "text"]] },
            }],
          },
          valueProperty: "receipts",
        }],
      },
    },
  ]);
}

function queueEntries(property, table) {
  return {
    property,
    kind: "array",
    node: {
      table,
      fields: [
        ["typeID", "skill_type_id", "int"], ["toLevel", "target_level", "int"],
        ["trainingTypeID", "legacy_skill_type_id", "int"], ["trainingToLevel", "legacy_target_level", "int"],
      ],
    },
  };
}

function queueSchema() {
  return nestedRecordSchema("skillQueues", [
    ownerRoot("skill_training_queues", "character_id", [
      ["active", "active", "boolWithLegacy"], ["activeStartTime", "active_start_filetime", "decimalOrEmpty"],
      ["updatedAt", "updated_filetime", "decimal"],
    ], [
      queueEntries("queue", "skill_training_queue_entries"),
      queueEntries("entries", "legacy_skill_training_queue_entries"),
    ]),
  ]);
}

function planSchema(view, scope, ownerColumn, ownerFields, planFields = []) {
  return nestedRecordSchema(view, [
    ownerRoot(`${scope}_skill_plan_owners`, ownerColumn, ownerFields, [{
      property: "plans", kind: "map",
      node: {
        table: `${scope}_skill_plans`,
        fields: [
          ["planID", "plan_id", "text"], ["name", "name", "text"], ["description", "description", "text"],
          ["createdAt", "created_unix_ms", "real"], ["updatedAt", "updated_unix_ms", "real"], ...planFields,
        ],
        children: [{
          property: "requirements", kind: "array",
          node: {
            table: `${scope}_skill_plan_requirements`,
            fields: [["typeID", "skill_type_id", "int"], ["level", "required_level", "int"]],
          },
        }, {
          property: "milestones", kind: "map",
          node: {
            table: `${scope}_skill_plan_milestones`,
            fields: [
              ["milestoneID", "milestone_id", "text"], ["planID", "plan_id", "text"],
              ["description", "description", "text"], ["trainToTypeID", "goal_type_id", "int"],
              ["skillTypeID", "skill_type_id", "int"], ["level", "required_level", "int"],
            ],
          },
        }],
      },
    }]),
  ]);
}

const expertFields = [
  ["characterID", "character_id", "int"], ["typeID", "type_id", "int"],
  ["installedAtMs", "installed_unix_ms", "int"], ["expiresAtMs", "expires_unix_ms", "int"],
  ["sourceItemID", "source_item_id", "int"], ["grantReason", "grant_reason", "text"],
  ["updatedAtMs", "updated_unix_ms", "real"],
];

function expertSchema() {
  return nestedRecordSchema("characterExpertSystems", [
    characterMap("expert_system_owners", "installations", { table: "expert_system_installations", fields: expertFields }),
    {
      when: "NEW.key = '_campaignInstallReceipts'",
      valueProperty: "receipts",
      node: {
        table: "expert_system_campaign_receipt_store",
        fields: [],
        children: [{
          property: "receipts", kind: "map",
          node: {
            table: "expert_system_campaign_receipts",
            fields: [["fingerprint", "fingerprint", "text"]],
            children: [{
              property: "installEntry", kind: "object",
              node: { table: "expert_system_campaign_receipt_installations", fields: expertFields },
            }],
          },
        }],
      },
    },
  ]);
}

const skillSchemas = {
  skills: skillsSchema,
  skillQueues: queueSchema,
  skillPlans: () => planSchema("skillPlans", "personal", "character_id", [["activePlanID", "active_plan_id", "text"]]),
  corpSkillPlans: () => planSchema("corpSkillPlans", "corporate", "corporation_id", [], [["categoryID", "category_id", "text"]]),
  skillTradingState: () => nestedRecordSchema("skillTradingState", [
    ownerRoot("character_skill_trading", "character_id", [
      ["nextAlphaInjectionAt", "next_alpha_injection_filetime", "decimal"],
      ["nonDiminishingInjectionsRemaining", "non_diminishing_injections_remaining", "int"],
      ["updatedAt", "updated_filetime", "decimal"],
    ]),
  ]),
  characterExpertSystems: expertSchema,
};

module.exports = { skillSchemas };
