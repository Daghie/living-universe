// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, groupedRecordRoots, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { splitManifestExtension, splitManifestRoots } = require("./luSplitManifest");
const { colonyNode, customsResultNode, extractorHeads } = require("./planetColonyNodes");

// LU seam: rootSplitStorage manifest row `_splitStorage` (luSplitManifest.js).
const planetManifest = splitManifestExtension("planet_runtime_split", "planetRuntimeSplitManifestJson");

const version = ["version", "format_version", "int"];
const planet = ["planetID", "planet_id", "int"];
const system = ["solarSystemID", "solar_system_id", "int"];
const seed = ["seed", "seed", "int"];
const dates = [["createdAt", "created_at_iso", "text"], ["updatedAt", "updated_at_iso", "text"]];

function resourceNode() {
  return {
    table: "planet_resources",
    fields: [version, planet, system, seed, ["planetTypeID", "planet_type_id", "int"], ...dates],
    children: [
      scalarCollection("resourceTypeIDs", "planet_resource_types", "type_id"),
      scalarCollection("qualitiesByTypeID", "planet_resource_qualities", "quality", "map", "real"),
      { property: "layersByTypeID", kind: "map", node: {
        table: "planet_resource_layers",
        fields: [version, seed, ["resourceTypeID", "resource_type_id", "int"], ["quality", "quality", "real"], ["background", "background", "real"]],
        children: [
          { property: "hotspots", kind: "array", node: {
            table: "planet_resource_hotspots",
            fields: [
              ["latitude", "latitude", "real"], ["longitude", "longitude", "real"],
              ["radius", "radius", "real"], ["amplitude", "amplitude", "real"],
            ],
          } },
          { property: "depletionEvents", kind: "array", node: {
            table: "planet_resource_depletion_events",
            fields: [
              ["installTime", "installed_filetime", "filetimeWithLegacy"], ["expiryTime", "expires_filetime", "filetimeWithLegacy"],
              ["headRadius", "head_radius", "real"], ["depletionRadius", "depletion_radius", "real"], ["strength", "strength", "real"],
            ],
            children: [extractorHeads("planet_resource_depletion_heads")],
          } },
        ],
      } },
    ],
  };
}

const networkEditFields = [
  ["editHash", "edit_hash", "text"], ["acceptedAt", "accepted_at_iso", "text"], ["constructionCost", "construction_cost_cents", "cents"],
];

function networkEditNode(table, current) {
  return {
    table,
    fields: [],
    children: [{ property: "receipts", kind: "map", node: {
      table: `${table}_receipts`,
      fields: current ? [...networkEditFields, ["operationKey", "operation_key", "text"], ["requestScope", "request_scope", "text"],
        ["baseRevision", "base_revision", "int"], ["resultRevision", "result_revision", "int"],
        ["acceptedAtFileTime", "accepted_filetime", "filetimeWithLegacy"],
      ] : networkEditFields,
      children: current ? [scalarCollection("createdPinIDs", "planet_network_edit_created_pins", "pin_id")] : [],
    } }],
  };
}

function planetRuntimeSchema() {
  return typedStateDocumentSchema(planetManifest) + nestedRecordSchema("planetRuntimeState", [
    ...splitManifestRoots(planetManifest, "planet_runtime_split_manifest"), {
    when: "NEW.key = 'schemaVersion'", valueProperty: "value",
    node: { table: "planet_runtime_metadata", fields: [["value", "format_version", "int"]] },
  }, {
    when: "NEW.key = 'nextIDs'",
    node: { table: "planet_runtime_allocators",
      fields: [["pinID", "next_pin_id", "int"], ["routeID", "next_route_id", "int"], ["launchID", "next_launch_id", "int"]],
    },
  },
  ...numericGroupRoots("resourcesByPlanetID", "planet_key", resourceNode()),
  ...groupedRecordRoots("coloniesByKey", colonyNode("planet_colonies")),
  ...numericGroupRoots("launchesByID", "launch_key", {
    table: "planet_launches",
    fields: [
      ["launchID", "launch_id", "int"], ["itemID", "item_id", "int"], ["legacyLaunchID", "legacy_launch_id", "int"],
      ["physicalContainerID", "physical_container_id", "int"], ["ownerID", "owner_id", "int"], planet, system,
      ["commandPinID", "command_pin_id", "int"], ["launchTime", "launched_filetime", "filetimeWithLegacy"],
      ["x", "x", "real"], ["y", "y", "real"], ["z", "z", "real"],
      ["deleted", "deleted", "bool"], ["deletedAt", "deleted_at_iso", "text"], ...dates,
    ],
    children: [scalarCollection("contents", "planet_launch_contents", "quantity", "map")],
  }),
  ...groupedRecordRoots("acceptedNetworkEditsByKey", networkEditNode("planet_legacy_network_edits", false), "receipts"),
  ...groupedRecordRoots("networkEditReceiptsByKey", networkEditNode("planet_network_edits", true), "receipts"),
  ...groupedRecordRoots("customsOperationReceipts", {
    table: "planet_customs_operation_receipts",
    fields: [["fingerprint", "fingerprint", "text"], ["createdAt", "created_at_iso", "text"]],
    children: [{ property: "result", kind: "object", node: customsResultNode("planet_customs_operation_results") }],
  })]);
}

module.exports = { planetRuntimeSchema };
