// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { scalarCollection } = require("./nestedRecordSql");

function extractorHeads(table, property = "heads") {
  return { property, kind: "array", node: {
    table, tuple: true,
    fields: [["id", "head_id", "int"], ["latitude", "latitude", "real"], ["longitude", "longitude", "real"]],
  } };
}

function pinNode(table) {
  return {
    table,
    fields: [
      ["id", "legacy_pin_id", "int"], ["pinID", "pin_id", "int"], ["typeID", "type_id", "int"],
      ["ownerID", "owner_id", "int"], ["charID", "legacy_owner_id", "int"],
      ["latitude", "latitude", "real"], ["longitude", "longitude", "real"], ["state", "state_code", "int"],
      ["lastRunTime", "last_run_filetime", "filetimeWithLegacy"], ["lastLaunchTime", "last_launch_filetime", "filetimeWithLegacy"],
      ["schematicID", "schematic_id", "int"], ["hasReceivedInputs", "has_received_inputs", "bool"],
      ["receivedInputsLastCycle", "received_inputs_last_cycle", "bool"],
      ["cycleTime", "cycle_ticks", "int"], ["programType", "program_type_id", "int"], ["qtyPerCycle", "quantity_per_cycle", "int"],
      ["expiryTime", "expires_filetime", "filetimeWithLegacy"], ["installTime", "installed_filetime", "filetimeWithLegacy"],
      ["headRadius", "head_radius", "real"],
    ],
    children: [
      scalarCollection("contents", `${table}_contents`, "quantity", "map"),
      extractorHeads(`${table}_heads`),
    ],
  };
}

function colonyNode(table) {
  return {
    table,
    fields: [
      ["planetID", "planet_id", "int"], ["ownerID", "owner_id", "int"], ["solarSystemID", "solar_system_id", "int"],
      ["planetTypeID", "planet_type_id", "int"], ["typeID", "legacy_planet_type_id", "int"], ["planetRadius", "planet_radius", "real"],
      ["level", "colony_level", "int"], ["commandCenterLevel", "command_center_level", "int"],
      ["networkRevision", "network_revision", "int"], ["currentSimTime", "current_sim_filetime", "filetimeWithLegacy"],
      ["createdAt", "created_at_iso", "text"], ["updatedAt", "updated_at_iso", "text"],
    ],
    children: [
      { property: "pins", kind: "array", node: pinNode(`${table}_pins`) },
      { property: "links", kind: "array", node: {
        table: `${table}_links`,
        fields: [["typeID", "type_id", "int"], ["endpoint1", "first_pin_id", "int"], ["endpoint2", "second_pin_id", "int"], ["level", "level", "int"]],
      } },
      { property: "routes", kind: "array", node: {
        table: `${table}_routes`,
        fields: [
          ["routeID", "route_id", "int"], ["charID", "character_id", "int"], ["ownerID", "legacy_owner_id", "int"],
          ["commodityTypeID", "commodity_type_id", "int"], ["typeID", "legacy_commodity_type_id", "int"],
          ["commodityQuantity", "commodity_quantity", "int"], ["quantity", "legacy_commodity_quantity", "int"],
        ],
        children: [scalarCollection("path", `${table}_route_paths`, "pin_id")],
      } },
    ],
  };
}

function customsResultNode(table) {
  return {
    table,
    fields: [["success", "success", "bool"], ["duplicate", "duplicate", "bool"]],
    children: [
      { property: "colony", kind: "object", node: colonyNode(`${table}_colonies`) },
      { property: "spaceportPin", kind: "object", node: pinNode(`${table}_spaceport_pins`) },
      scalarCollection("importCommodities", `${table}_imports`, "quantity", "map"),
      scalarCollection("exportCommodities", `${table}_exports`, "quantity", "map"),
    ],
  };
}

module.exports = { colonyNode, customsResultNode, extractorHeads };
