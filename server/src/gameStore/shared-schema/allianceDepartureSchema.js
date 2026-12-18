// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { groupedRecordRoots, nestedRecordSchema, numericGroupRoots } = require("./nestedRecordSql");
const { object } = require("./inventorySpaceSchema");
const { corporationProfileFields } = require("./corporationSettlementSchemas");

function records(property, table, fields, children = [], kind = "array") {
  return { property, kind, node: { table, fields, children } };
}

function values(property, table, column, type = "int", kind = "array") {
  return { property, kind, node: { table, scalar: true, fields: [["value", column, type]] } };
}

function warSnapshot(property, table) {
  return object(property, table, [
    ["warID", "war_id", "int"], ["creationKey", "creation_key", "text"],
    ["declaredByID", "attacker_id", "int"], ["againstID", "defender_id", "int"], ["warHQID", "war_hq_id", "int"],
    ["timeDeclared", "declared_filetime", "filetimeWithLegacy"], ["timeStarted", "starts_filetime", "filetimeWithLegacy"],
    ["timeFinished", "ends_filetime", "filetimeWithLegacy"], ["retracted", "retracted_filetime", "filetimeWithLegacy"],
    ["retractedBy", "retracted_by_id", "int"], ["retractedByCharacterID", "retracted_by_character_id", "int"],
    ["billID", "bill_id", "int"], ["mutual", "mutual", "intOrBoolean"], ["openForAllies", "open_for_allies", "intOrBoolean"],
    ["fightingLegalNotified", "fighting_legal_notified", "intOrBoolean"], ["createdFromWarID", "created_from_war_id", "int"],
    ["reward", "reward_cents", "cents"], ["endReason", "end_reason", "int"],
    ["sourceCreatedFromWarID", "source_created_from_war_id", "int"], ["inheritedFromAllianceID", "inherited_from_alliance_id", "int"],
    ["inheritedWarHQID", "inherited_war_hq_id", "int"], ["inheritanceOperationID", "inheritance_operation_id", "text"],
    ["inheritanceKey", "inheritance_key", "text"],
  ], [
    object("creationRequest", `${table}_requests`, [
      ["declaredByID", "attacker_id", "int"], ["againstID", "defender_id", "int"], ["warHQID", "war_hq_id", "int"],
      ["billID", "bill_id", "int"], ["timeDeclared", "declared_filetime", "filetimeWithLegacy"],
      ["mutual", "mutual", "intOrBoolean"], ["declaredByCharacterID", "declaring_character_id", "int"],
    ]),
    records("allies", `${table}_allies`, [
      ["allyID", "ally_id", "int"], ["timeStarted", "starts_filetime", "filetimeWithLegacy"],
      ["timeFinished", "ends_filetime", "filetimeWithLegacy"],
    ], [], "map"),
  ]);
}

function warPlan() {
  return object("warPlan", "alliance_departure_war_plans", [
    ["schemaVersion", "format_version", "int"], ["allianceID", "alliance_id", "int"], ["corporationID", "corporation_id", "int"],
    ["builtAtFiletime", "built_filetime", "filetimeWithLegacy"],
  ], [
    records("principalWars", "alliance_departure_principal_wars", [
      ["sourceWarID", "source_war_id", "int"], ["expectedDeclaredByID", "expected_attacker_id", "int"],
      ["expectedAgainstID", "expected_defender_id", "int"], ["expectedTimeDeclared", "expected_declared_filetime", "filetimeWithLegacy"],
      ["expectedTimeStarted", "expected_start_filetime", "filetimeWithLegacy"], ["expectedTimeFinished", "expected_end_filetime", "filetimeWithLegacy"],
      ["expectedMutual", "expected_mutual", "bool"], ["cycleEndFiletime", "cycle_end_filetime", "filetimeWithLegacy"],
      ["cycleEndInferred", "cycle_end_inferred", "bool"], ["sourceBillID", "source_bill_id", "int"],
    ], [warSnapshot("sourceWar", "alliance_departure_source_wars")]),
    records("alliedWars", "alliance_departure_allied_wars", [
      ["sourceWarID", "source_war_id", "int"], ["expectedAllyStarted", "expected_ally_start_filetime", "filetimeWithLegacy"],
      ["expectedAllyFinished", "expected_ally_end_filetime", "filetimeWithLegacy"],
    ]),
  ]);
}

