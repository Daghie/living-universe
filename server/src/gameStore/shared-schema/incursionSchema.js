// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, numericGroupRoots, groupedRecordRoots, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { vector } = require("./inventorySpaceSchema");

const extension = { table: "incursion_state_documents", values: "incursion_state_values", view: "incursionStateDocumentJson" };
const taleID = ["taleID", "tale_id", "int"];
const poolID = ["poolGroupID", "pool_group_id", "int"];
const instanceID = ["instanceID", "instance_id", "int"];
const siteEntityID = ["siteID", "site_entity_id", "int"];
const dungeonID = ["dungeonID", "client_dungeon_id", "int"];
const systemID = ["solarSystemID", "solar_system_id", "int"];
const characterID = ["characterID", "character_id", "int"];
const operationID = ["operationID", "operation_id", "text"];
const receiptID = ["receiptID", "receipt_id", "text"];
const generation = ["generation", "generation", "int"];
const policyFingerprint = ["policyFingerprint", "policy_fingerprint", "text"];
const eventID = ["eventID", "event_id", "text"];
const atMs = ["atMs", "at_unix_ms", "int"];
const dueAtMs = ["dueAtMs", "due_unix_ms", "int"];
const completedAtMs = ["completedAtMs", "completed_unix_ms", "int"];
const revision = ["revision", "revision", "int"];
const state = ["state", "state", "text"];
const securityBand = ["securityBand", "security_band", "text"];
const phase = ["phase", "phase", "int"];
const slotID = ["slotID", "slot_key", "text"];
const incarnation = ["incarnation", "incarnation", "int"];
const sequence = ["sequence", "sequence", "int"];
const rewardID = ["rewardID", "reward_id", "int"];
const dungeonName = ["dungeonName", "dungeon_name", "text"];
const rewardMessage = ["rewardMessageKey", "reward_message_id", "int"];
const rewardTotals = [characterID, ["grossLP", "gross_lp", "int"], ["netLP", "net_lp", "int"]];
const positiveInstance = "CHECK (instance_id IS NULL OR instance_id > 0)";

function child(kind, property, table, fields, children = [], constraints = []) {
  return { property, kind, node: { table, fields, children, constraints, extensions: extension } };
}

function fragment(property, table) {
  return { property, kind: "object", node: { table, fragment: extension } };
}

function root(property, node, valueProperty) {
  return { when: `NEW.key = '${property}'`, node, valueProperty };
}

function placement(prefix) {
  return child("object", "placement", prefix, [
    ["constellationID", "constellation_id", "int"], ["stagingSolarSystemID", "staging_system_id", "int"], securityBand,
  ], [
    child("array", "systems", prefix + "_systems", [systemID, ["role", "role", "text"]]),
    child("array", "siteSlots", prefix + "_slots", [slotID, dungeonID, systemID], [vector("position", prefix + "_slot_positions")]),
    child("object", "finalSite", prefix + "_final", [dungeonID, systemID], [vector("position", prefix + "_final_positions")]),
    child("object", "provenance", prefix + "_provenance", [
      ["placement", "method", "text"], policyFingerprint, ["geographyFingerprint", "geography_fingerprint", "text"],
      ["selectionKey", "selection_key", "text"],
    ]),
  ]);
}

function site(kind, property, prefix, fields) {
  return child(kind, property, prefix, [...fields, systemID, dungeonID, instanceID, siteEntityID, operationID, state, sequence, dueAtMs], [
    vector("position", prefix + "_positions"), vector("anchor", prefix + "_anchors"),
    child("array", "history", prefix + "_history", [
      ["event", "event", "text"], atMs, operationID, incarnation, instanceID, siteEntityID, receiptID,
    ], [], [positiveInstance]),
  ], [positiveInstance]);
}

