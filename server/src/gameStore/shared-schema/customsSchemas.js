// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema } = require("./nestedRecordSql");
const { object, vector } = require("./inventorySpaceSchema");
const { inventoryChangeNode, inventorySnapshotNode } = require("./inventorySchema");
const { journalFields } = require("./walletSchema");

function records(property, table, fields, children = []) {
  return { property, kind: "array", node: { table, fields, children } };
}

function integerCollection(property, table, column, kind = "map") {
  return { property, kind, node: { table, scalar: true, fields: [["value", column, "int"]] } };
}

const lawFields = [
  ["basePrice", "base_price", "real"], ["attackMinSec", "minimum_attack_security", "real"],
  ["confiscateMinSec", "minimum_confiscation_security", "real"],
  ["fineByValue", "fine_multiplier", "real"], ["standingLoss", "standing_loss", "real"],
];

// The live case freezes the authority in force when it opens. Retain that
// snapshot even after the JSON content installs a newer law or layout.
function authoritySnapshot(prefix) {
  return object("authority", `${prefix}_authority`, [
    ["eligible", "eligible", "bool"], ["systemID", "system_id", "int"], ["solarSystemID", "solar_system_id", "int"],
    ["solarSystemName", "solar_system_name", "text"], ["factionID", "faction_id", "int"],
    ["security", "security", "real"], ["sceneKey", "scene_key", "text"], ["revision", "revision", "text"],
    ["lawRevision", "law_revision", "text"], ["scannerID", "scanner_id", "int"], ["scannerTypeID", "scanner_type_id", "int"],
    ["scanChance", "scan_chance", "real"], ["detectionChance", "detection_chance", "real"],
    ["reason", "reason", "text"],
  ], [
    records("laws", `${prefix}_laws`, [["typeID", "type_id", "int"], ["factionID", "faction_id", "int"], ...lawFields]),
    object("layout", `${prefix}_layouts`, [
      ["layoutKey", "layout_key", "text"], ["solarSystemID", "solar_system_id", "int"], ["gateID", "gate_id", "int"],
      ["corporationID", "corporation_id", "int"], ["factionID", "faction_id", "int"], ["lawFactionID", "law_faction_id", "int"],
      ["spawnGroupID", "spawn_group_id", "text"], ["evidenceSourceLine", "evidence_source_line", "int"],
    ], [records("slots", `${prefix}_layout_slots`, [
      ["profileID", "profile_id", "text"], ["typeID", "type_id", "int"],
      ["orbitTarget", "orbit_target", "intOrText"], ["orbitDistanceMeters", "orbit_distance_m", "real"],
      ["maxVelocity", "max_velocity", "real"], ["speedFraction", "speed_fraction", "real"],
    ], [vector("offset", `${prefix}_slot_offsets`)])]),
    integerCollection("officerIDs", `${prefix}_officer_ids`, "officer_id", "array"),
    records("officers", `${prefix}_officers`, [
      ["entityID", "entity_id", "int"], ["typeID", "type_id", "int"], ["profileID", "profile_id", "text"],
      ["corporationID", "corporation_id", "int"], ["factionID", "faction_id", "int"],
      ["scanChance", "scan_chance", "real"], ["detectionChance", "detection_chance", "real"],
    ]),
  ]);
}

const adjustedStandingFields = [
  ["fromID", "from_id", "int"], ["toID", "to_id", "int"], ["rawChange", "raw_change", "real"],
  ["previousStanding", "previous_standing", "real"], ["standing", "standing", "real"],
];

function standingResult(prefix) {
  const changes = records("appliedChanges", `${prefix}_standing_changes`, adjustedStandingFields);
  const modifications = {
    property: "modifications", kind: "array",
    node: {
      table: `${prefix}_standing_modifications`, tuple: true,
      fields: [
        ["fromID", "from_id", "int"], ["toID", "to_id", "int"], ["delta", "delta", "real"],
        ["minimum", "minimum", "real"], ["maximum", "maximum", "real"],
      ],
    },
  };
  return object("standingResult", `${prefix}_standing_results`, [
    ["success", "success", "bool"], ["duplicate", "duplicate", "bool"], ["errorMsg", "error", "text"],
  ], [
    object("data", `${prefix}_standing_data`, [], [changes, modifications]),
    { ...changes, node: { ...changes.node, table: `${prefix}_legacy_standing_changes` } },
    { ...modifications, node: { ...modifications.node, table: `${prefix}_legacy_standing_modifications` } },
  ]);
}

