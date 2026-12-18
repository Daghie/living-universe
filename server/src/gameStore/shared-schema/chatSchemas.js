// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, groupedRecordRoots } = require("./nestedRecordSql");

function counter(key, table, column) {
  return {
    when: `NEW.key = '${key}'`, valueProperty: "value",
    node: { table, fields: [["value", column, "int"]] },
  };
}

function participants(property, table, column) {
  return { property, kind: "array", node: { table, scalar: true, fields: [["value", column, "int"]] } };
}

function moderation(property, table) {
  return {
    property, kind: "map",
    node: {
      table,
      fields: [
        ["characterID", "character_id", "int"], ["untilMs", "until_unix_ms", "real"],
        ["reason", "reason", "text"], ["byCharacterID", "moderator_character_id", "int"],
        ["createdAtMs", "created_unix_ms", "real"],
      ],
    },
  };
}

function chatStateSchema() {
  return nestedRecordSchema("chatState", [
    counter("version", "chat_state_metadata", "format_version"),
    counter("nextPlayerChannelID", "chat_player_channel_allocator", "next_channel_id"),
    counter("nextPrivateChannelID", "chat_private_channel_allocator", "next_channel_id"),
    ...groupedRecordRoots("channels", {
      table: "chat_channels",
      fields: [
        ["roomName", "room_name", "text"], ["type", "channel_type", "text"], ["scope", "scope", "text"],
        ["entityID", "entity_id", "int"], ["displayName", "display_name", "text"], ["motd", "motd", "text"],
        ["topic", "topic", "text"], ["ownerCharacterID", "owner_character_id", "int"],
        ["password", "password", "text"], ["passwordRequired", "password_required", "bool"],
        ["static", "is_static", "bool"], ["verifiedContract", "verified_contract", "bool"],
        ["contractSource", "contract_source", "text"], ["memberless", "memberless", "bool"],
        ["temporary", "temporary", "bool"], ["destroyWhenEmpty", "destroy_when_empty", "bool"],
        ["inviteOnly", "invite_only", "bool"], ["membersByDefault", "members_by_default", "bool"],
        ["allowInvites", "allow_invites", "bool"], ["persistBacklog", "persist_backlog", "bool"],
        ["backlogLimit", "backlog_limit", "real"], ["createdAtMs", "created_unix_ms", "real"],
        ["updatedAtMs", "updated_unix_ms", "real"], ["inviteToken", "invite_token", "text"],
        ["metadata", "feature_metadata_json", "json"],
      ],
      constraints: ["room_key TEXT GENERATED ALWAYS AS (substr(legacy_key, 10)) STORED UNIQUE", "CHECK (room_key <> '')"],
      children: [
        participants("ownerCharacterIDs", "chat_channel_owners", "character_id"),
        participants("invitedCharacters", "chat_channel_invitees", "character_id"),
        participants("adminCharacterIDs", "chat_channel_admins", "character_id"),
        participants("operatorCharacterIDs", "chat_channel_operators", "character_id"),
        participants("allowCharacterIDs", "chat_channel_character_allows", "character_id"),
        participants("denyCharacterIDs", "chat_channel_character_denies", "character_id"),
        participants("allowCorporationIDs", "chat_channel_corporation_allows", "corporation_id"),
        participants("denyCorporationIDs", "chat_channel_corporation_denies", "corporation_id"),
        participants("allowAllianceIDs", "chat_channel_alliance_allows", "alliance_id"),
        participants("denyAllianceIDs", "chat_channel_alliance_denies", "alliance_id"),
        participants("allowedParticipantCharacterIDs", "chat_private_channel_participants", "character_id"),
        moderation("mutedCharacters", "chat_channel_mutes"),
        moderation("bannedCharacters", "chat_channel_bans"),
      ],
    }),
    ...groupedRecordRoots("privateChannelByPair", {
      table: "chat_private_channel_pairs",
      fields: [["value", "room_name", "text"]],
      constraints: [
        "pair_key TEXT GENERATED ALWAYS AS (substr(legacy_key, 22)) STORED UNIQUE",
        "first_character_id INTEGER GENERATED ALWAYS AS (CAST(substr(pair_key, 1, instr(pair_key, ':') - 1) AS INTEGER)) STORED",
        "second_character_id INTEGER GENERATED ALWAYS AS (CAST(substr(pair_key, instr(pair_key, ':') + 1) AS INTEGER)) STORED",
        "CHECK (first_character_id BETWEEN 1 AND second_character_id AND second_character_id <= 9007199254740991)",
        "CHECK (pair_key = first_character_id || ':' || second_character_id)",
      ],
    }, "value"),
  ]);
}

function roomHistory(table, group, roomTable, metadataTable, child) {
  return nestedRecordSchema(table, [
    counter("version", metadataTable, "format_version"),
    ...groupedRecordRoots(group, {
      table: roomTable,
      fields: [],
      constraints: [`room_key TEXT GENERATED ALWAYS AS (substr(legacy_key, ${group.length + 2})) STORED UNIQUE`],
      children: [{ property: "entries", kind: "array", node: child }],
    }, "entries"),
  ]);
}

const chatSchemas = {
  chatState: chatStateSchema,
  chatBacklog: () => roomHistory("chatBacklog", "entriesByRoomName", "chat_backlog_rooms", "chat_backlog_metadata", {
    table: "chat_backlog_messages",
    fields: [
      ["roomName", "room_name", "text"], ["createdAtMs", "created_unix_ms", "int"],
      ["characterID", "character_id", "int"], ["characterName", "character_name", "text"],
      ["message", "message", "text"],
      // LU seam (port 261126.2): synthetic NPC pilot local chat (_secondary/chat/chatRuntime.js:2453 entry,
      // buildSyntheticCharacterSummary :294 sender) - nested-census finding.
      ["syntheticNpcPilot", "synthetic_npc_pilot", "bool"],
    ],
    children: [{
      property: "sender", kind: "object",
      node: {
        table: "chat_backlog_senders",
        fields: [
          ["characterID", "character_id", "int"], ["corporationID", "corporation_id", "int"],
          ["allianceID", "alliance_id", "int"], ["warFactionID", "war_faction_id", "int"],
          ["name", "name", "text"], ["solarSystemID", "solar_system_id", "int"], ["classification", "classification", "text"],
          ["characterName", "character_name", "text"], ["role", "role", "text"], ["syntheticNpcPilot", "synthetic_npc_pilot", "bool"], // LU
        ],
      },
    }],
  }),
  chatStaticContracts: () => roomHistory("chatStaticContracts", "observations", "chat_contract_rooms", "chat_contract_metadata", {
    table: "chat_contract_observations",
    fields: [
      ["observedAtMs", "observed_unix_ms", "int"], ["source", "source", "text"], ["reason", "reason", "text"],
      ["scope", "scope", "text"], ["entityID", "entity_id", "int"], ["characterID", "character_id", "int"],
      ["corporationID", "corporation_id", "int"], ["allianceID", "alliance_id", "int"],
      ["warFactionID", "war_faction_id", "int"], ["note", "note", "text"],
    ],
  }),
};

module.exports = { chatSchemas };
