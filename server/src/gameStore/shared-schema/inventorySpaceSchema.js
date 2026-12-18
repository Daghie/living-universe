// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { scopeIdentities, scopeContext, attackerFields, entitySnapshot, breacherDeathNode } = require("./shipDeathSchemas");

function object(property, table, fields, children = []) {
  return { property, kind: "object", node: { table, fields, children } };
}

function vector(property, table) {
  return object(property, table, [["x", "x", "real"], ["y", "y", "real"], ["z", "z", "real"]]);
}

function components(property, table) {
  return { property, kind: "array", node: { table, scalar: true, fields: [["value", "component", "real"]] } };
}

const movementFields = [
  ["systemID", "system_id", "int"], ["mode", "movement_mode", "text"], ["speedFraction", "speed_fraction", "real"],
  ["targetEntityID", "target_entity_id", "entityID"], ["followRange", "follow_range_m", "real"],
  ["orbitDistance", "orbit_distance_m", "real"], ["orbitSign", "orbit_sign", "int"],
];

function movementVectors(table) {
  return [
    vector("position", `${table}_positions`), vector("velocity", `${table}_velocities`),
    vector("direction", `${table}_directions`), vector("targetPoint", `${table}_target_points`),
    vector("orbitNormal", `${table}_orbit_normals`),
  ];
}

function starbaseAccess(table) {
  return object("starbaseAccessState", table, [
    ["version", "format_version", "int"], ["allowCorp", "allow_corporation", "bool"],
    ["allowAlliance", "allow_alliance", "bool"], ["passwordSalt", "password_salt", "text"],
    ["passwordHash", "password_hash", "text"],
  ], [
    object("sentry", `${table}_sentry`, [
      ["standing", "standing", "real"], ["securityStatus", "security_status", "real"],
      ["statusDrop", "on_standing_drop", "bool"], ["war", "on_war", "bool"],
      ["useAllianceStandings", "use_alliance_standings", "bool"],
    ]),
    object("notifications", `${table}_notifications`, [
      ["showInCalendar", "show_in_calendar", "bool"], ["sendFuelNotifications", "send_fuel_notifications", "bool"],
    ]),
    object("deployFlags", `${table}_deploy_flags`, [
      ["anchor", "anchor", "int"], ["unanchor", "unanchor", "int"], ["online", "online", "int"], ["offline", "offline", "int"],
    ]),
    { property: "usageFlags", kind: "array", node: {
      table: `${table}_usage_flags`,
      fields: [["structureID", "structure_id", "int"], ["viewput", "view_and_put", "int"],
        ["viewputtake", "view_put_and_take", "int"], ["use", "use", "int"]],
    } },
  ]);
}

function podApplicationNode(table) {
  const source = entitySnapshot("source", `${table}_sources`, [
    object("combatIdentity", `${table}_identities`, attackerFields),
  ]);
  return {
    table,
    fields: [
      ["moduleID", "module_id", "entityID"], ["moduleTypeID", "module_type_id", "int"], ["chargeTypeID", "charge_type_id", "int"],
      ["startedAtMs", "started_sim_ms", "real"], ["expiresAtMs", "expires_sim_ms", "real"],
      ["startedAgoMs", "elapsed_sim_ms", "real"], ["remainingMs", "remaining_sim_ms", "real"],
      ["flat", "flat_damage", "real"], ["percentage", "damage_fraction", "real"],
    ],
    children: [source],
  };
}

function breacherState(table) {
  return object("breacherPodRuntime", table, [
    ["version", "format_version", "int"], ["targetID", "target_id", "int"],
    ["sceneKey", "scene_key", "text"], ["savedAtMs", "saved_sim_ms", "real"], ["nextTickInMs", "next_tick_in_sim_ms", "real"],
  ], [
    object("scope", `${table}_scope`, [...scopeIdentities, ...scopeContext]),
    { property: "applications", kind: "array", node: podApplicationNode(`${table}_applications`) },
    object("pendingKill", `${table}_pending_kills`, [
      ["atMs", "accepted_sim_ms", "real"], ["amount", "damage", "real"],
    ], [
      { property: "application", kind: "object", node: podApplicationNode(`${table}_pending_applications`) },
      { property: "deathRecord", kind: "object", node: breacherDeathNode(`${table}_accepted_deaths`) },
    ]),
  ]);
}