function tales() {
  return numericGroupRoots("tales", "tale_key", {
    table: "incursion_tales", extensions: extension,
    fields: [
      ["schema", "schema_name", "text"], ["contractVersion", "contract_version", "text"],
      taleID, poolID, generation, ["mode", "mode", "text"], ["policy", "policy_json", "json"], policyFingerprint,
      ["createdAtMs", "created_unix_ms", "int"], ["expiresAtMs", "expires_unix_ms", "int"],
      ["replacementEligibleAtMs", "replacement_eligible_unix_ms", "int"], ["phaseIndex", "phase_index", "int"], phase, revision,
    ],
    constraints: ["CHECK (tale_id IS NOT NULL AND tale_id = tale_key)"],
    children: [
      placement("incursion_tale_placement"),
      child("array", "timeline", "incursion_deadlines", [["name", "name", "text"], phase, atMs]),
      child("object", "terminal", "incursion_terminal_events", [
        ["version", "version", "text"], ["outcome", "outcome", "text"], eventID, taleID, poolID, generation, policyFingerprint,
        ["decidedAtMs", "decided_unix_ms", "int"], ["recordedAtMs", "recorded_unix_ms", "int"], ["causeAtMs", "cause_unix_ms", "int"],
        ["completionCutoff", "completion_cutoff", "text"], ["bossReceiptID", "boss_receipt_id", "text"],
        ["settlement", "settlement", "text"], ["proof", "proof", "text"],
      ], [child("array", "receipts", "incursion_terminal_receipts", [receiptID, instanceID, completedAtMs], [], [positiveInstance])]),
      site("object", "boss", "incursion_final_sites", [
        ["available", "is_available", "bool"], ["unlockedAtMs", "unlocked_unix_ms", "int"], ["reason", "reason", "text"],
        ["minimumAgeMs", "minimum_age_ms", "int"], ["ageBoundaryApplied", "age_boundary_applied", "bool"],
      ]),
      site("array", "siteSlots", "incursion_site_slots", [slotID, incarnation]),
      child("object", "influence", "incursion_influence", [
        ["value", "value", "real"], ["lastUpdatedAtMs", "updated_unix_ms", "int"],
        ["graceMinutes", "grace_minutes", "real"], ["decayPerHour", "decay_per_hour", "real"],
      ]),
      child("array", "history", "incursion_tale_history", [sequence, ["event", "event", "text"], atMs, phase, ["terminal", "terminal_outcome", "text"]]),
      child("map", "work", "incursion_tale_work", [operationID, ["kind", "kind", "text"], atMs, ["status", "status", "text"]], [
        child("object", "payload", "incursion_tale_work_payloads", [taleID, poolID, generation, revision, slotID, incarnation, instanceID, receiptID], [], [positiveInstance]),
      ]),
      child("map", "siteCompletions", "incursion_site_completions", [
        receiptID, operationID, instanceID, completedAtMs, slotID, incarnation, siteEntityID, dungeonID,
        ["proof", "proof", "text"], ["applied", "was_applied", "bool"], ["reason", "reason", "text"],
        ["influenceBefore", "influence_before", "real"], ["delta", "influence_delta", "real"],
        ["retirementAcknowledged", "retirement_acknowledged", "bool"],
      ], [identity("incursion_site_completion_identities"), vector("position", "incursion_site_completion_positions")], [positiveInstance]),
      child("object", "publication", "incursion_publication", [
        ["preparedRevision", "prepared_revision", "int"], ["acknowledgedRevision", "acknowledged_revision", "int"],
      ]),
    ],
  });
}

function focusConfiguration(prefix) {
  return {
    table: prefix, extensions: extension,
    fields: [
      ["version", "version", "text"], ["requestID", "request_id", "text"], ["mode", "mode", "text"],
      ["createdAtMs", "created_unix_ms", "int"], ["seed", "seed", "text"], ["fingerprint", "fingerprint", "text"],
      ["policy", "policy_json", "json"], ["profile", "frozen_profile_json", "json"],
    ],
    children: [
      scalarCollection("securityBands", prefix + "_bands", "security_band", "array", "text"),
      child("map", "slots", prefix + "_slots", [["key", "slot_key", "text"], securityBand, generation, revision, state, dueAtMs, taleID], [
        child("object", "reservation", prefix + "_reservations", [
          ["id", "reservation_id", "text"], ["requestFingerprint", "request_fingerprint", "text"], ["proof", "proof", "text"],
          ["frozen", "frozen_policy_json", "json"],
        ], [fragment("request", prefix + "_requests")]),
        child("array", "history", prefix + "_history", [generation, taleID, ["requestID", "request_id", "text"]]),
      ]),
    ],
  };
}

