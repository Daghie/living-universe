// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { scalarCollection } = require("./nestedRecordSql");
const { object, vector } = require("./inventorySpaceSchema");

function recordList(property, table, fields) {
  return { property, kind: "array", node: { table, fields } };
}

const standingValues = [
  ["corporation", "corporation_change", "real"], ["faction", "faction_change", "real"], ["agent", "agent_change", "real"],
];
const standingDetails = [
  ["eventTypeID", "event_type_id", "int"], ["applySocial", "apply_social", "bool"],
  ["msg", "message", "text"], ["messageHeader", "message_header", "text"], ["messageBody", "message_body", "text"],
  ["notificationMin", "notification_minimum", "real"], ["notificationMax", "notification_maximum", "real"],
  ["notificationGroup", "notification_group", "text"], ["int_1", "argument_1", "intOrText"],
  ["int_2", "argument_2", "intOrText"], ["int_3", "argument_3", "intOrText"],
];
const standingDeltaFields = [
  ["ownerID", "owner_id", "int"], ["rawChange", "raw_change", "real"],
  ["propagate", "propagate", "bool"], ["gainMultiplier", "gain_multiplier", "real"],
  ...standingDetails,
];
const rewardItemFields = [
  ["typeID", "type_id", "int"], ["quantity", "quantity", "int"], ["blueprintRuns", "blueprint_runs", "int"],
  ["blueprintMaterialLevel", "blueprint_material_level", "int"], ["blueprintProductivityLevel", "blueprint_productivity_level", "int"],
  ["original", "original_blueprint", "bool"], ["extra", "authored_item_payload_json", "json"],
];

function missionStandingEvent(property, table) {
  return object(property, table, [...standingValues, ...standingDetails], [
    recordList("derivedStandings", `${table}_derived`, standingDeltaFields),
    recordList("extraStandings", `${table}_extra`, standingDeltaFields),
  ]);
}

function missionRewards(prefix) {
  return object("rewards", `${prefix}_rewards`, [
    ["isk", "reward_cents", "cents"], ["bonusIsk", "bonus_cents", "cents"],
    ["bonusTimeIntervalMinutes", "bonus_interval_minutes", "int"],
    ["loyaltyPoints", "loyalty_points", "int"], ["researchPoints", "research_points", "int"],
  ], [
    recordList("itemRewards", `${prefix}_item_rewards`, rewardItemFields),
    recordList("bonusItemRewards", `${prefix}_bonus_items`, rewardItemFields),
    object("tqOfferEvidence", `${prefix}_offer_evidence`, [
      ["captureID", "capture_id", "text"], ["validationTODO", "validation_todo", "text"],
    ], [object("source", `${prefix}_evidence_source_rows`, [
      ["offer", "offer_row", "int"], ["objective", "objective_row", "int"], ["briefing", "briefing_row", "int"],
    ])]),
    object("rawStandings", `${prefix}_raw_standings`, standingValues),
    object("standingEvents", `${prefix}_standing_events`, [], [
      missionStandingEvent("completed", `${prefix}_completion_standing`),
      missionStandingEvent("declined", `${prefix}_decline_standing`),
      missionStandingEvent("failed", `${prefix}_failure_standing`),
      missionStandingEvent("offerExpired", `${prefix}_expiration_standing`),
      missionStandingEvent("bonus", `${prefix}_bonus_standing`),
    ]),
    ...[
      ["declinedRawStandings", "decline"], ["failedRawStandings", "failure"],
      ["offerExpiredRawStandings", "expiration"], ["bonusRawStandings", "bonus"],
    ].map(([property, suffix]) => missionStandingEvent(property, `${prefix}_legacy_${suffix}_standing`)),
  ]);
}

function missionLocation(property, table) {
  return object(property, table, [
    ["typeID", "type_id", "int"], ["locationID", "location_id", "entityID"],
    ["solarsystemID", "solar_system_id", "int"], ["solarSystemID", "legacy_solar_system_id", "int"],
    ["locationType", "location_type", "text"], ["locationNumber", "location_number", "int"],
    ["shipTypeID", "ship_type_id", "int"], ["agentInSpaceTypeID", "agent_in_space_type_id", "int"],
    ["agentID", "agent_id", "int"], ["referringAgentID", "referring_agent_id", "int"],
    ["dungeonID", "dungeon_id", "int"], ["spawnPointID", "spawn_point_id", "int"],
    ["source", "source", "text"], ["sourceBuild", "source_build", "int"],
    ["x", "x", "real"], ["y", "y", "real"], ["z", "z", "real"],
    // Captured locations can carry marshaled tuple envelopes.
    ["coords", "wire_coordinates_json", "json"],
  ]);
}

const missionIdentityFields = [
  ["missionSequence", "mission_sequence", "int"], ["agentID", "agent_id", "int"],
  ["contentID", "content_id", "intOrText"], ["clientMissionID", "legacy_content_id", "intOrText"],
  ["missionTemplateID", "template_id", "text"],
];

function missionRecordNode(table) {
  return {
    table,
    fields: [
      ...missionIdentityFields,
      ["missionContentTemplateID", "content_template_id", "text"], ["missionNameID", "name_id", "int"],
      ["missionPoolKey", "pool_key", "text"], ["missionKind", "mission_kind", "text"],
      ["missionTypeLabel", "type_label", "text"], ["missionTitle", "title", "text"],
      ["importantMission", "important_mission", "bool"], ["runtimeStatus", "runtime_status", "text"],
      ["placeholder", "placeholder", "bool"], ["objectiveMode", "objective_mode", "text"],
      ["objectiveCompleted", "objective_completed", "bool"], ["gmCompleted", "gm_completed", "bool"],
      ["remoteCompletable", "remote_completable", "bool"],
      ["offeredAtFileTime", "offered_filetime", "filetimeWithLegacy"], ["acceptedAtFileTime", "accepted_filetime", "filetimeWithLegacy"],
      ["expiresAtFileTime", "expires_filetime", "filetimeWithLegacy"], ["lastUpdatedAtMs", "last_updated_at_ms", "real"],
      ["dungeonTemplateID", "dungeon_template_id", "text"], ["dungeonID", "dungeon_id", "int"],
      ["dungeonInstanceID", "dungeon_instance_id", "int"], ["missionSiteID", "site_id", "int"],
      ["missionSystemID", "solar_system_id", "int"],
    ],
    children: [
      vector("missionPosition", `${table}_positions`),
      scalarCollection("bookmarkIDsByRole", `${table}_bookmarks`, "bookmark_id", "map"),
      object("cargo", `${table}_cargo`, [
        ["typeID", "type_id", "int"], ["quantity", "quantity", "int"], ["volume", "volume_m3", "real"],
        ["hasCargo", "has_cargo", "bool"], ["granted", "granted", "bool"],
        // Living Universe (agentMissionRuntime.js, b23 M-1): where an objective item was placed / looted / regranted.
        ["placedInWreckID", "placed_in_wreck_id", "int"], ["placedWreckItemID", "placed_wreck_item_id", "int"],
        ["placedAtMs", "placed_at_ms", "int"], ["lootedAtMs", "looted_at_ms", "int"], ["regrantedAtMs", "regranted_at_ms", "int"],
      ]),
      missionLocation("pickupLocation", `${table}_pickups`),
      missionLocation("dropoffLocation", `${table}_dropoffs`),
      missionRewards(table),
    ],
  };
}

module.exports = { missionRecordNode, missionIdentityFields, standingDeltaFields };
