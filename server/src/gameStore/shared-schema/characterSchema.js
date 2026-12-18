// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, scalarCollection } = require("./nestedRecordSql");
const { typedStateDocumentSchema } = require("./typedStateDocumentSql");
const { vector } = require("./inventorySpaceSchema");
const { journalFields, marketFields, plexFields } = require("./walletSchema");

const characterExtension = {
  table: "character_state_documents",
  values: "character_state_values",
  view: "characterStateDocumentJson",
  filetimeMembers: [
    "createDateTime", "createdAtFileTime", "createdAtFiletime", "createdFileTime", "createdFiletime",
    "deletedAtFileTime", "eventDateTime", "expiryFileTime", "expiryTime", "finishTime", "fromFileTime",
    "lastEndedAtFileTime", "lastUpdatedFileTime", "logDate", "startFiletime", "startFileTime",
    "transactionDate", "updatedAtFiletime", "updatedAtFileTime",
  ],
};

const int = (property, column) => [property, column, "int"];
const text = (property, column) => [property, column, "text"];
const real = (property, column) => [property, column, "real"];
const bool = (property, column) => [property, column, "bool"];
const ticks = (property, column) => [property, column, "filetimeWithLegacy"];
const cents = (property, column) => [property, column, "cents"];
const version = int("version", "format_version");
const characterID = int("characterID", "embedded_character_id");
const typeID = int("typeID", "type_id");
const itemID = ["itemID", "item_id", "entityID"];
const locationID = ["locationID", "location_id", "entityID"];
const stationID = int("stationID", "station_id");
const systemID = int("solarSystemID", "solar_system_id");
const shipID = ["shipID", "ship_id", "entityID"];
const sequence = int("sequence", "sequence");
const corporationID = int("corporationID", "corporation_id");
const status = text("status", "status");
const createdAt = text("createdAt", "created_at_iso");
const fingerprint = text("fingerprint", "fingerprint");

function child(kind, property, table, fields, children = [], extensions = characterExtension) {
  return { property, kind, node: { table, fields, children, extensions } };
}

function fragment(property, table, kind = "object") {
  return { property, kind, node: { table, fragment: characterExtension } };
}

function walletHistory() {
  const legacyTime = fields => fields.map(field => field[0] === "transactionDate" ? ticks(field[0], field[1]) : field);
  return [
    child("array", "walletJournal", "character_legacy_wallet_journal", legacyTime(journalFields)),
    child("array", "marketTransactions", "character_legacy_market_transactions", legacyTime(marketFields)),
    child("array", "plexVaultTransactions", "character_legacy_plex_transactions", legacyTime(plexFields)),
    child("array", "walletOperationReceipts", "character_legacy_wallet_receipts", [
      text("idempotencyKey", "idempotency_key"), fingerprint,
    ], [fragment("result", "character_legacy_wallet_results")]),
  ];
}

function standingData() {
  const owners = [int("fromID", "from_owner_id"), int("toID", "to_owner_id")];
  const standing = [...owners, real("standing", "standing")];
  return [
    child("object", "standingData", "character_standing_sets", [], [
      child("array", "char", "character_personal_standings", standing, [], null),
      child("array", "corp", "character_corporation_standings", standing, [], null),
      child("array", "npc", "character_npc_standings", standing, [], null),
    ]),
    child("array", "standingTransactions", "character_standing_transactions", [
      ...owners, int("eventTypeID", "event_type_id"), ticks("eventDateTime", "event_filetime"),
      real("modification", "modifier"), text("msg", "message"), int("int_1", "parameter_1"),
      int("int_2", "parameter_2"), int("int_3", "parameter_3"),
    ]),
    child("map", "standingOperationReceipts", "character_standing_receipts", [fingerprint, createdAt], [
      fragment("result", "character_standing_receipt_results"),
    ]),
  ];
}

