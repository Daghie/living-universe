// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { digestPlan, groupedRecordRoots, nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { object, vector } = require("./inventorySpaceSchema");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");

const dungeonStateDocument = {
  table: "dungeon_state_documents",
  values: "dungeon_state_values",
  view: "dungeonStateDocumentJson",
};

function openObject(property, table, fields, children) {
  const child = object(property, table, fields, children);
  child.node.extensions = dungeonStateDocument;
  return child;
}

function members(property, table, fields, children = [], { kind = "map", open = false } = {}) {
  return { property, kind, node: { table, fields, children, ...(open && { extensions: dungeonStateDocument }) } };
}

function extension(property, table) {
  return { property, kind: "object", node: { table, fragment: dungeonStateDocument } };
}

const systemID = ["solarSystemID", "solar_system_id", "int"];
const instanceID = ["instanceID", "instance_id", "int"];
const siteID = ["siteID", "site_entity_id", "entityID"];
const templateID = ["templateID", "template_id", "text"];
const clientDungeonID = ["sourceDungeonID", "client_dungeon_id", "int"];
const ownerID = ["characterID", "character_id", "int"];
const fleetID = ["fleetID", "fleet_id", "int"];
const revision = ["version", "format_version", "int"];
const state = ["state", "state", "text"];
const activatedMs = ["activatedAtMs", "activated_at_ms", "int"];
const completedMs = ["completedAtMs", "completed_at_ms", "int"];
const updatedMs = ["lastUpdatedAtMs", "updated_at_ms", "int"];
const createdMs = ["createdAtMs", "created_at_ms", "int"];
const expiresMs = ["expiresAtMs", "expires_at_ms", "int"];

function dungeonOwnership() {
  return object("ownership", "dungeon_ownership", [
    ["visibilityScope", "visibility_scope", "text"], ownerID, ["corporationID", "corporation_id", "int"], fleetID,
    ["missionOwnerCharacterID", "mission_owner_character_id", "int"],
  ], [
    scalarCollection("sharedWithCharacterIDs", "dungeon_shared_pilots", "character_id"),
    extension("metadata", "dungeon_ownership_metadata"),
  ]);
}

function dungeonRooms() {
  return members("roomStatesByKey", "dungeon_rooms", [
    ["roomKey", "room_key", "text"], state, ["stage", "stage", "text"],
    ["pocketID", "pocket_id", "int"], ["nodeGraphID", "node_graph_id", "int"], activatedMs, completedMs, updatedMs,
  ], [
    scalarCollection("spawnedEntityIDs", "dungeon_room_entities", "entity_id"),
    scalarCollection("counters", "dungeon_room_counters", "counter_value", "map", "real"),
    extension("metadata", "dungeon_room_metadata"),
  ]);
}

function dungeonGates() {
  return members("gateStatesByKey", "dungeon_gates", [
    ["gateKey", "gate_key", "text"], state, ["usesCount", "uses", "int"],
    ["unlockedAtMs", "unlocked_at_ms", "int"], ["lastUsedAtMs", "last_used_at_ms", "int"],
    ["destinationRoomKey", "destination_room_key", "text"],
  ], [
    scalarCollection("allowedShipGroupIDs", "dungeon_gate_allowed_groups", "group_id"),
    scalarCollection("allowedShipTypeIDs", "dungeon_gate_allowed_types", "type_id"),
    extension("metadata", "dungeon_gate_metadata"),
  ]);
}

function dungeonObjectives() {
  return object("objectiveState", "dungeon_objectives", [
    state, ["currentNodeID", "current_node_id", "int"], ["currentObjectiveID", "current_objective_id", "int"],
    ["currentObjectiveKey", "current_objective_key", "text"], ["currentObjectiveTypeID", "current_objective_type_id", "int"],
    completedMs,
  ], [
    scalarCollection("completedObjectiveIDs", "dungeon_completed_objectives", "objective_id"),
    scalarCollection("completedNodeIDs", "dungeon_completed_nodes", "node_id"),
    scalarCollection("counters", "dungeon_objective_counters", "counter_value", "map", "real"),
    extension("metadata", "dungeon_objective_metadata"),
  ]);
}

const placementFields = [
  siteID, ["anchorItemID", "anchor_entity_id", "entityID"], ["anchorDistanceAu", "anchor_distance_au", "real"],
  ["anchorDistanceMeters", "anchor_distance_m", "real"], ["label", "label", "text"],
  ["slotIndex", "slot_index", "int"], ["rotationIndex", "rotation_index", "int"],
  ["localSiteIndex", "local_site_index", "int"], ["rawSiteIndex", "raw_site_index", "int"],
  ["securityBand", "security_band", "text"], ["spawnFamilyKey", "spawn_family_key", "text"],
  ["authorityKey", "authority_key", "text"], ["authorityScope", "authority_scope", "text"],
  ["exactClientDungeonContent", "is_exact_client_content", "bool"], clientDungeonID,
  ["spawnPolicy", "spawn_policy_json", "json"],
];

