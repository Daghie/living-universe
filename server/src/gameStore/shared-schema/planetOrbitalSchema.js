// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { components, inventorySpaceNode, object } = require("./inventorySpaceSchema");
const { inventoryItemNode, inventorySnapshotNode } = require("./inventorySchema");

const planetField = ["planetID", "planet_id", "int"];
const ownerField = ["ownerID", "owner_id", "int"];
const itemField = ["itemID", "item_id", "int"];
const corporationField = ["corporationID", "corporation_id", "int"];
const alignmentFields = [["allianceID", "alliance_id", "int"], ["warFactionID", "war_faction_id", "int"]];
const piSettings = [
  ["standingLevel", "standing_level", "int"], ["allowAlliance", "allows_alliance", "bool"],
  ["allowStandings", "allows_standings", "bool"], ["aclGroupID", "acl_group_id", "int"],
];

function taxRates(prefix) {
  return object("taxRates", `${prefix}_tax_rates`, [
    ["corporation", "corporation_rate", "real"], ["alliance", "alliance_rate", "real"],
    ["standingHorrible", "horrible_standing_rate", "real"], ["standingBad", "bad_standing_rate", "real"],
    ["standingNeutral", "neutral_standing_rate", "real"], ["standingGood", "good_standing_rate", "real"],
    ["standingHigh", "high_standing_rate", "real"],
  ]);
}

function planetOrbitalSchema() {
  // A legacy orbital could be seeded directly from an inventory row. Preserve
  // those fields until the orbital owner rewrites it in its normalized shape.
  const inventory = inventoryItemNode("planet_orbital_inventory");
  const orbitals = {
    table: "planet_orbitals",
    preserveOrder: true,
    fields: [
      itemField, ["skyhookActivationStarted", "skyhook_activation_started", "bool"],
      ["typeID", "type_id", "int"], ["groupID", "group_id", "int"], ["categoryID", "category_id", "int"], ["itemName", "item_name", "text"],
      ownerField, corporationField, ...alignmentFields, ["solarSystemID", "solar_system_id", "int"], planetField,
      ["level", "level", "int"], ["state", "state_code", "int"],
      ["stateStartedAtMs", "state_started_unix_ms", "int"], ["stateEndsAtMs", "state_ends_unix_ms", "int"],
      ["reinforceHour", "reinforce_utc_hour", "int"], ...piSettings,
      ["destroyedAtMs", "destroyed_unix_ms", "int"], ["stateBeforeReinforce", "pre_reinforcement_state", "int"],
    ],
    children: [
      taxRates("planet_orbital"), components("dunRotation", "planet_orbital_rotations"),
      object("reinforcement", "planet_orbital_reinforcements", [
        ["stage", "stage", "text"], ["startedAtMs", "started_unix_ms", "int"], ["endsAtMs", "ends_unix_ms", "int"],
        ["exitedAtMs", "exited_unix_ms", "int"], ["lastDamageAtMs", "last_damage_unix_ms", "int"],
        ["attackNotifiedStage", "attack_notified_stage", "text"],
      ]),
      ...inventory.children.filter(child => child.property !== "dunRotation"),
    ],
  };
  const orbitalFieldNames = new Set(orbitals.fields.map(([property]) => property));
  orbitals.fields.push(...inventory.fields.filter(([property]) => !orbitalFieldNames.has(property)));

  return nestedRecordSchema("planetOrbitalState", [{
    when: "NEW.key = 'schemaVersion'", valueProperty: "value",
    node: { table: "planet_orbital_metadata", fields: [["value", "format_version", "int"]] },
  }, ...numericGroupRoots("orbitalsByID", "orbital_key", orbitals), ...numericGroupRoots("replacementsByPlanet", "planet_key", {
    table: "planet_skyhook_replacements",
    fields: [
      planetField, ["systemID", "solar_system_id", "int"], ["phase", "phase", "text"], ["key", "operation_key", "text"],
      ["legacy", "legacy_deployment", "bool"], ["launchedItemID", "launched_item_id", "int"], ["deploymentPrepared", "deployment_prepared", "bool"],
      ["onliningStartedAtMs", "onlining_started_unix_ms", "int"], ["onliningEndsAtMs", "onlining_ends_unix_ms", "int"],
      ["onliningPresentationCompleted", "onlining_presented", "bool"], ["presentationCompleted", "replacement_presented", "bool"],
      ["completed", "completed", "bool"],
    ],
    children: [
      { property: "sourceItem", kind: "object", node: inventorySnapshotNode("planet_skyhook_source_items") },
      { property: "spawnState", kind: "object", node: inventorySpaceNode("planet_skyhook_spawn_states") },
      object("context", "planet_skyhook_deploy_contexts", [
        ["characterID", "character_id", "int"], ownerField, corporationField, ...alignmentFields,
        ["shipID", "ship_id", "int"], ["systemID", "solar_system_id", "int"],
      ]),
      object("piSettings", "planet_skyhook_pi_settings", piSettings, [taxRates("planet_skyhook")]),
      scalarCollection("officeIDs", "planet_skyhook_replaced_offices", "old_office_id"),
      { property: "cargo", kind: "array", node: {
        table: "planet_skyhook_replacement_cargo",
        fields: [
          itemField, ownerField, ["quantity", "quantity", "int"], ["sourceLocationID", "source_location_id", "int"], ["flagID", "flag_id", "int"],
        ],
        children: [{ property: "previousData", kind: "object", node: inventorySnapshotNode("planet_skyhook_previous_cargo_items") }],
      } },
    ],
  })]);
}

module.exports = { planetOrbitalSchema };