function socialData() {
  return [
    child("map", "personalContacts", "character_contacts", [
      int("contactID", "contact_id"), bool("inWatchlist", "is_watched"), real("relationshipID", "relationship"),
      ["labelMask", "label_mask", "entityID"],
    ]),
    child("map", "personalContactLabels", "character_contact_labels", [text("name", "name"), int("color", "color")]),
    child("map", "blockedOwners", "character_blocked_owners", [int("senderID", "sender_id"), int("contactID", "legacy_contact_id")]),
    child("array", "employmentHistory", "character_employment_history", [
      corporationID, ticks("startDate", "employment_start_filetime"), ["deleted", "deleted", "intOrBoolean"],
    ]),
    child("array", "bookmarks", "character_legacy_bookmarks", [
      int("bookmarkID", "bookmark_id"), int("folderID", "folder_id"), itemID, typeID, locationID,
      text("memo", "memo"), text("note", "note"), ticks("created", "created_filetime"), ticks("expiry", "expiry_filetime"),
      real("x", "x"), real("y", "y"), real("z", "z"), int("creatorID", "creator_id"),
    ]),
    child("array", "bookmarkFolders", "character_legacy_bookmark_folders", [
      int("ownerID", "owner_id"), int("folderID", "folder_id"), text("folderName", "folder_name"), int("creatorID", "creator_id"),
    ]),
    child("map", "savedFittings", "character_legacy_fittings", [
      int("fittingID", "fitting_id"), int("shipTypeID", "ship_type_id"), text("name", "name"),
      text("description", "description"), ["savedDate", "saved_filetime", "decimalOrEmpty"],
    ], [{ property: "fitData", kind: "array", node: {
      table: "character_legacy_fitting_entries", tuple: true,
      fields: [typeID, int("flagID", "flag_id"), int("quantity", "quantity")],
    } }]),
  ];
}

function implants(table) {
  return child("array", "implants", table, [itemID, typeID, int("implantID", "implant_id"),
    int("implantTypeID", "implant_type_id"), int("slot", "implant_slot"), ["sourceItemID", "source_item_id", "entityID"]]);
}

function cloneAndSkillData() {
  const trainingPoints = [
    int("skillTypeID", "skill_type_id"), int("level", "skill_level"), real("absolutePoints", "absolute_points"),
    real("relativePoints", "relative_points"),
  ];
  return [
    child("object", "characterAttributes", "character_attributes", [
      real("charisma", "charisma"), real("intelligence", "intelligence"), real("memory", "memory"),
      real("perception", "perception"), real("willpower", "willpower"),
    ]),
    child("object", "respecInfo", "character_respec", [
      int("freeRespecs", "free_respecs"), ticks("lastRespecDate", "last_respec_filetime"),
      ticks("nextTimedRespec", "next_timed_respec_filetime"),
    ]),
    implants("character_implants"),
    child("array", "jumpClones", "character_jump_clones", [
      int("jumpCloneID", "jump_clone_id"), int("cloneID", "legacy_clone_id"), itemID, int("ownerID", "owner_id"),
      stationID, ["structureID", "structure_id", "entityID"], systemID, locationID, text("locationKind", "location_kind"),
      text("cloneName", "clone_name"), text("name", "name"),
    ], [implants("character_jump_clone_implants")]),
    child("array", "boosters", "character_boosters", [
      int("boosterID", "booster_id"), itemID, typeID, int("boosterTypeID", "booster_type_id"),
      int("boosterness", "boosterness"), int("slot", "booster_slot"), int("boosterDuration", "duration_ms"),
      ticks("startTime", "started_filetime"), ticks("expiryTime", "expiry_filetime"),
    ], [scalarCollection("sideEffectIDs", "character_booster_side_effects", "effect_id")]),
    child("array", "skillHistory", "character_skill_history", [
      ...trainingPoints, ticks("logDate", "event_filetime"), int("eventTypeID", "event_type_id"),
    ]),
    child("array", "finishedSkills", "character_finished_skills", trainingPoints),
    scalarCollection("freeSkillPointGrantReceipts", "character_skill_point_grant_receipts", "skill_points", "map"),
    scalarCollection("isisSkillChanges", "character_isis_skill_changes", "skill_level", "map"),
  ];
}