function dungeonMetadata() {
  return openObject("metadata", "dungeon_instance_metadata", [
    ...placementFields, ["providerID", "provider_id", "text"], ["adapter", "adapter_key", "text"],
    ["definitionHash", "definition_hash", "text"], ["empire", "empire", "text"],
    ["manualSpawn", "is_manual", "bool"], ["requestedByCharacterID", "requested_by_character_id", "int"],
    ["operationKey", "operation_key", "text"], ["originalFamily", "original_family", "text"],
    ["originalSiteKind", "original_site_kind", "text"], ["universeSeededAtMs", "universe_seeded_at_ms", "int"],
    ["missionRuntime", "is_mission_runtime", "bool"], ["missionAgentID", "mission_agent_id", "int"],
    ["missionCharacterID", "mission_character_id", "int"], ["missionContentID", "mission_content_id", "intOrText"],
    ["missionSequence", "mission_sequence", "int"], ["missionPresentationTemplateID", "mission_presentation_template_id", "text"],
    ["missionRuntimeTemplateID", "mission_runtime_template_id", "text"],
    ["oreAllocationReason", "ore_allocation_reason", "text"], ["oreSecurityAuthorityVersion", "ore_security_authority_version", "int"],
    ["oreSecurityTier", "ore_security_tier", "text"],
  ]);
}

function hazardDamageEvents() {
  return members("siteHazardDamageEventsByID", "dungeon_hazard_events", [
    revision, ["eventID", "event_id", "text"], ["atMs", "triggered_at_ms", "real"],
    ["sourceName", "source_label", "text"], ["status", "status", "text"],
    ["deliveredAtMs", "delivered_at_ms", "real"], ["stale", "was_stale", "bool"],
  ], [
    openObject("source", "dungeon_hazard_event_sources", [
      ["itemID", "item_id", "entityID"], ["dungeonSiteID", "site_entity_id", "entityID"],
      ["dungeonSiteInstanceID", "instance_id", "int"], ["dungeonMaterializedSiteContent", "is_site_content", "bool"],
    ], [vector("position", "dungeon_hazard_event_source_positions")]),
    openObject("target", "dungeon_hazard_event_targets", [
      revision, ["shipID", "ship_id", "entityID"], ["ownerID", "owner_id", "int"],
      ["pilotCharacterID", "pilot_character_id", "int"], ["typeID", "type_id", "int"], ["systemID", "system_id", "int"],
      ["inventoryCustodyRevision", "custody_revision", "int"], ["sceneKey", "scene_key", "text"], ["sceneKind", "scene_kind", "text"],
    ], [
      extension("sceneDescriptor", "dungeon_hazard_event_scenes"),
      extension("scope", "dungeon_hazard_event_scopes"),
      extension("entity", "dungeon_hazard_event_entities"),
      object("damageModel", "dungeon_hazard_event_damage_models", [
        ["shieldCapacity", "shield_hp", "real"], ["armorHP", "armor_hp", "real"], ["structureHP", "structure_hp", "real"],
      ], [object("passiveDerivedState", "dungeon_hazard_event_passive_state", [], [
        scalarCollection("attributes", "dungeon_hazard_event_damage_attributes", "attribute_value", "map", "real"),
      ])]),
    ]),
    object("rawDamage", "dungeon_hazard_event_damage", [
      ["em", "em", "real"], ["thermal", "thermal", "real"], ["kinetic", "kinetic", "real"], ["explosive", "explosive", "real"],
    ]),
  ], { open: true });
}

function dungeonSpawnState() {
  return openObject("spawnState", "dungeon_spawn_state", [
    ...placementFields, templateID, ["groupID", "group_id", "int"], ["entryObjectTypeID", "entry_object_type_id", "int"],
    ["lifetimeMs", "lifetime_ms", "int"], ["miningRockAllocationVersion", "mining_allocation_version", "int"],
    ["activeMemberCount", "active_member_count", "int"], ["memberCount", "member_count", "int"],
    ["totalOriginalQuantity", "total_original_quantity", "real"], ["totalRemainingQuantity", "total_remaining_quantity", "real"],
    ["populationHints", "population_hints_json", "json"],
  ], [
    scalarCollection("resourceTypeIDs", "dungeon_spawn_resource_types", "type_id"),
    scalarCollection("resourceNames", "dungeon_spawn_resource_names", "resource_name", "array", "text"),
    openObject("fwOpen", "dungeon_faction_warfare_state", [
      ["progress", "capture_elapsed_ms", "real"], ["completedAtMs", "completed_at_ms", "real"],
    ], [scalarCollection("killed", "dungeon_faction_warfare_respawn", "respawn_at_ms", "map", "real")]),
    hazardDamageEvents(),
  ]);
}