function walletResult(prefix) {
  return object("walletResult", `${prefix}_wallet_results`, [
    ["success", "success", "bool"], ["duplicate", "duplicate", "bool"], ["errorMsg", "error", "text"],
    ["previousBalance", "previous_balance_cents", "cents"], ["delta", "delta_cents", "cents"], ["capped", "capped", "bool"],
  ], [
    object("data", `${prefix}_wallet_balances`, [
      ["characterID", "character_id", "int"], ["balance", "balance_cents", "cents"],
      ["aurBalance", "aur_balance", "real"], ["plexBalance", "plex_balance", "int"],
      ["balanceChange", "balance_change_cents", "cents"],
    ]),
    object("journalEntry", `${prefix}_wallet_journal`, journalFields),
  ]);
}

const itemFields = [
  ["itemID", "item_id", "int"], ["typeID", "type_id", "int"], ["quantity", "quantity", "int"],
];
const fineFields = [["fine", "fine_cents", "cents"], ["standingLoss", "standing_loss", "real"]];
const sanctionsFields = [["chargedFine", "charged_fine_cents", "cents"], ["standingLoss", "standing_loss", "real"]];

function penaltyItemLegs(prefix) {
  return records("itemLegs", `${prefix}_item_legs`, [
    ...itemFields, ["legID", "leg_id", "int"], ["locationID", "location_id", "int"], ["flagID", "flag_id", "int"],
    ["confiscateKey", "confiscation_receipt_key", "text"], ["observedCustodyRevision", "observed_custody_revision", "int"],
    ["confiscationQuantity", "confiscation_quantity", "int"], ["confiscationLimit", "confiscation_limit", "int"],
    ["effectiveConfiscationLimit", "effective_confiscation_limit", "int"], ["lineageGap", "lineage_gap", "bool"],
    ["applied", "applied", "bool"], ["failed", "failed", "bool"], ["skipped", "skipped", "bool"],
    ["errorMsg", "error", "text"],
  ], [
    { property: "previousData", kind: "object", node: inventorySnapshotNode(`${prefix}_prior_items`) },
    { property: "changes", kind: "array", node: inventoryChangeNode(`${prefix}_inventory`) },
  ]);
}

const penaltyTerms = [
  ["characterID", "character_id", "int"], ["shipID", "ship_id", "int"],
  ["totalFine", "total_fine_cents", "cents"], ["standingLoss", "standing_loss", "real"],
  ["deferConfiscation", "defer_confiscation", "bool"], ["disableDerivedStandings", "disable_derived_standings", "bool"],
];

function versionRoot(table) {
  return {
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table, fields: [["value", "format_version", "int"]] },
  };
}

function contrabandSchema() {
  return nestedRecordSchema("contrabandPenalties", [
    versionRoot("contraband_penalty_metadata"),
    ...groupedRecordRoots("byOperationID", {
      table: "contraband_penalties",
      fields: [
        ...penaltyTerms, ["operationID", "operation_id", "text"],
        ["confiscationDisposition", "confiscation_disposition", "text"],
        ["predictedChargedFine", "predicted_charged_fine_cents", "cents"],
        ["actualChargedFine", "actual_charged_fine_cents", "cents"],
        ["walletCommandID", "wallet_command_id", "text"], ["standingKey", "standing_receipt_key", "text"],
        ["walletApplied", "wallet_applied", "bool"], ["walletError", "wallet_error", "text"],
        ["standingApplied", "standing_applied", "bool"], ["completed", "completed", "bool"],
        ["createdAt", "created_at_iso", "text"], ["completedAt", "completed_at_iso", "text"],
      ],
      constraints: ["UNIQUE (operation_id)", "CHECK (operation_id IS NULL OR legacy_key = 'byOperationID' || char(31) || operation_id)"],
      children: [
        authoritySnapshot("contraband_penalty"),
        penaltyItemLegs("contraband"),
        records("entries", "contraband_penalty_entries", [...itemFields, ...fineFields]),
        object("requestFingerprint", "contraband_frozen_requests", penaltyTerms, [
          authoritySnapshot("contraband_frozen"), penaltyItemLegs("contraband_frozen"),
        ]),
        walletResult("contraband"), standingResult("contraband"),
      ],
    }),
  ]);
}

