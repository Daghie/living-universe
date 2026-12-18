// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { components, object } = require("./inventorySpaceSchema");
const { scopeIdentities, scopeContext } = require("./shipDeathSchemas");

function probeNode(table) {
  return {
    table,
    fields: [
      ["probeID", "probe_id", "int"], ["systemID", "solar_system_id", "int"], ["typeID", "type_id", "int"],
      ["launchShipID", "launch_ship_id", "int"], ["launcherItemID", "launcher_item_id", "int"], ["launcherFlagID", "launcher_flag_id", "int"],
      ["scanRange", "scan_range", "real"], ["rangeStep", "range_step", "int"], ["state", "state_code", "int"],
      ["expiry", "expires_filetime", "filetimeWithLegacy"], ["lastSeenAtMs", "last_seen_unix_ms", "int"],
    ],
    children: [
      components("pos", `${table}_positions`), components("destination", `${table}_destinations`),
      object("scopeMetadata", `${table}_scope`, [...scopeIdentities, ...scopeContext]),
    ],
  };
}

function probeRuntimeSchema() {
  return nestedRecordSchema("probeRuntimeState", [{
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table: "probe_runtime_metadata", fields: [["value", "format_version", "int"]] },
  }, {
    when: "NEW.key = 'nextProbeSequence'", valueProperty: "value",
    node: { table: "probe_allocator", fields: [["value", "next_probe_sequence", "int"]] },
  }, ...numericGroupRoots("charactersByID", "character_key", {
    table: "probe_owners",
    fields: [["characterID", "character_id", "int"], ["lastUpdatedAtMs", "updated_unix_ms", "int"]],
    children: [{ property: "probesByID", kind: "map", node: probeNode("character_probes") }],
  }), ...numericGroupRoots("probesByID", "probe_key", probeNode("legacy_probes"))]);
}

module.exports = { probeRuntimeSchema };