function inventorySpaceNode(table) {
  return {
    table,
    fields: [
      ...movementFields, ["orbitalPositionVersion", "orbital_position_version", "int"],
      ["corporationID", "corporation_id", "int"], ["allianceID", "alliance_id", "int"], ["warFactionID", "war_faction_id", "int"],
      ["online", "online", "int"], ["onlineState", "online_state", "text"],
      ["onlineStartedAtMs", "online_started_unix_ms", "int"], ["onlineCompletesAtMs", "online_completes_unix_ms", "int"],
      ["posTimerScale", "pos_timer_scale", "real"], ["destinyHarmonic", "destiny_harmonic", "int"],
      ["harmonic", "harmonic", "int"], ["controlTowerID", "control_tower_id", "int"], ["moonID", "moon_id", "int"],
      ["incapacitated", "incapacitated", "int"], ["anchorState", "anchor_state", "text"], ["isAnchored", "is_anchored", "bool"],
      ["anchorStartedAtMs", "anchor_started_unix_ms", "int"], ["anchorCompletesAtMs", "anchor_completes_unix_ms", "int"],
      ["starbaseDisabledReason", "starbase_disabled_reason", "text"], ["starbaseDisabledAtMs", "starbase_disabled_unix_ms", "int"],
      ["starbaseModuleState", "starbase_module_payload_json", "json"],
      ["warpState", "legacy_warp_json", "json"], ["pendingWarp", "legacy_pending_warp_json", "json"],
      ...scopeIdentities, ...scopeContext,
      ["dungeonCurrentInstanceID", "dungeon_current_instance_id", "instanceScopeID"],
      ["dungeonCurrentDungeonID", "dungeon_current_dungeon_id", "entityID"],
      ["dungeonCurrentSiteID", "dungeon_current_site_id", "entityID"],
      ["dungeonCompletedNotifiedInstanceID", "dungeon_completed_notified_instance_id", "instanceScopeID"],
      ["dungeonCurrentRoomID", "dungeon_current_room_id", "entityID"], ["dungeonCurrentRoomKey", "dungeon_current_room_key", "text"],
      ["dungeonCurrentUpdatedAtMs", "dungeon_current_updated_unix_ms", "real"],
    ],
    children: [
      ...movementVectors(table),
      components("dungeonCurrentRoomPosition", `${table}_dungeon_room_positions`),
      object("emergencyWarpReturnState", `${table}_emergency_returns`, movementFields,
        movementVectors(`${table}_emergency_returns`)),
      object("savedWarpLanding", `${table}_warp_landings`, [
        ["destinationStaticInstanceID", "destination_instance_id", "int"],
        ["destinationDungeonRoomKey", "destination_dungeon_room_key", "text"],
        ["destinationDungeonSiteID", "destination_dungeon_site_id", "entityID"],
      ], [vector("targetPoint", `${table}_warp_landing_points`)]),
      object("jumpBridgeTransitionReceipt", `${table}_jump_bridge_receipts`, [
        ["operationID", "operation_id", "text"], ["shipID", "ship_id", "int"],
        ["sourceStructureID", "source_structure_id", "int"], ["destinationStructureID", "destination_structure_id", "int"],
        ["destinationSolarSystemID", "destination_solar_system_id", "int"],
      ]),
      object("starbaseFuelState", `${table}_starbase_fuel`, [
        ["version", "format_version", "int"], ["active", "active", "bool"], ["periodMs", "period_ms", "int"],
        ["startedAtMs", "started_unix_ms", "int"], ["lastConsumedAtMs", "last_consumed_unix_ms", "int"],
        ["nextCycleAtMs", "next_cycle_unix_ms", "int"], ["exhaustedAtMs", "exhausted_unix_ms", "int"],
        ["cyclesConsumed", "cycles_consumed", "int"],
      ]),
      object("starbaseReinforcementState", `${table}_starbase_reinforcements`, [
        ["version", "format_version", "int"], ["active", "active", "bool"], ["startedAtMs", "started_unix_ms", "int"],
        ["endsAtMs", "ends_unix_ms", "int"], ["exitedAtMs", "exited_unix_ms", "int"],
        ["strontiumConsumed", "strontium_consumed", "int"], ["canReinforce", "can_reinforce", "bool"],
      ]),
      starbaseAccess(`${table}_starbase_access`),
      breacherState(`${table}_breacher`),
    ],
  };
}

module.exports = { inventorySpaceNode, object, vector, components };
