// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");

function accessGroupSchema() {
  return nestedRecordSchema("accessGroups", [{
    when: "NEW.key = '_meta'",
    node: { table: "access_group_allocator", fields: [["nextGroupID", "next_group_id", "int"]] },
  }, {
    when: "NEW.key <> '_meta'",
    node: {
      table: "access_groups",
      fields: [
        ["groupID", "group_id", "int"], ["creatorID", "creator_id", "int"],
        ["name", "name", "text"], ["description", "description", "text"],
      ],
      constraints: ["UNIQUE (group_id)", "CHECK (group_id IS NOT NULL AND group_id > 0 AND legacy_key = CAST(group_id AS TEXT))"],
      children: [{
        property: "members", kind: "array",
        node: { table: "access_group_members", fields: [["memberID", "member_id", "int"], ["membershipType", "membership_type", "int"]] },
      }],
    },
  }]);
}

module.exports = { accessGroupSchema };
