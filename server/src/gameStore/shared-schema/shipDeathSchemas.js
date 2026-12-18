// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { conditionNode } = require("./itemConditionSchema");
const { nestedRecordSchema } = require("./nestedRecordSql");

const sceneFields = [
  ["sceneKey", "scene_key", "text"], ["sceneKind", "scene_kind", "text"],
  ["locationID", "location_id", "int"], ["solarSystemID", "solar_system_id", "int"],
  ["instanceID", "instance_id", "int"], ["sourceSolarSystemID", "source_solar_system_id", "int"],
  ["hydrateStaticEntities", "hydrate_static_entities", "bool"],
];

const scopeIdentities = [
  ["airNpeOwnerCharacterID", "air_owner_character_id", "entityID"], ["airNpeOperationID", "air_operation_id", "entityID"],
  ["airNpeInstanceID", "air_instance_id", "instanceScopeID"], ["abyssalRunID", "abyssal_run_id", "instanceScopeID"],
  ["evejsAbyssalInstanceID", "abyssal_instance_id", "instanceScopeID"],
  ["evejsAbyssalPocketInstanceID", "abyssal_pocket_instance_id", "instanceScopeID"],
  ["abyssalRoomIndex", "abyssal_room_index", "entityID"], ["evejsAbyssalRoomIndex", "evejs_abyssal_room_index", "entityID"],
  ["dungeonSiteID", "dungeon_site_id", "entityID"], ["dungeonSiteInstanceID", "dungeon_site_instance_id", "instanceScopeID"],
];

const scopeContext = [
  ["airNpeBoardingShipPresentation", "air_boarding_ship_presentation", "bool"],
  ["airNpeTutorialDebris", "air_tutorial_debris", "bool"], ["airNpeHostile", "air_hostile", "bool"],
  ["dungeonMaterializedContainer", "dungeon_materialized_container", "bool"],
  ["dungeonMaterializedSiteContent", "dungeon_materialized_site_content", "bool"],
  ["dungeonSiteContentBonus", "dungeon_site_content_bonus", "bool"],
  ["dungeonSiteContentFailureExplodes", "dungeon_site_content_failure_explodes", "bool"],
  ["dungeonSiteContentFailureNeverDestroys", "dungeon_site_content_failure_never_destroys", "bool"],
  ["dungeonSiteContentShowsContents", "dungeon_site_content_shows_contents", "bool"],
  ["dungeonSiteContentFailureLocksOut", "dungeon_site_content_failure_locks_out", "bool"],
  ["dungeonSiteContentCompletesSiteOnHack", "dungeon_site_content_completes_site_on_hack", "bool"],
  ["dungeonSiteContentPersistsAfterResponse", "dungeon_site_content_persists_after_response", "bool"],
  ["airNpeHostileWave", "air_hostile_wave", "text"], ["dungeonEncounterKey", "dungeon_encounter_key", "text"],
  ["dungeonSpawnEntryKey", "dungeon_spawn_entry_key", "text"], ["dungeonObjectiveTargetKey", "dungeon_objective_target_key", "text"],
  ["dungeonSiteContentKey", "dungeon_site_content_key", "text"], ["dungeonSiteContentRole", "dungeon_site_content_role", "text"],
  ["dungeonSiteContentAnalyzer", "dungeon_site_content_analyzer", "text"], ["dungeonSiteContentTrigger", "dungeon_site_content_trigger", "text"],
  ["dungeonSiteContentLootProfile", "dungeon_site_content_loot_profile", "text"],
  ["dungeonSiteContentHackingDifficulty", "dungeon_site_content_hacking_difficulty", "text"],
  ["homefrontKey", "homefront_key", "text"], ["homefrontRole", "homefront_role", "text"],
  ["dungeonSiteContentExplicitLoot", "dungeon_site_content_explicit_loot_json", "json"],
  ["dungeonSiteContentLootTags", "dungeon_site_content_loot_tags_json", "json"],
  ["dungeonSiteContentHackingBoard", "dungeon_site_content_hacking_board_json", "json"],
];

const attackerFields = [
  ["characterID", "character_id", "int"], ["corporationID", "corporation_id", "int"],
  ["allianceID", "alliance_id", "int"], ["factionID", "faction_id", "int"],
  ["shipTypeID", "ship_type_id", "int"], ["weaponTypeID", "weapon_type_id", "int"], ["securityStatus", "security_status", "real"],
];

function object(property, table, fields, children = []) {
  return { property, kind: "object", node: { table, fields, children } };
}

function vector(property, table) {
  return object(property, table, [["x", "x", "real"], ["y", "y", "real"], ["z", "z", "real"]]);
}

function plan(prefix) {
  const debris = `${prefix}_debris`;
  return object("plan", `${prefix}_plans`, [
    ["key", "operation_key", "text"], ["capsule", "is_capsule", "bool"], ["suppressWreck", "suppress_wreck", "bool"],
    ["shipRecord", "accepted_hull_snapshot_json", "json"], ["pilotCharacterID", "pilot_character_id", "int"],
    ["debrisTypeID", "debris_type_id", "int"], ["systemID", "solar_system_id", "int"],
    ["homeStationID", "home_station_id", "int"], ["destroyedAtFiletime", "destroyed_filetime", "decimal"],
    ["victimCorporationID", "victim_corporation_id", "int"], ["victimAllianceID", "victim_alliance_id", "int"],
  ], [
    object("sceneDescriptor", `${prefix}_plan_scenes`, sceneFields),
    object("debrisOptions", debris, [
      ...scopeIdentities, ["itemName", "item_name", "text"], ["mode", "mode", "text"],
      ["speedFraction", "speed_fraction", "real"], ["createdAtMs", "created_unix_ms", "real"],
      ["expiresAtMs", "expires_unix_ms", "real"], ["launcherID", "launcher_id", "entityID"],
      ["customInfo", "custom_info", "text"], ["spaceRadius", "space_radius", "real"],
    ], [
      vector("position", `${debris}_positions`), vector("direction", `${debris}_directions`),
      vector("velocity", `${debris}_velocities`), vector("targetPoint", `${debris}_target_points`),
      {
        property: "dunRotation", kind: "array",
        node: { table: `${debris}_rotation`, scalar: true, fields: [["value", "component", "real"]] },
      },
      { property: "conditionState", kind: "object", node: conditionNode(`${debris}_condition`) },
    ]),
    // Keep the accepted custody tree and killmail snapshot. Recovery uses the
    // captured rows after their source stacks have moved or been destroyed.
    object("loot", `${prefix}_loot`, [
      ["seed", "operation_seed", "text"], ["forceAllDestroyed", "force_all_destroyed", "bool"],
      ["resolvedTree", "planned_custody_tree_json", "json"], ["items", "killmail_items_json", "json"],
    ]),
  ]);
}