function sovereigntyPlan(property, table) {
  const expectedOwnership = [["expectedAllianceID", "expected_alliance_id", "int"], ["expectedCorporationID", "expected_corporation_id", "int"]];
  return object(property, table, [
    ["schemaVersion", "format_version", "int"], ["mode", "operation_mode", "text"],
    ["allianceID", "alliance_id", "int"], ["corporationID", "corporation_id", "int"], ["builtAtMs", "built_unix_ms", "int"],
  ], [
    records("systems", `${table}_systems`, [
      ["solarSystemID", "solar_system_id", "int"], ["expectedAllianceID", "expected_alliance_id", "int"],
      ["expectedSystemCorporationID", "expected_system_corporation_id", "int"], ["expectedClaimStructureID", "expected_claim_structure_id", "int"],
      ["expectedInfrastructureHubID", "expected_infrastructure_hub_id", "int"], ["systemOwnershipSelected", "ownership_selected", "bool"],
    ], [
      records("coreStructures", `${table}_structures`, [
        ["itemID", "structure_id", "int"], ["typeID", "type_id", "int"], ["expectedOwnerID", "expected_owner_id", "int"], ...expectedOwnership,
      ]),
      records("hubs", `${table}_hubs`, [["hubID", "hub_id", "int"], ["existed", "existed", "bool"], ...expectedOwnership]),
    ]),
  ]);
}

function notificationBefore(table, includeDepartingMember = false) {
  const alliance = object("alliance", `${table}_alliance`, [
    ["allianceID", "alliance_id", "int"], ["allianceName", "name", "text"], ["shortName", "short_name", "text"],
    ["executorCorpID", "executor_corporation_id", "int"], ["creatorCorpID", "creator_corporation_id", "int"],
    ["creatorCharID", "creator_character_id", "int"], ["warFactionID", "war_faction_id", "int"],
    ["description", "description", "text"], ["url", "url", "text"], ["startDate", "founded_filetime", "filetimeWithLegacy"],
    ["memberCount", "member_count", "int"], ["dictatorial", "dictatorial", "intOrBoolean"], ["allowWar", "allow_war", "intOrBoolean"],
    ["currentCapital", "capital_system_id", "int"], ["currentPrimeHour", "current_prime_hour", "int"],
    ["newPrimeHour", "new_prime_hour", "int"], ["newPrimeHourValidAfter", "new_prime_hour_filetime", "filetimeWithLegacy"],
    ["deleted", "deleted", "intOrBoolean"],
  ]);
  const children = [alliance];
  if (includeDepartingMember) {
    children.push(object("member", `${table}_member`, [
      ["allianceID", "alliance_id", "int"], ["corporationID", "corporation_id", "int"], ["chosenExecutorID", "chosen_executor_id", "int"],
      ["startDate", "joined_filetime", "filetimeWithLegacy"], ["deleted", "deleted", "intOrBoolean"],
    ]), object("corporation", `${table}_corporation`, corporationProfileFields));
  }
  return object("notificationBefore", table, [], children);
}

const allianceField = ["allianceID", "alliance_id", "int"];
const operationField = ["operationID", "operation_id", "text"];
const fromCorporationField = ["fromCorporationID", "from_corporation_id", "int"];
const stateFields = [
  ["schemaVersion", "format_version", "int"], allianceField, ["status", "status", "text"],
  ["completedAtMs", "completed_unix_ms", "int"], ["cancelReason", "cancel_reason", "text"], ["cancelledAtMs", "cancelled_unix_ms", "int"],
  ["notificationDeliveryPolicy", "notification_delivery_policy", "text"], ["notificationsDispatchStartedAtMs", "notifications_started_unix_ms", "int"],
];

