// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { splitManifestRoots } = require("./luSplitManifest");

const extension = {
  table: "sov_runtime_documents",
  values: "sov_runtime_values",
  view: "sovRuntimeDocumentJson",
  filetimeMembers: [
    "campaignStartTime", "changeTime", "claimTime", "completedAtTime", "destroyedNotificationDeliveredAtTime",
    "lastUpdatedScoreTime", "newCapitalSystemValidAfter", "newPrimeHourValidAfter", "preparedAtTime",
    "vulnerableEndTime", "vulnerableStartTime",
  ],
};

const int = (name, column) => [name, column, "int"];
const real = (name, column) => [name, column, "real"];
const text = (name, column) => [name, column, "text"];
const bool = (name, column) => [name, column, "bool"];
const ticks = (name, column) => [name, column, "filetimeWithLegacy"];
const version = int("schemaVersion", "format_version");
const system = int("solarSystemID", "solar_system_id");
const alliance = int("allianceID", "alliance_id");
const corporation = int("corporationID", "corporation_id");
const owner = int("ownerID", "owner_id");
const ownerCharacter = int("ownerCharacterID", "owner_character_id");
const planet = int("planetID", "planet_id");
const item = int("itemID", "item_id");
const type = int("typeID", "type_id");
const hub = int("hubID", "hub_id");
const skyhook = int("skyhookID", "skyhook_id");
const den = int("mercenaryDenID", "den_id");
const claimTime = ticks("claimTime", "claim_filetime");
const captureEpoch = text("captureEpoch", "capture_epoch");
const campaignEpoch = text("campaignEpoch", "campaign_epoch");
const target = int("targetID", "target_id");
const completedTime = ticks("completedAtTime", "completed_filetime");
const defender = int("defenderAllianceID", "defender_alliance_id");
const winner = int("winnerAllianceID", "winner_alliance_id");
const result = text("result", "result");
const amount = int("amount", "amount");
const quantity = int("quantity", "quantity");
const active = bool("active", "active");
const online = bool("online", "online");
const receiptKey = text("receiptKey", "receipt_key");
const fuelType = int("fuelTypeID", "fuel_type_id");
const startMs = int("startMs", "start_unix_ms");
const endMs = int("endMs", "end_unix_ms");

function node(table, fields, children = []) {
  return { table, fields, children, extensions: extension };
}

function child(property, table, fields, kind = "object", children = []) {
  return { property, kind, node: node(table, fields, children) };
}

function position(property, table) {
  return child(property, table, [real("x", "x"), real("y", "y"), real("z", "z")]);
}

function sovereigntyAlliance() {
  return node("sov_alliances", [alliance], [
    child("primeInfo", "sov_alliance_prime_hours", [
      int("currentPrimeHour", "current_hour"), int("newPrimeHour", "scheduled_hour"),
      ticks("newPrimeHourValidAfter", "scheduled_filetime"),
    ]),
    child("capitalInfo", "sov_alliance_capitals", [
      int("currentCapitalSystem", "current_capital_system_id"), int("newCapitalSystem", "scheduled_capital_system_id"),
      ticks("newCapitalSystemValidAfter", "scheduled_filetime"),
    ]),
  ]);
}

function entosisCapture() {
  return child("entosisCapture", "sov_entosis_captures", [
    version, captureEpoch, int("controllingTeamID", "controlling_team_id"), int("scoringTeamID", "scoring_team_id"),
    real("scoreAtLastUpdateTime", "last_score"), real("scoringRate", "scoring_rate"), bool("isBlocked", "blocked"),
    ticks("lastUpdatedScoreTime", "last_score_filetime"), int("defenderTeamID", "defender_team_id"),
    int("completionCandidateAllianceID", "candidate_alliance_id"), text("completionBlockedReason", "blocked_reason"),
  ], "object", [
    child("completionReceipt", "sov_entosis_completion_receipts", [
      captureEpoch, winner, int("executorCorporationID", "executor_corporation_id"), text("status", "status"),
      ticks("preparedAtTime", "prepared_filetime"), claimTime, completedTime,
    ]),
  ]);
}