function graphData() {
  return [
    scalarCollection("serverNodeGraphCheckpoints", "character_graph_checkpoints", "checkpoint", "map", "scalar"),
    child("map", "serverNodeGraphs", "character_graph_runs", [
      version, characterID, text("instanceID", "graph_instance_key"), int("graphID", "graph_id"),
      text("ownerKey", "owner_key"), text("sceneKey", "scene_key"), shipID, sequence,
      bool("stopped", "is_stopped"), bool("clientsRetained", "clients_retained"),
      text("activeSceneMessageKey", "active_scene_message_key"), text("activeTaskMessageKey", "active_task_message_key"),
    ], [
      child("object", "failure", "character_graph_failures", [text("code", "error_code"), text("message", "message")]),
      child("map", "instances", "character_graph_instances", [
        text("instanceID", "graph_instance_key"), int("graphID", "graph_id"),
        text("parentID", "parent_instance_key"), bool("stopped", "is_stopped"),
      ]),
      child("array", "queue", "character_graph_queue", [
        text("instanceID", "graph_instance_key"), ["nodeID", "node_key", "intOrText"],
        ["source", "source_node_key", "intOrText"], text("port", "port"),
        bool("finishStop", "finish_stop"),
      ]),
      child("array", "outbox", "character_graph_outbox", [text("type", "event_type")]),
      scalarCollection("graphDigests", "character_graph_digests", "digest", "map", "text"),
      scalarCollection("clientInstanceIDs", "character_graph_client_instances", "instance_key", "array", "text"),
      scalarCollection("clientGraphIDs", "character_graph_client_types", "graph_id"),
      scalarCollection("publicBlackboardKeys", "character_public_blackboard_keys", "blackboard_key", "array", "text"),
      fragment("blackboard", "character_graph_blackboards"),
      scalarCollection("checkpoints", "character_graph_run_checkpoints", "checkpoint", "map", "scalar"),
    ]),
    child("map", "nodeGraphRewardSettlements", "character_graph_reward_settlements", [
      cents("amount", "gross_cents"), int("giverID", "giver_id"), corporationID, real("rate", "tax_rate"),
      cents("tax", "tax_cents"), cents("pilotAmount", "pilot_cents"), status,
    ]),
  ];
}

function tutorialData() {
  return [
    child("object", "achievementState", "character_achievement_markers", [
      bool("hasEverWarped", "has_ever_warped"), ticks("firstWarpCompletedAt", "first_warp_filetime"),
      ticks("lastWarpCompletedAt", "last_warp_filetime"),
    ]),
    child("object", "tutorialProgress", "character_tutorial_progress", [version], [
      scalarCollection("missionAvoidanceSystems", "character_tutorial_system_avoidance", "system_id"),
      fragment("categories", "character_tutorial_categories"),
    ]),
    child("object", "authoredAirTutorial", "character_air_tutorial", [
      version, characterID, text("runID", "run_key"), status, text("rootID", "graph_root_key"),
      int("phaseGraphID", "phase_graph_id"), int("siteInstanceID", "site_instance_id"), int("siteSystemID", "site_system_id"),
      int("miningInstanceID", "mining_instance_id"), int("miningSystemID", "mining_system_id"),
    ], [
      vector("sitePosition", "character_air_site_positions"), vector("miningPosition", "character_air_mining_positions"),
      fragment("encounter", "character_air_encounters"), fragment("economy", "character_air_economy"),
    ]),
  ];
}