function dungeonHazards() {
  return openObject("hazardState", "dungeon_hazard_state", [
    ["lastTrigger", "last_trigger", "text"], ["lastTriggeredAtMs", "last_trigger_at_ms", "real"],
    ["removedContainers", "removed_containers", "int"], ["triggeredHazards", "triggered_hazards", "int"],
    ["responseTriggered", "is_response_triggered", "bool"],
  ], [
    openObject("sleeperToxicCloud", "dungeon_toxic_clouds", [
      createdMs, expiresMs, ["intervalMs", "interval_ms", "int"], ["ticksTotal", "total_ticks", "int"], ["ticksDone", "ticks_done", "int"],
      ["damagePerTick", "damage_per_tick", "real"], ["rangeMeters", "range_m", "real"],
    ], [vector("position", "dungeon_toxic_cloud_positions"), extension("scope", "dungeon_toxic_cloud_scopes")]),
    members("gateDefense", "dungeon_hazard_gate_defense", [
      ["shots", "shots", "int"], ["nextShotAtMs", "next_shot_at_ms", "real"],
    ], [], { open: true }),
  ]);
}

function abyssalDungeonState() {
  return openObject("abyssalRuntimeState", "dungeon_abyssal_state", [
    ["schemaVersion", "format_version", "int"], ["persistedAtMs", "persisted_at_ms", "int"],
  ], [
    openObject("pocketState", "dungeon_abyssal_pockets", [
      instanceID, ownerID, systemID, fleetID, activatedMs, expiresMs,
      ["traceItemID", "trace_entity_id", "entityID"], ["shipID", "ship_entity_id", "entityID"],
      ["abyssalLocationID", "abyssal_location_id", "int"], ["sourceSolarSystemID", "source_system_id", "int"],
      ["participantRosterSchemaVersion", "roster_version", "int"], ["persistenceVersion", "persistence_version", "int"],
      ["requiredFilaments", "required_filaments", "int"], ["maxShips", "max_ships", "int"],
      ["rewardBeneficiaryCharacterID", "reward_beneficiary_character_id", "int"],
      ["runOutcome", "run_outcome", "text"], ["runOutcomeAtMs", "run_outcome_at_ms", "int"],
      ["contentProfile", "content_profile_json", "json"],
    ], [
      scalarCollection("eligibleParticipantCharacterIDs", "dungeon_abyssal_eligible_pilots", "character_id"),
      members("participantRoster", "dungeon_abyssal_participants", [
        ["characterID", "character_id", "entityID"], ["shipID", "ship_entity_id", "entityID"], ["state", "state", "text"],
      ], [], { kind: "array", open: true }),
    ]),
  ]);
}

function dungeonEnvironment() {
  return openObject("environmentState", "dungeon_environment_state", [
    ["seededAtMs", "seeded_at_ms", "int"], ["templateRef", "template_ref", "text"],
    ["lightweight", "is_lightweight", "bool"], ["templates", "templates_json", "json"],
    ["homefrontRewardsRetired", "homefront_rewards_retired", "bool"],
  ], [
    abyssalDungeonState(),
    object("homefrontAdmission", "dungeon_homefront_admission", [
      ownerID, fleetID, ["claimedAtMs", "claimed_at_ms", "real"],
    ]),
  ]);
}

function dungeonRuntimeFlags() {
  return openObject("runtimeFlags", "dungeon_runtime_flags", [
    ["universePersistent", "is_universe_persistent", "bool"], ["universeSeeded", "is_universe_seeded", "bool"],
    ["generatedMining", "is_generated_mining", "bool"], ["exactClientDungeonContent", "is_exact_client_content", "bool"],
    ["missionRuntime", "is_mission_runtime", "bool"], ["manualSpawn", "is_manual_spawn", "bool"],
    ["shadowProviderSite", "is_shadow_provider_site", "bool"], ["lazyMaterialized", "is_lazy_materialized", "bool"],
    ["observatoryFlashpoint", "is_observatory_flashpoint", "bool"], ["incursionRuntime", "is_incursion_runtime", "bool"],
  ]);
}

const instanceGroup = "instancesByID";