function departureNode() {
  return {
    table: "alliance_departures",
    fields: [
      ...stateFields, operationField, ["requestFingerprint", "request_fingerprint", "text"], ["corporationID", "corporation_id", "int"],
      ["actorCharacterID", "actor_character_id", "int"], ["actorCorporationID", "actor_corporation_id", "int"], ["mode", "departure_mode", "text"],
      ["membershipStartFiletime", "membership_start_filetime", "filetimeWithLegacy"], ["requestedAtMs", "requested_unix_ms", "int"],
      ["effectiveAtMs", "effective_unix_ms", "int"], ["leaveFiletime", "leave_filetime", "filetimeWithLegacy"],
      ["sourceExecutorCorporationID", "source_executor_corporation_id", "int"], ["postDepartureWarEligible", "post_departure_war_eligible", "bool"],
      ["closureID", "closure_id", "text"], ["awaitingExecutor", "awaiting_executor", "bool"],
    ],
    children: [
      values("expectedMemberCorporationIDs", "alliance_departure_expected_members", "corporation_id"),
      notificationBefore("alliance_departure_notification_before", true),
      sovereigntyPlan("sovereigntyPlan", "alliance_departure_sov_plans"), warPlan(),
      object("checkpoints", "alliance_departure_checkpoints", [
        ["historyRecorded", "history_recorded", "bool"], ["affiliationCleared", "affiliation_cleared", "bool"],
        ["governanceRecomputed", "governance_recomputed", "bool"], ["sovereigntySettled", "sovereignty_settled", "bool"],
        ["warsInherited", "wars_inherited", "bool"], ["closurePrepared", "closure_prepared", "bool"],
        ["notificationsComplete", "notifications_complete", "bool"],
      ]),
      object("sovereigntyResult", "alliance_departure_sov_results", [
        operationField, allianceField, fromCorporationField, ["toCorporationID", "to_corporation_id", "int"],
        ["transferred", "transferred_count", "int"], ["skipped", "skipped", "bool"], ["deferredToClosure", "deferred_to_closure", "bool"],
      ], [
        values("transferredSystemIDs", "alliance_departure_sov_transferred_systems", "solar_system_id"),
        values("alreadyTransferredSystemIDs", "alliance_departure_sov_already_transferred_systems", "solar_system_id"),
        values("staleSystemIDs", "alliance_departure_sov_stale_systems", "solar_system_id"),
        values("transferredStructureIDs", "alliance_departure_sov_transferred_structures", "structure_id"),
        values("alreadyTransferredStructureIDs", "alliance_departure_sov_already_transferred_structures", "structure_id"),
        values("staleStructureIDs", "alliance_departure_sov_stale_structures", "structure_id"),
        values("staleHubIDs", "alliance_departure_sov_stale_hubs", "hub_id"),
      ]),
      object("governanceResult", "alliance_departure_governance_results", [
        ["status", "status", "text"], ["activeExecutorCorporationID", "active_executor_corporation_id", "int"],
        ["displayedExecutorCorporationID", "displayed_executor_corporation_id", "int"], ["requiredSupport", "required_support", "int"],
        ["memberCorporationCount", "member_corporation_count", "int"], ["lastRecomputedAt", "recomputed_filetime", "filetimeWithLegacy"],
        ["recomputePending", "recompute_pending", "bool"], ["pendingExecutorCorporationID", "pending_executor_corporation_id", "int"],
        ["executorChanged", "executor_changed", "bool"], ["previousExecutorCorporationID", "previous_executor_corporation_id", "int"],
      ], [values("supportCounts", "alliance_departure_executor_support", "support_count", "int", "map")]),
      object("warResult", "alliance_departure_war_results", [operationField, allianceField, ["corporationID", "corporation_id", "int"]], [
        values("inheritedWarIDs", "alliance_departure_inherited_wars", "war_id"),
        values("inheritedAllyWarIDs", "alliance_departure_inherited_ally_wars", "war_id"),
        values("staleWarIDs", "alliance_departure_stale_wars", "war_id"),
        values("inferredCycleWarIDs", "alliance_departure_inferred_war_cycles", "war_id"),
      ]),
    ],
  };
}