function incursionLifecycleSchema() {
  return typedStateDocumentSchema(extension) + nestedRecordSchema("incursionLifecycle", [
    root("schema", { table: "incursion_lifecycle_format", fields: [["schema", "schema_name", "text"]] }, "schema"),
    root("nextSerial", { table: "incursion_allocator", fields: [["nextSerial", "next_serial", "int"]] }, "nextSerial"),
    ...tales(),
    ...groupedRecordRoots("requests", { table: "incursion_requests", fields: [["fingerprint", "fingerprint", "text"], taleID] }),
    root("focusScheduling", focusConfiguration("incursion_focus_configuration")),
    root("organicFocusScheduling", { table: "incursion_additional_focus", fields: [], children: [
      { property: "low", kind: "object", node: focusConfiguration("incursion_lowsec_focus") },
      { property: "null", kind: "object", node: focusConfiguration("incursion_nullsec_focus") },
    ] }),
  ]) + `
CREATE INDEX incursion_tales_by_pool ON incursion_tales(pool_group_id, tale_id);
CREATE INDEX incursion_slots_by_instance ON incursion_site_slots(instance_id) WHERE instance_id IS NOT NULL;
CREATE INDEX incursion_tale_work_pending ON incursion_tale_work(status, at_unix_ms);
`;
}

function identity(table) {
  return child("object", "identity", table, [
    instanceID, operationID, poolID, taleID, systemID, rewardID, dungeonID, dungeonName, securityBand,
    ["placement", "placement", "text"], generation, slotID, ["slotOperationID", "slot_operation_id", "text"], incarnation,
  ], [], ["CHECK (instance_id IS NOT NULL AND instance_id > 0)"]);
}

function operations() {
  const entity = [["entityID", "entity_id", "int"], ["typeID", "type_id", "int"]];
  const fleets = child("map", "contributions", "incursion_contribution_pilots", [], [
    child("map", "fleets", "incursion_contribution_fleets", [["damage", "damage", "real"]], [
      scalarCollection("repairs", "incursion_contribution_repairs", "amount", "map", "real"),
    ]),
  ]);
  fleets.valueProperty = "fleets";
  return groupedRecordRoots("operations", {
    table: "incursion_operations", extensions: extension,
    fields: [
      ["version", "format_version", "int"], ["policy", "policy_json", "json"], policyFingerprint, ["status", "status", "text"],
      ["waveIndex", "wave_index", "int"], ["startedAtMs", "started_unix_ms", "int"], completedAtMs, receiptID,
    ],
    children: [
      identity("incursion_operation_identities"), fleets,
      child("map", "births", "incursion_actor_births", entity),
      child("map", "retirements", "incursion_actor_retirements", [
        ...entity, ["reason", "reason", "text"], ["retiredAtMs", "retired_unix_ms", "int"], ["deathEventID", "death_event_id", "text"],
      ]),
      scalarCollection("events", "incursion_operation_events", "fingerprint", "map", "text"),
      child("map", "stages", "incursion_operation_stages", [["active", "is_active", "bool"], ["completed", "is_complete", "bool"]]),
      child("map", "objectives", "incursion_operation_objectives", [["quantity", "quantity", "int"]],
        [fragment("receipts", "incursion_objective_receipts")]),
    ],
  });
}

function rewardLegs() {
  const move = (doc, source, target) => `CASE WHEN json_type(${doc}, '$.${source}') IS NULL THEN ${doc}
    ELSE json_set(json_remove(${doc}, '$.${source}'), '$.${target}', json(${doc} -> '$.${source}')) END`;
  return {
    ...child("array", "legs", "incursion_reward_legs", [
      ["id", "leg_id", "text"], characterID, ["ownerID", "owner_id", "int"], ["issuerCorpID", "issuer_corporation_id", "int"],
      ["kind", "kind", "text"], ["delayed", "is_delayed", "bool"], state,
      ["iskAmount", "amount_cents", "cents"], ["grossISK", "gross_cents", "cents"],
      ["amount", "amount_lp", "int"], ["grossAmount", "gross_lp", "int"],
      ["releaseID", "release_id", "text"], ["forfeitureID", "forfeiture_id", "text"],
    ], [
      child("object", "walletOptions", "incursion_wallet_credit_options", [
        ["entryTypeID", "entry_type_id", "int"], ["ownerID1", "first_owner_id", "int"], ["ownerID2", "second_owner_id", "int"],
        ["referenceID", "reference_id", "int"], ["description", "description", "text"], ["requireExactCredit", "require_exact_credit", "bool"],
      ]),
      child("object", "result", "incursion_wallet_credit_results", [
        ["duplicate", "was_duplicate", "bool"], ["unpayableTax", "was_tax_sink", "bool"],
      ]),
    ], [
      "CHECK ((amount_cents IS NULL AND gross_cents IS NULL) OR kind IN ('characterISK', 'corporationISK'))",
      "CHECK ((amount_lp IS NULL AND gross_lp IS NULL) OR kind IN ('characterLP', 'corporationLP'))",
    ]),
    fromLegacy: doc => `CASE WHEN json_extract(${doc}, '$.kind') IN ('characterISK', 'corporationISK')
      THEN ${move(move(doc, "amount", "iskAmount"), "grossAmount", "grossISK")} ELSE ${doc} END`,
    toLegacy: doc => move(move(doc, "iskAmount", "amount"), "grossISK", "grossAmount"),
  };
}