function campaignOutcome() {
  return child("campaignOutcomeReceipts", "sov_campaign_outcomes", [
    version, target, system, campaignEpoch, defender, result, completedTime,
    ticks("destroyedNotificationDeliveredAtTime", "notification_delivered_filetime"),
  ], "map", [
    scalarCollection("nodeIDs", "sov_campaign_outcome_nodes", "node_id"),
    child("drop", "sov_campaign_loss_drops", [
      text("seed", "seed"), int("containerID", "container_id"), int("containerTypeID", "container_type_id"), text("error", "error"),
    ], "object", [child("items", "sov_campaign_loss_items", [
      text("kind", "item_kind"), type, quantity, int("dropped", "dropped"), int("destroyed", "destroyed"), text("error", "error"),
    ], "array")]),
  ]);
}

// Added after schema 35 shipped; upgrades.js adds them to older saves.
const devIndexActivityFields = [
  int("decayedAtMs", "decayed_at_unix_ms"),
  int("militaryGainedSinceDecay", "military_gained_points"),
  int("industrialGainedSinceDecay", "industrial_gained_points"),
];

function sovereigntySystem() {
  const ownership = [system, alliance, corporation, int("claimStructureID", "claim_structure_id"),
    int("infrastructureHubID", "infrastructure_hub_id"), claimTime];
  const station = int("stationID", "station_id");
  return node("sov_systems", [...ownership, int("fuelAccessGroupID", "fuel_access_group_id")], [
    child("devIndices", "sov_development_indices", [
      int("militaryPoints", "military_points"), int("industrialPoints", "industrial_points"), int("claimedForDays", "claimed_days"),
      bool("militaryIncreasing", "military_increasing"), bool("industrialIncreasing", "industrial_increasing"),
      ...devIndexActivityFields,
    ]),
    child("structures", "sov_structure_bindings", [
      item, type, text("name", "name"), system, owner, corporation, alliance,
      real("defenseMultiplier", "defense_multiplier"), int("campaignEventType", "campaign_event_type"),
      ticks("campaignStartTime", "campaign_start_filetime"), real("campaignOccupancyLevel", "campaign_occupancy_level"),
      ticks("vulnerableStartTime", "vulnerable_start_filetime"), ticks("vulnerableEndTime", "vulnerable_end_filetime"),
      real("vulnerabilityOccupancyLevel", "vulnerability_occupancy_level"), bool("isCapital", "is_capital"),
    ], "array", [
      position("position", "sov_structure_positions"),
      scalarCollection("campaignScoresByTeam", "sov_campaign_team_scores", "score", "map", "real"),
      scalarCollection("campaignSourceInfo", "sov_campaign_source_info", "source_value"),
      entosisCapture(),
    ]),
    campaignOutcome(),
    child("recentActivity", "sov_recent_activity", [
      system, owner, int("oldOwnerID", "previous_owner_id"), station, ticks("changeTime", "changed_filetime"),
    ], "array"),
    child("currentData", "sov_current_ownership", [
      ...ownership, int("locationID", "location_id"), int("regionID", "region_id"), int("constellationID", "constellation_id"),
      owner, station,
    ], "array"),
  ]);
}

function sovereigntyHub() {
  const installations = [type, online];
  return node("sov_hubs", [
    hub, system, corporation, alliance, int("fuelLastUpdatedMs", "fuel_updated_unix_ms"),
    int("workforceLastUpdatedMs", "workforce_updated_unix_ms"), int("upgradesLastUpdatedMs", "upgrades_updated_unix_ms"),
  ], [
    child("installedUpgrades", "sov_hub_upgrades", installations, "array"),
    child("pendingUpgradeInstall", "sov_hub_upgrade_install_intents", [text("fingerprint", "fingerprint"), receiptKey], "object", [
      child("sources", "sov_hub_upgrade_item_sources", [
        item, type, owner, int("locationID", "location_id"), int("flagID", "flag_id"),
      ], "array"),
    ]),
    { property: "fuelByTypeID", kind: "map", node: { ...node("sov_hub_fuel", [amount]), scalarFallback: true } },
    child("pendingFuelDeposits", "sov_hub_fuel_deposit_intents", [
      receiptKey, amount, item, fuelType, int("characterID", "character_id"), int("shipID", "ship_id"), int("flagID", "flag_id"),
    ], "map"),
    child("hubFuelState", "sov_hub_fuel_checkpoints", [
      int("version", "format_version"), real("settledAtMs", "settled_unix_ms"),
    ], "object", [
      scalarCollection("paidTypeIDs", "sov_hub_paid_fuel_types", "upgrade_type_id"),
      scalarCollection("fractionalByTypeID", "sov_hub_fractional_fuel", "fuel_fraction", "map", "real"),
      scalarCollection("runningTypeIDs", "sov_hub_running_upgrades", "upgrade_type_id"),
      scalarCollection("runningSinceByTypeID", "sov_hub_running_times", "started_unix_ms", "map", "real"),
      child("resources", "sov_hub_fuel_resource_checkpoints", [real("power", "power"), real("workforce", "workforce")]),
      child("upgrades", "sov_hub_fuel_upgrade_checkpoints", [
        ...installations, fuelType, real("powerRequired", "power_required"), real("powerProduced", "power_produced"),
        real("workforceRequired", "workforce_required"), real("workforceProduced", "workforce_produced"),
        real("fuelConsumptionPerHour", "fuel_per_hour"), real("fuelStartupCost", "startup_fuel"),
      ], "array"),
    ]),
    child("workforceConfiguration", "sov_hub_workforce_configurations", [
      hub, text("mode", "mode"), int("destinationSystemID", "destination_system_id"), amount,
    ], "object", [scalarCollection("sourceSystemIDs", "sov_hub_workforce_sources", "source_system_id")]),
  ]);
}

