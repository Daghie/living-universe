// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

function matcher(property, prefix) {
  return object(property, `${prefix}_matchers`, [], [{
    property: "values", kind: "array", node: {
      table: `${prefix}_matcher_groups`, fields: [["value_type", "value_type", "text"]],
      children: [scalarCollection("values", `${prefix}_matcher_values`, "match_value", "array", "text")],
    },
  }]);
}

function configuration() {
  return object("configuration", "freelance_configurations", [], [
    object("contribution_method", "freelance_contribution_methods", [["name", "name", "text"]]),
    object("version", "freelance_configuration_versions", [
      ["major", "major", "int"], ["minor", "minor", "int"], ["patch", "patch", "int"],
    ], [
      scalarCollection("prerelease_tags", "freelance_configuration_prereleases", "tag", "array", "text"),
      scalarCollection("build_tags", "freelance_configuration_build_tags", "tag", "array", "text"),
    ]),
    {
      property: "parameters", kind: "array",
      node: {
        table: "freelance_configuration_parameters", fields: [["key", "parameter_key", "text"]],
        children: [
          matcher("matcher", "freelance_parameter"),
          object("options", "freelance_parameter_options", [], [
            scalarCollection("selected", "freelance_selected_options", "option_key", "array", "text"),
          ]),
          object("boolean", "freelance_parameter_booleans", [["value", "enabled", "bool"]]),
          object("corporation_item_delivery", "freelance_delivery_parameters", [], [
            matcher("item_type", "freelance_delivery_item"),
            matcher("corporation_office_location", "freelance_delivery_office"),
          ]),
        ],
      },
    },
  ]);
}

function funding() {
  return object("funding", "freelance_funding", [
    ["state", "state", "text"], ["cents", "legacy_escrow_cents", "int"], ["escrowCents", "escrow_cents", "int"],
    ["totalCents", "total_cents", "int"], ["feeCents", "fee_cents", "int"], ["payerCorporationID", "payer_corporation_id", "int"],
    ["accountKey", "wallet_division", "int"], ["escrowRemainingCents", "escrow_remaining_cents", "int"],
    ["refundedCents", "refunded_cents", "int"], ["paidCents", "paid_cents", "int"], ["refundComplete", "refund_complete", "bool"],
  ], [object("refundIntent", "freelance_refund_intents", [["key", "command_id", "text"], ["cents", "amount_cents", "int"]])]);
}

function participants() {
  const claimFields = [["key", "command_id", "text"], ["units", "earned_units", "int"], ["cents", "amount_cents", "int"]];
  return {
    property: "participants", kind: "map",
    node: {
      table: "freelance_participants",
      fields: [
        ["characterID", "character_id", "int"], ["state", "state", "int"], ["progress", "progress_units", "int"],
        ["unitsUnredeemed", "unredeemed_units", "int"], ["redeemedUnits", "redeemed_units", "int"],
        ["contributionsCount", "contribution_count", "int"], ["committedAtMs", "committed_at_ms", "int"],
        ["leftAtMs", "left_at_ms", "int"], ["lastContributionAtMs", "last_contribution_at_ms", "int"],
      ],
      children: [
        object("claimIntent", "freelance_claim_intents", claimFields),
        object("lastClaim", "freelance_last_claims", claimFields),
      ],
    },
  };
}

