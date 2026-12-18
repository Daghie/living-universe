// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { conditionNode } = require("./itemConditionSchema");
const { object, components, vector } = require("./inventorySpaceSchema");
const { incursionCombatEventNode, incursionSupportHealthRoots } = require("./inventoryReceiptSchemas");
const { scopeIdentities, scopeContext } = require("./shipDeathSchemas");
const { wreckNode, wreckItemNode } = require("./npcCargoSchemas");

// inPlaceValues: LU stock seam (port 261126.2, npc in-place values), see typedStateDocumentSql.js. Default OFF in stock terms
// (typedStateDocumentSchema without the option is the stock trigger); only this fragment opts in.
const npcExtension = { table: "npc_state_documents", values: "npc_state_values", view: "npcStateDocumentJson", inPlaceValues: true };
const int = (property, column) => [property, column, "int"];
const text = (property, column) => [property, column, "text"];
const real = (property, column) => [property, column, "real"];
const bool = (property, column) => [property, column, "bool"];

const entityID = ["entityID", "entity_id", "entityID"];
const systemID = int("systemID", "system_id");
const typeID = int("typeID", "type_id");
const ownerID = int("ownerID", "owner_id");
const atMs = int("atMs", "recorded_unix_ms");
const operationID = text("incursionOperationID", "incursion_operation_id");
const profileID = text("profileID", "profile_id");
const sceneFields = [systemID, text("sceneKey", "scene_key"), text("sceneKind", "scene_kind"),
  int("instanceID", "instance_id"), int("locationID", "location_id")];
const definitionKeys = [profileID, text("loadoutID", "loadout_id"), text("behaviorProfileID", "behavior_profile_id"),
  text("lootTableID", "loot_table_id")];
const spawnFields = [
  text("selectionKind", "selection_kind"), text("selectionID", "selection_id"), text("selectionName", "selection_name"),
  text("spawnGroupID", "spawn_group_id"), text("spawnSiteID", "spawn_site_id"), text("startupRuleID", "startup_rule_id"),
  text("operatorKind", "operator_kind"), text("anchorKind", "anchor_kind"), int("anchorID", "anchor_id"),
  text("anchorName", "anchor_name"), text("entityType", "entity_type"), bool("transient", "transient"),
];

function extended(table, fields, children = []) {
  return { table, fields, children, extensions: npcExtension };
}

function condition(property, table) {
  return { property, kind: "object", node: { ...conditionNode(table), extensions: npcExtension } };
}

function entityRows() {
  return numericGroupRoots("entities", "entity_key", {
    ...extended("npc_entities", [
      entityID, ...sceneFields, ...definitionKeys, ...spawnFields, typeID, ownerID,
      int("groupID", "group_id"), int("categoryID", "category_id"), text("itemName", "item_name"),
      real("radius", "radius"), int("slimTypeID", "slim_type_id"), int("slimGroupID", "slim_group_id"),
      int("slimCategoryID", "slim_category_id"), text("slimName", "slim_name"), bool("suppressSlimName", "suppress_slim_name"),
      int("nameID", "name_id"), int("corporationID", "corporation_id"), int("allianceID", "alliance_id"),
      int("warFactionID", "war_faction_id"), real("securityStatus", "security_status"), real("bounty", "bounty_quote"),
      text("npcEntityType", "npc_entity_type"), bool("capitalNpc", "capital_npc"), text("capitalClassID", "capital_class_id"),
      text("capitalRarity", "capital_rarity"), real("friendlyResponseThreshold", "friendly_response_threshold"),
      real("hostileResponseThreshold", "hostile_response_threshold"), bool("nativeNpc", "native_npc"),
      bool("empireSentry", "empire_sentry"), bool("nativeNpcOccupied", "native_npc_occupied"), bool("nativeNpcSentry", "native_npc_sentry"),
      real("createdAtMs", "created_sim_ms"), real("expiresAtMs", "expires_sim_ms"),
      text("mode", "movement_mode"), real("speedFraction", "speed_fraction"), int("targetEntityID", "target_entity_id"),
      real("followRange", "follow_range"), real("orbitDistance", "orbit_distance"), real("maxVelocity", "max_velocity"),
      operationID, text("incursionDeathEventID", "incursion_death_event_id"),
      ...scopeIdentities, ...scopeContext,
    ], [
      vector("position", "npc_entity_positions"), vector("velocity", "npc_entity_velocities"),
      vector("direction", "npc_entity_directions"), vector("targetPoint", "npc_entity_target_points"),
      components("dunRotation", "npc_entity_rotations"), condition("conditionState", "npc_entity_conditions"),
    ]),
    constraints: ["CHECK (entity_id IS NULL OR entity_id = entity_key)"],
  });
}