function entitySnapshot(property, table, children = []) {
  return object(property, table, [
    ["itemID", "item_id", "entityID"], ["typeID", "type_id", "int"], ["groupID", "group_id", "int"],
    ["categoryID", "category_id", "int"], ["kind", "entity_kind", "text"], ["ownerID", "owner_id", "int"],
    ["characterID", "character_id", "int"], ["pilotCharacterID", "pilot_character_id", "int"],
    ["corporationID", "corporation_id", "int"], ["allianceID", "alliance_id", "int"], ["warFactionID", "war_faction_id", "int"],
    ["systemID", "solar_system_id", "int"], ["sceneKey", "scene_key", "text"], ["sceneKind", "scene_kind", "text"],
    ["nativeNpc", "native_npc", "bool"], ...scopeIdentities, ...scopeContext,
  ], children);
}

function deathNode(prefix, fields, children) {
  return {
    table: `${prefix}_records`,
    fields: [
      ["version", "format_version", "int"], ["shipID", "ship_id", "int"], ["characterID", "character_id", "int"],
      ["state", "state", "text"], ["sceneKey", "scene_key", "text"], ["instanceID", "instance_id", "int"],
      ["killID", "kill_id", "int"], ["resolvedAtMs", "resolved_unix_ms", "int"], ...fields,
    ],
    children: [...children, plan(prefix)],
  };
}

function journal(view, prefix, group, node, check) {
  return nestedRecordSchema(view, [{
    when: "NEW.key = 'version'",
    valueProperty: "value",
    node: { table: `${prefix}_metadata`, fields: [["value", "format_version", "int"]] },
  }, {
    when: `NEW.key = '${group}'`,
    valueProperty: "records",
    node: {
      table: `${prefix}_collection`,
      fields: [],
      children: [{
        property: "records", kind: "map",
        node: { ...node, constraints: [check] },
      }],
    },
  }]);
}

function breacherDeathNode(prefix) {
  return deathNode(prefix, [
    ["key", "death_key", "text"], ["atMs", "accepted_sim_unix_ms", "real"],
  ], [
    entitySnapshot("target", `${prefix}_targets`),
    entitySnapshot("source", `${prefix}_sources`, [
      object("combatIdentity", `${prefix}_attacker_identities`, attackerFields),
    ]),
    object("weaponSnapshot", `${prefix}_weapons`, [
      ["family", "weapon_family", "text"], ["moduleID", "module_id", "entityID"],
      ["moduleTypeID", "module_type_id", "int"], ["chargeTypeID", "charge_type_id", "int"],
    ]),
    object("moduleItem", `${prefix}_modules`, [["itemID", "item_id", "entityID"], ["typeID", "type_id", "int"]]),
    object("victimIdentity", `${prefix}_victim_identities`, [
      ["victimCharacterID", "character_id", "int"], ["victimCorporationID", "corporation_id", "int"],
      ["victimAllianceID", "alliance_id", "int"], ["victimFactionID", "faction_id", "int"], ["victimShipTypeID", "ship_type_id", "int"],
    ]),
    object("damageLedger", `${prefix}_damage_ledgers`, [
      ["victimKey", "victim_key", "text"], ["victimItemID", "victim_item_id", "int"],
      ["victimKind", "victim_kind", "text"], ["solarSystemID", "solar_system_id", "int"],
      ["damageTaken", "damage_taken", "real"], ["lastUpdatedAtMs", "updated_sim_unix_ms", "real"],
    ], [{
      property: "attackers", kind: "map",
      node: {
        table: `${prefix}_damage_attackers`,
        fields: [...attackerFields, ["damageDone", "damage_done", "real"]],
      },
    }]),
  ]);
}

const shipDeathSchemas = {
  shipSelfDestructs: () => journal("shipSelfDestructs", "ship_self_destruct", "byShipID", deathNode("ship_self_destruct", [
    ["typeID", "ship_type_id", "int"], ["generation", "generation", "text"], ["startedAtMs", "started_unix_ms", "int"],
    ["expiresAtMs", "expires_unix_ms", "int"], ["reason", "reason", "text"], ["lastError", "last_error", "text"],
  ], [object("sceneDescriptor", "ship_self_destruct_scenes", sceneFields)]),
  "CHECK (ship_id IS NOT NULL AND ship_id > 0 AND member_key = CAST(ship_id AS TEXT))"),
  breacherPodDeaths: () => journal("breacherPodDeaths", "breacher_death", "byKey", breacherDeathNode("breacher_death"),
    "CHECK (death_key IS NOT NULL AND member_key = death_key)"),
};

module.exports = { shipDeathSchemas, scopeIdentities, scopeContext, attackerFields, entitySnapshot, breacherDeathNode };
