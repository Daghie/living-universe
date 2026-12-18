// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { corporationProfileFields } = require("./corporationSettlementSchemas");

function corporationSchema() {
  return nestedRecordSchema("corporations", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "corporation_identity_metadata",
      fields: [["nextCustomCorporationID", "next_corporation_id", "int"], ["npcSeedVersion", "npc_seed_version", "int"]],
    },
  }, ...numericGroupRoots("records", "corporation_key", {
    table: "corporation_profiles",
    fields: [
      ...corporationProfileFields, ["solarSystemID", "solar_system_id", "int"], ["raceID", "race_id", "int"],
      ["hasPlayerPersonnelManager", "has_player_personnel_manager", "bool"], ["isNPC", "npc", "bool"],
      ["createdAt", "creation_filetime", "filetimeWithLegacy"], ["createDateTime", "legacy_created_filetime", "filetimeWithLegacy"],
      ["foundingOperationID", "founding_operation_id", "text"],
      // LU: empire employer corporations (services/corporation/empireEmployers.js seedCorporations)
      // carry these two text properties; stock's strict record refused them.
      ["employerKey", "employer_key", "text"], ["specialty", "specialty", "text"],
    ],
    children: [{
      property: "memberIDs", kind: "array",
      node: { table: "corporation_profile_legacy_members", scalar: true, fields: [["value", "character_id", "intOrText"]] },
    }],
  })]) + "CREATE INDEX corporation_profile_alliance ON corporation_profiles(alliance_id, corporation_key);";
}

function allianceSchema() {
  const [collection, profile] = numericGroupRoots("records", "alliance_key", {
    table: "alliance_profiles",
    fields: [
      ["allianceID", "alliance_id", "int"], ["allianceName", "alliance_name", "text"], ["shortName", "short_name", "text"],
      ["creatorID", "creator_id", "int"], ["creatorCharID", "creator_character_id", "int"], ["creatorCorpID", "creator_corporation_id", "int"],
      ["executorCorporationID", "executor_corporation_id", "int"], ["memberCount", "member_count", "int"],
      ["description", "description", "text"], ["url", "url", "text"],
      ["isNPC", "npc", "bool"], ["deleted", "deleted", "intOrBoolean"], ["allowWar", "allow_war", "intOrBoolean"],
      ["dictatorial", "dictatorial", "intOrBoolean"],
      ["createdAt", "creation_filetime", "filetimeWithLegacy"], ["createDate", "created_filetime", "filetimeWithLegacy"],
      ["foundingOperationID", "founding_operation_id", "text"],
      ["closedAt", "closed_filetime", "filetimeWithLegacy"], ["closedAtMs", "closed_unix_ms", "int"],
      ["closurePendingAtMs", "closure_pending_unix_ms", "int"], ["closureDueAtMs", "closure_due_unix_ms", "int"],
      ["closureReason", "closure_reason", "text"], ["closureID", "closure_id", "text"],
      ["closureTriggerID", "closure_trigger_id", "text"], ["closureRequireEmpty", "closure_requires_empty", "bool"],
      ["closedByClosureID", "closed_by_closure_id", "text"], ["closedByClosureTriggerID", "closed_by_closure_trigger_id", "text"],
      ["maintenanceBillID", "maintenance_bill_id", "int"], ["maintenanceBillDueDateTime", "maintenance_due_filetime", "filetimeWithLegacy"],
      ["maintenanceFeePerCorporation", "maintenance_fee_per_corporation_cents", "cents"], ["maintenanceBillingPeriodDays", "maintenance_period_days", "int"],
      ["maintenanceDefaultedBillID", "maintenance_defaulted_bill_id", "int"], ["maintenanceDefaultedAt", "maintenance_defaulted_filetime", "filetimeWithLegacy"],
      ["legacyMemberCorporationIDs", "legacy_roster_json", "json"],
    ],
    children: [{
      property: "memberCorporationIDs", kind: "array",
      node: { table: "alliance_profile_members", scalar: true, fields: [["value", "corporation_id", "intOrText"]] },
    }],
  });
  // Affiliation recovery repairs old saves with a malformed roster. Preserve
  // that raw value until the owner replaces it with an ordered member list.
  profile.fromLegacy = (json) => `CASE WHEN json_type(${json}, '$.memberCorporationIDs') NOT IN ('array', 'null')
    OR EXISTS (SELECT 1 FROM json_each(${json}, '$.memberCorporationIDs')
      WHERE type NOT IN ('integer', 'text', 'null') OR (type = 'integer' AND typeof(atom) <> 'integer'))
    THEN json_set(json_remove(${json}, '$.memberCorporationIDs'), '$.legacyMemberCorporationIDs', json(${json} -> '$.memberCorporationIDs'))
    ELSE ${json} END`;
  profile.toLegacy = (json) => `CASE WHEN json_type(${json}, '$.legacyMemberCorporationIDs') IS NOT NULL
    THEN json_remove(json_set(${json}, '$.memberCorporationIDs', json(${json} -> '$.legacyMemberCorporationIDs')), '$.legacyMemberCorporationIDs')
    ELSE ${json} END`;
  return nestedRecordSchema("alliances", [{
    when: "NEW.key = '_meta'",
    node: { table: "alliance_identity_metadata", fields: [["nextCustomAllianceID", "next_alliance_id", "int"]] },
  }, collection, profile, ...numericGroupRoots("affiliationChangesByCorporation", "corporation_key", {
    table: "alliance_affiliation_intents",
    fields: [
      ["version", "format_version", "int"], ["corporationID", "corporation_id", "int"],
      ["previousAllianceID", "previous_alliance_id", "int"], ["allianceID", "target_alliance_id", "int"],
    ],
  })]);
}

module.exports = { corporationIdentitySchemas: { corporations: corporationSchema, alliances: allianceSchema } };