function charactersSchema() {
  const numericKey = "NEW.key = CAST(CAST(NEW.key AS INTEGER) AS TEXT) AND CAST(NEW.key AS INTEGER) BETWEEN 1 AND 9007199254740991";
  const miscRecord = fragment("record", "character_legacy_auxiliary_contents");
  return typedStateDocumentSchema(characterExtension) + nestedRecordSchema("characters", [{
    when: numericKey,
    node: {
      table: "character_records", extensions: characterExtension,
      constraints: [
        "character_id INTEGER GENERATED ALWAYS AS (CAST(legacy_key AS INTEGER)) STORED UNIQUE",
        "CHECK (character_id BETWEEN 1 AND 9007199254740991 AND legacy_key = CAST(character_id AS TEXT))",
      ],
      fields: [
        characterID, int("charID", "legacy_char_id"), int("accountId", "account_id"), text("characterName", "character_name"),
        text("shortName", "short_name"), text("description", "description"), text("title", "title"),
        int("gender", "gender"), int("ancestryID", "ancestry_id"), int("bloodlineID", "bloodline_id"),
        int("raceID", "race_id"), int("schoolID", "school_id"), typeID, int("userType", "user_type"),
        corporationID, int("corpid", "legacy_corporation_id"), int("allianceID", "alliance_id"), int("factionID", "faction_id"),
        int("empireID", "empire_id"), int("baseID", "base_id"), int("divisionID", "division_id"), int("squadronID", "squadron_id"),
        stationID, ["structureID", "structure_id", "entityID"], systemID, int("constellationID", "constellation_id"),
        int("regionID", "region_id"), int("worldSpaceID", "world_space_id"), int("homeStationID", "home_station_id"),
        int("cloneStationID", "clone_station_id"), shipID, int("shipTypeID", "ship_type_id"), text("shipName", "ship_name"),
        ticks("createDateTime", "created_filetime"), ticks("startDateTime", "started_filetime"), ticks("logoffDate", "logoff_filetime"),
        ticks("lastLogonDateTime", "last_logon_filetime"), ticks("lastLogoffDateTime", "last_logoff_filetime"),
        ticks("allianceMemberStartDate", "alliance_member_start_filetime"), ticks("timeLastCloneJump", "last_clone_jump_filetime"),
        ticks("deletePrepareDateTime", "deletion_prepared_filetime"), ticks("deletedAt", "deleted_filetime"),
        bool("isDeleted", "is_deleted"), int("deletedByAccountId", "deleted_by_account_id"), int("lockTypeID", "lock_type_id"),
        text("activeJumpCloneName", "active_jump_clone_name"), real("securityStatus", "security_status"),
        real("securityRating", "legacy_security_rating"), int("activityStatus", "activity_status"),
        text("activityStatusExtraInfo", "activity_status_info"), text("petitionMessage", "petition_message"), int("daysLeft", "days_left"),
        cents("balance", "legacy_balance_cents"), cents("balanceChange", "legacy_balance_change_cents"),
        cents("bounty", "legacy_bounty_cents"), real("aurBalance", "legacy_aur_balance"), int("plexBalance", "legacy_plex_units"),
        real("skillPoints", "legacy_skill_points"), real("freeSkillPoints", "free_skill_points"), int("skillTypeID", "legacy_training_skill_id"),
        int("toLevel", "legacy_training_level"), ticks("trainingStartTime", "legacy_training_start_filetime"),
        ticks("trainingEndTime", "legacy_training_end_filetime"), ticks("queueEndTime", "legacy_queue_end_filetime"),
        ticks("skillQueueEndTime", "legacy_skill_queue_end_filetime"), real("finishSP", "legacy_finish_points"),
        real("trainedSP", "legacy_trained_points"), int("isisSkillChangesFetchBudget", "isis_fetch_budget"),
        bool("suppressSkillBootstrap", "suppress_skill_bootstrap"), int("paperDollState", "paper_doll_state"),
        int("portraitByteLength", "portrait_bytes"), text("portraitUploadedAt", "portrait_uploaded_at_iso"),
        int("unreadMailCount", "unread_mail_count"), int("upcomingEventCount", "upcoming_event_count"),
        int("unprocessedNotifications", "unprocessed_notifications"), int("nesIntroState", "nes_intro_state"),
        int("airNpeState", "air_npe_state"), bool("airNpeRevealOnFirstLogin", "air_reveal_on_first_login"),
        text("tutorialEntryMode", "tutorial_entry_mode"), text("tutorialFirstLoginHandoff", "tutorial_first_login_handoff"),
      ],
      children: [
        ...walletHistory(), ...standingData(), ...socialData(), ...cloneAndSkillData(),
        ...graphData(), ...tutorialData(),
        fragment("appearanceInfo", "character_appearance"),
        fragment("portraitInfo", "character_portraits"),
        scalarCollection("portraitSizes", "character_portrait_sizes", "pixels"),
        fragment("characterSettings", "character_settings"),
        scalarCollection("droneSettings", "character_drone_settings", "setting_value", "map", "scalar"),
        fragment("__legacyNonRecord", "character_legacy_invalid_record"),
      ],
    },
    fromLegacy: doc => `CASE WHEN json_type(${doc}) IS 'object' THEN ${doc}
      ELSE json_object('__legacyNonRecord', json_object('value', json(${doc}))) END`,
    toLegacy: doc => `COALESCE(${doc} -> '$.__legacyNonRecord.value', ${doc})`,
  }, {
    when: `NOT (${numericKey})`,
    node: { table: "character_legacy_auxiliary", fields: [], children: [miscRecord] },
    fromLegacy: doc => `json_object('record', json_object('value', json(${doc})))`,
    toLegacy: doc => `${doc} -> '$.record.value'`,
  }]) + `
CREATE INDEX character_records_by_account ON character_records(account_id, is_deleted, character_id);
CREATE INDEX character_records_by_system ON character_records(solar_system_id, character_id);
`;
}

module.exports = { charactersSchema };
