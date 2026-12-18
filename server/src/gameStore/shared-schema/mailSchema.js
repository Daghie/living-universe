// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, groupedRecordRoots } = require("./nestedRecordSql");

function mailSchema() {
  return nestedRecordSchema("mail", [{
    when: "NEW.key = '_meta'",
    node: { table: "mail_allocator", fields: [["nextMessageID", "next_message_id", "int"], ["nextMailingListID", "next_mailing_list_id", "int"]] },
  }, ...groupedRecordRoots("messages", {
    table: "mail_messages",
    fields: [
      ["messageID", "message_id", "int"], ["senderID", "sender_id", "int"],
      ["toListID", "recipient_list_id", "int"], ["toCorpOrAllianceID", "recipient_organization_id", "int"],
      ["title", "title", "text"], ["body", "body", "text"],
      ["sentDate", "sent_filetime", "decimal"], ["createdAt", "created_filetime", "decimal"],
    ],
    constraints: ["CHECK (message_id IS NOT NULL AND message_id > 0 AND legacy_key = 'messages' || char(31) || message_id)"],
    children: [{ property: "toCharacterIDs", kind: "array", node: {
      table: "mail_character_recipients", scalar: true, fields: [["value", "character_id", "int"]],
    } }],
  }), ...groupedRecordRoots("mailboxes", {
    table: "mailboxes_by_character", fields: [],
    constraints: ["CHECK (CAST(substr(legacy_key, 11) AS INTEGER) > 0 AND legacy_key = 'mailboxes' || char(31) || CAST(substr(legacy_key, 11) AS INTEGER))"],
    children: [{ property: "_meta", kind: "object", node: {
      table: "mailbox_metadata", fields: [["nextLabelMask", "next_label_mask", "int"]],
    } }, { property: "statuses", kind: "map", node: {
      table: "mailbox_message_status",
      fields: [["messageID", "message_id", "int"], ["statusMask", "status_mask", "int"], ["labelMask", "label_mask", "int"]],
      constraints: ["CHECK (message_id IS NULL OR member_key = CAST(message_id AS TEXT))"],
    } }, { property: "labels", kind: "map", node: {
      table: "mailbox_labels", fields: [["labelID", "label_id", "int"], ["name", "label_name", "text"], ["color", "color", "int"]],
      constraints: ["CHECK (label_id IS NULL OR member_key = CAST(label_id AS TEXT))"],
    } }],
  }), ...groupedRecordRoots("mailingLists", {
    table: "mailing_list_records",
    fields: [
      ["listID", "list_id", "int"], ["name", "lookup_name", "text"], ["displayName", "display_name", "text"],
      ["ownerID", "owner_id", "int"], ["defaultAccess", "default_access", "int"],
      ["defaultMemberAccess", "default_member_access", "int"], ["cost", "configured_cost_isk_units", "int"],
      ["createdAt", "created_filetime", "decimal"], ["updatedAt", "updated_filetime", "decimal"], ["deleted", "deleted", "bool"],
    ],
    constraints: ["CHECK (list_id IS NOT NULL AND list_id > 0 AND legacy_key = 'mailingLists' || char(31) || list_id)"],
    children: [{ property: "access", kind: "map", node: {
      table: "mailing_list_access", scalar: true, fields: [["value", "access_level", "int"]],
    } }, { property: "members", kind: "map", node: {
      table: "mailing_list_members", scalar: true, fields: [["value", "member_access", "int"]],
    } }, { property: "welcomeMail", kind: "object", node: {
      table: "mailing_list_welcome_messages", fields: [["title", "title", "text"], ["body", "body", "text"], ["savedAt", "saved_filetime", "decimal"]],
    } }],
  })]);
}

module.exports = { mailSchema };
