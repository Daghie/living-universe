// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { vector } = require("./inventorySpaceSchema");

const identity = [
  ["structureID", "structure_id", "int"], ["moonID", "moon_id", "int"],
  ["solarSystemID", "solar_system_id", "int"], ["ownerID", "owner_id", "int"],
];
const legacyOwner = ["ownerCorpID", "legacy_owner_corporation_id", "int"];
const extractionID = ["extractionID", "extraction_id", "int"];

function counter(key, table, column) {
  return {
    when: `NEW.key = '${key}'`,
    valueProperty: key,
    node: { table, fields: [[key, column, "int"]], constraints: [`CHECK (${column} IS NOT NULL AND ${column} > 0)`] },
  };
}

function oreVolumes(prefix) {
  return [
    ["oreVolumeByType", "ore_volume"],
    ["oreVolumeByTypeID", "legacy_volume_by_type_id"],
    ["oreVolumes", "legacy_volumes"],
    ["moonOreVolumeByType", "legacy_moon_ore_volume"],
  ].map(([property, suffix]) => scalarCollection(property, `${prefix}_${suffix}`, "volume_m3", "map", "real"));
}

function resourceProfileRoots() {
  const roots = numericGroupRoots("resourcesByStructureID", "structure_key", {
    table: "moon_resource_profiles",
    fields: [
      ...identity, legacyOwner, ["yieldMultiplier", "yield_multiplier", "real"],
      ["autoFractureDelaySeconds", "auto_fracture_delay_seconds", "real"], ["datasetVersion", "dataset_version", "text"],
      ["nextHarvestTimeMs", "next_harvest_at_ms", "int"], ["lastHarvestTimeMs", "last_harvest_at_ms", "int"],
      ["miningCycleTimeSeconds", "cycle_seconds", "int"], ["nextHarvestTime", "legacy_next_harvest_at_ms", "int"],
      ["lastHarvestTime", "legacy_last_harvest_at_ms", "int"], ["miningCycleTime", "legacy_cycle_seconds", "int"],
    ],
    children: [
      scalarCollection("resources", "moon_resource_abundance", "abundance", "map", "real"),
      scalarCollection("legacyResourcesByType", "moon_resource_legacy_abundance", "abundance", "map", "real"),
      ...oreVolumes("moon_resource"),
      scalarCollection("autoMoonMiningCycleOutput", "moon_resource_auto_cycle_output", "quantity", "map"),
      scalarCollection("autoMoonMinerCycleOutput", "moon_resource_legacy_auto_cycle_output", "quantity", "map"),
      scalarCollection("cycleOutput", "moon_resource_legacy_cycle_output", "quantity", "map"),
    ],
  });
  const flatOreType = "key = CAST(CAST(key AS INTEGER) AS TEXT) AND CAST(key AS INTEGER) BETWEEN 1 AND 9007199254740991";
  const profile = roots[1];
  // The oldest profiles put abundances at numeric top-level keys. Preserve
  // each such entry and whether the current nested resources map was present.
  profile.fromLegacy = doc => `CASE
    WHEN EXISTS (SELECT 1 FROM json_each(${doc}) WHERE ${flatOreType}) THEN json_set(
      (SELECT json_group_object(key, json(${doc} -> fullkey)) FROM json_each(${doc}) WHERE NOT (${flatOreType})),
      '$.legacyResourcesByType', json((SELECT json_group_object(key, json(${doc} -> fullkey))
        FROM json_each(${doc}) WHERE ${flatOreType})))
    ELSE ${doc} END`;
  profile.toLegacy = doc => `CASE WHEN json_type(${doc}, '$.legacyResourcesByType') = 'object' THEN (
    SELECT json_group_object(entry.key, json(payload.doc -> entry.fullkey)) FROM (
      SELECT json_remove(${doc}, '$.legacyResourcesByType') AS doc
      UNION ALL SELECT ${doc} -> '$.legacyResourcesByType'
    ) AS payload CROSS JOIN json_each(payload.doc) AS entry
  ) ELSE ${doc} END`;
  return roots;
}

function moonExtractionsSchema() {
  return nestedRecordSchema("moonExtractions", [
    counter("nextExtractionID", "moon_extraction_allocator", "next_extraction_id"),
    counter("nextEventID", "moon_extraction_calendar_allocator", "next_event_id"),
    ...resourceProfileRoots(),
    ...numericGroupRoots("extractions", "extraction_key", {
      table: "moon_extractions",
      fields: [
        extractionID, ...identity, legacyOwner, ["state", "state", "text"],
        ["startMoveTimeMs", "pull_started_at_ms", "int"], ["chunkAvailableTimeMs", "chunk_available_at_ms", "int"],
        ["naturalDecayTimeMs", "natural_decay_at_ms", "real"], ["durationSeconds", "duration_seconds", "int"],
        ["yieldMultiplier", "yield_multiplier", "real"], ["calendarEventID", "calendar_event_id", "int"],
        ["fractureStartedAtMs", "fracture_started_at_ms", "int"], ["fractureCompleteAtMs", "fracture_completes_at_ms", "int"],
        ["readyNotificationSentAtMs", "ready_notice_sent_at_ms", "int"], ["readyNotifiedAtMs", "legacy_ready_notice_at_ms", "int"],
        ["createdAt", "created_at_ms", "int"], ["completedAt", "completed_at_ms", "int"], ["completedReason", "completed_reason", "text"],
      ],
      children: oreVolumes("moon_extraction"),
    }),
  ]) + `CREATE INDEX moon_extractions_by_structure ON moon_extractions(structure_id, state, chunk_available_at_ms);`;
}

function moonMiningFieldsSchema() {
  return nestedRecordSchema("moonMiningFields", [{
    when: "CAST(NEW.key AS INTEGER) BETWEEN 1 AND 9007199254740991 AND NEW.key = CAST(CAST(NEW.key AS INTEGER) AS TEXT)",
    node: {
      table: "moon_mining_fields",
      fields: [
        extractionID, ...identity, ["structureName", "structure_name", "text"], ["createdAtMs", "created_at_ms", "real"],
        ["decayAtMs", "decay_at_ms", "real"],
      ],
      constraints: ["UNIQUE (extraction_id)", "CHECK (extraction_id IS NOT NULL AND legacy_key = CAST(extraction_id AS TEXT))"],
      children: [
        vector("center", "moon_mining_field_centers"),
        {
          property: "rocks", kind: "array",
          node: {
            table: "moon_mining_field_rocks",
            fields: [["itemID", "item_id", "int"], ["typeID", "ore_type_id", "int"], ["quantity", "initial_quantity", "int"]],
            children: [vector("position", "moon_mining_field_rock_positions")],
          },
        },
      ],
    },
  }]) + `
CREATE INDEX moon_mining_fields_by_system ON moon_mining_fields(solar_system_id, decay_at_ms);
CREATE INDEX moon_mining_field_rocks_by_item ON moon_mining_field_rocks(item_id);
`;
}

module.exports = { moonMiningSchemas: { moonExtractions: moonExtractionsSchema, moonMiningFields: moonMiningFieldsSchema } };
