// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { splitManifestExtension, splitManifestRoots } = require("./luSplitManifest");

// LU seam: rootSplitStorage manifest row `_splitStorage` (luSplitManifest.js).
const jobManifest = splitManifestExtension("industry_job_split", "industryJobSplitManifestJson");

function jobNode(table) {
  return {
    table,
    fields: [
      ["jobID", "job_id", "int"], ["activityID", "activity_id", "int"], ["status", "status_code", "int"],
      ["blueprintID", "blueprint_id", "int"], ["blueprintTypeID", "blueprint_type_id", "int"],
      ["blueprintCopy", "blueprint_copy", "bool"], ["blueprintRelic", "blueprint_relic", "bool"],
      ["blueprintQuantity", "blueprint_quantity", "int"], ["blueprintLocationID", "blueprint_location_id", "int"],
      ["blueprintLocationTypeID", "blueprint_location_type_id", "int"], ["blueprintInventoryLocationID", "blueprint_inventory_location_id", "int"],
      ["blueprintLocationFlagID", "blueprint_location_flag_id", "int"], ["blueprintInventoryFlagID", "blueprint_inventory_flag_id", "int"],
      ["installedLocationID", "installed_location_id", "int"], ["facilityID", "facility_id", "int"],
      ["starbaseTowerID", "starbase_tower_id", "int"], ["ownerID", "owner_id", "int"], ["installerID", "installer_id", "int"],
      ["completedCharacterID", "completed_character_id", "int"], ["solarSystemID", "solar_system_id", "int"], ["stationID", "station_id", "int"],
      ["deliveryReceiptID", "delivery_receipt_id", "text"], ["installationOperationID", "installation_operation_id", "text"],
      ["installationPending", "installation_pending", "bool"],
      ["startDate", "start_filetime", "filetimeWithLegacy"], ["endDate", "end_filetime", "filetimeWithLegacy"],
      ["pauseDate", "pause_filetime", "filetimeWithLegacy"], ["deliveredAt", "delivered_filetime", "filetimeWithLegacy"],
      ["cancelledAt", "cancelled_filetime", "filetimeWithLegacy"],
      ["runs", "runs", "int"], ["licensedRuns", "licensed_runs", "int"], ["successfulRuns", "successful_runs", "int"],
      ["timeInSeconds", "duration_seconds", "int"], ["probability", "probability", "real"],
      ["cost", "cost_cents", "cents"], ["tax", "tax_cents", "cents"], ["totalCost", "total_cost_cents", "cents"],
      ["productTypeID", "product_type_id", "int"], ["optionalTypeID", "optional_type_id", "int"], ["optionalTypeID2", "second_optional_type_id", "int"],
      ["outputLocationID", "output_location_id", "int"], ["outputInventoryLocationID", "output_inventory_location_id", "int"],
      ["outputFlagID", "output_flag_id", "int"], ["outputInventoryFlagID", "output_inventory_flag_id", "int"],
      ["inputLocationID", "input_location_id", "int"], ["inputInventoryLocationID", "input_inventory_location_id", "int"],
      ["inputFlagID", "input_flag_id", "int"], ["inventionSuccessfulRuns", "invention_successful_runs", "int"],
    ],
    children: [
      scalarCollection("account", `${table}_account`, "owner_or_division_id"),
      scalarCollection("materials", `${table}_materials`, "quantity", "map"),
      object("inventionDelivery", `${table}_invention_delivery`, [
        ["phase", "phase", "text"], ["successfulRuns", "successful_runs", "int"], ["updatedAt", "updated_unix_ms", "int"],
      ], [scalarCollection("outputItemIDs", `${table}_invention_outputs`, "item_id")]),
    ],
  };
}

function industryJobSchema() {
  const metadata = {
    when: "NEW.key = '_meta'",
    node: {
      table: "industry_job_metadata",
      fields: [
        ["version", "format_version", "int"], ["nextJobID", "next_job_id", "int"],
        ["generatedAt", "generated_at_iso", "text"], ["lastUpdatedAt", "updated_at_iso", "text"],
        ["installedLocationSchemaVersion", "installed_location_version", "int"],
      ],
      children: [scalarCollection("extensions", "industry_job_metadata_extensions", "value_json", "map", "json")],
    },
  };
  // The installed-location upgrade keeps arbitrary metadata previously saved
  // by its owner. Keep those extension values separately from schema columns.
  const keys = metadata.node.fields.map(([field]) => `'${field}'`).join(", ");
  const groupedFields = "SELECT json_group_object(entry.key, json(payload.doc -> entry.fullkey)) FROM json_each(payload.doc) AS entry";
  metadata.fromLegacy = (doc) => `(SELECT CASE WHEN json_type(payload.doc) = 'object' THEN json_set(
      (${groupedFields} WHERE entry.key IN (${keys})),
      '$.extensions', json((${groupedFields} WHERE entry.key NOT IN (${keys})))
    ) ELSE payload.doc END FROM (SELECT ${doc} AS doc) AS payload)`;
  metadata.toLegacy = (doc) => `(SELECT json_group_object(fields.key, json(fields.value)) FROM (
    SELECT entry.key, payload.doc -> entry.fullkey AS value
      FROM (SELECT industry_job_metadata_legacy_rows.${doc} AS doc) AS payload
      CROSS JOIN json_each(payload.doc) AS entry WHERE entry.key <> 'extensions'
    UNION ALL
    SELECT entry.key, payload.doc -> entry.fullkey AS value
      FROM (SELECT industry_job_metadata_legacy_rows.${doc} AS doc) AS payload
      CROSS JOIN json_each(payload.doc, '$.extensions') AS entry
  ) AS fields)`;
  return typedStateDocumentSchema(jobManifest) + nestedRecordSchema("industryJobs", [
    ...splitManifestRoots(jobManifest, "industry_job_split_manifest"),
    metadata, ...numericGroupRoots("jobs", "job_key", jobNode("industry_jobs"))]);
}

module.exports = { industryJobSchema, jobNode };
