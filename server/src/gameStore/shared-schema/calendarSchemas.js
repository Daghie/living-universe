// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, groupedRecordRoots } = require("./nestedRecordSql");

function scalarRoot(property, table, column) {
  return {
    when: `NEW.key = '${property}'`, valueProperty: "value",
    node: { table, fields: [["value", column, "int"]] },
  };
}

function eventSchema() {
  return nestedRecordSchema("calendarEvents", [
    scalarRoot("version", "calendar_event_metadata", "format_version"),
    scalarRoot("nextEventID", "calendar_event_allocator", "next_event_id"),
    ...groupedRecordRoots("events", {
      table: "calendar_event_records",
      fields: [
        ["eventID", "event_id", "int"], ["ownerID", "owner_id", "int"], ["creatorID", "creator_id", "int"],
        ["scope", "scope", "text"], ["source", "source", "text"], ["title", "title", "text"],
        ["description", "description", "text"], ["eventDateTime", "starts_filetime", "decimal"],
        ["eventDuration", "event_duration", "int"], ["importance", "importance", "int"],
        ["autoEventType", "automatic_event_type", "int"], ["isDeleted", "is_deleted", "bool"],
        ["deletedAt", "deleted_filetime", "decimal"], ["createdAt", "created_filetime", "decimal"],
        ["updatedAt", "updated_filetime", "decimal"], ["seedKey", "seed_key", "text"],
        ["serverEditable", "server_editable", "bool"], ["year", "calendar_year", "int"], ["month", "calendar_month", "int"],
      ],
      constraints: ["CHECK (event_id IS NOT NULL AND event_id > 0 AND legacy_key = 'events' || char(31) || event_id)"],
      children: [{
        property: "inviteeCharacterIDs", kind: "array",
        node: { table: "calendar_event_invitees", scalar: true, fields: [["value", "character_id", "int"]] },
      }],
    }),
  ]);
}

function responseSchema() {
  return nestedRecordSchema("calendarResponses", [
    scalarRoot("version", "calendar_response_metadata", "format_version"),
    ...groupedRecordRoots("responses", {
      table: "calendar_response_records",
      fields: [
        ["key", "response_key", "text"], ["eventID", "event_id", "int"], ["characterID", "character_id", "int"],
        ["ownerID", "owner_id", "int"], ["status", "response_status", "int"],
        ["updatedAt", "updated_filetime", "decimal"], ["responseKeyHint", "response_key_hint", "text"],
      ],
      constraints: ["CHECK (response_key IS NULL OR legacy_key = 'responses' || char(31) || response_key)"],
    }),
  ]);
}

module.exports = { calendarSchemas: { calendarEvents: eventSchema, calendarResponses: responseSchema } };