function receipts() {
  return groupedRecordRoots("receipts", {
    table: "incursion_receipts", extensions: extension,
    fields: [
      ["id", "receipt_id", "text"], policyFingerprint, completedAtMs, ["eligibleCount", "eligible_count", "int"],
      ["requestFingerprint", "request_fingerprint", "text"], ["rewardDefinition", "reward_rules_json", "json"],
    ],
    children: [
      identity("incursion_receipt_identities"), fragment("catalogIdentity", "incursion_receipt_catalog_identity"),
      child("array", "participants", "incursion_reward_participants", [
        ...rewardTotals, ["releaseID", "release_id", "text"], ["forfeitureID", "forfeiture_id", "text"],
      ], [
        child("object", "taxProfile", "incursion_reward_tax_profiles", [
          ["corporationID", "corporation_id", "int"], ["isNPC", "is_npc", "bool"], ["taxRate", "tax_rate", "real"],
          ["loyaltyPointTaxRate", "lp_tax_rate", "real"],
        ]),
        rewardLegs(),
      ]),
      child("array", "disqualified", "incursion_disqualified_pilots", [
        characterID, ["nativeReasonID", "native_reason_id", "int"], ["reason", "reason", "text"],
      ]),
    ],
  });
}

function settlement(group, table, fields) {
  return groupedRecordRoots(group, {
    table, extensions: extension, fields: [["id", "settlement_id", "text"], poolID, taleID, eventID, ...fields],
    children: [
      scalarCollection("receiptIDs", table + "_receipt_keys", "receipt_id", "array", "text"),
      child("map", "participants", table + "_participants", [...rewardTotals, rewardMessage, ["historyPublished", "history_published", "bool"]], [
        identity(table + "_participant_identities"),
        child("array", "legs", table + "_participant_legs", [receiptID, ["legID", "leg_id", "text"]]),
      ]),
    ],
  });
}

function incursionReplaySchema() {
  return nestedRecordSchema("incursionReplay", [
    ...operations(), ...receipts(),
    ...settlement("releases", "incursion_releases", [
      ["eventType", "event_type", "text"], ["releasedAtMs", "released_unix_ms", "int"],
      ["qualification", "qualification", "text"], ["terminalProof", "terminal_proof", "text"],
    ]),
    ...settlement("closures", "incursion_closures", [["outcome", "outcome", "text"], ["proof", "proof", "text"], atMs]),
    ...numericGroupRoots("pending", "character_id", { table: "incursion_pending_pilots", fields: [], children: [
      child("map", "legs", "incursion_reward_outbox", [receiptID, ["legID", "leg_id", "text"]]),
    ] }, "legs"),
    ...numericGroupRoots("history", "character_id", { table: "incursion_history_pilots", fields: [], children: [
      child("map", "entries", "incursion_history", [
        characterID, ["dateMs", "recorded_unix_ms", "int"], taleID, systemID, rewardID, rewardMessage, dungeonName,
        ["numberOfPlayers", "eligible_count", "int"], ["eventTypeID", "client_event_type", "int"],
        ["disqualifierType", "disqualifier_type", "int"], ["lpAmountAddedToPool", "stored_lp", "int"], ["lpAmountPayedOut", "paid_lp", "int"],
      ]),
    ] }, "entries"),
    ...groupedRecordRoots("terminalOutcomes", { table: "incursion_recovery_operations", fields: [], children: [
      child("map", "events", "incursion_recovery_outcomes", [["kind", "kind", "text"], ["proof", "proof", "text"], atMs]),
    ] }, "events"),
  ]) + `
CREATE INDEX incursion_operation_instances ON incursion_operation_identities(instance_id);
CREATE INDEX incursion_receipt_pools ON incursion_receipt_identities(pool_group_id, tale_id);
CREATE INDEX incursion_outbox_by_receipt ON incursion_reward_outbox(receipt_id);
`;
}

module.exports = { incursionLifecycleSchema, incursionReplaySchema };
