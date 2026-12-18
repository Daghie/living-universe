// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { splitManifestExtension, splitManifestRoots } = require("./luSplitManifest");

// LU seam: rootSplitStorage manifest row `_splitStorage` (luSplitManifest.js).
const runtimeManifest = splitManifestExtension("industry_runtime_split", "industryRuntimeSplitManifestJson");
const blueprintManifest = splitManifestExtension("industry_blueprint_split", "industryBlueprintSplitManifestJson");

function metadata(table, fields = []) {
  return {
    when: "NEW.key = '_meta'",
    node: {
      table,
      fields: [
        ["version", "format_version", "int"], ["generatedAt", "generated_at_iso", "text"],
        ["lastUpdatedAt", "updated_at_iso", "text"], ...fields,
      ],
    },
  };
}

function industryBlueprintSchema() {
  return typedStateDocumentSchema(blueprintManifest) + nestedRecordSchema("industryBlueprintState", [
    ...splitManifestRoots(blueprintManifest, "industry_blueprint_split_manifest"),
    metadata("industry_blueprint_metadata"),
    ...numericGroupRoots("records", "item_key", {
      table: "industry_blueprints",
      fields: [
        ["itemID", "item_id", "int"], ["typeID", "type_id", "int"],
        ["original", "original", "bool"], ["runsRemaining", "runs_remaining", "int"],
        ["materialEfficiency", "material_efficiency", "int"], ["timeEfficiency", "time_efficiency", "int"],
        ["relic", "relic", "bool"], ["jobID", "installed_job_id", "int"],
        ["lastCompletedJobID", "last_completed_job_id", "int"], ["lastCancelledJobID", "last_cancelled_job_id", "int"],
        ["updatedAt", "updated_unix_ms", "int"],
      ],
    }),
  ]);
}

function industryFacilitySchema() {
  return nestedRecordSchema("industryFacilityState", [
    metadata("industry_facility_metadata"),
    ...numericGroupRoots("facilities", "facility_key", {
      table: "industry_facility_taxes",
      fields: [
        ["facilityID", "facility_id", "int"], ["ownerID", "owner_id", "int"], ["locationFlagID", "location_flag_id", "int"],
        ["taxCorporation", "corporation_rate", "real"], ["taxAlliance", "alliance_rate", "real"],
        ["taxStandingsHorrible", "horrible_standings_rate", "real"], ["taxStandingsBad", "bad_standings_rate", "real"],
        ["taxStandingsNeutral", "neutral_standings_rate", "real"], ["taxStandingsGood", "good_standings_rate", "real"],
        ["taxStandingsHigh", "high_standings_rate", "real"], ["updatedAt", "updated_unix_ms", "int"],
      ],
    }),
  ]);
}

function industryRuntimeSchema() {
  return typedStateDocumentSchema(runtimeManifest) + nestedRecordSchema("industryRuntime", [
    ...splitManifestRoots(runtimeManifest, "industry_runtime_split_manifest"),
    metadata("industry_monitor_metadata", [["nextMonitorID", "next_monitor_id", "int"]]),
    ...numericGroupRoots("monitors", "monitor_key", {
      table: "industry_monitors",
      fields: [
        ["monitorID", "monitor_id", "int"], ["activityID", "activity_id", "int"],
        ["blueprintID", "blueprint_item_id", "int"], ["createdAt", "created_unix_ms", "int"],
      ],
    }),
  ]);
}

module.exports = {
  industryStateSchemas: {
    industryBlueprintState: industryBlueprintSchema,
    industryFacilityState: industryFacilitySchema,
    industryRuntime: industryRuntimeSchema,
  },
};
