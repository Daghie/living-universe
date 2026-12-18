// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema } = require("./nestedRecordSql");

function bookmarkRuntimeSchema() {
  return nestedRecordSchema("bookmarkRuntimeState", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "bookmark_runtime_metadata",
      fields: [
        ["version", "format_version", "int"],
        ["nextBookmarkID", "next_bookmark_id", "int"],
        ["nextFolderID", "next_folder_id", "int"],
        ["nextGroupID", "next_group_id", "int"],
        ["nextSubfolderID", "next_subfolder_id", "int"],
      ],
      children: [{
        property: "migratedCharacterIDs",
        kind: "map",
        node: {
          table: "bookmark_character_migration_markers",
          scalar: true,
          fields: [["value", "imported", "bool"]],
          constraints: ["CHECK (CAST(member_key AS INTEGER) > 0 AND member_key = CAST(CAST(member_key AS INTEGER) AS TEXT))"],
        },
      }],
    },
  }]);
}

module.exports = { bookmarkRuntimeSchema };
