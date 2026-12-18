// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");

function npcControlSchema() {
  const overrides = "startupRuleOverrides";
  return nestedRecordSchema("npcControlState", [
    ...groupedRecordRoots(overrides, {
      table: "npc_startup_rule_overrides",
      fields: [["enabled", "enabled", "bool"]],
      constraints: [`rule_id TEXT GENERATED ALWAYS AS (substr(legacy_key, ${overrides.length + 2})) STORED UNIQUE`],
    }),
    ...numericGroupRoots("characterFlags", "character_id", {
      table: "npc_character_flags",
      fields: [["invulnerable", "invulnerable", "bool"]],
    }),
    ...numericGroupRoots("systemGateControls", "solar_system_id", {
      table: "npc_legacy_gate_controls",
      fields: [
        ["systemID", "system_id", "int"],
        ["gateConcordEnabled", "concord_enabled", "bool"],
        ["gateConcordSpawnGroupID", "concord_spawn_group_id", "text"],
        ["gateConcordRespawnEnabled", "concord_respawn_enabled", "bool"],
        ["gateConcordRespawnDelayMs", "concord_respawn_delay_ms", "real"],
        ["gateRatEnabled", "rat_enabled", "bool"],
        ["gateRatSpawnGroupID", "rat_spawn_group_id", "text"],
        ["gateRatRespawnEnabled", "rat_respawn_enabled", "bool"],
        ["gateRatRespawnDelayMs", "rat_respawn_delay_ms", "real"],
      ],
    }),
  ]);
}

const decayFields = [
  ["interferenceLevel", "interference_level", "real"],
  ["lastDecayTickTimestamp", "last_decay_filetime", "filetimeWithLegacy"],
  ["interferenceDecreasePerDecayTick", "decrease_per_decay_tick", "real"],
  ["decayTickPeriod", "decay_tick_seconds", "real"],
  ["maxInterferenceLevel", "max_interference_level", "real"],
  ["quiescentInterferenceLevel", "quiescent_interference_level", "real"],
];

function interferenceSchema() {
  return nestedRecordSchema("solarSystemInterferenceState", [{
    when: "NEW.key = '_meta'",
    node: { table: "solar_system_interference_metadata", fields: [["version", "format_version", "int"]] },
  }, ...numericGroupRoots("systems", "solar_system_id", {
    table: "solar_system_interference",
    fields: [
      ...decayFields,
      ...decayFields.map(([property, column, type]) => [`_${property}`, `legacy_${column}`, type]),
      ["updatedAtFiletime", "updated_at_filetime", "filetimeWithLegacy"],
    ],
  })]);
}

function tetherRestrictionSchema() {
  return nestedRecordSchema("structureTetherRestrictions", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "tether_restriction_metadata",
      fields: [["generatedAt", "generated_at_iso", "text"], ["lastUpdatedAt", "last_updated_at_iso", "text"]],
    },
  }, ...numericGroupRoots("restrictions", "character_id", {
    table: "tether_restrictions",
    fields: [
      ["characterID", "recorded_character_id", "int"], ["warpScrambled", "warp_scrambled", "bool"],
      ["cynoActive", "cyno_active", "bool"], ["fightersLaunched", "fighters_launched", "bool"],
      ["factionalWarfareBlocked", "factional_warfare_blocked", "bool"],
      ["tetherDelayUntilMs", "tether_delay_until_unix_ms", "int"], ["updatedAtMs", "updated_at_unix_ms", "int"],
    ],
  })]);
}

module.exports = { spaceStateSchemas: {
  npcControlState: npcControlSchema,
  solarSystemInterferenceState: interferenceSchema,
  structureTetherRestrictions: tetherRestrictionSchema,
} };