function abilityRows() {
  const cycles = { property: "cycles", kind: "map", node: extended("npc_ability_cycles", [
    text("version", "policy_version"), typeID, int("effectID", "effect_id"), atMs, int("nextAtMs", "next_unix_ms"),
    bool("fired", "fired"), bool("armedOnly", "armed_only"), bool("published", "published"),
  ], [
    scalarCollection("targetIDs", "npc_ability_targets", "entity_id"),
    { property: "applied", kind: "map", node: extended("npc_ability_effect_receipts", [
      real("amount", "amount"), atMs,
    ]) },
  ]) };
  return numericGroupRoots("nativeAbilityState", "entity_key", {
    table: "npc_ability_state", fields: [], children: [cycles],
  }, "cycles");
}

function deathWreckPlan() {
  const prefix = "npc_incursion_death";
  const plan = { property: "deathWreckPlan", kind: "object", node: extended(prefix + "_plans", [
    text("version", "version"), text("eventID", "event_id"), text("eventProof", "event_proof"), text("proof", "proof"),
  ], [
    { property: "victim", kind: "object", node: extended(prefix + "_victims", [
      entityID, typeID, ownerID, profileID, systemID, operationID, int("dungeonSiteID", "site_entity_id"),
      int("dungeonSiteInstanceID", "site_instance_id"), text("dungeonSiteContentKey", "site_actor_key"),
      text("dungeonEncounterKey", "encounter_key"),
    ]) },
    { property: "wreck", kind: "object", node: { ...wreckNode(prefix + "_wrecks"), extensions: npcExtension } },
    { property: "items", kind: "array", node: { ...wreckItemNode(prefix + "_items"), extensions: npcExtension } },
    { property: "rolledLootEntries", kind: "array", node: extended(prefix + "_loot_rolls", [
      typeID, text("name", "name"), int("quantity", "quantity"),
    ]) },
  ]) };
  // Some historical receipts may contain a malformed loot manifest. Keep its
  // original shape available to the replay validator without admitting it as a
  // set of typed wreck items.
  plan.fromLegacy = doc => `CASE WHEN json_type(${doc}, '$.items') NOT IN ('null','array')
    THEN json_set(json_remove(${doc}, '$.items'), '$.legacyInvalidItems', json(${doc} -> '$.items')) ELSE ${doc} END`;
  plan.toLegacy = doc => `CASE WHEN json_type(${doc}, '$.legacyInvalidItems') IS NOT NULL
    THEN json_set(json_remove(${doc}, '$.legacyInvalidItems'), '$.items', json(${doc} -> '$.legacyInvalidItems')) ELSE ${doc} END`;
  return plan;
}

function npcEntitiesSchema() {
  const event = incursionCombatEventNode("npc_incursion");
  event.node.constraints = ["CHECK (instance_id IS NULL OR instance_id > 0)"];
  return typedStateDocumentSchema(npcExtension) + nestedRecordSchema("npcEntities", [
    { when: "NEW.key = 'nextEntityID'", valueProperty: "nextEntityID",
      node: { table: "npc_entity_allocator", fields: [int("nextEntityID", "next_entity_id")] } },
    ...entityRows(), ...abilityRows(),
    ...groupedRecordRoots("incursionOutcomes", extended("npc_incursion_combat_receipts", [
      int("version", "format_version"), bool("acknowledged", "acknowledged"), int("ordinal", "commit_ordinal"),
    ], [event, condition("conditionState", "npc_incursion_combat_conditions"), deathWreckPlan()])),
    ...incursionSupportHealthRoots("incursionSupportHealth", "npc_incursion_support", npcExtension),
  ]) + `
CREATE INDEX npc_entities_by_system ON npc_entities(system_id, entity_id);
CREATE INDEX npc_entities_by_site ON npc_entities(dungeon_site_instance_id, entity_id);
CREATE INDEX npc_incursion_events_by_instance ON npc_incursion_combat_events(instance_id, parent_id);
`;
}