function scannedItems(property, prefix) {
  return records(property, `${prefix}_items`, [
    ...itemFields, ...lawFields, ["fine", "fine_cents", "cents"],
    ["detectionRoll", "detection_roll", "real"], ["detectionChance", "detection_chance", "real"],
    ["smugglingRoll", "smuggling_roll", "real"], ["smugglingChance", "smuggling_chance", "real"], ["detected", "detected", "bool"],
  ], [{ property: "item", kind: "object", node: inventorySnapshotNode(`${prefix}_inventory_snapshot`) }]);
}

function inspectionSchema() {
  return nestedRecordSchema("customsInspectionCases", [
    versionRoot("customs_inspection_metadata"),
    ...groupedRecordRoots("byCaseID", {
      table: "customs_inspections",
      fields: [
        ["caseID", "case_id", "text"], ["transitionID", "transition_id", "text"], ["characterID", "character_id", "int"],
        ["shipID", "ship_id", "int"], ["gateID", "gate_id", "int"], ["systemID", "system_id", "int"],
        ["sceneKey", "scene_key", "text"], ["factionID", "faction_id", "int"], ["securityLevel", "security_level", "real"],
        ["seed", "scan_seed", "text"], ["smugglingChance", "smuggling_chance", "real"], ["state", "state", "text"],
        ["arrivedAtMs", "arrived_unix_ms", "real"], ["dueAtMs", "due_unix_ms", "real"], ["updatedAtMs", "updated_unix_ms", "int"],
        ["resolvedAtMs", "resolved_unix_ms", "int"], ["answerDeadlineMs", "answer_deadline_unix_ms", "real"],
        ["answeredAtMs", "answered_unix_ms", "int"], ["answer", "answer", "bool"],
        ["operationID", "operation_id", "text"], ["totalFine", "total_fine_cents", "cents"], ["standingLoss", "standing_loss", "real"],
        ["standingDivision", "standing_division", "int"], ["shouldConfiscate", "should_confiscate", "bool"],
        ["shouldAttack", "should_attack", "bool"], ["requestedTerminal", "requested_terminal", "text"], ["reason", "reason", "text"],
      ],
      constraints: ["UNIQUE (case_id)", "CHECK (case_id IS NULL OR legacy_key = 'byCaseID' || char(31) || case_id)"],
      children: [
        authoritySnapshot("customs_inspection"),
        object("configSnapshot", "customs_inspection_settings", [
          ["enabled", "enabled", "bool"], ["scanDelayMs", "scan_delay_ms", "real"], ["promptTimeoutSeconds", "prompt_timeout_seconds", "real"],
        ]),
        scannedItems("entries", "customs_candidate"), scannedItems("detectedEntries", "customs_detected"),
        records("lostList", "customs_loss_notices", [
          ["typeID", "type_id", "int"], ["quantity", "quantity", "int"], ["fine", "fine_cents", "cents"],
          ["penalty", "standing_penalty", "real"],
        ]),
        integerCollection("trackedQuantityByItemID", "customs_tracked_quantities", "quantity"),
        integerCollection("trackedCustodyRevisionByItemID", "customs_tracked_revisions", "custody_revision"),
        integerCollection("surrenderApprovedQuantityByItemID", "customs_surrender_quantities", "quantity"),
        object("receipts", "customs_inspection_receipts", [
          ["notification", "notification_id", "intOrBoolean"], ["confiscationRequested", "confiscation_requested", "bool"],
          ["threat", "threat_sent", "bool"],
        ], [object("sanctions", "customs_sanction_receipts", sanctionsFields)]),
        object("confiscation", "customs_confiscation_results", [
          ["operationID", "operation_id", "text"], ["pending", "pending", "bool"], ["sanctionsCommitted", "sanctions_committed", "bool"],
          ["awaitingConfiscation", "awaiting_confiscation", "bool"], ["confiscationDisposition", "confiscation_disposition", "text"],
          ["totalFine", "total_fine_cents", "cents"], ["unpaidFine", "unpaid_fine_cents", "cents"], ...sanctionsFields,
        ], [
          { property: "removedItems", kind: "array", node: inventorySnapshotNode("customs_confiscated_items") },
          { property: "removedChanges", kind: "array", node: inventoryChangeNode("customs_confiscation_inventory") },
          records("removalErrors", "customs_confiscation_errors", [["itemID", "item_id", "int"], ["errorMsg", "error", "text"]]),
          walletResult("customs_confiscation"), standingResult("customs_confiscation"),
        ]),
      ],
    }),
  ]);
}

module.exports = { standingResult, customsSchemas: { contrabandPenalties: contrabandSchema, customsInspectionCases: inspectionSchema } };