function projectGroups() {
  return groupedRecordRoots("projects", {
    table: "freelance_projects",
    fields: [
      ["projectID", "project_id", "text"], ["id", "legacy_id", "text"], ["ownerCorporationID", "owner_corporation_id", "int"],
      ["creatorCharacterID", "creator_character_id", "int"], ["state", "state", "int"], ["name", "name", "text"],
      ["description", "description", "text"], ["career", "career", "int"], ["createdMs", "created_at_ms", "int"],
      ["deadlineMs", "deadline_at_ms", "int"], ["finishTimeMs", "finished_at_ms", "int"],
      ["targetProgress", "target_units", "int"], ["currentProgress", "progress_units", "int"], ["progress", "legacy_progress_units", "int"],
      ["accessListID", "access_list_id", "int"], ["noAccessList", "no_access_list", "bool"],
      ["createdBy", "created_by", "text"], ["updatedMs", "updated_at_ms", "int"],
      ["requestID", "request_id", "text"], ["creationFingerprint", "creation_fingerprint", "text"],
    ],
    constraints: ["UNIQUE (project_id)"],
    children: [
      object("contributionModifiers", "freelance_contribution_modifiers", [
        ["contributionsPerParticipantLimit", "contributions_per_participant_limit", "int"],
        ["progressPerContributionLimit", "progress_per_contribution_limit", "int"], ["scalarMultiplier", "scalar_multiplier", "real"],
      ]),
      object("participationRestrictions", "freelance_participation_restrictions", [
        ["maxCommittedParticipants", "max_committed_participants", "int"],
        ["minCharacterAgeDays", "min_character_age_days", "int"], ["maxCharacterAgeDays", "max_character_age_days", "int"],
      ]),
      scalarCollection("broadcastSolarSystemIDs", "freelance_broadcast_systems", "solar_system_id"),
      object("reward", "freelance_unit_rewards", [
        ["payoutPerUnit", "legacy_payout_cents_per_unit", "cents"], ["payoutPerUnitCents", "payout_cents_per_unit", "int"],
      ]),
      {
        property: "expectedCost", kind: "map",
        node: {
          table: "freelance_expected_costs",
          fields: [["units", "whole_units", "entityID"], ["nanos", "fractional_nanos", "intOrText"]],
        },
      },
      configuration(), participants(), funding(),
    ],
  });
}

function deliveryGroups() {
  const locationFields = [
    ["ownerID", "owner_id", "entityID"], ["locationID", "location_id", "entityID"], ["flagID", "inventory_flag", "int"],
  ];
  const endpointFields = [["kind", "location_kind", "text"], ...locationFields];
  return groupedRecordRoots("deliveries", {
    table: "freelance_deliveries",
    fields: [
      ["deliveryID", "delivery_id", "text"], ["projectID", "project_id", "text"], ["characterID", "character_id", "int"],
      ["itemID", "item_id", "entityID"], ["requestKey", "request_key", "text"], ["fingerprint", "request_fingerprint", "text"],
      ["quantityRequested", "quantity_requested", "int"], ["quantityDelivered", "quantity_delivered", "int"],
      ["quantityReturned", "quantity_returned", "int"], ["status", "status", "text"], ["state", "legacy_state", "text"],
      ["createdMs", "created_at_ms", "int"], ["completedMs", "completed_at_ms", "int"],
      ["custodyKey", "custody_command_id", "text"], ["errorMsg", "error", "text"],
    ],
    constraints: ["UNIQUE (delivery_id)"],
    children: [
      object("sourceSnapshot", "freelance_source_items", [
        ...locationFields, ["typeID", "type_id", "int"], ["singleton", "singleton", "int"],
        ["stacksize", "quantity", "int"], ["inventoryCustodyRevision", "inventory_custody_revision", "int"],
      ]),
      object("command", "freelance_delivery_commands", [
        ["actor", "actor_id", "int"], ["reason", "reason", "text"], ["idempotencyKey", "command_id", "text"],
      ], [
        object("items", "freelance_delivery_command_items", [["itemID", "item_id", "entityID"], ["quantity", "quantity", "int"]]),
        object("from", "freelance_delivery_origins", endpointFields),
        object("to", "freelance_delivery_destinations", endpointFields),
      ]),
    ],
  });
}

function freelanceSchema() {
  return nestedRecordSchema("freelanceProjects", [{
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table: "freelance_metadata", fields: [["value", "format_version", "int"]] },
  }, ...projectGroups(), ...deliveryGroups()]);
}

module.exports = { freelanceSchema };