function behaviorOverrides() {
  return { property: "behaviorOverrides", kind: "object", node: extended("npc_controller_behavior_overrides", [
    bool("autoAggro", "auto_aggro"), bool("autoActivateWeapons", "auto_weapons"), bool("returnToHomeWhenIdle", "return_home_when_idle"),
    bool("allowPodKill", "allow_pod_kill"), bool("allowFriendlyNpcTargets", "allow_friendly_npc_targets"),
    bool("idleAnchorOrbit", "idle_anchor_orbit"), bool("useChasePropulsion", "use_chase_propulsion"),
    bool("allowTargetSwitching", "allow_target_switching"), bool("useSdeChaseVelocity", "use_sde_chase_velocity"),
    bool("warpOffWhenTargeted", "warp_off_when_targeted"), real("thinkIntervalMs", "think_interval_ms"),
    real("orbitDistanceMeters", "orbit_distance_m"), real("followRangeMeters", "follow_range_m"),
    real("aggressionRangeMeters", "aggression_range_m"), real("proximityAggroRangeMeters", "proximity_aggro_range_m"),
    real("leashRangeMeters", "leash_range_m"), real("homeArrivalMeters", "home_arrival_m"),
    real("idleAnchorOrbitDistanceMeters", "idle_orbit_distance_m"),
    real("chasePropulsionActivateDistanceMeters", "chase_propulsion_activate_m"),
    real("chasePropulsionDeactivateDistanceMeters", "chase_propulsion_deactivate_m"),
    real("ignoreDronesBelowSignatureRadius", "ignore_drone_radius_m"),
    real("targetSwitchIntervalMs", "target_switch_interval_ms"), real("targetSwitchChanceToNotSwitch", "target_keep_chance"),
    real("cruiseSpeedMetersPerSecond", "cruise_speed_mps"), real("chaseMaxVelocityMetersPerSecond", "chase_max_speed_mps"),
    real("chaseMaxDistanceMeters", "chase_max_distance_m"), real("chaseMaxDelayMs", "chase_max_delay_ms"),
    real("chaseMaxDelayChance", "chase_delay_chance"), real("chaseMaxDurationMs", "chase_max_duration_ms"),
    real("chaseMaxDurationChance", "chase_duration_chance"), real("idleApproachPlayerRangeMeters", "idle_approach_player_range_m"),
    text("movementMode", "movement_mode"), text("targetPreference", "target_preference"),
    text("syntheticChasePropulsionTier", "synthetic_chase_propulsion_tier"),
  ], [
    scalarCollection("autoAggroTargetClasses", "npc_controller_aggro_classes", "target_class", "array", "text"),
    scalarCollection("proximityAggroTargetClasses", "npc_controller_proximity_classes", "target_class", "array", "text"),
  ]) };
}

