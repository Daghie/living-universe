// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");

function keyed(property, table, fields, children = [], constraints = [], trailingFields = []) {
  return { property, kind: "map", node: { table, fields, children, constraints, trailingFields } };
}

function campaignSchema() {
  return nestedRecordSchema("campaignTrailProgress", [{
    when: "NEW.key GLOB '[1-9]*' AND NEW.key NOT GLOB '*[^0-9]*'",
    node: {
      table: "campaign_characters",
      fields: [
        ["seasonID", "season_id", "int"], ["routeVersion", "route_version", "int"],
        ["rewardTrackVersion", "reward_track_version", "int"], ["points", "points", "int"],
        ["candidateKey", "candidate_key", "text"], ["startedAtMs", "started_at_ms", "int"],
        ["selectedAtMs", "selected_at_ms", "int"],
      ],
      constraints: [
        "character_id INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE",
        "CHECK (character_id BETWEEN 1 AND 9007199254740991 AND CAST(character_id AS TEXT) = legacy_key)",
      ],
      children: [
        keyed("completed", "campaign_completed_steps", [
          ["completedAtMs", "completed_at_ms", "int"], ["itemID", "waypoint_id", "entityID"],
        ]),
        object("pendingClaim", "campaign_pending_arrivals", [
          ["challengeID", "challenge_id", "int"], ["arrivedAtMs", "arrived_at_ms", "int"],
        ]),
        ...["mining", "trading", "missions", "exploration", "combat", "fw", "homefront"].map(activity => object(
          activity, `campaign_${activity}_progress`, [
            ["claims", "claims", "int"], ["readyAtMs", "ready_at_ms", "int"],
            activity === "mining" ? ["volume", "volume_m3", "real"] : ["count", "completion_count", "int"],
          ],
        )),
        ...[
          ["claimedRewards", "claimed_rewards"], ["announcedRewards", "announced_rewards"],
          ["missionReceipts", "mission_receipts"], ["depotReceipts", "depot_receipts"],
          ["fabricatorReceipts", "fabricator_receipts"], ["fwReceipts", "fw_receipts"],
          ["homefrontReceipts", "homefront_receipts"],
        ].map(([property, name]) => scalarCollection(property, `campaign_${name}`, "acknowledged", "map", "bool")),
        ...[["depotPending", "depots"], ["fabricatorPending", "fabricators"]].map(([property, name]) => keyed(
          property, `campaign_pending_${name}`, [
            ["instanceID", "instance_id", "int"], ["key", "content_key", "text"],
          ],
        )),
        object("outreachPendingTrade", "campaign_pending_trades", [
          ["receiptKey", "receipt_key", "text"], ["earningEligible", "earning_eligible", "bool"],
          ["startedAtMs", "started_at_ms", "int"], ["challengeID", "challenge_id", "int"],
          ["receivedQuantity", "received_quantity", "int"],
        ], [object("fingerprint", "campaign_pending_trade_identity", [
          ["characterID", "character_id", "int"], ["shipID", "ship_id", "entityID"], ["centerID", "center_id", "entityID"],
          ["recipeID", "recipe_id", "int"], ["multiplier", "multiplier", "int"],
        ])]),
      ],
    },
  }]);
}

function eventLifecycleSchema() {
  const windowDates = [["startsAt", "starts_at", "text"], ["endsAt", "ends_at", "text"]];
  const scheduleSnapshot = object("scheduleSnapshot", "event_schedule_snapshots", [
    ["id", "event_id", "text"], ["enabled", "enabled", "bool"], ...windowDates,
    ["startsAtMs", "starts_at_ms", "int"], ["endsAtMs", "ends_at_ms", "int"],
    ["traderEndsAtMs", "trader_ends_at_ms", "int"], ["traderGraceDays", "trader_grace_days", "int"],
  ], [object("bonuses", "event_schedule_bonuses", [
    ["warpSpeedPercent", "warp_speed_pct", "real"], ["hybridTrackingPercent", "hybrid_tracking_pct", "real"],
    ["localArmorRepairPercent", "local_armor_repair_pct", "real"],
  ])]);
  // Deadline IDs are hashes of JSON.stringify(event), so reconstruct ordered
  // objects even when the input configuration named its fields in another order.
  scheduleSnapshot.node.preserveOrder = true;
  scheduleSnapshot.node.children[0].node.preserveOrder = true;
  return nestedRecordSchema("eventLifecycle", [{
    when: "length(NEW.key) > 0",
    node: {
      table: "event_instances",
      fields: [],
      children: [
        object("runWindow", "event_run_windows", [["version", "format_version", "int"], ...windowDates]),
        scalarCollection("deadlines", "event_deadlines", "recorded_at_ms", "map"),
        object("conclusion", "event_conclusions", [
          ["participants", "participant_count", "int"], ["winner", "winner_key", "text"], ["outcome", "outcome", "text"],
          ["endsAtMs", "ends_at_ms", "int"], ["traderEndsAtMs", "trader_ends_at_ms", "int"],
          ["recordedAtMs", "recorded_at_ms", "int"], ["policy", "policy", "text"],
        ], [
          scalarCollection("totals", "event_candidate_totals", "points", "map"),
          scalarCollection("leaders", "event_leaders", "candidate_key", "array", "text"),
          scheduleSnapshot,
        ]),
      ],
    },
  }]);
}