function raidLink(property, prefix) {
  return child(property, prefix, [
    text("linkID", "link_key"), int("characterID", "character_id"), int("shipID", "ship_id"),
    bool("friendly", "friendly"), int("startedAtMs", "started_unix_ms"), real("startedAtSimMs", "started_sim_ms"),
    real("completeAtSimMs", "completes_sim_ms"), text("sceneKey", "scene_key"), corporation,
    text("reason", "failure_reason"), int("brokenAtMs", "broken_unix_ms"),
  ], "object", [child("alerts", prefix + "_alerts", [bool("completed", "completed")], "map", [
    scalarCollection("recipients", prefix + "_alert_recipients", "character_id"),
  ])]);
}

function raidSettlement(property, prefix) {
  return child(property, prefix, [
    text("settlementID", "settlement_key"), text("state", "state"), int("characterID", "character_id"), system,
    text("generation", "generation_key"), int("containerID", "container_id"), bool("deliveryLost", "delivery_lost"),
    int("preparedAtMs", "prepared_unix_ms"), int("retryAtMs", "retry_unix_ms"),
    int("stockCommittedAtMs", "stock_committed_unix_ms"), int("completedAtMs", "completed_unix_ms"),
    text("containerReceiptKey", "container_receipt_key"),
  ], "object", [
    position("position", prefix + "_positions"),
    child("amounts", prefix + "_amounts", [type, quantity], "array"),
    child("consumedAmounts", prefix + "_consumed_amounts", [type, quantity], "array"),
  ]);
}

function sovereigntySkyhook() {
  const reagentType = int("reagentTypeID", "reagent_type_id");
  return node("sov_skyhooks", [
    skyhook, system, planet, corporation, alliance, bool("destroyed", "destroyed"), active,
    bool("deployedItem", "deployed_item"), int("orbitalState", "orbital_state"),
    int("workforceAmount", "workforce"), int("lastUpdatedMs", "updated_unix_ms"),
  ], [
    child("reagentDefinitions", "sov_skyhook_reagent_rates", [
      reagentType, int("amountPerCycle", "amount_per_cycle"), int("cyclePeriodSeconds", "cycle_seconds"),
      int("securedPercentage", "secured_percent"), int("securedCapacity", "secured_capacity"),
      int("unsecuredCapacity", "unsecured_capacity"),
    ], "array"),
    child("reagentSimulations", "sov_skyhook_reagent_stocks", [
      reagentType, int("securedStock", "secured_stock"), int("unsecuredStock", "unsecured_stock"),
      int("lastCycleMs", "last_cycle_unix_ms"),
    ], "array"),
    child("theftVulnerability", "sov_skyhook_theft_windows", [startMs, endMs]),
    child("pendingExtraction", "sov_skyhook_extraction_intents", [type, quantity, receiptKey, owner]),
    child("raid", "sov_skyhook_raids", [
      version, text("generation", "generation_key"), text("parentFingerprint", "parent_fingerprint"),
      int("siloID", "silo_id"), text("siloReceiptKey", "silo_receipt_key"), real("shieldCharge", "shield_charge"),
      int("windowStartedMs", "window_start_unix_ms"), bool("closed", "closed"),
    ], "object", [
      position("position", "sov_skyhook_raid_positions"),
      raidLink("activeLink", "sov_skyhook_active_raid_links"),
      raidLink("lastBrokenLink", "sov_skyhook_broken_raid_links"),
      child("completedLink", "sov_skyhook_completed_raid_links", [text("linkID", "link_key"), int("resetAtMs", "reset_unix_ms")]),
      raidSettlement("pendingSettlement", "sov_skyhook_raid_intents"),
      raidSettlement("lastSettlement", "sov_skyhook_raid_receipts"),
    ]),
  ]);
}