function npcControllersSchema() {
  return nestedRecordSchema("npcRuntimeControllers", groupedRecordRoots("controllers", extended("npc_controllers", [
    entityID, ...sceneFields, ...definitionKeys, ...spawnFields, text("runtimeKind", "runtime_kind"),
    bool("controllerPaused", "paused"), text("controllerLifecycleState", "lifecycle_state"), text("pausedReason", "paused_reason"),
    int("preferredTargetID", "preferred_target_id"), int("currentTargetID", "current_target_id"),
    int("preferredTargetOwnerID", "preferred_target_owner_id"), int("lastAggressorID", "last_aggressor_id"),
    int("lastAggressorOwnerID", "last_aggressor_owner_id"), real("lastAggressedAtMs", "last_aggro_sim_ms"),
    int("startupSlotIndex", "startup_slot_index"), real("nextThinkAtMs", "next_think_sim_ms"),
    real("lastHomeCommandAtMs", "last_home_command_sim_ms"), bool("returningHome", "returning_home"),
    // The authored definition is frozen for a controller's lifetime. It can
    // differ from the installed JSON catalog during restore.
    ["definitionSnapshot", "definition_snapshot_json", "json"],
  ], [
    behaviorOverrides(), vector("homePosition", "npc_controller_home_positions"),
    vector("homeDirection", "npc_controller_home_directions"), vector("lastHomeDirection", "npc_controller_last_home_directions"),
    { property: "manualOrder", kind: "object", node: extended("npc_controller_manual_orders", [
      text("type", "order_type"), int("targetID", "target_id"), text("movementMode", "movement_mode"),
      real("orbitDistanceMeters", "orbit_distance_m"), real("followRangeMeters", "follow_range_m"),
      bool("allowWeapons", "allow_weapons"), bool("keepLock", "keep_lock"), bool("allowPodKill", "allow_pod_kill"),
    ]) },
    { property: "drifterCombatState", kind: "object", node: extended("npc_drifter_combat_state", [
      real("baseScanResolution", "base_scan_resolution"), real("baseMaxTargetRange", "base_max_target_range"),
      real("nextSuperweaponReadyAtMs", "next_superweapon_ready_sim_ms"),
    ]) },
  ]))) + "CREATE INDEX npc_controllers_by_system ON npc_controllers(system_id, entity_id);";
}

function npcRuntimeSchema() {
  return nestedRecordSchema("npcRuntimeState", [{
    when: "NEW.key = 'livingSimClock'",
    node: extended("npc_runtime_clock", [
      int("offsetMs", "offset_ms"), bool("e2eWorld", "is_e2e_world"), text("savedWorld", "saved_world"),
      int("markedAtMs", "marked_unix_ms"), int("resumeAtSimMs", "resume_sim_ms"),
    ]),
  }, {
    when: "NEW.key <> 'livingSimClock'",
    fromLegacy: doc => `json_object('scope', json_object('value', json(${doc})))`,
    toLegacy: doc => `${doc} -> '$.scope.value'`,
    node: { table: "npc_runtime_scopes", fields: [], children: [{
      property: "scope", kind: "object", node: { table: "npc_runtime_scope_contents", fragment: npcExtension },
    }] },
  }]);
}

function npcSpawnSitesSchema() {
  return nestedRecordSchema("npcSpawnSites", [{
    when: "NEW.key IN ('meta','_meta')",
    node: extended("npc_spawn_site_metadata", [
      int("version", "format_version"), text("description", "description"), text("updatedAt", "updated_at_iso"),
      text("generatedAt", "generated_at_iso"), text("lastUpdatedAt", "updated_at_last_iso"),
    ]),
  }, {
    when: "NEW.key = 'spawnSites'", valueProperty: "spawnSites",
    node: { table: "npc_spawn_site_collection", fields: [], children: [{
      property: "spawnSites", kind: "array", node: extended("npc_spawn_sites", [
        text("spawnSiteID", "spawn_site_id"), text("name", "name"), text("description", "description"),
        text("entityType", "entity_type"), systemID, text("spawnGroupID", "spawn_group_id"),
      ], [
        scalarCollection("aliases", "npc_spawn_site_aliases", "alias", "array", "text"),
        { property: "anchor", kind: "object", node: extended("npc_spawn_site_anchors", [
          text("kind", "anchor_kind"), ["itemID", "anchor_item_id", "entityID"], text("name", "name"), text("nameQuery", "name_query"),
          text("siteKind", "site_kind"), real("distanceFromSurfaceMeters", "surface_distance_m"),
          real("spreadMeters", "spread_m"), real("formationSpacingMeters", "formation_spacing_m"),
        ], [vector("position", "npc_spawn_site_positions")]) },
      ]),
    }] },
  }]) + "CREATE INDEX npc_spawn_sites_by_system ON npc_spawn_sites(system_id, spawn_site_id);";
}

module.exports = { npcExtension, npcEntitiesSchema, npcControllersSchema, npcRuntimeSchema, npcSpawnSitesSchema };