function dungeonInstanceRoots() {
  const [instanceCollection, instances] = groupedRecordRoots(instanceGroup, {
    table: "dungeon_instances",
    fields: [
      instanceID, templateID, systemID, clientDungeonID, ["siteKey", "site_key", "text"], ["siteFamily", "site_family", "text"],
      ["siteKind", "site_kind", "text"], ["siteOrigin", "site_origin", "text"], ["source", "source", "text"],
      ["instanceScope", "instance_scope", "text"], ["lifecycleState", "lifecycle_state", "text"],
      ["lifecycleReason", "lifecycle_reason", "text"], ["archetypeID", "archetype_id", "int"],
      ["factionID", "faction_id", "int"], ["difficulty", "difficulty", "int"], ["entryObjectTypeID", "entry_object_type_id", "int"],
      ["dungeonNameID", "dungeon_name_id", "int"], ["objectiveSatisfiedAtMs", "objective_satisfied_at_ms", "int"],
      ["objectiveSatisfiedReason", "objective_satisfied_reason", "text"],
      ["legacyScalar", "legacy_scalar_json", "jsonScalar"],
    ],
    constraints: [
      "UNIQUE (instance_id)",
      "CHECK (instance_id IS NOT NULL AND instance_id BETWEEN 1 AND 9007199254740991)",
      `CHECK (legacy_key = '${instanceGroup}' || char(31) || instance_id)`,
    ],
    children: [
      vector("position", "dungeon_positions"),
      dungeonOwnership(),
      object("timers", "dungeon_timers", [
        createdMs, activatedMs, completedMs, ["failedAtMs", "failed_at_ms", "int"], ["despawnAtMs", "despawn_at_ms", "int"],
        expiresMs, updatedMs,
      ]),
      dungeonRooms(), dungeonGates(), dungeonObjectives(), dungeonHazards(), dungeonEnvironment(), dungeonSpawnState(),
      dungeonRuntimeFlags(), dungeonMetadata(),
    ],
  });
  // A split null or scalar can shadow an older wrapper's record. Keep its
  // presence for point reads without treating it as an active dungeon.
  instances.fromLegacy = doc => `CASE
    WHEN json_type(${doc}) IN ('null', 'false', 'true', 'integer', 'real', 'text')
    THEN json_object('instanceID', CAST(substr(NEW.key, ${instanceGroup.length + 2}) AS INTEGER), 'legacyScalar', json(${doc}))
    ELSE ${doc} END`;
  instances.toLegacy = doc => `COALESCE(${doc} -> '$.legacyScalar', ${doc})`;
  // A save skips each part of an instance whose text is unchanged. Most of an
  // instance is static site content that never changes after it spawns.
  instances.changeAware = true;
  return [instanceCollection, instances];
}

// What the store hashes for an instance row (see subtreeDigests.js).
function dungeonInstanceDigestPlan() {
  return { keyPrefix: `${instanceGroup}`, plan: digestPlan(dungeonInstanceRoots()[1].node) };
}

function dungeonSchema() {
  const assembleScalar = (key, table, field) => ({
    when: `NEW.key = '${key}'`, valueProperty: key, node: { table, fields: [field] },
  });
  const [instanceCollection, instances] = dungeonInstanceRoots();
  return typedStateDocumentSchema(dungeonStateDocument) + nestedRecordSchema("dungeonRuntimeState", [
    assembleScalar("version", "dungeon_format", revision),
    assembleScalar("nextInstanceSequence", "dungeon_allocator", ["nextInstanceSequence", "next_instance_id", "int"]),
    {
      when: "NEW.key = 'universeReconcileMeta'",
      node: {
        table: "dungeon_universe_reconcile",
        fields: [
          revision, ["descriptorKey", "descriptor_key", "text"], ["broadDescriptorKey", "broad_descriptor_key", "text"],
          ["miningDescriptorKey", "mining_descriptor_key", "text"], ["lastStartedAtMs", "started_at_ms", "int"],
          ["lastCompletedAtMs", "completed_at_ms", "int"], ["lastScope", "scope", "text"], ["lastReason", "reason", "text"],
          ["lastGeneratedIceDowntimeRestoreAtMs", "ice_downtime_restore_at_ms", "int"],
          ["lastGeneratedIceDowntimeRestoreRunAtMs", "ice_downtime_restore_run_at_ms", "int"],
        ],
        children: [extension("summary", "dungeon_universe_reconcile_summary")],
      },
    },
    instanceCollection, instances,
  ]) + `
CREATE INDEX dungeon_instance_lookup ON dungeon_instances(site_family, site_kind, instance_id);
CREATE INDEX dungeon_abyssal_participant_lookup ON dungeon_abyssal_participants(character_id, parent_id);
CREATE INDEX dungeon_hazard_event_recovery ON dungeon_hazard_events(status, parent_id);
`;
}

module.exports = { dungeonSchema, dungeonInstanceDigestPlan };