const FW_HUB_FIELDS = [
  ["hubShield", "hub_shield", "real"], ["hubArmorDamage", "hub_armor_damage", "real"],
  ["hubHullDamage", "hub_hull_damage", "real"], ["hubDamagedAtMs", "hub_damaged_at_ms", "int"],
  ["transferAtMs", "hub_transfer_at_ms", "int"],
];

function fwOpenSchema({ schema35 = false, existingRoots = 0 } = {}) {
  const pendingGroups = keyed("pending", "fw_pending_pilots", [], [
    scalarCollection("receipts", "fw_pending_rewards", "pending", "map", "bool"),
  ]);
  pendingGroups.valueProperty = "receipts";
  return nestedRecordSchema("fwOpenReplay", [{
    when: "NEW.key = 'state'",
    node: {
      table: "fw_replay_state",
      fields: [],
      children: [
        keyed("systems", "fw_occupation_state", [
          ["occupier", "occupier_id", "int"], ["score", "victory_points", "real"],
          ["threshold", "victory_threshold", "real"], ["dateTaken", "taken_filetime", "filetimeWithLegacy"],
          ...(schema35 ? [] : FW_HUB_FIELDS),
        ]),
        keyed("receipts", "fw_completion_receipts", [
          ["id", "receipt_id", "text"], ["instanceID", "instance_id", "int"],
          ["systemID", "system_id", "int"], ["faction", "faction_id", "int"],
          ["completedAtMs", "completed_at_ms", "int"], ["mode", "completion_mode", "text"], ["archetypeID", "archetype_id", "int"],
        ], [{
          property: "participants", kind: "array",
          node: {
            table: "fw_reward_participants",
            fields: [
              ["characterID", "character_id", "int"], ["lp", "loyalty_points", "int"], ["issuerID", "issuer_id", "int"],
              ["corporationID", "corporation_id", "int"], ["allianceID", "alliance_id", "int"],
            ],
            children: [object("election", "fw_reward_campaign_eligibility", [
              ["seasonID", "season_id", "int"], ["candidateKey", "candidate_key", "text"], ["index", "step_index", "int"],
            ])],
            trailingFields: schema35 ? [] : [["grossLp", "gross_loyalty_points", "int"], ["corpLpTax", "corporation_lp_tax", "int"]],
          },
        }], [
          "CHECK (instance_id IS NOT NULL AND instance_id BETWEEN 1 AND 9007199254740991)",
          "CHECK (receipt_id IS NOT NULL AND receipt_id = member_key AND receipt_id = 'fw-open-v1:' || instance_id)",
          "UNIQUE (instance_id)",
        ], schema35 ? [] : [["replacementAtMs", "replacement_at_ms", "int"]]),
        pendingGroups,
      ],
    },
  }, ...numericGroupRoots("organizationEnlistments", "organization_id", {
    table: "fw_organization_enlistments",
    fields: [
      ["alliance", "is_alliance", "bool"], ["factionID", "faction_id", "int"],
      ["status", "status", "int"], ["startDate", "start_filetime", "filetimeWithLegacy"],
      ["transitionDate", "transition_filetime", "filetimeWithLegacy"],
    ],
  }), ...(schema35 ? [] : groupedRecordRoots("membershipWarnings", {
    table: "fw_membership_warnings",
    fields: [
      ["factionID", "faction_id", "int"], ["reason", "reason", "text"],
      ["warnedAt", "warned_filetime", "filetimeWithLegacy"],
      ["deadline", "deadline_filetime", "filetimeWithLegacy"],
      ["membershipKey", "membership_key", "text"],
    ],
  }))], { existingRoots, refreshViews: existingRoots ? [
    "fw_occupation_state_legacy_rows", "fw_reward_participants_legacy_rows", "fw_completion_receipts_legacy_rows",
  ] : [] });
}

module.exports = { eventProgressSchemas: {
  campaignTrailProgress: campaignSchema, eventLifecycle: eventLifecycleSchema, fwOpenReplay: fwOpenSchema,
} };
