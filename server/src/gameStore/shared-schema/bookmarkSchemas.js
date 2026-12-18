// SPDX-License-Identifier: AGPL-3.0-only

"use strict";

const { nestedRecordSchema, groupedRecordRoots } = require("./nestedRecordSql");

const bookmarkFields = [
  ["bookmarkID", "bookmark_id", "int"], ["folderID", "folder_id", "int"],
  ["itemID", "target_item_id", "int"], ["typeID", "target_type_id", "int"],
  ["memo", "memo", "text"], ["note", "note", "text"],
  ["created", "created_filetime", "decimal"], ["expiry", "expiry_filetime", "decimal"],
  ["x", "x", "real"], ["y", "y", "real"], ["z", "z", "real"],
  ["locationID", "location_id", "int"], ["subfolderID", "subfolder_id", "int"],
  ["creatorID", "creator_id", "int"], ["metadata", "feature_metadata_json", "json"],
];

const folderFields = [
  ["folderID", "folder_id", "int"], ["folderName", "folder_name", "text"],
  ["description", "description", "text"], ["creatorID", "creator_id", "int"],
  ["isPersonal", "is_personal", "bool"], ["adminGroupID", "admin_group_id", "int"],
  ["manageGroupID", "manage_group_id", "int"], ["useGroupID", "use_group_id", "int"],
  ["viewGroupID", "view_group_id", "int"], ["created", "created_filetime", "decimal"],
];

const subfolderFields = [
  ["subfolderID", "subfolder_id", "int"], ["folderID", "folder_id", "int"],
  ["subfolderName", "subfolder_name", "text"], ["creatorID", "creator_id", "int"],
  ["created", "created_filetime", "decimal"],
];

const groupFields = [
  ["groupID", "group_id", "int"], ["creatorID", "creator_id", "int"],
  ["name", "group_name", "text"], ["description", "description", "text"],
  ["membershipType", "default_membership_type", "int"], ["created", "created_filetime", "decimal"],
];

const knownFolderFields = [["folderID", "folder_id", "int"], ["isActive", "is_active", "bool"]];

function recordRoots(node, idColumn) {
  return groupedRecordRoots("records", {
    ...node,
    constraints: [`CHECK (${idColumn} IS NOT NULL AND ${idColumn} > 0 AND legacy_key = 'records' || char(31) || ${idColumn})`],
  });
}

function byCharacter(groupTable, recordTable, fields, valueProperty, idColumn) {
  return groupedRecordRoots("recordsByCharacterID", {
    table: groupTable,
    fields: [],
    constraints: ["CHECK (CAST(substr(legacy_key, 22) AS INTEGER) > 0 AND legacy_key = 'recordsByCharacterID' || char(31) || CAST(substr(legacy_key, 22) AS INTEGER))"],
    children: [{
      property: valueProperty,
      kind: "map",
      node: {
        table: recordTable,
        fields,
        constraints: [`CHECK (${idColumn} IS NOT NULL AND ${idColumn} > 0 AND member_key = CAST(${idColumn} AS TEXT))`],
      },
    }],
  }, valueProperty);
}

function scalarChild(property, kind, table, name) {
  return { property, kind, node: { table, scalar: true, fields: [["value", name, "int"]] } };
}

const bookmarkSchemas = {
  bookmarks: () => nestedRecordSchema("bookmarks", recordRoots({ table: "bookmark_entries", fields: bookmarkFields }, "bookmark_id")),
  bookmarkFolders: () => nestedRecordSchema("bookmarkFolders", recordRoots({ table: "bookmark_folders", fields: folderFields }, "folder_id")),
  bookmarkSubfolders: () => nestedRecordSchema("bookmarkSubfolders", [
    ...recordRoots({ table: "bookmark_subfolders", fields: subfolderFields }, "subfolder_id"),
    ...byCharacter("bookmark_legacy_subfolder_characters", "bookmark_legacy_subfolders", subfolderFields, "subfolders", "subfolder_id"),
  ]),
  bookmarkGroups: () => nestedRecordSchema("bookmarkGroups", recordRoots({
    table: "bookmark_access_groups",
    fields: groupFields,
    children: [
      scalarChild("admins", "array", "bookmark_access_admins", "character_id"),
      scalarChild("members", "array", "bookmark_access_members", "member_id"),
      scalarChild("membershipTypes", "map", "bookmark_access_membership_types", "membership_type"),
    ],
  }, "group_id")),
  bookmarkKnownFolders: () => nestedRecordSchema("bookmarkKnownFolders",
    byCharacter("bookmark_known_characters", "known_bookmark_folders", knownFolderFields, "folders", "folder_id")),
  // The previous reader allocated bookmark IDs within each folder. Archive
  // its records under their original parent instead of reusing active IDs.
  sharedBookmarkFolders: () => nestedRecordSchema("sharedBookmarkFolders", [{
    when: "NEW.key = '_meta'",
    node: {
      table: "retired_shared_bookmark_metadata",
      fields: [
        ["nextFolderID", "next_folder_id", "int"], ["nextBookmarkID", "next_bookmark_id", "int"],
        ["nextSubfolderID", "next_subfolder_id", "int"],
      ],
    },
  }, {
    when: "NEW.key IS NOT '_meta'",
    node: {
      table: "retired_shared_bookmark_folders",
      fields: [
        ...folderFields, ["ownerCharID", "owner_character_id", "int"],
        ["nextBookmarkID", "next_bookmark_id", "int"], ["nextSubfolderID", "next_subfolder_id", "int"],
      ],
      constraints: ["CHECK (folder_id IS NOT NULL AND folder_id > 0 AND legacy_key = CAST(folder_id AS TEXT))"],
      children: [
        { property: "bookmarks", kind: "array", node: {
          table: "retired_shared_bookmark_entries", fields: [...bookmarkFields, ["flag", "flag", "int"]],
        } },
        { property: "subfolders", kind: "array", node: { table: "retired_shared_bookmark_subfolders", fields: subfolderFields } },
        scalarChild("subscribers", "array", "retired_shared_bookmark_subscribers", "character_id"),
      ],
    },
  }]),
};

module.exports = { bookmarkSchemas };