function closureNode() {
  return {
    table: "alliance_closures",
    fields: [
      ...stateFields, ["closureID", "closure_id", "text"], ["reason", "reason", "text"], ["triggerOperationID", "trigger_operation_id", "text"],
      ["requireEmpty", "requires_empty", "bool"], ["expectedEmptySinceFiletime", "expected_empty_since_filetime", "filetimeWithLegacy"],
      ["scheduledAtMs", "scheduled_unix_ms", "int"], ["dueAtMs", "due_unix_ms", "int"],
      ["sovereigntyDropped", "sovereignty_dropped", "bool"], ["applicationsClosed", "applications_closed", "bool"],
      ["warsClosed", "wars_closed", "bool"], ["tombstoned", "tombstoned", "bool"], ["notificationsComplete", "notifications_complete", "bool"],
      ["pendingFieldsApplied", "pending_fields_applied", "bool"], ["pendingFieldsAppliedAtMs", "pending_fields_applied_unix_ms", "int"],
      ["memberDeparturesComplete", "member_departures_complete", "bool"], ["tombstoneRecoveredAtMs", "tombstone_recovered_unix_ms", "int"],
      ["sovereigntyPlanFinalized", "sovereignty_plan_finalized", "bool"], ["sovereigntyPlanFinalizedAtMs", "sovereignty_plan_finalized_unix_ms", "int"],
    ],
    children: [
      notificationBefore("alliance_closure_notification_before"), sovereigntyPlan("sovereigntyPlan", "alliance_closure_sov_plans"),
      values("droppedSystemIDs", "alliance_closure_dropped_systems", "solar_system_id"),
      values("memberDepartureOperationIDs", "alliance_closure_member_departures", "departure_operation_id", "text"),
      object("sovereigntyResult", "alliance_closure_sov_results", [
        operationField, allianceField, ["reason", "reason", "text"], ["dropped", "dropped_count", "int"], ["skipped", "skipped", "bool"],
      ], [
        values("droppedSystemIDs", "alliance_closure_sov_dropped_systems", "solar_system_id"),
        values("alreadyDroppedSystemIDs", "alliance_closure_sov_already_dropped_systems", "solar_system_id"),
        values("staleSystemIDs", "alliance_closure_sov_stale_systems", "solar_system_id"),
        values("removedStructureIDs", "alliance_closure_sov_removed_structures", "structure_id"),
        values("removedHubIDs", "alliance_closure_sov_removed_hubs", "hub_id"),
        values("removedCommandNodeIDs", "alliance_closure_sov_removed_command_nodes", "command_node_id"),
        values("commandNodeSystemIDs", "alliance_closure_sov_command_node_systems", "solar_system_id"),
      ]),
      object("warResult", "alliance_closure_war_results", [allianceField], [
        values("endedWarIDs", "alliance_closure_ended_wars", "war_id"),
      ]),
    ],
  };
}

function allianceDepartureSchema() {
  const [custodyCollection, custodyGroup] = numericGroupRoots("pendingSovTransfersByAllianceID", "alliance_key", {
    table: "alliance_departure_sov_custody",
    fields: [["singleOperationID", "legacy_single_operation_id", "text"]],
    children: [records("transfers", "alliance_departure_pending_sov_transfers", [
      operationField, allianceField, fromCorporationField, ["createdAtMs", "created_unix_ms", "int"], ["status", "status", "text"],
    ], [sovereigntyPlan("plan", "alliance_departure_pending_sov_plans")], "map")],
  });
  // Older saves have one transfer object per alliance. Store it in the same
  // relation as the newer receipt map and retain its source shape.
  custodyGroup.fromLegacy = (doc) => `CASE WHEN json_type(${doc}, '$.operationID') = 'text'
    THEN json_object('singleOperationID', ${doc} ->> '$.operationID',
      'transfers', json_object(${doc} ->> '$.operationID', json(${doc})))
    ELSE json_object('transfers', json(${doc})) END`;
  custodyGroup.toLegacy = (doc) => {
    const rowJson = `${custodyGroup.node.table}_legacy_rows.${doc}`;
    return `CASE WHEN json_type(${rowJson}, '$.singleOperationID') = 'text'
      THEN (SELECT entry.value FROM json_each(${rowJson}, '$.transfers') AS entry
        WHERE entry.key = ${rowJson} ->> '$.singleOperationID')
      ELSE ${rowJson} -> '$.transfers' END`;
  };

  return nestedRecordSchema("allianceDepartures", [{
    when: "NEW.key = 'version'", valueProperty: "value",
    node: { table: "alliance_departure_metadata", fields: [["value", "format_version", "int"]] },
  },
  ...groupedRecordRoots("departuresByOperationID", departureNode()),
  ...numericGroupRoots("activeDepartureByCorporationID", "corporation_key", {
    table: "alliance_active_departures", fields: [["operationID", "operation_id", "text"]],
  }, "operationID"),
  ...numericGroupRoots("closuresByAllianceID", "alliance_key", closureNode()),
  custodyCollection, custodyGroup]);
}

module.exports = { allianceDepartureSchema, warSnapshot };
