// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, groupedRecordRoots } = require("./nestedRecordSql");

function notificationSchema() {
  return nestedRecordSchema("notifications", [{
    when: "NEW.key = '_meta'",
    node: { table: "notification_allocator", fields: [["nextNotificationID", "next_notification_id", "int"]] },
  }, ...groupedRecordRoots("boxes", {
    table: "notification_mailboxes",
    fields: [],
    constraints: ["CHECK (CAST(substr(legacy_key, 7) AS INTEGER) > 0 AND legacy_key = 'boxes' || char(31) || CAST(substr(legacy_key, 7) AS INTEGER))"],
    children: [{
      property: "byID", kind: "map",
      node: {
        table: "notification_records",
        fields: [
          ["notificationID", "notification_id", "int"], ["typeID", "type_id", "int"],
          ["senderID", "sender_id", "int"], ["receiverID", "receiver_id", "int"],
          ["processed", "processed", "bool"], ["created", "created_filetime", "decimal"],
          ["groupID", "group_id", "int"], ["idempotencyKey", "idempotency_key", "text"],
          ["liveEmitted", "live_emitted", "bool"], ["data", "type_payload_json", "json"],
        ],
        constraints: ["CHECK (notification_id IS NULL OR member_key = CAST(notification_id AS TEXT))"],
      },
    }, {
      property: "order", kind: "array",
      node: { table: "notification_order", scalar: true, fields: [["value", "notification_id", "int"]] },
    }],
  })]);
}

module.exports = { notificationSchema };