function sovereigntyDen() {
  const evolution = [int("level", "level"), int("stage", "stage"), int("pausedAtMs", "paused_unix_ms"),
    int("simulatedAtMs", "simulated_unix_ms")];
  return node("sov_mercenary_dens", [
    den, ownerCharacter, skyhook, system, planet, type, bool("enabled", "enabled"),
    bool("cargoExtractionEnabled", "cargo_extraction_enabled"), int("skyhookOwnerCorporationID", "skyhook_owner_corporation_id"),
    int("registeredAtMs", "registered_unix_ms"), int("nextGenerationAtMs", "next_generation_unix_ms"),
  ], [
    child("space", "sov_den_space_state", [
      int("deployedAtMs", "deployed_unix_ms"), int("activateAtMs", "activate_unix_ms"),
      active, int("lastAttackNoticeAtMs", "last_attack_notice_unix_ms"),
    ], "object", [child("reinforcement", "sov_den_reinforcements", [
      text("stage", "stage"), int("startedAtMs", "started_unix_ms"), int("endsAtMs", "ends_unix_ms"),
    ])]),
    child("evolution", "sov_den_evolution", [], "object", [
      child("simulation", "sov_den_evolution_simulation", [bool("paused", "paused"), bool("started", "started")], "object", [
        child("development", "sov_den_development_state", evolution),
        child("anarchy", "sov_den_anarchy_state", evolution),
      ]),
    ]),
    child("infomorphs", "sov_den_infomorphs", [], "object", [
      child("contents", "sov_den_infomorph_stocks", [
        int("count", "count"), int("lastGenerationTickMs", "last_generation_unix_ms"),
      ]),
    ]),
    child("activities", "sov_den_activities", [
      text("activityID", "activity_key"), den, system, bool("started", "started"), int("expiryMs", "expires_unix_ms"),
    ], "array", [child("template", "sov_den_activity_terms", [
      int("templateID", "template_id"), int("nameMessageID", "name_message_id"), int("descriptionMessageID", "description_message_id"),
      int("dungeonID", "client_dungeon_id"), int("developmentImpact", "development_impact"),
      int("anarchyImpact", "anarchy_impact"), int("infomorphBonus", "infomorph_bonus"),
    ])]),
  ]);
}

function sovereigntySchema() {
  return typedStateDocumentSchema(extension) + nestedRecordSchema("sovereignty", [{
    when: "NEW.key = '_meta'",
    node: node("sov_runtime_metadata", [
      int("version", "format_version"), text("updatedAt", "updated_at_iso"), text("resourceDefinitionDigest", "resource_definition_digest"),
    ]),
  },
  ...numericGroupRoots("alliances", "alliance_key", sovereigntyAlliance()),
  ...numericGroupRoots("systems", "system_key", sovereigntySystem()),
  ...numericGroupRoots("hubs", "hub_key", sovereigntyHub()),
  ...numericGroupRoots("skyhooks", "skyhook_key", sovereigntySkyhook()),
  ...numericGroupRoots("mercenaryDens", "den_key", sovereigntyDen()),
  // LU seam: rootSplitStorage's `_splitStorage` manifest row (luSplitManifest.js), carried in the sov extension fragment.
  ...splitManifestRoots(extension, "sov_split_manifest")]) + `
CREATE INDEX sov_structure_bindings_by_item ON sov_structure_bindings(item_id, parent_id);
CREATE INDEX sov_hubs_by_system ON sov_hubs(solar_system_id, hub_key);
CREATE INDEX sov_skyhooks_by_planet ON sov_skyhooks(solar_system_id, planet_id, skyhook_key);
CREATE INDEX sov_mercenary_dens_by_owner ON sov_mercenary_dens(owner_character_id, den_key);
`;
}

module.exports = { sovereigntySchema, devIndexActivityFields };
